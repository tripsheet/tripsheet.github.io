// DIST-09: road distance on request (design 0004; D-22, D-32). Pure: no DOM, network, storage, clock or randomness.
// Builds the map-matching request of one drive trip, reads the routing service's answer, and applies the answers
// the user accepted. Meters; times are epoch ms UTC. The request leaves the browser only through the shared client.
import { leadPath } from './distance';
import { carAt, distanceText, haversineMeters, type LatLng } from './geo';
import { answerMatches } from './classify';
import { plainMeters, keptKeyMatches, KEPT_CLOSES, type KeptAnswer, type Distance, type Evidence, type Item, type Review, type Stop, type Trip, type KeptCloses } from './items';
import type { TimeRange } from './timeline';
import { pathMeters, carPoints, pointsIn, trackMeters, type TimedPoint } from './track';

/** NET-01: the policy id of the routing service (src/services/policies.ts). */
export const ROAD_SERVICE = 'osrm';
// ---- Numbers (design 0004, 5.2, 5.3 and 5.6) ----
/** The demo server's limit per map-matching request, checked 2026-12-19 (11 coordinates: TooBig; docs/ARCHITECTURE.md). */
export const MAX_COORDINATES = 10;
const MIN_SPACING_M = 100;
/** DIST-07 a: a join longer than this is a gap, and is routed; a shorter one keeps its straight connector. */
const GAP_MS = 60_000;
/** Design 0004 asked 100, 50 and 25 m; the demo server refuses a radius over 40 m (checked 2026-12-19), so stops and points take 40. */
const RADIUS_M = { stop: 40, point: 40, fix: 25 } as const;
/** DIST-09: an answer matches a trip with each boundary within this, and each stop within MATCH_M. */
const MATCH_MS = 2 * 60_000;
const MATCH_M = 200;
/** The review items about the trip's distance that an accepted road distance resolves (DIST-09; SEG-13 is its d item). */
export const ROAD_RESOLVES = ['DIST-04', 'DIST-06', 'DIST-07', 'DIST-08', 'DIST-12', 'SEG-13'] as const;
/** DIST-09 (design 0072): the item asks about the trip's distance, so a road check's two answers settle it: one of those rules, or an old answer that no longer fits. */
export const asksDistance = (r: Pick<Review, 'rule' | 'road'>): boolean => (ROAD_RESOLVES as readonly string[]).includes(r.rule) || r.road !== undefined;
/**
 * DIST-04 (D-110, D-114): what the one answer for many drives keeps of this one, or null when it is not part of it. On a drive the road map measures
 * (DIST-12): any open distance question, `closes` naming their rules. On any other: only a DIST-04 question whose one reason is too few route points,
 * with nothing else that doubts the distance (design 0073); no `closes`. Beside or instead of it the question about a detour of the map (DIST-12,
 * issue #565) can be kept too, and `closes` then names it. Never a drive with an old road answer that no longer fits.
 */
export function keptOffer(it: Item): { meters: number; closes?: KeptCloses[] } | null {
  if (it.kind !== 'trip' || it.distance === null) return null;
  const asked = it.reviews.filter(asksDistance), meters = it.distance.value;
  const detour = asked.some((r) => r.rule === 'DIST-12');
  if (it.distance.source !== 'map') {
    if (asked.length === 0 || !asked.every((r) => r.rule === 'DIST-12' || (r.rule === 'DIST-04' && r.low === true))) return null;
    if (!detour) return { meters };
  }
  const closes = KEPT_CLOSES.filter((rule) => asked.some((r) => r.rule === rule));
  return closes.length > 0 && asked.every((r) => closable(r, closes)) ? { meters, closes } : null;
}
const closable = (r: Review, closes: readonly KeptCloses[]): boolean => r.road === undefined && (closes as readonly string[]).includes(r.rule);
/**
 * DIST-04 (D-131, issue #582): on a drive the road map measures it asks nothing: it doubts a distance the drive no longer has. Its evidence and the low
 * confidence stay. Run after EVT-08 and classification, so that a split at an offer is decided as without the map (D-45).
 */
export const withoutSettled = (it: Item): Item =>
  (it.kind === 'trip' && it.distance?.source === 'map' && it.reviews.some((r) => r.rule === 'DIST-04') ? { ...it, reviews: it.reviews.filter((r) => r.rule !== 'DIST-04') } : it);
/** Plausibility caps on an accepted answer: no drive is longer than this, and the service never measures more points. */
export const MAX_ROAD_METERS = 2_000_000;

type Kind = 'stop' | 'point' | 'fix';
interface Vertex { p: LatLng; time: number; kind: Kind }
interface RawPiece { a: Vertex; b: Vertex; points: TimedPoint[]; meters: number }

/** DIST-09: one routed piece: its time range, the indices of its two anchors in the request and what it replaces. */
export interface RoadPiece {
  start: number; end: number;
  first: number; last: number;
  /** The waypoint path the piece replaces (DIST-07 d's join, or the whole trip's path). */
  meters: number;
  /** Recorded points between the anchors before thinning; 0: matched on the anchors alone. */
  points: number;
}
/** DIST-09: everything the page needs to send one trip's request and read its answer. Plain data, kept in the working DB. */
export interface RoadPlan {
  start: number; end: number; from: LatLng; to: LatLng;
  /** The routed gaps of a partly covered trip (DIST-07 d); empty for a whole trip. */
  gaps: TimeRange[];
  pieces: RoadPiece[];
  /** Meters that stay as measured: DIST-07 d's track and its short connectors; 0 for a whole trip. */
  kept: number;
  /** DIST-07 b: the dashcam track meters in `kept` (VEH-09). */
  track: number;
  /** The straight line between the stops (the floor) and SEG-05's carried meters (added on top). */
  line: number; carry: number;
  /** SEG-05 (issue #507): meters `carry` leaves out because the drive before holds them by its accepted road distance (`roadCounted`) or by the road map (DIST-12). */
  counted?: number;
  /** The path and query to send; null when the trip has too many gaps to route in one request. */
  path: string | null;
  /** Coordinates in the request. */
  coordinates: number;
  /** The trip's distance now and its rules. */
  current: { meters: number; rules: string[] };
}

/** VEH-09, DIST-09: the vault answer: the road distance the user accepted for one trip, or with `keep` the
 * app's own distance (`replaced`) the user kept after seeing the road distance `meters` (STO-02, kind `roads`; design 0072). */
export interface RoadAnswer extends TimeRange {
  from: LatLng; to: LatLng; gaps: TimeRange[];
  meters: number;
  /** The distance shown as current when the user accepted, and its rules. */
  replaced: { meters: number; rules: string[] };
  /** NET-04: the cache key of the service answer it came from. */
  cacheKey: string; fetchedAt: number;
  confidence: number; sent: number; ignored: number;
  keep?: true;
  /** SEG-05 (issue #507): the plan's `counted` when the user accepted; absent when none. */
  counted?: number;
  /** SEG-05 (issue #487): the plan's `carry`, which `meters` holds; absent on answers saved before it was stored, whose carry is unknown. */
  carry?: number;
}

/** DIST-07 c, D-19: the dashcam covers the drive whole, so its track keeps the distance; not while DIST-08 asks about its speed: then the track or its times are wrong (issue #563). */
const covered = (t: Trip): boolean => t.distance?.source === 'track' && !t.reviews.some((r) => r.rule === 'DIST-08');

/** DIST-09, D-19: a drive trip with a distance that the dashcam does not cover whole. */
export const roadEligible = (it: Item): it is Trip & { distance: Distance } =>
  it.kind === 'trip' && it.mode === 'drive' && it.distance !== null && !covered(it) && it.distance.source !== 'road' && it.distance.kept === undefined;

/** The Timeline's points: `points` (timelinePath, the waypoints DIST-09 sends, Conventions) and DIST-11's track (raw positions too, which DIST-07 d measures). */
export interface RoadPoints { points: readonly TimedPoint[]; track: readonly TimedPoint[] }

/** The two places a drive runs between: its stops, or the missing way of the car (SEG-18). */
const endsOf = (t: Trip, from: Stop, to: Stop): { from: LatLng; to: LatLng } => t.way ?? { from: carAt(from), to: carAt(to) };

/** DIST-09, DIST-07 d: the pieces to route of one trip, and the meters kept as measured. */
function routePieces(t: Trip, from: Stop, to: Stop, { points: path, track }: RoadPoints, periods: readonly { fixes: readonly TimedPoint[] }[]): { pieces: RawPiece[]; kept: number; track: number } {
  // SEG-05: like DIST-01 to DIST-08, from where an absorbed drive ended; its own meters are added on top (`carry`).
  const A: Vertex = { p: t.way?.from ?? from.leave ?? carAt(from), time: t.start, kind: 'stop' };
  const B: Vertex = { p: endsOf(t, from, to).to, time: t.end, kind: 'stop' };
  // SEG-18: the points in the time of the missing way are the walk's, not the car's.
  if (t.way) return { pieces: [{ a: A, b: B, points: [], meters: haversineMeters(A.p, B.p) }], kept: 0, track: 0 };
  if (t.distance?.source !== 'track_gaps') {
    // Waypoints are path points only (Conventions); the piece's meters are measured along the track, as DIST-07 d's would be.
    return { pieces: [{ a: A, b: B, points: carPoints(t, path), meters: pathMeters([A.p, ...carPoints(t, track), B.p]) }], kept: 0, track: 0 };
  }
  // The walk of DIST-07 c, d (core/distance.ts, measureTrip): the dashcam parts' track, every other stretch a join.
  const pieces: RawPiece[] = [];
  // `pending`: the join's track points, as DIST-07 d measures it; `waypoints`: its path points, which a routed gap sends.
  const lead = leadPath(A.p, t.lead, periods);
  let cursor: Vertex = { ...A, p: lead.end }, pending: TimedPoint[] = [], waypoints: TimedPoint[] = [], kept = lead.meters, trackLen = 0;
  const join = (next: Vertex): void => {
    const meters = pathMeters([cursor.p, ...pending, next.p]);
    if (next.time - cursor.time > GAP_MS) pieces.push({ a: cursor, b: next, points: waypoints, meters });
    else kept += meters;
  };
  for (const part of t.parts) {
    const fixes = part.source === 'dashcam' ? pointsIn(periods[part.period]?.fixes ?? [], part.start, part.end) : [];
    if (fixes.length === 0) { pending.push(...pointsIn(track, part.start, part.end)); waypoints.push(...pointsIn(path, part.start, part.end)); continue; }
    join({ p: fixes[0]!, time: fixes[0]!.time, kind: 'fix' });
    trackLen += trackMeters(fixes, part.start, part.end);
    const last = fixes[fixes.length - 1]!;
    cursor = { p: last, time: last.time, kind: 'fix' };
    pending = []; waypoints = [];
  }
  join(B);
  return { pieces, kept: kept + trackLen, track: trackLen };
}

const sameVertex = (x: Vertex, y: Vertex): boolean => x.time === y.time && x.p.lat === y.p.lat && x.p.lng === y.p.lng;
const sec = (ms: number): number => Math.round(ms / 1000);

/**
 * DIST-09 (design 0004, 5.2, 5.3): the plan of one eligible drive trip between its two stops, or null for any other item.
 * Anchors are listed once and never dropped; the other points are thinned to an even spacing so that at most
 * MAX_COORDINATES go; timestamps are seconds since the first coordinate and strictly increase.
 */
export function roadPlan(t: Item, from: Item | undefined, to: Item | undefined, pts: RoadPoints, periods: readonly { fixes: readonly TimedPoint[] }[]): RoadPlan | null {
  if (!roadEligible(t) || from?.kind !== 'stop' || to?.kind !== 'stop') return null;
  const { pieces: raw, kept, track: trackLen } = routePieces(t, from, to, pts, periods);
  const ends = endsOf(t, from, to);
  const stopLine = haversineMeters(ends.from, ends.to);
  // SEG-05 (issue #314): the carry is added on top of this floor, so the floor leaves it out.
  const line = from.leave && !t.way ? Math.max(haversineMeters(from.leave, carAt(to)), stopLine - t.carryInMeters) : stopLine;
  const current = { meters: t.distance.value, rules: [...new Set(t.distance.evidence.map((e) => e.rule))] };
  const base = { start: t.start, end: t.end, ...ends, kept, track: trackLen, line, carry: t.carryInMeters, ...(countedOf(t) !== undefined ? { counted: countedOf(t)! } : {}), current };
  const gaps = t.distance.source === 'track_gaps' ? raw.map((r) => ({ start: r.a.time, end: r.b.time })) : [];
  // Anchors, each once: two gaps that share a fix share its index.
  let anchors = 0;
  raw.forEach((r, k) => { anchors += k > 0 && sameVertex(raw[k - 1]!.b, r.a) ? 1 : 2; });
  const budget = MAX_COORDINATES - anchors;
  if (raw.length === 0 || budget <= 0) return { ...base, gaps, pieces: [], path: null, coordinates: 0 };
  // Points strictly between their anchors (to the second), so an anchor is never moved by a point at its own time.
  const inner = raw.map((r) => r.points.filter((p) => sec(p.time - r.a.time) > 0 && sec(r.b.time - p.time) > 0));
  const total = raw.reduce((sum, r, k) => sum + pathMeters([r.a.p, ...inner[k]!]), 0);
  const spacing = Math.max(MIN_SPACING_M, total / budget);
  const list: Vertex[] = [];
  let thinned = 0;
  const pieces: RoadPiece[] = raw.map((r, k) => {
    if (!(k > 0 && sameVertex(raw[k - 1]!.b, r.a))) list.push(r.a);
    const first = list.length - 1;
    let since = 0, prev: LatLng = r.a.p;
    for (const p of inner[k]!) {
      since += haversineMeters(prev, p); prev = p;
      // The spacing keeps at most `budget` points; the count guards against rounding.
      if (since >= spacing && thinned < budget) { list.push({ p, time: p.time, kind: 'point' }); thinned++; since = 0; }
    }
    list.push(r.b);
    return { start: r.a.time, end: r.b.time, first, last: list.length - 1, meters: r.meters, points: inner[k]!.length };
  });
  // Timestamps (5.2): a point not after the last kept second is dropped; an anchor there moves to that second plus one.
  const t0 = list[0]!.time;
  const coords: { v: Vertex; s: number }[] = [];
  const remap: number[] = [];
  for (const v of list) {
    let s = sec(v.time - t0);
    const lastS = coords.length > 0 ? coords[coords.length - 1]!.s : -1;
    if (s <= lastS) {
      if (v.kind === 'point') { remap.push(-1); continue; }
      s = lastS + 1;
    }
    remap.push(coords.length);
    coords.push({ v, s });
  }
  for (const p of pieces) { p.first = remap[p.first]!; p.last = remap[p.last]!; }
  const c5 = (x: number): string => x.toFixed(5);
  const path = `/match/v1/driving/${coords.map(({ v }) => `${c5(v.p.lng)},${c5(v.p.lat)}`).join(';')}`
    + `?timestamps=${coords.map((c) => c.s).join(';')}&radiuses=${coords.map(({ v }) => RADIUS_M[v.kind]).join(';')}`
    + '&gaps=ignore&tidy=false&overview=full&geometries=polyline6&steps=false&annotations=false';
  return { ...base, gaps, pieces, path, coordinates: coords.length };
}

// ---- Reading the answer (design 0004, 5.4) ----
interface MatchLeg { distance: number }
interface Matching { confidence: number; distance: number; geometry: string; legs: MatchLeg[] }
interface Tracepoint { matchings_index: number; waypoint_index: number }
interface MatchAnswer { code: string; matchings: Matching[]; tracepoints: (Tracepoint | null)[] }

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const nat = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

function parseMatch(text: string, coordinates: number): MatchAnswer | null {
  let j: unknown;
  try { j = JSON.parse(text); } catch { return null; }
  if (typeof j !== 'object' || j === null) return null;
  const a = j as Record<string, unknown>;
  if (a.code !== 'Ok' || !Array.isArray(a.matchings) || !Array.isArray(a.tracepoints) || a.tracepoints.length !== coordinates) return null;
  const okMatching = (m: unknown): boolean => {
    if (typeof m !== 'object' || m === null) return false;
    const x = m as Record<string, unknown>;
    return finite(x.confidence) && finite(x.distance) && typeof x.geometry === 'string' && Array.isArray(x.legs)
      && x.legs.every((l: unknown) => typeof l === 'object' && l !== null && finite((l as Record<string, unknown>).distance) && (l as { distance: number }).distance >= 0);
  };
  if (!a.matchings.every(okMatching)) return null;
  const okPoint = (t: unknown): boolean => t === null || (typeof t === 'object' && nat((t as Record<string, unknown>).matchings_index) && nat((t as Record<string, unknown>).waypoint_index)
    && (t as Tracepoint).matchings_index < (a.matchings as unknown[]).length);
  if (!a.tracepoints.every(okPoint)) return null;
  return a as unknown as MatchAnswer;
}

/** NET-04: the shape check the shared client runs on the routing service's answer to a plan's request. */
export const validMatch = (plan: Pick<RoadPlan, 'coordinates'>) => (text: string): boolean => parseMatch(text, plan.coordinates) !== null;

/** Decodes a polyline with 6 decimals (OSRM `geometries=polyline6`) into [lat, lng] pairs; stops at the first malformed character. */
export function decodePolyline6(s: string, max = Infinity): [number, number][] {
  const out: [number, number][] = [];
  let i = 0, lat = 0, lng = 0;
  const next = (): number | null => {
    let result = 0, shift = 0, b: number;
    do {
      if (i >= s.length) return null;
      b = s.charCodeAt(i++) - 63;
      if (b < 0 || b > 63 || shift > 30) return null;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < s.length && out.length < max) {
    const dLat = next(), dLng = next();
    if (dLat === null || dLng === null) break;
    lat += dLat; lng += dLng;
    out.push([lat / 1e6, lng / 1e6]);
  }
  return out;
}

/** Issue #266: at most this many route points are drawn from one saved answer (RULES.md DIST-09 readings). */
const MAX_ROUTE_POINTS = 20_000;

/** DIST-09 (issue #266): the matched route of a saved answer, [lat, lng] lines, for the day map; [] when the text does not read. */
export function matchRoutes(text: string, coordinates: number): [number, number][][] {
  const a = parseMatch(text, coordinates);
  if (a === null) return [];
  let left = MAX_ROUTE_POINTS;
  const out: [number, number][][] = [];
  for (const m of a.matchings) {
    if (left <= 0) break;
    const r = decodePolyline6(m.geometry, left);
    // A point off the globe would break the map's fit every time the day opens: such a route is not drawn.
    if (r.length < 2 || r.some(([lat, lng]) => !(Math.abs(lat) <= 90 && Math.abs(lng) <= 180))) continue;
    out.push(r);
    left -= r.length;
  }
  return out;
}

export type RoadResult =
  | { ok: true; meters: number; confidence: number; sent: number; ignored: number; empty: number; routes: [number, number][][] }
  | { ok: false; reason: string; routes: [number, number][][] };
export const MSG_NOT_FOLLOWED = 'The routing service could not follow this trip on roads. Nothing was changed.';

/**
 * DIST-09 (design 0004, 5.4): the routed distance of a plan from the service's answer. A piece counts only when both its
 * anchors are matched in the same matching; then its meters are the legs between them. Any failure gives no distance.
 */
export function readMatch(plan: RoadPlan, text: string): RoadResult {
  const a = parseMatch(text, plan.coordinates);
  if (a === null) return { ok: false, reason: 'The routing service gave an answer Tripsheet cannot use. Nothing was changed.', routes: [] };
  const routes = a.matchings.map((m) => decodePolyline6(m.geometry)).filter((r) => r.length >= 2);
  let routed = 0, confidence = 1, ignored = 0, empty = 0;
  for (const p of plan.pieces) {
    const ta = a.tracepoints[p.first], tb = a.tracepoints[p.last];
    if (!ta || !tb || ta.matchings_index !== tb.matchings_index || tb.waypoint_index < ta.waypoint_index) return { ok: false, reason: MSG_NOT_FOLLOWED, routes };
    const m = a.matchings[ta.matchings_index]!;
    if (tb.waypoint_index > m.legs.length) return { ok: false, reason: MSG_NOT_FOLLOWED, routes };
    for (let w = ta.waypoint_index; w < tb.waypoint_index; w++) routed += m.legs[w]!.distance;
    confidence = Math.min(confidence, m.confidence);
    for (let k = p.first + 1; k < p.last; k++) if (a.tracepoints[k] === null) ignored++;
    if (p.points === 0) empty++;
  }
  const meters = Math.max(plan.kept + routed, plan.line) + plan.carry;
  if (!(meters <= MAX_ROAD_METERS)) return { ok: false, reason: MSG_NOT_FOLLOWED, routes };
  return { ok: true, meters, confidence, sent: plan.coordinates, ignored, empty, routes };
}

/** DIST-09: the vault answer for a result: the road distance accepted, or with `keep` the current one kept (design 0072). */
export function roadAnswer(plan: RoadPlan, r: Extract<RoadResult, { ok: true }>, cacheKey: string, fetchedAt: number, keep = false): RoadAnswer {
  return {
    start: plan.start, end: plan.end, from: plan.from, to: plan.to, gaps: plan.gaps, meters: r.meters,
    replaced: plan.current, cacheKey, fetchedAt, confidence: r.confidence, sent: r.sent, ignored: r.ignored, ...(keep ? { keep: true as const } : {}), ...(plan.counted !== undefined ? { counted: plan.counted } : {}), carry: plan.carry,
  };
}

// ---- Applying the answers (design 0004, 5.5 and 5.6) ----
const ev = (note: string): Evidence => ({ rule: 'DIST-09', note });
const near = (a: number, b: number): boolean => Math.abs(a - b) <= MATCH_MS;
const notUsed = (a: RoadAnswer): string => `${a.keep ? 'the distance you kept earlier' : 'an earlier accepted road distance'} is not used: the dashcam covers this trip`;

/**
 * DIST-09: whether an answer fits a trip with these stops and gaps (each boundary within 2 min, each stop within 200 m). One that starts or ends at
 * an offer inside the drive was accepted on a part EVT-08 cut there, so as with CLS-13 it never fits the whole drive (issue #487).
 */
function fits(a: RoadAnswer, t: Trip, from: Stop, to: Stop, gaps: readonly TimeRange[]): boolean {
  const ends = endsOf(t, from, to);
  return answerMatches(a, t)
    && haversineMeters(a.from, ends.from) <= MATCH_M && haversineMeters(a.to, ends.to) <= MATCH_M
    && a.gaps.length === gaps.length && a.gaps.every((g, k) => near(g.start, gaps[k]!.start) && near(g.end, gaps[k]!.end));
}

/**
 * SEG-05, DIST-09 (issue #507): whether a drive measured without the dashcam takes an accepted road distance, which runs to the position of the stop
 * after it. Read while the timeline is built, before EVT-08 splits a drive at an offer: an answer that starts at one is about the part after it.
 */
export function roadReaches(answers: readonly RoadAnswer[], offerTimes: readonly number[], t: Trip, from: Stop, to: Stop): boolean {
  const whole = answers.filter((a) => fits(a, { ...t, offerTimes: [...offerTimes] }, from, to, [])).at(-1);
  if (whole) return !whole.keep;
  return answers.some((a) => !a.keep && a.gaps.length === 0 && a.start > t.start && near(a.end, t.end)
    && haversineMeters(a.to, endsOf(t, from, to).to) <= MATCH_M && offerTimes.some((o) => near(o, a.start)));
}

/** SEG-05: the meters a trip's carry leaves out against the one without a road distance or the road map on the drive before; undefined when none. */
const countedOf = (t: Trip): number | undefined => t.roadCounted ?? (t.plainCarry === undefined ? undefined : t.plainCarry - t.carryInMeters);

export interface RoadApplied {
  items: Item[];
  /** Stale answers that overlap no drive trip: the day shows their item. */
  reviews: Review[];
  /** Answers whose every overlapping drive trip the dashcam now covers: the vault deletes them (D-19, D-47 (4)). */
  obsolete: RoadAnswer[];
}

/**
 * DIST-09 (design 0004, 5.5, 5.6): the accepted answers applied to the drive trips they still fit; the latest answer wins
 * a trip. A fitting trip takes the accepted meters with confidence 1, and its distance review items are resolved. A
 * `keep` answer leaves the distance as computed, while it is still the one the user saw (design 0072). A
 * stale answer raises one review on each overlapping drive trip the dashcam does not cover.
 */
export function applyRoadAnswers(items: readonly Item[], answers: readonly RoadAnswer[], pts: RoadPoints, periods: readonly { fixes: readonly TimedPoint[] }[]): RoadApplied {
  const out = [...items];
  const reviews: Review[] = [];
  const obsolete: RoadAnswer[] = [];
  if (answers.length === 0) return { items: out, reviews, obsolete };
  const drives = items.flatMap((it, i) => (it.kind === 'trip' && it.mode === 'drive' && it.distance !== null ? [i] : []));
  const gapsOf = new Map<number, { gaps: TimeRange[]; track: number }>();
  const shape = (i: number): { gaps: TimeRange[]; track: number } => {
    let g = gapsOf.get(i);
    if (g === undefined) {
      const t = items[i] as Trip;
      const r = routePieces(t, items[i - 1] as Stop, items[i + 1] as Stop, pts, periods);
      g = { gaps: t.distance?.source === 'track_gaps' ? r.pieces.map((p) => ({ start: p.a.time, end: p.b.time })) : [], track: r.track };
      gapsOf.set(i, g);
    }
    return g;
  };
  const taken = new Set<number>();
  // DIST-12: a distance kept with that rule was the map's, any other one was without the map; the two are never compared across.
  const fromMap = (a: RoadAnswer): boolean => a.replaced.rules.includes('DIST-12');
  const note = (i: number, e: Evidence): void => { const t = out[i] as Trip; if (!t.evidence.some((x) => x.rule === e.rule && x.note === e.note)) out[i] = { ...t, evidence: [...t.evidence, e] }; };
  const markStale = (i: number, a: RoadAnswer, r: Review): void => {
    const t = out[i] as Trip;
    out[i] = { ...t, reviews: [...t.reviews, r], confidence: Math.min(t.confidence, 0.5),
      evidence: [...t.evidence, ev(a.keep ? `a distance you kept earlier, ${distanceText(a.replaced.meters)}, no longer fits this trip` : `a road distance you accepted earlier, ${distanceText(a.meters)}, no longer fits this trip`)] };
  };
  for (const a of [...answers].reverse()) { // save order, latest last: the latest answer chooses first
    const overlapping = drives.filter((i) => items[i]!.start < a.end && items[i]!.end > a.start);
    const byCamera = (i: number): boolean => covered(items[i] as Trip);
    const fitting = drives.filter((i) => !taken.has(i) && !byCamera(i) && items[i - 1]?.kind === 'stop' && items[i + 1]?.kind === 'stop'
      && fits(a, items[i] as Trip, items[i - 1] as Stop, items[i + 1] as Stop, shape(i).gaps))
      .sort((x, y) => Math.abs(items[x]!.start - a.start) - Math.abs(items[y]!.start - a.start));
    const old = a.keep ? `the distance you kept (${distanceText(a.replaced.meters)})` : `the road distance you accepted (${distanceText(a.meters)})`;
    const stale = (question: string): Review => ({ rule: 'DIST-09', question, key: { start: a.start, end: a.end }, road: { start: a.start, end: a.end, meters: a.meters } });
    const changed = (i: number): Review => { const d = (out[i] as Trip).distance;
      if (a.keep && fromMap(a) && d !== null && d.map === undefined) return stale(`You kept ${distanceText(a.replaced.meters)}, which came from the road map, and the road map does not measure this drive now. The app uses ${distanceText(d.value)} now.`);
      if (a.keep && d !== null && distanceText(d.value) === distanceText(a.replaced.meters)) return stale(`The times or stops of this drive changed after you kept its distance (${distanceText(d.value)}), so the app asks again.`);
      return stale(`This drive changed, so ${old} no longer fits. ${d === null ? 'The app has no distance for it now' : `The app uses ${distanceText(d.value)} now`}.`); };
    const hit = fitting[0];
    if (hit !== undefined) {
      taken.add(hit);
      const t = out[hit] as Trip;
      const pct = a.replaced.meters > 0 ? ` (${((a.meters - a.replaced.meters) / a.replaced.meters * 100).toFixed(1)}%)` : '';
      // Design 0072: only the distance the user saw is kept; a new one is asked about again, and no older answer applies in its place.
      const d = t.distance!, seen = fromMap(a) ? (d.map ? d.value : null) : plainMeters(d);
      if (a.keep && (seen === null || distanceText(seen) !== distanceText(a.replaced.meters))) { markStale(hit, a, changed(hit)); continue; }
      // DIST-12: a distance kept before the map stays in place of the map's.
      const { map, ...own } = d;
      const kept: Distance = map === undefined || fromMap(a) ? d : { ...own, value: map.meters, source: map.source, evidence: d.evidence.filter((e) => e.rule !== 'DIST-12') };
      // SEG-05 (issue #507): the drive before was checked by road, or that answer removed, after this one: its meters count here or there, never in both.
      // The road map alone does not change an accepted distance: it keeps the carry it was accepted with (DIST-12).
      const before = a.counted === undefined && t.roadCounted === undefined ? 0 : (a.counted ?? 0) - (countedOf(t) ?? 0);
      // Issue #487: what the carry would be with neither of those, then and now. It changes when a "Yes" (SEG-18) or another answer moves the absorbed meters to another drive, or back.
      const moved = a.carry === undefined ? 0 : t.carryInMeters + (countedOf(t) ?? 0) - a.carry - (a.counted ?? 0);
      // It only tells that they moved: the change is that of the real carry, which leaves out what the drive before holds by the road map.
      const change = Math.abs(moved) < 1 ? before : t.carryInMeters - a.carry!;
      const shift = a.keep || Math.abs(change) < 1 ? 0 : change;
      const ends = endsOf(t, items[hit - 1] as Stop, items[hit + 1] as Stop);
      const value = shift === 0 ? a.meters : Math.min(MAX_ROAD_METERS, Math.max(a.meters + shift, haversineMeters(ends.from, ends.to)));
      const matched = ev(`OSRM map matching, ${a.sent} points sent, ${a.ignored} ignored, lowest matcher confidence ${a.confidence.toFixed(2)}`);
      const evidence = a.keep ? [
        ...kept.evidence,
        ev(`kept by you after a road check: ${distanceText(a.replaced.meters)} by ${a.replaced.rules.join(', ') || 'no rule'}; the road distance was ${distanceText(a.meters)}${pct}`), matched,
      ] : [
        ev(`routed through recorded points, accepted by you: ${distanceText(a.meters)}; it was ${distanceText(a.replaced.meters)} by ${a.replaced.rules.join(', ') || 'no rule'}${pct}`),
        matched,
        ...(value !== a.meters ? [{ rule: 'SEG-05', note: `${distanceText(value)} now: the meters of a short absorbed drive that this drive counts have changed` }] : []),
      ];
      const gone = t.reviews.filter((r) => (ROAD_RESOLVES as readonly string[]).includes(r.rule));
      const track = shape(hit).track;
      out[hit] = {
        ...t, distance: a.keep ? { ...kept, confidence: 1, evidence, kept: true } : { value, source: 'road', confidence: 1, evidence, ...(track > 0 ? { track } : {}) },
        reviews: t.reviews.filter((r) => !gone.includes(r)),
        evidence: [...t.evidence, ...gone.map((r) => ev(`resolved by ${a.keep ? 'the distance you kept' : 'your accepted road distance'} (${r.rule})`))],
      };
      continue;
    }
    for (const i of overlapping.filter(byCamera)) note(i, ev(notUsed(a)));
    const open = overlapping.filter((i) => !byCamera(i));
    if (open.length === 0 && overlapping.length > 0) {
      // A drive that waits for another answer is not asked about its speed yet (DIST-08), so the answer may still be needed.
      if (!overlapping.some((i) => (items[i] as Trip).awaiting !== null)) obsolete.push(a);
      continue;
    }
    if (open.length === 0) { reviews.push(stale(`No drive of your car is at this time now, so ${old} is not used.`)); continue; }
    for (const i of open) {
      if (taken.has(i)) continue; // a later answer fits this trip; the older one is replaced on the next accept
      markStale(i, a, changed(i));
    }
  }
  return { items: out, reviews, obsolete };
}

/**
 * DIST-04, REV-08 (D-110, D-114; designs 0073, 0079): the distances the user kept without a road check. Each answer is about the one drive whose times
 * are the closest within REV-08's match; of several about one drive the closest applies, the latest on a tie. An answer with `closes` was about the road
 * map's distance, one without it about the distance without the map; the two are never compared across. With DIST-12
 * in `closes` it was about the distance without the map too, kept although the map finds a detour (issue #565). It closes the drive's distance questions while
 * the distance reads as it did and it covers every open one; else they stay, and one of them names the old distance. The distance and its low confidence
 * stay as computed.
 */
export function applyKeptDistances(items: readonly Item[], kept: readonly KeptAnswer[]): Item[] {
  const answers = kept.filter((k) => k.rule === 'DIST-04' && k.meters !== undefined);
  if (answers.length === 0) return [...items];
  const drives = items.filter((it) => it.kind === 'trip' && it.mode === 'drive');
  const off = (k: KeptAnswer, it: Item): number => Math.abs(k.start - it.start) + Math.abs(k.end - it.end);
  const about = new Map<Item, KeptAnswer>();
  for (const k of answers) {
    let best: Item | undefined;
    for (const it of drives) if (keptKeyMatches(k, { start: it.start, end: it.end }) && (best === undefined || off(k, it) < off(k, best))) best = it;
    const other = best === undefined ? undefined : about.get(best);
    if (best !== undefined && (other === undefined || off(k, best) <= off(other, best))) about.set(best, k);
  }
  return items.map((it): Item => {
    const old = about.get(it);
    if (old === undefined || it.kind !== 'trip' || it.distance === null) return it;
    const { closes } = old, mapped = it.distance.source === 'map', ofMap = closes !== undefined && !closes.includes('DIST-12');
    const asked = it.reviews.filter((r) => (closes === undefined ? r.rule === 'DIST-04' || r.rule === 'DIST-12' : asksDistance(r)));
    if (asked.length === 0) return it;
    const was = distanceText(old.meters!);
    const unseen = asked.find((r) => (closes === undefined ? r.low !== true : !closable(r, closes)));
    const why = mapped && !ofMap ? 'the road map measures this drive now'
      : !mapped && ofMap ? 'that distance came from the road map, which does not measure this drive now'
      : distanceText(it.distance.value) !== was ? 'this drive changed since'
      : unseen === undefined ? null : closes === undefined && unseen.rule !== 'DIST-12' ? 'this drive changed since' : 'this question was not open then';
    if (why !== null) {
      const at = unseen ?? asked[0]!;
      return { ...it, reviews: it.reviews.map((r) => (r === at ? { ...r, question: `${r.question} You kept ${was} before, but ${why}.` } : r)) };
    }
    // `closed` holds the answer's own rule and the drive's times, once, so the day view finds the answer on this row.
    return { ...it, reviews: it.reviews.filter((r) => !asked.includes(r)), closed: [...(it.closed ?? []), { rule: 'DIST-04', key: { start: it.start, end: it.end } }],
      distance: { ...it.distance, evidence: [...it.distance.evidence, closes === undefined
        ? { rule: 'DIST-04', note: `kept by you without a road check: ${was}, a low estimate, because the route has too few recorded points` }
        : !ofMap ? { rule: 'DIST-12', note: `kept by you without a road check: ${was}, the distance without the road map, because nothing recorded shows the map's detour` }
        : { rule: 'DIST-12', note: `kept by you without a road check: ${was}, an estimate, the fastest way near the recorded points; you were asked about it by ${asked.map((r) => r.rule).join(', ')}` }] } };
  });
}

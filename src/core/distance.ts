// Trip distances (design 0014; rules DIST-01 to DIST-08, DIST-12 and DIST-10's trip evidence). Pure: no DOM, network,
// storage, clock or randomness. Meters; times are epoch ms UTC. DIST-09 (road route on request) is in core/road.ts.
import type { ClockPeriod } from './dashcam';
import { saidOwnCar } from './drove';
import { carAt, distanceText, haversineMeters, type LatLng } from './geo';
import { plainMeters, type Distance, type Evidence, type MissingWay, type Review, type Silence, type Stop, type WStop, type WTrip } from './items';
import type { DrawnWay, RoadRoute } from './roadMap';
import type { TimelineFacts, TimeRange } from './timeline';
import { activityMeters, DIST03_MIN_LINE_M, googleMeters, pathMeters, carPoints, movesIn, pointsIn, trackMeters, type TimedPoint } from './track';

// ---- Numbers (starting values, to check on golden data; design 0014, section 4) ----
const SECOND_MS = 1000;
const MINUTE_MS = 60_000;
/** DIST-07 a, d: a gap between two fixes, and at the trip's ends: the time the camera needed to get a fix is a gap like any other (D-43). */
const FIX_GAP_MS = 60 * SECOND_MS;
const END_GAP_MS = 60 * SECOND_MS;
/** DIST-07 d: gaps adding up to more than this go to review. */
const GAPS_REVIEW_MS = 5 * MINUTE_MS;
/** SEG-13 d: a stretch drive over this (2 mi) asks whether the dashcam was off. */
const TWO_MILES_M = 3218.688;
/** SEG-13 a: the car moved when the fixes around a silence are farther apart than this. */
const MOVED_M = 150;
/** DIST-08: under 2 mph. */
const SLOW_MPS = 0.89408;
/** DIST-08 (issue #563): over 80 mph and over 0.2 mi; a starting value, on the real data any limit from 75 to 100 mph gives the same drives. */
const FAST_MPS = 35.7632;
const FAST_MIN_M = 321.869;
/** DIST-04 (D-79, issue #272): route points counting both stops; measured against the dashcam in design 0057. */
const SUPPORT_ROUTE_POINTS = 6;
const SUPPORT_RATIO = 1.8;
/** DIST-03 (D-104, issue #330): with no recorded points, raising Google's distance to the straight line by more than this goes to review. */
const RAISE_REVIEW_M = 300;
/** DIST-12 (issue #565): a way on the map this many times the distance without it, and this much longer (0.25 mi), is a detour; Kirill's limit. */
const DETOUR_RATIO = 3;
const DETOUR_MIN_M = 402.336;
/** An activity lies whole inside a trip when it reaches out by at most this long (EVT-03's edge). */
const EDGE_MS = 60 * SECOND_MS;
const TRACK_CONFIDENCE = 0.95;
const GAPS_CONFIDENCE = 0.9;
const POINTS_CONFIDENCE = 0.8;
const ACTIVITY_CONFIDENCE = 0.8;
const SUBSTITUTED_CONFIDENCE = 0.7;
const REVIEW_CONFIDENCE = 0.5;
/** DIST-08 (D-40): a trip measured from points at most this far apart on average is densely tracked. */
const DENSE_STEP_MS = 10 * SECOND_MS;
/** DIST-11 (D-54): a parent drive is covered by raw positions with at least this many, and no step over MAX_POSITION_GAP_MS. Starting values, to check on golden data. */
const MIN_POSITIONS = 3;
const MAX_POSITION_GAP_MS = 5 * MINUTE_MS;

/** DIST-12: the road map, handed in as a function so the core holds no map: the fastest way past the points, `outside` when a place or a point lies outside the map's area, null when there is no way. */
export interface MapInput { release: string; route: (from: LatLng, to: LatLng, points: readonly LatLng[]) => RoadRoute | 'outside' | null }
export interface DistCtx {
  facts: TimelineFacts; periods: readonly ClockPeriod[];
  dashcamTime: readonly TimeRange[]; silences: readonly Silence[];
  /** DIST-12; absent: no map, and every distance is as without it. `route` null: only the carried meters read it (EVT-08's parts). */
  map?: { release: string; route: MapInput['route'] | null };
}
/** A way on the road map and what the day map draws of it (DIST-07 h). */
type MeasuredWay = Pick<RoadRoute, 'meters' | 'via' | 'ignored'> & { drawn: DrawnWay };
/** DIST-12: the way between two places on the road map, never shorter than the straight line. */
export function mapWay(route: MapInput['route'], from: LatLng, to: LatLng, points: readonly LatLng[]): MeasuredWay | 'outside' | null {
  const r = route(from, to, points);
  const at = (p: LatLng): LatLng => ({ lat: p.lat, lng: p.lng }); // a recorded point also carries its time and file, which are not the way's
  return r === null || r === 'outside' ? r : { meters: Math.max(r.meters, haversineMeters(from, to)), via: r.via, ignored: r.ignored, drawn: { from: at(from), to: at(to), line: r.line } };
}

/** DIST-12 (D-128): is the map's way a detour next to the distance without the map? */
const isDetour = (way: number, plain: number): boolean => way >= DETOUR_RATIO * plain && way - plain >= DETOUR_MIN_M;

/**
 * SEG-18, DIST-12: the missing way of the car by the road map: the shorter by road of the two ways it could be, so never more than the way between its places.
 * `detour` (D-137): counted without a question, and nothing recorded shows a detour of the map, so the straight line counts.
 */
export function missingWay(route: MapInput['route'], way: MissingWay): ReturnType<typeof mapWay> | 'detour' {
  const a = mapWay(route, way.from, way.to, []), b = way.or && mapWay(route, way.or.from, way.or.to, []);
  const line = haversineMeters(way.from, way.to);
  const r = typeof a === 'object' && a !== null && typeof b === 'object' && b !== null && b.meters < a.meters ? { ...b, meters: Math.max(b.meters, line) } : a;
  return way.dash && typeof r === 'object' && r !== null && isDetour(r.meters, line) ? 'detour' : r;
}

const ev = (rule: string, note: string): Evidence => ({ rule, note });
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
const min1 = (ms: number): string => `${(ms / MINUTE_MS).toFixed(1)} min`;

/** DIST-10: outliers dropped inside [start, end], ends included: Timeline points, raw positions and fixes of usable clock periods. */
export function droppedIn(ctx: DistCtx, start: number, end: number): number {
  let n = pointsIn(ctx.facts.droppedPoints, start, end).length + pointsIn(ctx.facts.droppedPositions, start, end).length;
  for (const p of ctx.periods) if (p.status !== 'review') n += pointsIn(p.droppedFixes, start, end).length;
  return n;
}

/** DIST-07 a, d: the time not covered by fixes (each step over 60 s; the ends when over 60 s, D-43). */
function gapMs(fixes: readonly TimedPoint[], start: number, end: number): number {
  if (fixes.length === 0) return end - start;
  let gap = 0;
  const head = fixes[0]!.time - start, tail = end - fixes[fixes.length - 1]!.time;
  if (head > END_GAP_MS) gap += head;
  if (tail > END_GAP_MS) gap += tail;
  for (let i = 1; i < fixes.length; i++) { const step = fixes[i]!.time - fixes[i - 1]!.time; if (step > FIX_GAP_MS) gap += step; }
  return gap;
}

/** DIST-08 (D-40): covered by DIST-07 a (no gap over 60 s, ends within 60 s) and at most DENSE_STEP_MS apart on average. */
function denselyTracked(points: readonly TimedPoint[], start: number, end: number): boolean {
  return points.length >= 2 && gapMs(points, start, end) === 0 && end - start <= DENSE_STEP_MS * (points.length - 1);
}

/**
 * DIST-05: the share of the parent's trusted total that the piece [t.start, t.end] gets. The `standing` ranges (time
 * the parent gave to stops under a DIST-01 total: SEG-15, SEG-07, EVT-03; issues #124, #126) carry no distance: they
 * drop out of the whole.
 */
function pathFraction(t: WTrip, w: NonNullable<WTrip['whole']>, points: readonly TimedPoint[], standing: readonly { start: number; end: number }[] = []): number {
  const inside = pointsIn(points, w.start, w.end);
  // DIST-05 (D-77, Q4 a): the split stops VEN-03 moved are vertices of the path, in time order; at one time a via goes after the waypoint.
  const way: { p: LatLng; time: number; via?: true }[] = inside.map((p) => ({ p: p as LatLng, time: p.time }));
  const via = (w.via ?? []).filter((v) => v.time > w.start && v.time < w.end);
  const mid = [...way]; // stable insertion: a via goes after every waypoint at or before its time
  for (const v of via) mid.splice(mid.findIndex((x) => x.time > v.time) < 0 ? mid.length : mid.findIndex((x) => x.time > v.time), 0, { p: v.p, time: v.time, via: true });
  const verts: { p: LatLng; time: number; via?: true }[] = [{ p: w.from, time: w.start }, ...mid, { p: w.to, time: w.end }];
  const cum = [0];
  for (let i = 1; i < verts.length; i++) cum.push(cum[i - 1]! + haversineMeters(verts[i - 1]!.p, verts[i]!.p));
  const total = cum[cum.length - 1]!;
  const span = w.end - w.start - standing.reduce((sum, r) => sum + (r.end - r.start), 0);
  // DIST-05: too sparse a path (fewer than 2 waypoints, or under 1 m) divides by time.
  if ((inside.length < 2 && via.length === 0) || total < 1) {
    return span > 0 ? (t.end - t.start) / span : 1;
  }
  // The car does not move while it stands: inside a leg between two vertices, the position goes by the leg's time
  // outside every standing range of the parent (SEG-15 can end one inside a gap, issue #135); a leg that is all
  // standing goes by time, so its jitter is the standing's path.
  const still = w.standing ?? [];
  const moving = (s: number, e: number): number => e - s - still.reduce((sum, r) => sum + Math.max(0, Math.min(e, r.end) - Math.max(s, r.start)), 0);
  const at = (time: number): number => {
    if (time <= w.start) return 0;
    // DIST-05 (issue #325): the parent's end is the end stop, even when a waypoint shares that time.
    if (time >= w.end) return total;
    // DIST-05: at a moved stop's own time the position is the stop's vertex, not a waypoint sharing that time.
    const vi = verts.findIndex((v) => v.via && v.time === time);
    if (vi >= 0) return cum[vi]!;
    for (let i = 1; i < verts.length; i++) {
      const a = verts[i - 1]!, b = verts[i]!;
      if (time > b.time) continue;
      if (b.time === a.time) return cum[i]!;
      const leg = moving(a.time, b.time);
      // Standing ranges never overlap (SEG-15 edges, SEG-07 dwells, EVT-03 clips); the clamp keeps a share in range regardless.
      const f = leg > 0 ? Math.min(1, Math.max(0, moving(a.time, time) / leg)) : (time - a.time) / (b.time - a.time);
      return cum[i - 1]! + (cum[i]! - cum[i - 1]!) * f;
    }
    return total;
  };
  const moved = total - standing.reduce((sum, r) => sum + at(r.end) - at(r.start), 0);
  if (moved > 0) return (at(t.end) - at(t.start)) / moved;
  // DIST-05 (issue #325): the standing holds the whole path: the pieces share by time, and one without time gets nothing.
  return span > 0 ? (t.end - t.start) / span : 0;
}

/** DIST-09 (design 0072): the text of every item that doubts a drive's distance; `meters` is null while the drive is not measured yet. */
export const unsure = (reason: string, meters: number | null, mapped = false): string =>
  `The app is not sure how long this drive was: ${reason}. ${meters === null ? '' : mapped ? `The app uses the fastest way on the road map: ${distanceText(meters)}. ` : `It uses ${distanceText(meters)}. `}Until this is settled the drive stays out of the IRS log.`;
/** SEG-13 d, DIST-06: why the length of the car's own move across a silence is doubted. */
export const SILENCE_REASON = 'the dashcam recorded nothing while the car moved, so the route is unknown';
/** DIST-06: why the length of a route-unknown drive is doubted. */
const unknownReason = (source: Distance['source'], way: boolean, mapped: boolean): string => (source === 'line' ? `its route is unknown${mapped ? '' : `, so the distance is a straight line ${way ? 'from where the car was left to where it was next' : 'between the stops'}`}`
  : source === 'activity' ? `the app does not know exactly when or where it began or ended${mapped ? '' : ", so the distance is a share of Google's distance for a longer movement"}`
  : `part of its route is unknown${mapped ? '' : ', and that part is measured through Timeline points or along straight lines'}`);

/** DIST-06 (D-123): the end of the question about a move nobody recorded. */
const TOWED_HINT = ' If you did not drive your car then, for example because it was towed, answer that instead.';

/**
 * DIST-07 c (D-123): the car's recorded moves inside the stop before a dashcam drive, when it left from more than MOVED_M
 * away from where it stopped (SEG-13 a): the drive is measured through them, not along the straight line, so the track stays whole.
 */
function leadOf(t: WTrip, from: Stop, periods: DistCtx['periods']): WTrip['lead'] {
  const part = t.parts.find((p) => p.source === 'dashcam');
  if (part?.source !== 'dashcam' || from.halt === null || from.leave || from.car || t.way || t.cut?.start) return undefined;
  const fixes = periods[part.period]!.fixes, left = pointsIn(fixes, from.start, t.start).at(-1);
  if (left === undefined || haversineMeters(from.position.value, left) <= MOVED_M) return undefined;
  // SEG-14 b: a move that ends at the stop's position brought the car there (the camera started late); the way into the stop holds it.
  const all = movesIn(fixes, from.start, t.start), at = from.position.value;
  const moves = all.slice(all.findIndex((m) => fixes[m.last]!.lat === at.lat && fixes[m.last]!.lng === at.lng) + 1);
  return moves.length > 0 ? moves.map((m) => ({ period: part.period, ...m })) : undefined;
}

/** DIST-07 c: from `A` through the moves of `lead`: their track with the straight lines between them, and where the last one ends. */
export function leadPath(A: LatLng, lead: WTrip['lead'], periods: readonly { fixes: readonly TimedPoint[] }[]): { meters: number; end: LatLng } {
  let meters = 0, end = A;
  for (const m of lead ?? []) {
    const fixes = periods[m.period]!.fixes, a = fixes[m.first]!, b = fixes[m.last]!;
    meters += haversineMeters(end, a) + trackMeters(fixes, a.time, b.time);
    end = b;
  }
  return { meters, end };
}

/** A stop at an end of a drive, with what the build knows of its place (DIST-12, issue #565). */
type End = Stop & Pick<WStop, 'atStore' | 'offRoad'>;
/** The stop a drive leads into; while the timeline is built it knows where an absorbed drive began (SEG-05). */
type Into = End & Pick<WStop, 'arrive'>;

/**
 * DIST-08 (issue #563): a drive averaging over 80 mph asks, whatever measured it: its distance or its times are wrong. As the slow
 * test, with the road map or without it, and never beside DIST-06's question. A drive that waits for another answer does not count yet and asks that first.
 */
function askTooFast(t: WTrip, d: Distance, reviews: Review[]): void {
  const seconds = Math.max(t.end - t.start, SECOND_MS) / SECOND_MS;
  const fast = (meters: number): boolean => meters > FAST_MIN_M && meters / seconds > FAST_MPS;
  const now = fast(d.value), plain = fast(plainMeters(d));
  if (!(now || plain) || t.awaiting !== null || routeUnknownOf(t)) return;
  reviews.push({ rule: 'DIST-08', question: unsure(`${now ? '' : 'without the road map '}it averages over 80 mph, so its distance or its times are probably wrong`, d.value, d.source === 'map'),
    key: { start: t.start, end: t.end }, ...(plain ? {} : { mapOnly: true as const }) });
  d.evidence.push(ev('DIST-08', `${distanceText(now ? d.value : plainMeters(d))} in ${min1(t.end - t.start)}, over 80 mph${now ? '' : ', without the road map'}`));
  d.confidence = Math.min(d.confidence, REVIEW_CONFIDENCE);
}

/**
 * DIST-10, then DIST-01 to DIST-08 and DIST-12 written into the trip (a drive only); a review caps its confidence at 0.5.
 * `offerPart`: a part of a drive split at an offer (EVT-08), which never adds the question about a drive too fast (D-45).
 */
export function measureInto(t: WTrip, from: Stop, to: Into, ctx: DistCtx, offerPart = false): void {
  const n = droppedIn(ctx, t.start, t.end);
  if (n > 0) t.evidence.push(ev('DIST-10', `${n} outlier point${n === 1 ? '' : 's'} dropped inside this trip`));
  if (t.mode !== 'drive') return;
  const lead = leadOf(t, from, ctx.periods);
  if (lead) t.lead = lead; else delete t.lead;
  const { distance, reviews, noWay } = measureTrip(t, from, to, ctx);
  t.distance = distance;
  if (!offerPart) askTooFast(t, distance, reviews);
  if (noWay !== undefined) t.evidence.push(ev('DIST-12', noWay));
  const mapped = distance.source === 'map';
  // SEG-13 d: the item of a move across a silence was made before the drive was measured, so it gets the distance here.
  for (const r of t.reviews) {
    if (r.rule !== 'DIST-06') continue;
    if (saidOwnCar(t) || r.key.start !== t.start || r.key.end !== t.end) delete r.moved; // the user was driving: their answer, or an order event that split the move
    r.question = `${unsure(SILENCE_REASON, distance.value, mapped)}${r.moved ? TOWED_HINT : ''}`;
  }
  // Design 0071: after "Yes, in my car" the distance is asked on its own, once: not while another item of the same question or of the distance is open.
  if (t.guessed?.length || t.estimated) {
    // A question only the map raises (DIST-08) never takes the place of this one: DIST-06 is the one question about such a distance.
    // Nor does DIST-04, which asks nothing on a drive the map measures (D-131).
    const asked = (r: Review): boolean => r.mapOnly !== true && !(mapped && r.rule === 'DIST-04') && (r.rule === 'SEG-03' || r.rule === 'SEG-06' || r.rule === 'SEG-13' || r.rule.startsWith('DIST-'));
    if (t.awaiting !== 'SEG-12' && ![...t.reviews, ...reviews].some(asked)) reviews.splice(0, reviews.length, { rule: 'DIST-06', question: unsure(unknownReason(distance.map?.source ?? distance.source, t.way !== undefined, mapped), distance.value, mapped), key: { start: t.start, end: t.end } });
  }
  if (reviews.length > 0) { t.confidence = Math.min(t.confidence, REVIEW_CONFIDENCE); t.reviews.push(...reviews); }
}

/**
 * SEG-05 (issue #314): the meters of a measured drive `t` that lie past `arrive`, where the absorbed drive in the stop
 * `to` began: a drive measured to the stop's position already counts them. Negative when that position lies back along
 * the way in, so the drive was measured short of where it ended. Google's own distance (DIST-01) does not depend on the
 * position: only a floor at one of the two straight lines makes a difference (issue #415); an accepted road distance in its place (`byRoad`, issue #507) runs
 * from its last point to the stop's position, so it holds what that way is longer than the one to `arrive`. With `map`
 * (DIST-12) a drive the road map measures, or one with an accepted road distance, holds what the way on the map is longer than the map's way
 * to `arrive`; with no way to `arrive`, or without `map`, both distances are those without the map.
 */
export function countedBefore(t: WTrip, from: Stop, to: Stop, arrive: LatLng, ctx: DistCtx, byRoad = false, map = false): number {
  if (t.distance === null) return 0;
  const there = { ...to, car: arrive };
  if (map && t.distance.source === 'map') {
    const { distance } = measureTrip(t, from, there, ctx);
    if (distance.source === 'map') return t.distance.value - distance.value;
  }
  const source = t.distance.map?.source ?? t.distance.source;
  if (byRoad && source === 'activity') {
    const last = pointsIn(ctx.facts.points, t.start, t.end - 1).at(-1) ?? from.leave ?? carAt(from);
    return haversineMeters(last, carAt(to)) - haversineMeters(last, arrive);
  }
  const { map: _map, ...noMap } = ctx;
  const past = plainMeters(t.distance) - plainMeters(measureTrip(t, from, there, noMap).distance);
  if (source !== 'activity' || t.distance.evidence.some((e) => e.rule === 'DIST-02')) return past;
  // DIST-03 may take the path through the recorded points for the way to `arrive`, which needs DIST-04's question: only the straight line is sure.
  return Math.max(past, Math.min(0, plainMeters(t.distance) - (t.plainCarry ?? t.carryInMeters) - haversineMeters(startOf(t, from, ctx), arrive)));
}

/**
 * DIST-05 (issue #318): what a piece of a split drive that SEG-05 absorbed carries: its share of the parent's trusted
 * total, as the pieces that stayed take theirs. Null when no total is shared there (no trusted total, or DIST-06,
 * DIST-07 or DIST-11 measures the piece): it carries its own path. The parent's ends must be final.
 */
export function absorbedShare(t: WTrip, ctx: DistCtx): number | null {
  if (t.whole === undefined || t.activities.length === 0 || t.parts.some((p) => p.source === 'dashcam') || t.whole.routeUnknown || routeUnknownOf(t)
    || overlapsDashcam(t, ctx) || positionsCover(t.whole, ctx)) return null;
  const s = trustedShare(t, t.whole, legsOf(t, ctx), ctx.facts.points);
  return s && s.total * s.f;
}

/** DIST-06 (issue #269): an activity measured over its own time alone: a DIST-02 activity's ends are its first and last waypoints and its meters the path between them, never Google's displaced points. */
function ownLeg(a: TimelineFacts['activities'][number], points: readonly TimedPoint[]): { meters: number | null; dist02: boolean; from: LatLng; to: LatLng } {
  const { meters, dist02 } = activityMeters(a, points);
  if (!dist02) return { meters, dist02, from: a.from, to: a.to };
  const wps = pointsIn(points, a.start, a.end);
  return { meters: pathMeters(wps), dist02, from: wps[0]!, to: wps[wps.length - 1]! };
}

/**
 * SEG-05 (issue #324): Google's distance over the time of an absorbed piece that has no DIST-05 share (`absorbedShare` is
 * null): each activity's distance by the piece's fraction of it, without the time the parent gave to its stops. It is
 * never counted, only compared with what the piece carries. 0 where the dashcam or raw positions (DIST-11) measured the piece.
 */
export function absorbedGoogle(t: WTrip, ctx: DistCtx): number {
  if (t.whole === undefined || t.parts.some((p) => p.source === 'dashcam') || positionsCover(t.whole, ctx)) return 0;
  const still = t.whole.standing ?? [];
  return t.activities.map((i) => ctx.facts.activities[i]!).reduce((sum, a) => {
    const m = ownLeg(a, ctx.facts.points);
    const start = Math.max(a.start, t.start), end = Math.min(a.end, t.end);
    if (m.meters === null || end <= start) return sum;
    const standing = still.map((r) => ({ start: Math.max(r.start, a.start), end: Math.min(r.end, a.end) })).filter((r) => r.end > r.start);
    return sum + m.meters * pathFraction({ ...t, start, end }, { start: a.start, end: a.end, from: m.from, to: m.to, standing }, ctx.facts.points, m.dist02 ? [] : standing);
  }, 0);
}

/** DIST-06: the route is unknown. D-37 Q1 keeps `route` only when the lost part comes first, so a SEG-06 item also marks it, or its time after "Yes" (`guessed`, design 0071). */
export const routeUnknownOf = (t: Pick<WTrip, 'route' | 'activities' | 'reviews' | 'guessed'>): boolean => t.route === 'DIST-06' || (t.activities.length > 0 && ((t.guessed?.length ?? 0) > 0 || t.reviews.some((r) => r.rule === 'SEG-06')));
const overlapsDashcam = (t: WTrip, ctx: DistCtx): boolean => ctx.dashcamTime.some((r) => r.start < t.end && r.end > t.start);

/** Where a drive is measured from: SEG-18's own place, SEG-17's cut, or where the car left the stop (SEG-05). */
const startOf = (t: WTrip, from: Stop, ctx: DistCtx): LatLng =>
  t.way?.from ?? (t.cut?.start ? pointsIn(ctx.facts.track, t.start, t.end)[0] ?? t.from : from.leave ?? carAt(from));

/** EVT-02: the stop stands at a place guessed between recorded points, not at a store's center (VEN-03). */
const guessed = (s: End): boolean => s.position.source === 'interpolated' && s.atStore !== true;

/**
 * DIST-12 (issue #565): marks the guessed stops next to a drive for which the road map finds a detour that the recorded points do not show, so
 * every drive around them is measured without the map. Run once before the drives are measured: the drive before such a stop comes first.
 */
export function markOffRoad(t: WTrip, from: WStop, to: WStop, ctx: DistCtx): void {
  if (!ctx.map?.route || t.mode !== 'drive' || t.way || !(guessed(from) || guessed(to)) || !measureTrip(t, from, to, ctx).detour) return;
  for (const s of [from, to]) if (guessed(s)) s.offRoad = true;
}

/**
 * DIST-01 to DIST-08 and DIST-12 for one finished drive trip between its two stops. `noWay`: why the road map did not measure a drive it could have.
 * `detour`: the map's way is a detour that the recorded points do not show (issue #565).
 */
export function measureTrip(t: WTrip, from: End, to: Into, ctx: DistCtx): { distance: Distance; reviews: Review[]; noWay?: string; detour?: true } {
  // SEG-05 (issue #314): after an absorbed drive that ended away from the stop's position, the drive is measured from
  // where that one ended, so its carried meters are not part of this path too.
  // SEG-17 (6): an own-car drive that a move that waits cuts is measured from or to its own point there: the way to the camera's place is the move's.
  const own = t.cut ? pointsIn(ctx.facts.track, t.start, t.end) : [];
  // SEG-18: the missing way of the car runs between its own places, not the stops of the walk that carried the question.
  const A = startOf(t, from, ctx), B = t.way?.to ?? (t.cut?.end ? own.at(-1) ?? t.to : carAt(to));
  const line = haversineMeters(A, B);
  const key = { start: t.start, end: t.end };
  const reviews: Review[] = []; // `question` holds the reason alone until the distance is final (`unsure`, at the end)
  // DIST-01 to DIST-05 read the `timelinePath` points; DIST-06, DIST-07 (c, d, g), DIST-08 and SEG-03 read the Timeline track (DIST-11).
  const points = ctx.facts.points;
  const inside = carPoints(t, points);
  const padded = pathMeters([A, ...inside, B]);
  const track = ctx.facts.track;
  const insideT = pointsIn(track, t.start, t.end);
  const paddedT = pathMeters([A, ...insideT, B]);
  const durMs = t.end - t.start;
  const wholeIn = (a: { start: number; end: number }, s: number, e: number) => a.start >= s - EDGE_MS && a.end <= e + EDGE_MS;
  const plainCarry = t.plainCarry ?? t.carryInMeters; // SEG-05, DIST-12
  let d: Distance;
  let routeUnknown = false;
  // DIST-08 (D-40): the points that measured the trip; the dashcam fixes when they did, else the Timeline points.
  let measuredBy: readonly TimedPoint[] = insideT;

  const hasDash = t.parts.some((p) => p.source === 'dashcam');
  // DIST-12: every drive with no dashcam part. What follows measures it without the map too: that decides the questions and the confidence.
  const route = !ctx.map?.route || hasDash ? undefined : t.way ? missingWay(ctx.map.route, t.way) : mapWay(ctx.map.route, A, B, inside);
  const way = typeof route === 'object' && route !== null ? route : null, mapped = way !== null;
  const overlapsDash = overlapsDashcam(t, ctx);
  const onlyActivity = t.whole === undefined && t.activities.length === 1 && wholeIn(ctx.facts.activities[t.activities[0]!]!, t.start, t.end)
    && from.position.source === 'timeline_visit' && to.position.source === 'timeline_visit';

  if (hasDash) {
    // DIST-07 c, d: the track of the dashcam parts, everything else joined through Timeline points.
    const lead = leadPath(A, t.lead, ctx.periods);
    let cursor: LatLng = lead.end;
    let pending: LatLng[] = [];
    let joins = 0, trackLen = 0;
    const used: TimedPoint[] = [];
    for (const part of t.parts) {
      const fixes = part.source === 'dashcam' ? pointsIn(ctx.periods[part.period]!.fixes, part.start, part.end) : [];
      if (fixes.length === 0) { pending.push(...pointsIn(track, part.start, part.end)); continue; }
      joins += pathMeters([cursor, ...pending, fixes[0]!]);
      trackLen += trackMeters(fixes, part.start, part.end);
      cursor = fixes[fixes.length - 1]!; pending = []; used.push(...fixes);
    }
    joins += pathMeters([cursor, ...pending, B]);
    const sum = lead.meters + trackLen + joins;
    if (used.length > 0) measuredBy = used;
    const gaps = gapMs(used, t.start, t.end);
    const evidence = [ev('DIST-07', `track ${distanceText(trackLen)}, joins ${distanceText(joins)}, dashcam missing ${min1(gaps)}`)];
    if (t.lead) evidence.push(ev('DIST-07', `the car had moved ${distanceText(haversineMeters(A, lead.end))} from where it first stood; ${distanceText(lead.meters)} of its track inside the stop before is part of this drive`));
    if (sum < line) evidence.push(ev('DIST-07', `raised to the straight line between the stops, ${distanceText(line)}`));
    for (const i of t.activities) {
      const a = ctx.facts.activities[i]!;
      if (wholeIn(a, t.start, t.end)) evidence.push(ev('DIST-07', `for reference only, Google's distance for its activity ${distanceText(googleMeters(a, points, a.from, a.to))}`));
    }
    const reviewed = gaps > GAPS_REVIEW_MS;
    if (reviewed) reviews.push({ rule: 'DIST-07', question: `the dashcam is missing for ${Math.round(gaps / MINUTE_MS)} min of it, and that part is measured through Timeline points or along straight lines`, key });
    d = { value: Math.max(sum, line), source: gaps === 0 ? 'track' : 'track_gaps', confidence: gaps === 0 ? TRACK_CONFIDENCE : reviewed ? REVIEW_CONFIDENCE : GAPS_CONFIDENCE, evidence };
  } else if (routeUnknownOf(t)) {
    // DIST-06: route unknown. A trip with no Google activity is the straight line; a trip that also holds
    // activities (D-37 Q1 joined a drive to lost movement or a SEG-13 d piece) is measured piece by piece.
    routeUnknown = true;
    const note = t.activities.length === 0
      ? `route unknown; the straight line ${t.way ? 'of the missing way of the car (SEG-18)' : 'between the stops'}, ${distanceText(line)}`
      : '';
    d = t.activities.length === 0
      ? { value: line, source: 'line', confidence: REVIEW_CONFIDENCE, evidence: [ev('DIST-06', note)] }
      : mixed(t, A, B, line, ctx);
    // One review item, never two: the SEG-03 or SEG-06 item (its question already doubts the trip) or the DIST-06 one.
    // A drive waiting for its SEG-12 answer asks that first: it may be no drive of the car (issue #383).
    if (!t.reviews.some((r) => r.rule === 'SEG-03' || r.rule === 'SEG-06' || r.rule === 'DIST-06' || (t.awaiting === 'SEG-12' && r.rule === 'SEG-12'))) {
      if (t.way?.dash) d.confidence = SUBSTITUTED_CONFIDENCE; // SEG-18, D-137: nothing to ask, the car went at least this far
      else reviews.push({ rule: 'DIST-06', question: unknownReason(d.source, t.way !== undefined, mapped), key });
    }
  } else if (overlapsDash && !onlyActivity) {
    // DIST-07 g: a stretch drive inside dashcam time, measured through the Timeline points between its stops.
    d = { value: Math.max(paddedT, line), source: 'points', confidence: POINTS_CONFIDENCE, evidence: [ev('DIST-07', `path through ${insideT.length} Timeline points between the stops, ${distanceText(paddedT)}; straight line ${distanceText(line)}`)] };
    // SEG-13 d: a stretch of more than 2 mi in a silence where the car moved asks whether the dashcam was off.
    if (d.value > TWO_MILES_M && ctx.silences.some((s) => s.start < t.end && s.end > t.start && s.meters !== null && s.meters > MOVED_M)) {
      reviews.push({ rule: 'SEG-13', question: `the dashcam recorded nothing during it${mapped ? '' : ', so the distance comes from Timeline points'}`, key });
    }
  } else if (t.activities.length > 0) {
    // DIST-11: a drive whose parent raw positions cover it is measured through the Timeline track, not by Google's distance.
    // EVT-08 b (issue #252): a parent bringing its own Google share keeps it; positions did not measure it.
    d = (t.whole?.total === undefined ? coveredByPositions(t, A, B, line, ctx) : null) ?? fromActivities(t, A, B, line, to.arrive && !t.cut?.end ? Math.min(line, Math.max(haversineMeters(A, to.arrive), line - to.carryMeters)) : line, inside, padded, ctx, key, reviews, mapped);
  } else {
    // SEG-03, SEG-19, SEG-20: a drive shown by raw points alone.
    d = { value: Math.max(paddedT, line), source: 'points', confidence: POINTS_CONFIDENCE, evidence: [ev(t.left === 'walk' ? 'SEG-20' : t.left ? 'SEG-19' : 'SEG-03', `path through ${insideT.length} raw points between the stops, ${distanceText(paddedT)}`)] };
    // SEG-19 and SEG-20 with DIST-04's support test: Google gave no distance, and SEG-03's own question is not there to doubt it.
    const between = inside.filter((p) => p.time > t.start && p.time < t.end).length;
    if (t.left && between + 2 < SUPPORT_ROUTE_POINTS) {
      const note = `its route has only ${between + 2} points counting both stops (${SUPPORT_ROUTE_POINTS} route points needed)`;
      d.confidence = REVIEW_CONFIDENCE;
      d.evidence.push(ev('DIST-04', `not well supported: ${note}`));
      reviews.push({ rule: 'DIST-04', key, low: true, question: `Google shows no drive here, only a ${t.left === 'walk' ? 'walk' : 'stop'}, and ${note}` });
    }
  }

  // DIST-12 (issue #565): a way many times longer than the distance without the map needs the recorded points to show it. They do when the path through
  // the places that are known (the points, and the stops not placed by guess) is nearer to the map's way than to that distance, by ratio.
  let shown: string | null = null;
  if (ctx.map !== undefined && way !== null && !t.way) {
    const plainOnly: DistCtx = { ...ctx, map: { release: ctx.map.release, route: null } };
    const both = `its fastest way is ${distanceText(way.meters)}, the distance without it ${distanceText(d.value)}`;
    if (isDetour(way.meters, d.value)) {
      const known = pathMeters([...(guessed(from) ? [] : [A]), ...inside, ...(guessed(to) ? [] : [B])]);
      const path = `the path through the recorded places is ${distanceText(known)}`;
      if (known * known <= way.meters * Math.max(d.value, 1)) {
        const kept = measureTrip(t, from, to, plainOnly);
        // As DIST-08's: a drive that waits for another answer asks that first, and one of unknown route asks about its distance already.
        if (t.awaiting === null && !routeUnknown) {
          kept.reviews.push({ rule: 'DIST-12', key, mapOnly: true, question: unsure(`the way on the road map is ${distanceText(way.meters)}, several times the distance without the map, and the recorded points do not show such a detour`, kept.distance.value) });
          kept.distance.confidence = Math.min(kept.distance.confidence, REVIEW_CONFIDENCE);
        }
        return { ...kept, detour: true, noWay: `the road map is not used for this drive: ${both}, and nothing recorded shows such a detour (${path})` };
      }
      shown = `the road map's way is several times the distance without it, but the recorded points show it: ${path}`;
    } else if (from.offRoad || to.offRoad) {
      return { ...measureTrip(t, from, to, plainOnly), noWay: `the road map is not used for this drive: ${both}. The stop ${from.offRoad ? 'before' : 'after'} it was placed by guess, and from there the map finds a long detour that nothing recorded shows` };
    }
  }

  // SEG-05: absorbed drives carry their meters into this one.
  const stopLine = from.leave && !t.way ? haversineMeters(carAt(from), B) : 0;
  const bare = d.value, plain = Math.max(bare + plainCarry, stopLine), total = (way?.meters ?? bare) + t.carryInMeters;
  if (t.carryInMeters > 0 || plainCarry > 0) d.evidence.push(ev('SEG-05', `${distanceText(t.carryInMeters)} of an absorbed drive added${t.plainCarry === undefined ? '' : ` (${distanceText(plainCarry)} without the road map)`}`));
  if (total < stopLine) d.evidence.push(ev('SEG-05', `raised to the straight line between the stops, ${distanceText(stopLine)}`));
  d.value = Math.max(total, stopLine);
  if (ctx.map !== undefined && way !== null) {
    d.evidence.unshift(ev('DIST-12', `fastest way on the road map (Overture Maps ${ctx.map.release}), ${distanceText(way.meters)}; ${plural(t.way ? 0 : inside.length, 'recorded point')}, led past ${way.via}, ${way.ignored} ignored; without the map ${distanceText(bare)} (${d.evidence[0]!.rule})`));
    if (shown !== null) d.evidence.push(ev('DIST-12', shown));
    d.map = { release: ctx.map.release, meters: plain, source: d.source, way: way.drawn };
    d.source = 'map';
  } else if (ctx.map !== undefined && t.plainCarry !== undefined) {
    d.evidence.push(ev('DIST-12', `the drive before this one was measured on the road map (Overture Maps ${ctx.map.release}), which changes the meters carried into this one; without the map ${distanceText(plain)}`));
    d.map = { release: ctx.map.release, meters: plain, source: d.source };
  }
  // DIST-08: under 2 mph the distance is probably understated, unless a dense track measured the slow
  // movement (D-40), and never as a second item on a route-unknown trip (DIST-06).
  // DIST-12: it asks when the drive is slow by the map or without it; the dense track measured only the distance without the map.
  const slow = (meters: number): boolean => durMs > 0 && meters / (durMs / SECOND_MS) < SLOW_MPS && !routeUnknown;
  const slowNow = slow(d.value), slowPlain = slow(plain);
  if (slowNow || slowPlain) {
    const dense = denselyTracked(measuredBy, t.start, t.end), asksPlain = slowPlain && !dense;
    const said = `${distanceText(slowNow ? d.value : plain)} in ${min1(durMs)}, under 2 mph${slowNow ? '' : ', without the road map'}`;
    if (dense && !(slowNow && mapped)) {
      d.evidence.push(ev('DIST-08', `${said}, measured by a dense track (${measuredBy.length} points); not reviewed`));
    } else {
      reviews.push({ rule: 'DIST-08', question: slowNow ? 'it averages under 2 mph, so the distance is probably too short' : 'without the road map it averages under 2 mph, so its times or its way may be wrong',
        key, ...(asksPlain ? {} : { mapOnly: true as const }) });
      d.evidence.push(ev('DIST-08', said));
      d.confidence = Math.min(d.confidence, REVIEW_CONFIDENCE);
    }
  }
  for (const r of reviews) r.question = unsure(r.question, d.value, mapped); // after SEG-05's meters: the distance the drive has
  const noWay = route === 'outside' ? 'the road map does not measure this drive: a stop or a recorded point lies outside the map'
    : route === 'detour' ? 'the road map is not used for this drive: its way is several times the straight line between the two places, and nothing recorded shows such a detour'
    : route === null ? 'the road map does not measure this drive: it has no way between the two places' : undefined;
  return { distance: d, reviews, ...(noWay === undefined ? {} : { noWay }) };
}

/**
 * DIST-11: is a parent drive covered by raw positions: at least MIN_POSITIONS of them, with no step over
 * MAX_POSITION_GAP_MS between consecutive ones, nor from its start to the first or from the last to its end?
 */
function positionsCover(w: { start: number; end: number }, ctx: DistCtx): boolean {
  const P = pointsIn(ctx.facts.positions, w.start, w.end);
  if (P.length < MIN_POSITIONS) return false;
  if (P[0]!.time - w.start > MAX_POSITION_GAP_MS || w.end - P[P.length - 1]!.time > MAX_POSITION_GAP_MS) return false;
  for (let i = 1; i < P.length; i++) if (P[i]!.time - P[i - 1]!.time > MAX_POSITION_GAP_MS) return false;
  return true;
}

/**
 * DIST-11: null unless raw positions cover the parent (DIST-05: the trip before its first split). Then the path from
 * the start stop through the track inside this trip's own time range to the end stop, at least the straight line; Google's distance is evidence only.
 */
function coveredByPositions(t: WTrip, A: LatLng, B: LatLng, line: number, ctx: DistCtx): Distance | null {
  if (!positionsCover(t.whole ?? t, ctx)) return null;
  const used = pointsIn(ctx.facts.track, t.start, t.end);
  const path = pathMeters([A, ...used, B]);
  const nPositions = used.filter((p) => 'accuracy' in p).length;
  const evidence = [ev('DIST-11', `path through ${nPositions} raw positions and ${used.length - nPositions} Timeline points between the stops, ${distanceText(path)}; straight line ${distanceText(line)}`)];
  const points = ctx.facts.points;
  for (const i of t.activities) {
    const a = ctx.facts.activities[i]!;
    if (a.start >= t.start - EDGE_MS && a.end <= t.end + EDGE_MS) evidence.push(ev('DIST-11', `for reference only, Google's distance for its activity ${distanceText(googleMeters(a, points, a.from, a.to))}`));
  }
  return { value: Math.max(path, line), source: 'points', confidence: POINTS_CONFIDENCE, evidence };
}

interface Leg { a: TimelineFacts['activities'][number]; m: ReturnType<typeof activityMeters> }
const legsOf = (t: WTrip, { facts }: DistCtx): Leg[] => t.activities.map((i) => facts.activities[i]!).map((a) => ({ a, m: activityMeters(a, facts.points) }));

/** DIST-05: the trusted total of the parent `w` and the fraction of it that `t` takes; null when there is no trusted total. */
function trustedShare(t: WTrip, w: NonNullable<WTrip['whole']>, legs: readonly Leg[], points: readonly TimedPoint[]): { total: number; f: number; standing: { start: number; end: number }[] } | null {
  // DIST-05: a trusted total needs every activity to have a distance and to lie whole inside the parent; EVT-08 b's
  // parent that is itself a part brings its own share as the total (issue #252).
  if (w.total === undefined && !legs.every(({ a, m }) => m.meters !== null && a.start >= w.start - EDGE_MS && a.end <= w.end + EDGE_MS)) return null;
  // DIST-02 (issue #269): one walk in time order; a DIST-02 leg is the path through its waypoints joined to where the drive
  // is known to be (the stop, or the end of the leg before), never to Google's displaced points.
  let at = w.from, open = false, total = 0;
  if (w.total !== undefined) total = w.total;
  else {
    for (const { a, m } of [...legs].sort((x, y) => x.a.start - y.a.start)) {
      if (m.dist02) { const wps = pointsIn(points, a.start, a.end); total += pathMeters([at, ...wps]); at = wps[wps.length - 1]!; open = true; }
      else { if (open) total += haversineMeters(at, a.from); total += m.meters!; at = a.to; open = false; }
    }
    if (open) total += haversineMeters(at, w.to);
  }
  // DIST-05 (issues #124, #126): Google's own distance (DIST-01) holds none of the standing the parent gave to its
  // stops, so that time leaves the whole; a DIST-02 path does hold its jitter, so the part under a DIST-02 activity stays.
  const d02 = legs.filter(({ m }) => m.dist02).map(({ a }) => a);
  const standing = (w.standing ?? []).flatMap((r) => d02.reduce<{ start: number; end: number }[]>(
    (rs, a) => rs.flatMap((x) => [{ start: x.start, end: Math.min(x.end, a.start) }, { start: Math.max(x.start, a.end), end: x.end }].filter((y) => y.end > y.start)),
    [r]));
  return { total, f: t.whole === undefined ? 1 : pathFraction(t, w, points, standing), standing };
}

/** DIST-01 to DIST-05 for a trip made of Google activities. `ownLine`: the part of `line` this drive covered itself; the rest is the absorbed drive's in the stop after it (SEG-05). */
function fromActivities(
  t: WTrip, A: LatLng, B: LatLng, line: number, ownLine: number, inside: readonly TimedPoint[], padded: number, ctx: DistCtx, key: Review['key'], reviews: Review[], mapped: boolean,
): Distance {
  const points = ctx.facts.points;
  // DIST-02, DIST-05 (issue #269): the parent's ends are the trip's stops, not the activity's displaced points.
  const w = t.whole ?? { start: t.start, end: t.end, from: A, to: B };
  const legs = legsOf(t, ctx);
  const trusted = trustedShare(t, w, legs, points);
  const evidence: Evidence[] = [];
  let value: number, source: Distance['source'], substituted: boolean;
  // DIST-04 (D-40): DIST-02 fixes a known Google bug; only a DIST-03 or missing-distance substitution checks the ratio.
  let ratioChecked = false;
  // DIST-03 (D-104): a small raise to the straight line with no recorded points stands without DIST-04's support test.
  let smallRaise = false;
  // DIST-04 (issue #230): which distance was rejected and why, for the review text.
  let rejected: string;
  const part = legs.length > 1 ? 'part of this drive' : 'this drive';
  if (!trusted) {
    rejected = legs.some(({ m }) => m.meters === null)
      ? `Google gave no distance for ${part}`
      : `Google's distance for ${part} also covers time outside it`;
    // DIST-04: no Google distance counts as a substitution; the trip takes the padded waypoint path.
    value = Math.max(padded, line); source = 'points'; substituted = true; ratioChecked = true;
    evidence.push(ev('DIST-04', `no usable Google distance for this trip; waypoint path padded with its stops, ${distanceText(padded)}`));
  } else {
    const { total, f, standing } = trusted;
    value = total * f; source = 'activity';
    substituted = legs.some(({ m }) => m.dist02);
    const bugged = legs.filter(({ m }) => m.dist02);
    const googleBugged = distanceText(bugged.reduce((sum, { a }) => sum + (a.distanceMeters ?? 0), 0));
    rejected = `Google's distance for ${bugged.length < legs.length ? 'part of this drive' : 'this drive'} (${googleBugged}) is far shorter than the path through its own recorded points, a known Google error on drives that come back near their start`;
    const moved = w.via?.length ?? 0; // DIST-05: stops VEN-03 moved to a store center
    const share = t.whole === undefined ? '' : `, this part's share ${(f * 100).toFixed(1)}%${standing.length > 0 ? ' of the drive without the standing at its stops' : ''}${moved > 0 ? `, along the path through ${moved} stop${moved === 1 ? '' : 's'} moved to a store center (VEN-03)` : ''}`;
    const bothKinds = bugged.length > 0 && bugged.length < legs.length;
    evidence.push(w.total === undefined
      ? ev('DIST-01', bugged.length === 0 ? `Google's distance ${distanceText(total)}${share}`
        : bothKinds ? `Google's distance and the waypoint path (DIST-02) together ${distanceText(total)}${share}`
        : `distance ${distanceText(total)}, the waypoint path between the stops (DIST-02)${share}`)
      : ev('DIST-05', `this drive's share of its distance before the offer split it, ${distanceText(total)}${share}`));
    if (substituted) evidence.push(ev('DIST-02', `Google's distance ${googleBugged} is far under the path through its recorded points (round-trip displacement bug); that path, joined to the stops instead of Google's displaced end points, is used${w.total === undefined ? '' : ' in the share above'}`));
    // DIST-03: never shorter than the straight line between the stops.
    // With no recorded points the padded path is that line, and only a raise over RAISE_REVIEW_M needs DIST-04 (D-104, issue #330).
    if (value < line && line >= DIST03_MIN_LINE_M) {
      smallRaise = !substituted && inside.length === 0 && ownLine - value <= RAISE_REVIEW_M;
      evidence.push(ev('DIST-03', `${distanceText(value)} is under the straight line ${distanceText(line)}; ${inside.length > 0 ? 'the waypoint path padded with the stops' : 'that line'} is used, ${distanceText(padded)}`
        + (smallRaise ? `; raised by ${distanceText(line - value)}${ownLine < line ? `, ${distanceText(line - Math.max(ownLine, value))} of it the short drive absorbed after this one (SEG-05)` : ''}, a small change, so not reviewed` : '')));
      const whose = substituted ? (t.whole === undefined ? 'The path through the recorded points' : bothKinds ? 'This part\'s share of the drive\'s distance' : 'This part\'s share of the path through the recorded points') : t.whole === undefined ? 'Google\'s distance' : 'This part\'s share of Google\'s distance';
      rejected = `${whose} (${distanceText(value)}) is shorter than the straight line between the drive's stops (${distanceText(line)})`;
      value = padded; source = 'points'; substituted = true; ratioChecked = true;
    }
  }
  let confidence = source === 'activity' ? ACTIVITY_CONFIDENCE : POINTS_CONFIDENCE;
  if (substituted) {
    // DIST-04: a substituted distance needs support, or goes to review.
    // DIST-04 (D-79, D-80): the route's points are its two stops and the recorded points strictly inside the trip's time;
    // a point recorded at a stop's own time merges with that stop. The path itself still runs through it.
    const between = inside.filter((p) => p.time > t.start && p.time < t.end).length;
    const routePoints = between + 2;
    const enoughPoints = routePoints >= SUPPORT_ROUTE_POINTS;
    const supported = smallRaise || (enoughPoints
      && (!ratioChecked || (line > 0 && value / line <= SUPPORT_RATIO)));
    confidence = supported ? SUBSTITUTED_CONFIDENCE : REVIEW_CONFIDENCE;
    if (!supported) {
      const why: string[] = [];
      if (!enoughPoints) {
        why.push(between === 0
          ? `its route has only the 2 stops, no recorded points between them (${SUPPORT_ROUTE_POINTS} route points needed)`
          : `its route has only ${routePoints} points counting both stops (${SUPPORT_ROUTE_POINTS} route points needed)`);
      }
      const few = why.length;
      if (ratioChecked && line <= 0) why.push('the drive ends where it started, so the path cannot be compared with a straight line');
      else if (ratioChecked && value / line > SUPPORT_RATIO) why.push(`${mapped ? `the path through its recorded points (${distanceText(value)})` : 'it'} is ${(value / line).toFixed(2)} times as long as the straight line between the stops (${distanceText(line)})`);
      const note = why.join('; ');
      evidence.push(ev('DIST-04', `not well supported: ${note}`));
      reviews.push({
        rule: 'DIST-04', key, ...(why.length === few ? { low: true as const } : {}), // D-110: no doubt about the ratio
        question: `${rejected.replace(/^The|^This/, (w) => w.toLowerCase())}, so the app used ${inside.length === 0 ? 'the straight line between the stops' : between === 0 ? 'the path between the stops' : `the path through the ${plural(between, 'recorded point')} between the stops`} instead, but ${note}`,
      });
    }
  }
  return { value, source, confidence, evidence };
}

/**
 * DIST-06: a drive that joins Google activities with time no activity covers (lost movement, a SEG-13 d piece).
 * Each activity is measured by DIST-01/02 over its own time (DIST-05 share when split); each uncovered stretch
 * by the Timeline points joined to its neighbouring ends, or the straight line; never under the line between the stops.
 */
function mixed(t: WTrip, A: LatLng, B: LatLng, line: number, ctx: DistCtx): Distance {
  const points = ctx.facts.points;
  const acts = t.activities.map((i) => ctx.facts.activities[i]!).filter((a) => a.end > t.start && a.start < t.end).sort((x, y) => x.start - y.start);
  let cursorT = t.start, cursorP: LatLng = A;
  let sum = 0, stretches = 0, stretchMeters = 0;
  let tail: LatLng | null = null;
  const stretch = (to: number, toP: LatLng) => {
    if (to <= cursorT) return;
    const m = pathMeters([cursorP, ...pointsIn(ctx.facts.track, cursorT, to), toP]);
    sum += m; stretchMeters += m; stretches++;
  };
  for (const a of acts) {
    const s = Math.max(a.start, t.start), e = Math.min(a.end, t.end);
    if (e <= s || e <= cursorT) continue;
    const { meters, dist02, from: aFrom, to: aTo } = ownLeg(a, points);
    stretch(s, a.start >= t.start ? aFrom : A);
    // DIST-06 (issue #269): no stretch covers the join to a DIST-02 activity that begins where the walk stands: join it here.
    if (dist02 && a.start >= t.start && s <= cursorT) { const j = haversineMeters(cursorP, aFrom); sum += j; stretchMeters += j; }
    const whole = { start: a.start, end: a.end, from: aFrom, to: aTo };
    const f = s === a.start && e === a.end ? 1 : pathFraction({ ...t, start: s, end: e }, whole, points);
    sum += (meters ?? pathMeters([a.from, ...pointsIn(points, a.start, a.end), a.to])) * f;
    cursorT = Math.max(cursorT, e); cursorP = a.end <= t.end ? aTo : B;
    // DIST-06 (issue #269): a DIST-02 activity reaching the trip's end leaves its last waypoint in the trip to be joined to B.
    const inTrip = dist02 ? pointsIn(points, s, e) : [];
    tail = dist02 && a.end >= t.end && inTrip.length > 0 ? inTrip[inTrip.length - 1]! : null;
  }
  if (tail !== null && cursorT >= t.end) { const j = haversineMeters(tail, B); sum += j; stretchMeters += j; }
  stretch(t.end, B);
  return {
    value: Math.max(sum, line), source: 'points', confidence: REVIEW_CONFIDENCE,
    evidence: [ev('DIST-06', `route partly unknown: ${acts.length} Google activities, ${stretches} stretches without one measured through Timeline points or straight lines (${distanceText(stretchMeters)}); total ${distanceText(sum)}, straight line ${distanceText(line)}`)],
  };
}

// Expands a tiny day scenario (minutes and meters on an invented local plane) into the builder's inputs:
// dashcam periods (settled, one fix a second), Timeline facts (visits, activities, points every 30 s) and orders.
// Everything is invented; the plane starts at (10, 20).
import type { ClockPeriod, Fix } from '../../src/core/dashcam';
import type { Order } from '../../src/core/doordash';
import type { LatLng } from '../../src/core/geo';
import type { CategoryAnswer, StopAnswer } from '../../src/core/classify';
import type { DriveAnswer, HaltAnswer, KnownPlace, LabelKind } from '../../src/core/items';
import type { GasYes } from '../../src/core/places';
import type { BuildInput } from '../../src/core/segment';
import type { PathPoint, RawPosition, TimelineFacts } from '../../src/core/timeline';
import { timelineTrack } from '../../src/core/track';

export const T0 = Date.UTC(2026, 0, 5, 12, 0, 0);
const M_PER_DEG_LAT = 111_195;
const LAT0 = 10, LNG0 = 20;
const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos((LAT0 * Math.PI) / 180);

export const at = (minute: number): number => T0 + Math.round(minute * 60_000);
export const plane = (x: number, y: number): LatLng => ({ lat: LAT0 + y / M_PER_DEG_LAT, lng: LNG0 + x / M_PER_DEG_LNG });
type XY = [number, number];

export type CarBlock =
  | { stand: number }
  | { drive: number; east?: number; north?: number }
  | { off: number; east?: number; north?: number; file?: boolean };
export type GoogleKind = 'drive' | 'walk' | 'cycle' | 'other' | 'nomode';
export interface GoogleBlock {
  visit?: [number, number]; at?: XY;
  drive?: [number, number]; walk?: [number, number]; cycle?: [number, number]; other?: [number, number]; nomode?: [number, number];
  from?: XY; to?: XY; meters?: number; points?: boolean;
}
export interface DayScenario {
  name?: string;
  car?: CarBlock[]; carStart?: number; carAt?: XY;
  google?: GoogleBlock[];
  orders?: { pickup: number; delivery: number; store?: string }[];
  sessions?: [number, number][];
  places?: { kind: KnownPlace['kind']; id: string; at: XY; reach?: number; tag?: LabelKind }[];
  /** SES-04: Flex blocks as [start, end] minutes (for buildSessions; the builder does not read them). */
  flex?: [number, number][];
  /** VEN-07: venues placed by hand. */
  venues?: { store: string; at: XY }[];
  points?: [number, number, number][];
  /** DIST-11: raw positions (accuracy 10 m, GPS) as [minute, x, y]; they measure and never build. */
  positions?: [number, number, number][];
  /** DIST-10: Timeline points and dashcam fixes the importer dropped, as [minute, x, y]. */
  dropped?: [number, number, number][];
  droppedFixes?: [number, number, number][];
  /** `keptFacts`: REV-07's kept facts, `dashcam:file-N` each. */
  drives?: { start: number; end: number; answer: DriveAnswer['answer']; keptFacts?: string[] }[];
  /** SEG-07 (design 0048): stays the user answered "No stop here", as minutes and the stay's mean position. */
  noStops?: { start: number; end: number; at: XY; rule?: 'SEG-07' | 'SEG-08' }[];
  halts?: { start: number; end: number; at: XY; answer: HaltAnswer['answer'] }[];
  /** Further dashcam periods (their `car` blocks only), for overlap cases. */
  more?: DayScenario[];
  expect?: string; reviews?: string[];
  /** CLS-14: stops the user answered "gas station" (LOC-04 d), as minutes and a position. */
  gas?: { start: number; end: number; at: XY }[];
  /** CAN-07 (d): stops the user answered "Personal stop", as minutes and the stop's position (a `kept` answer with rule CAN-07; `waiting`: "Waiting for the next order"). */
  kept?: { start: number; end: number; at: XY; waiting?: true; cancelled?: true }[];
  /** SRC-07: stretches where two Timeline files disagree and the question is open, as minutes. */
  pending?: [number, number][];
  /** CLS-13: the user's category answers, as minutes. */
  answers?: { start: number; end: number; category: CategoryAnswer['category']; keptFacts?: string[]; venue?: CategoryAnswer['venue'] }[];
  /** Which sessions classify gets: SES-01 to SES-04 (default), `ses01` (orders alone) or none. */
  sessionsFrom?: 'full' | 'ses01' | 'none';
  /** Classification expectations: one category (or null) per trip in order; the review rules raised by classify (sorted). */
  categories?: (string | null)[]; tripReviews?: string[]; stopReviews?: string[];
}

const KINDS: [keyof GoogleBlock, string | null][] = [
  ['drive', 'IN_PASSENGER_VEHICLE'], ['walk', 'WALKING'], ['cycle', 'CYCLING'], ['other', 'IN_SUBWAY'], ['nomode', null],
];

interface CarLeg { t0: number; t1: number; p0: XY; p1: XY }

/** Builds the inputs of buildTimeline from a scenario. */
export function expandDay(sc: DayScenario): BuildInput & { carPos: (minute: number) => XY | null; gas: GasYes[]; categoryAnswers: CategoryAnswer[]; keptAnswers: StopAnswer[] } {
  // The car: fixes once a second; a leg per block, positions by minute.
  const legs: CarLeg[] = [];
  const fixes: Fix[] = [];
  let t = sc.carStart ?? 0, pos: XY = sc.carAt ?? [0, 0], file = 0, line = 2;
  const emit = (t0: number, t1: number, p0: XY, p1: XY) => {
    const n = Math.round((t1 - t0) * 60);
    for (let s = 0; s <= n; s++) {
      if (fixes.length > 0 && s === 0 && fixes[fixes.length - 1]!.time === at(t0)) continue;
      const f = n === 0 ? 0 : s / n;
      const p = plane(p0[0] + (p1[0] - p0[0]) * f, p0[1] + (p1[1] - p0[1]) * f);
      const time = at(t0) + s * 1000;
      fixes.push({ ...p, time, epoch: time / 1000, origin: { fileId: `file-${file}`, line: line++ } });
    }
  };
  for (const b of sc.car ?? []) {
    if ('stand' in b) { legs.push({ t0: t, t1: t + b.stand, p0: pos, p1: pos }); emit(t, t + b.stand, pos, pos); t += b.stand; }
    else if ('drive' in b) {
      const p1: XY = [pos[0] + (b.east ?? 0), pos[1] + (b.north ?? 0)];
      legs.push({ t0: t, t1: t + b.drive, p0: pos, p1 }); emit(t, t + b.drive, pos, p1); t += b.drive; pos = p1;
    } else {
      const p1: XY = [pos[0] + (b.east ?? 0), pos[1] + (b.north ?? 0)];
      legs.push({ t0: t, t1: t + b.off, p0: pos, p1 }); t += b.off; pos = p1;
      if (b.file) file++;
    }
  }
  const carPos = (m: number): XY | null => {
    for (const l of legs) if (m >= l.t0 && m <= l.t1) { const f = l.t1 === l.t0 ? 0 : (m - l.t0) / (l.t1 - l.t0); return [l.p0[0] + (l.p1[0] - l.p0[0]) * f, l.p0[1] + (l.p1[1] - l.p0[1]) * f]; }
    return null;
  };
  const periods: ClockPeriod[] = fixes.length === 0 ? [] : [{
    key: { epoch: fixes[0]!.epoch, lat: fixes[0]!.lat, lng: fixes[0]!.lng },
    firstEpoch: fixes[0]!.epoch, lastEpoch: fixes[fixes.length - 1]!.epoch,
    start: fixes[0]!.time, end: fixes[fixes.length - 1]!.time,
    fixes, droppedFixes: (sc.droppedFixes ?? []).map(([m, x, y], i): Fix => ({ ...plane(x, y), time: at(m), epoch: at(m) / 1000, origin: { fileId: 'file-0', line: 1000 + i } })),
    votes: 0, top: null, runnerUp: null, winningBinMs: 0, dayOffsets: [],
    status: 'settled', reasons: [], proposalMs: null, confidence: 0.9,
  }];

  for (const m of sc.more ?? []) periods.push(...expandDay({ car: m.car, carStart: m.carStart, carAt: m.carAt }).periods);

  // Google.
  const visits: TimelineFacts['visits'] = [];
  const activities: TimelineFacts['activities'] = [];
  const points: PathPoint[] = [];
  const addPoint = (time: number, p: LatLng) => points.push({ ...p, time, origin: { fileId: 'g', segment: 0, point: points.length } });
  const near = (m: number, given: XY | undefined, fallback: XY): XY => given ?? carPos(m) ?? fallback;
  (sc.google ?? []).forEach((g, i) => {
    if (g.visit) {
      const [s, e] = g.visit;
      const p = plane(...near((s + e) / 2, g.at, [0, 0]));
      visits.push({ start: at(s), end: at(e), position: p, semanticType: null, placeId: null, origins: [{ fileId: 'g', segment: i }], cut: false });
      return;
    }
    const [key, mode] = KINDS.find(([k]) => g[k] !== undefined)!;
    const [s, e] = g[key] as [number, number];
    const from = near(s, g.from, [0, 0]), to = near(e, g.to, from);
    const a = plane(...from), b = plane(...to);
    const straight = Math.hypot(to[0] - from[0], to[1] - from[1]);
    activities.push({
      start: at(s), end: at(e), from: a, to: b, distanceMeters: g.meters ?? Math.round(straight * 1.05), mode,
      origins: [{ fileId: 'g', segment: i }], cut: false,
    });
    if (g.points !== false && !sc.points) {
      for (let m = s; m <= e + 1e-9; m += 0.5) {
        const f = e === s ? 0 : (m - s) / (e - s);
        const car = g.from || g.to ? null : carPos(m);
        addPoint(at(m), plane(...(car ?? [from[0] + (to[0] - from[0]) * f, from[1] + (to[1] - from[1]) * f])));
      }
    }
  });
  for (const [m, x, y] of sc.points ?? []) addPoint(at(m), plane(x, y));
  points.sort((p, q) => p.time - q.time);
  const positions: RawPosition[] = (sc.positions ?? []).map(([m, x, y], i) => ({ ...plane(x, y), time: at(m), origin: { fileId: 'g', signal: i }, accuracy: 10, source: 'GPS', speed: null })).sort((p, q) => p.time - q.time);
  visits.sort((p, q) => p.start - q.start);
  activities.sort((p, q) => p.start - q.start);

  const orders: Order[] = (sc.orders ?? []).map((o, i) => ({
    id: `o${i}`, store: o.store ?? `Store ${i}`, pickup: at(o.pickup), delivery: at(o.delivery), created: null, origins: [],
  }));
  const places: KnownPlace[] = (sc.places ?? []).map((p) => ({
    kind: p.kind, id: p.id, label: p.id, center: plane(...p.at), reach: p.reach ?? 150, ...(p.tag ? { tag: p.tag } : {}),
  }));
  return {
    timeZone: 'UTC', periods, facts: { visits, activities, points, positions, droppedPositions: [], track: timelineTrack(points, positions), droppedPoints: (sc.dropped ?? []).map(([m, x, y], i) => ({ ...plane(x, y), time: at(m), origin: { fileId: 'g', segment: 0, point: 1000 + i } })),
      stretches: (sc.pending ?? []).map(([s, e]) => ({ start: at(s), end: at(e), newerFile: 'g', olderFiles: ['h'], newerScore: null, olderScore: null, units: 0, resolution: 'pending', winner: 'newer', confidence: 0 })) }, orders,
    sessions: (sc.sessions ?? []).map(([s, e]) => ({ start: at(s), end: at(e) })), places,
    answers: {
      drives: (sc.drives ?? []).map((d) => ({ start: at(d.start), end: at(d.end), answer: d.answer, ...(d.keptFacts ? { keptFacts: d.keptFacts } : {}) })),
      halts: (sc.halts ?? []).map((h) => ({ start: at(h.start), end: at(h.end), position: plane(...h.at), answer: h.answer })),
      noStops: (sc.noStops ?? []).map((n) => ({ rule: n.rule ?? 'SEG-07', start: at(n.start), end: at(n.end), position: plane(...n.at) })),
    },
    venues: (sc.venues ?? []).map((v) => ({ store: v.store, position: plane(...v.at) })),
    carPos,
    gas: (sc.gas ?? []).map((g) => ({ start: at(g.start), end: at(g.end), position: plane(...g.at), placeId: null })),
    keptAnswers: (sc.kept ?? []).map((k) => ({ start: at(k.start), end: at(k.end), position: plane(...k.at), ...(k.waiting ? { waiting: true as const } : {}), ...(k.cancelled ? { cancelled: true as const } : {}) })),
    categoryAnswers: (sc.answers ?? []).map((a) => ({ start: at(a.start), end: at(a.end), category: a.category, ...(a.keptFacts ? { keptFacts: a.keptFacts } : {}), ...(a.venue ? { venue: a.venue } : {}) })),
  };
}

/** "S T S" for a timeline's items. */
export const pattern = (items: readonly { kind: string }[]): string => items.map((i) => (i.kind === 'stop' ? 'S' : 'T')).join(' ');

// SEG-02 to SEG-10 over one Google range (design 0011, section 5). Pure.
import type { OrderEvent } from './doordash';
import { ONE_DRIVE } from './answer-words';
import { carAt, distanceText, haversineMeters, placeHolds, type LatLng } from './geo';
import { SEG12_ANSWERED, keptKeyMatches, type DroveAnswer, type MoveResult, type DriveAnswer, type Silence, type Evidence, type Item, type KnownPlace, type Review, type Stop, type Trip, type Untyped, type WItem, type WStop, type WTrip, type NoStop } from './items';
import { rangeIn, timeIn } from './time';
import { applies, gapReview, settle } from './drove';
import type { Activity, PathPoint, TimelineFacts, TimeRange } from './timeline';
import { missingWay, routeUnknownOf, type MapInput } from './distance';
import { DIST03_MIN_LINE_M, dist02Applies, googleMeters, pathMeters, pointsIn, PATH_TIME_STEP_MS, SHORT_METERS, SHORT_MS, type TimedPoint } from './track';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
/** SEG-13 b: the cut of a Google drive from a closed side, and of a Google stop from a side the car left (D-43). */
const CUT_MS = 3 * MINUTE_MS;
/** SEG-13 a: farther than this from the dashcam fix at a side of a silence is another place. */
const MOVED_METERS = 150;
/** SEG-09: Google's mode for a drive. */
const DRIVE_MODE = 'IN_PASSENGER_VEHICLE';

/**
 * EVT-02, DIST-12 (issue #461): the times inside a drive with an unknown route and no Google drive of its own when Google shows a movement
 * of another mode, so the points recorded then are the driver's, not the car's. Not a movement without a type: the car may have made it;
 * nor one of at most 150 m: its points still show where the car is.
 */
export const footTimes = (facts: TimelineFacts, t: Pick<WTrip, 'mode' | 'route' | 'activities' | 'start' | 'end'>): TimeRange[] =>
  t.mode !== 'drive' || t.route !== 'DIST-06' || t.activities.length > 0 ? []
    : facts.activities.filter((a) => a.mode !== null && a.mode !== DRIVE_MODE && a.start < t.end && a.end > t.start
      && googleMeters(a, facts.points, a.from, a.to) > MOVED_METERS).map((a) => ({ start: a.start, end: a.end }));
/** SEG-06 */
const LOST_MIN_MS = 10 * MINUTE_MS;
const LOST_MIN_METERS = 1609.344;
/** SEG-03 */
const GAP_POINT_METERS = 200;
const GAP_MOVE_MS = 60_000;
/** SEG-02: a hole between an activity and a visit under this long counts as touching (SEG-03's boundary tolerance). */
const HOLE_MS = 60_000;
const GAP_DRIVE_METERS = 800;
/** SEG-04 */
export const MERGE_DRIVE_METERS = 20;
const MERGE_GAP_MS = 10 * MINUTE_MS;
const MERGE_STOP_METERS = 800;
const MERGE_HOME_GAP_MS = 24 * HOUR_MS;
/** SEG-04 b (D-44): two stops that each hold an order event are two places when farther apart than this (SEG-13 a's 150 m). */
const SAME_PLACE_METERS = 150;
/** EVT-03: an event this close to a trip's start or end moves that boundary (read by SEG-05 too). */
export const EVENT_EDGE_MS = 60_000;
/** SEG-07, SEG-08, SEG-15; DWELL_MIN_MS is SEG-13 e's and SEG-15's minimum away from known places (SEG-07 b uses AWAY_DWELL_MIN_MS) */
export const DWELL_MIN_MS = 20 * MINUTE_MS;
const DWELL_END_METERS = 200;
const DWELL_MAX_MPS = 3 * 0.44704;
/** SEG-07 a, SEG-13 e, SEG-15 (issue #228, D-68): standing at a known place counts from 5 min (SEG-11 c's N); elsewhere 20 min for SEG-13 e and SEG-15. */
export const KNOWN_DWELL_MIN_MS = 5 * MINUTE_MS;
/** SEG-07 b (issue #244, D-70): standing away from known places splits a drive from 15 min, in a drive of 15 min or more. */
const AWAY_DWELL_MIN_MS = 15 * MINUTE_MS;
/** SEG-15 (issue #135): a city speed of 25 mph over the straight line places the departure or arrival inside a gap. */
const GAP_CITY_MPS = 25 * 0.44704;
const LOOP_METERS = 100;
const LOOP_END_METERS = 200;
/** SEG-10 */
const HOME_SHORT_STAY_MS = 2 * HOUR_MS;
const EVENT_NEAR_MS = 2 * MINUTE_MS;
/** SEG-12 answers match within this long. */
const ANSWER_TOLERANCE_MS = 2 * MINUTE_MS;
const GOOGLE_CONFIDENCE = 0.8;
const REVIEW_CONFIDENCE = 0.5;
/** SEG-18, D-137: a missing way counted inside a dash session; over REV-01's 0.65. */
const DASH_WAY_CONFIDENCE = 0.7;
const POSITION_CONFIDENCE = 0.7;
/** SEG-19 */
const LEFT_CONFIDENCE = 0.7;
const WALK_MPS = (3 * 1609.344) / 3600;
/** SEG-20: steps of a walk at this speed or faster are not on foot; the two ends of such a stretch are at least this far apart. */
const HIDDEN_MPS = 12 / 3.6;
const HIDDEN_METERS = 1000;

/** SEG-12, REV-09: the question about a Google drive with no answer; `why` says what makes the app ask. */
export const driveQuestion = (drive: TimeRange, why: string, timeZone: string): string => `Google shows a drive ${rangeIn(drive, timeZone, drive.start)}, but ${why}. How did you travel?`;
export const WHY_EDGE = 'the camera has no record for part of it';
export const WHY_STANDING = 'the camera saw your car standing';
export const WHY_SILENCE = 'the camera was off and your car did not move';

export interface GoogleCtx {
  /** The user's time zone, for the times in questions (REV-09). */
  timeZone: string;
  facts: TimelineFacts;
  events: readonly OrderEvent[];
  eventTimes: readonly number[];
  sessions: readonly TimeRange[];
  places: readonly KnownPlace[];
  drives: readonly DriveAnswer[];
  /** SEG-03, SEG-06, SEG-09, REV-08 (design 0071): the answers to "did you drive?". */
  drove: readonly DroveAnswer[];
  /** SEG-13 a: a silence the car moved across that touches this time; set once the build knows them. */
  movedAt?: (r: TimeRange) => Silence | undefined;
  /** SEG-07, SEG-08, REV-08: the stops the user answered "No, it was one drive" to. */
  noStops: readonly NoStop[];
  /** SEG-13 d (issues #307, #311): test a drive by Google's own distance alone, to ask whether it explains the car's move. */
  byGoogleDistance?: boolean;
  /** SEG-17 (e): what the user's answers make of a move of the car over this time; set once the build knows it. */
  moveOf?: (way: TimeRange) => MoveResult;
  /** DIST-12, for what a "Yes" to SEG-18 adds. */
  map?: MapInput;
}
/** SEG-12: the user's answer about a Google drive: both ends within 2 min, the closest when several match (issue #345), the first saved on a tie. */
export function driveAnswer(drives: readonly DriveAnswer[], a: { start: number; end: number }): DriveAnswer | undefined {
  const off = (d: DriveAnswer): number => Math.abs(d.start - a.start) + Math.abs(d.end - a.end);
  let best: DriveAnswer | undefined;
  for (const d of drives) if (Math.abs(d.start - a.start) <= ANSWER_TOLERANCE_MS && Math.abs(d.end - a.end) <= ANSWER_TOLERANCE_MS && (!best || off(d) < off(best))) best = d;
  return best;
}
export interface RangeSpec {
  start: number; end: number;
  left: 'data' | 'seam'; right: 'data' | 'seam';
  /** SEG-13 b: a closed side cuts a drive that reaches at most 3 min into the range. */
  leftClosed: boolean; rightClosed: boolean;
  /** SEG-12 a: activities (by index) whose drive waits for an answer. */
  awaiting: ReadonlySet<number>;
  /** SEG-12 (D-90, issue #349): activities (by index) whose answer an overlapping drive's answer disputes: the drive waits as if not answered; the build asks. */
  disputed?: ReadonlySet<number>;
  /** SEG-12 (D-96, issue #376): activities (by index) with no answer that share time outside the camera's record with a drive answered taxi or other: the drive waits. */
  besideTaxi?: ReadonlySet<number>;
  /** REV-09: what makes the app ask about a waiting drive (by activity index), in the question's words; WHY_EDGE when absent. */
  why?: (idx: number) => string;
  /** SEG-05, SEG-12 c: activities (by index) the user answered about; their trips are never absorbed. */
  kept?: ReadonlySet<number>;
  /** SEG-12 b, c (issue #344): drives (by index) that are not built in this range: the car stood by the camera's fixes and the user has not said they happened. */
  leftOut?: ReadonlySet<number>;
  /** SEG-13 b (D-43): the dashcam fix at the right side of the range, where the camera starts up; a Google stop that reaches it from over 150 m away ends 3 min before it. */
  rightFix?: LatLng;
  /** SEG-19: the range is outside the dashcam's record, so the points may show the car leaving during a visit. */
  outside?: true;
}

const ev = (rule: string, note: string): Evidence => ({ rule, note });
const fmtPos = (p: LatLng): string => `(${p.lat.toFixed(5)}, ${p.lng.toFixed(5)})`;

// ---- Events and SEG-10 ----
function lowerBound(xs: readonly number[], t: number): number {
  let lo = 0, hi = xs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[mid]! < t) lo = mid + 1; else hi = mid; }
  return lo;
}
/** EVT-01: the events whose time lies in [start, end]. */
export function eventsIn(events: readonly OrderEvent[], start: number, end: number): OrderEvent[] {
  let lo = 0, hi = events.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (events[mid]!.time < start) lo = mid + 1; else hi = mid; }
  const out: OrderEvent[] = [];
  for (let i = lo; i < events.length && events[i]!.time <= end; i++) out.push(events[i]!);
  return out;
}

/**
 * SEG-10: a stop's type from evidence, in order: home (unless a short stay with an order event inside or within
 * 2 min), attached pickups and deliveries, a labeled place (never over events), otherwise unknown.
 * User answers (first in the rule) come with the vault, later.
 */
export function stopType(
  stop: Pick<Stop, 'start' | 'end'> & { position: { value: LatLng } }, attached: readonly OrderEvent[],
  eventTimes: readonly number[], places: readonly KnownPlace[],
): Stop['type'] {
  const at = (kind: KnownPlace['kind']) => places.find((p) => p.kind === kind && placeHolds(p, stop.position.value, stop.start, stop.end));
  const i = lowerBound(eventTimes, stop.start - EVENT_NEAR_MS);
  const near = i < eventTimes.length && eventTimes[i]! <= stop.end + EVENT_NEAR_MS;
  const home = at('home');
  if (home && !(stop.end - stop.start < HOME_SHORT_STAY_MS && (attached.length > 0 || near))) {
    return { value: 'home', confidence: 0.9, evidence: [ev('SEG-10', `at home ${home.id}`)], place: home.id };
  }
  const pickup = attached.some((e) => e.kind === 'pickup'), delivery = attached.some((e) => e.kind === 'delivery');
  if (pickup || delivery) {
    const value = pickup && delivery ? 'venue+customer' : pickup ? 'venue' : 'customer';
    return { value, confidence: 0.9, evidence: [ev('SEG-10', `${attached.length} order event(s) inside the stop (EVT-01)`)], place: null };
  }
  const place = at('place');
  if (place) return { value: 'place', confidence: 0.8, evidence: [ev('SEG-10', `labeled place ${place.id}`)], place: place.id };
  return { value: 'stop', confidence: 0.6, evidence: [ev('SEG-10', 'no evidence for a type')], place: null };
}

/**
 * SEG-10 with EVT-01 and EVT-07: the union of the events inside the stop's range and the events attached to it
 * (design 0013: before attachment `events` is empty, after it the union adds EVT-07's outside ones).
 */
export const typeOfStop = (ctx: GoogleCtx, s: WStop): Stop['type'] => {
  const inside = eventsIn(ctx.events, s.start, s.end);
  const extra = s.events.filter((e) => !inside.some((x) => x.order === e.order && x.kind === e.kind));
  return stopType(s, extra.length > 0 ? [...inside, ...extra] : inside, ctx.eventTimes, ctx.places);
};

/** A drive of the car that waits for no answer. */
const isCarDrive = (t: WItem | undefined): t is WTrip => t?.kind === 'trip' && t.mode === 'drive' && t.awaiting === null;
const isVenue = (k: string) => k === 'venue' || k === 'venue+customer';
const isCustomer = (k: string) => k === 'customer' || k === 'venue+customer';
const placeAt = (ctx: GoogleCtx, s: WStop): string | null => {
  const hit = ctx.places.find((k) => (k.kind === 'home' || k.kind === 'place') && placeHolds(k, s.position.value, s.start, s.end));
  return hit ? hit.id : null;
};

// ---- Splitting (SEG-07, SEG-08; EVT-02 and EVT-07 later) ----
/**
 * DIST-05 (issues #124, #126): records time the parent drive gave to a stop (SEG-15 edges, a SEG-07 dwell, EVT-03
 * clips). The record is shared by every piece of the drive, so all of them learn of it; empty ranges are skipped.
 */
export function addStanding(whole: NonNullable<WTrip['whole']>, ...ranges: readonly { start: number; end: number }[]): void {
  const add = ranges.filter((r) => r.end > r.start).map((r) => ({ start: r.start, end: r.end }));
  if (add.length > 0) whole.standing = [...(whole.standing ?? []), ...add];
}

/** DIST-05: the parent record of a drive about to be split or cut at an edge: the one it already has, or the drive as it is now. */
const parentOf = (t: WTrip): NonNullable<WTrip['whole']> =>
  t.whole ?? { start: t.start, end: t.end, from: t.from, to: t.to, ...(routeUnknownOf(t) ? { routeUnknown: true as const } : {}) };

/** DIST-05, VEN-03: records a split stop moved to a store center, so the parent's share runs through it. Shared like `standing`; keeps time order. */
export function addVia(whole: NonNullable<WTrip['whole']>, v: { time: number; p: LatLng }): void {
  whole.via = [...(whole.via ?? []), v].sort((a, b) => a.time - b.time);
}

const clipPart = <P extends { start: number; end: number }>(p: P, s: number, e: number): P | null =>
  Math.min(p.end, e) > Math.max(p.start, s) || (p.start === p.end && p.start >= s && p.start <= e) ? { ...p, start: Math.max(p.start, s), end: Math.min(p.end, e) } : null;

/**
 * The part of trip `t` over [start, end]: parts cut to it so they still tile it. One definition for splitTrip's
 * pieces and for EVT-03's boundary move (design 0013). Activities, meters and `from`/`to` stay as they are.
 */
export function clipTrip<T extends Trip>(t: T, start: number, end: number): T {
  const parts = t.parts.map((p) => clipPart(p, start, end)).filter((p): p is typeof t.parts[number] => p !== null);
  if (parts.length === 0) parts.push({ source: 'timeline', start, end });
  // REV-07 (c): the item is about the whole recorded drive, so every piece keeps it and none counts as clear while it is open (OUT-05).
  const onAll = (r: Trip['reviews'][number]): boolean => r.rule === 'REV-07' && r.about?.kind === 'drives' && r.computed === 'own_car';
  // Design 0071: whether the user drove, and how far, stays in doubt on every piece that holds time of a gap (SEG-03, the whole trip) or of lost movement (SEG-06).
  const inPiece = (r: { start: number; end: number }): boolean => r.start < end && r.end > start;
  const doubt = (r: Trip['reviews'][number]): boolean => r.rule === 'SEG-03' || (r.rule === 'SEG-06' && inPiece(r.key));
  const guessed = (t as Partial<WTrip>).guessed?.filter(inPiece);
  return { ...t, ...(guessed ? { guessed } : {}), start, end, parts, activities: [...t.activities], evidence: [...t.evidence], reviews: t.reviews.filter((r) => { if (onAll(r) || doubt(r)) return true; const k = Math.min(Math.max(r.key.start, t.start), t.end); return k >= start && (k < end || end === t.end); }) };
}

/**
 * Replaces trip `trip` by trip, stop, trip over the same range; the stop must lie inside the trip.
 * Parts are cut at the stop, so the invariant holds without any repair.
 */
export function splitTrip(items: readonly Item[], trip: number, stop: Stop): Item[] {
  const t = items[trip];
  if (!t || t.kind !== 'trip') throw new Error('splitTrip: not a trip');
  if (stop.start < t.start || stop.end > t.end) throw new Error('splitTrip: the stop is outside the trip');
  // DIST-05: both pieces share one record of the trip as it was before its first split. The stop's own time (a SEG-07
  // dwell) is standing: it carries no distance under a DIST-01 total (issue #126).
  const w = t as Trip & Partial<WTrip>;
  const whole = w.from && w.to ? parentOf(w as WTrip) : undefined;
  if (whole) addStanding(whole, stop);
  const piece = (s: number, e: number, to: 'to' | 'from'): Trip => {
    const cut = clipTrip(t, s, e) as Trip & Partial<WTrip>;
    if (to === 'to' && cut.to) cut.to = stop.position.value;
    if (to === 'from' && cut.from) cut.from = stop.position.value;
    if (to === 'from') { cut.carryInMeters = 0; delete cut.roadCounted; delete cut.plainCarry; }
    // SEG-17 (6): only the piece at the move keeps the cut.
    if (cut.cut) { cut.cut = { ...cut.cut }; delete cut.cut[to === 'to' ? 'end' : 'start']; }
    if (whole) cut.whole = whole;
    return cut;
  };
  return [...items.slice(0, trip), piece(t.start, stop.start, 'to'), stop, piece(stop.end, t.end, 'from'), ...items.slice(trip + 1)];
}

// ---- Merging ----
/** SEG-05, DIST-03 (issue #415): the meters an absorbed drive carries: Google's, never under the straight line when that is at least 100 m; the line without Google's. */
const flooredMeters = (meters: number | null, line: number): number => (meters === null || (line >= DIST03_MIN_LINE_M && meters < line) ? line : meters);

/** SEG-04, SEG-13 c: one stop from two; the dashcam side's position and halt win, the earlier arrival is kept. `absorbed`: SEG-05's meters of the drive between them; `parked`: a walk led from `a` to `b`, so the car stands at `a` whichever position is kept (issue #417). */
export function mergeStops(a: WStop, b: WStop, absorbed = 0, parked = false): void {
  const dash = a.src === 'dash' ? a : b.src === 'dash' ? b : null;
  // EVT-02 with SEG-05: a split stop never wins its position over a real stop (design 0013).
  const real = a.split && !b.split ? b : b.split && !a.split ? a : null;
  const keep = real ?? dash ?? (a.synthetic && !b.synthetic ? b : a);
  const other = keep === a ? b : a, car = parked ? a : keep;
  // SEG-05 (issue #314): with an absorbed drive on either side, remember where the car came in and went out when that is
  // not the kept position, so the drives around the stop count the absorbed part once.
  const ca = absorbed > 0 || a.carryMeters > 0, cb = absorbed > 0 || b.carryMeters > 0;
  if (ca || cb) {
    const arrive = ca ? a.arrive ?? (car === b ? carAt(a) : undefined) : car === a ? undefined : b.arrive;
    const leave = cb ? b.leave ?? (car === a ? carAt(b) : undefined) : car === b ? undefined : a.leave;
    if (arrive) a.arrive = arrive; else delete a.arrive;
    if (leave) a.leave = leave; else delete a.leave;
  }
  const keepPos = keep.position, keepVisit = keep.visit ?? other.visit, keepHalt = keep.halt ?? other.halt;
  a.start = Math.min(a.start, b.start);
  a.end = Math.max(a.end, b.end);
  if (parked) a.car = carAt(a); else if (keep.car) a.car = keep.car; else delete a.car;
  a.position = keepPos; a.visit = keepVisit; a.halt = keepHalt;
  a.src = dash ? 'dash' : a.src;
  a.synthetic = a.synthetic && b.synthetic;
  a.split = a.split && b.split;
  // EVT-01: events stay in time order.
  a.events = [...a.events, ...b.events].sort((x, y) => x.time - y.time);
  a.carryMeters += b.carryMeters + absorbed;
  if (b.pieces) a.pieces = [...(a.pieces ?? []), ...b.pieces];
  a.confidence = Math.min(a.confidence, b.confidence);
  a.evidence.push(...b.evidence);
  a.reviews.push(...b.reviews);
}

/**
 * SEG-04 b, SEG-03 (D-44): are two consecutive stops known apart by their order events? A venue stop with a customer
 * stop, or two stops that each hold an order event (SEG-05's test, the gap read as the trip) more than 150 m apart:
 * two venues, two customers.
 */
function knownByEvents(ctx: GoogleCtx, a: WStop, b: WStop, ta: string, tb: string): boolean {
  if ((isVenue(ta) && isCustomer(tb)) || (isCustomer(ta) && isVenue(tb))) return true;
  const gap = { start: a.end, end: Math.max(a.end, b.start) };
  return haversineMeters(a.position.value, b.position.value) > SAME_PLACE_METERS && holdsEvent(ctx, a, gap, 'start') && holdsEvent(ctx, b, gap, 'end');
}

/** SEG-04 b (D-44): raw points show the car at two places (SEG-03's scan, `pointsMove`). Never for a dashcam stop: inside dashcam time the camera decides (D-35). */
const pointsShowMove = (ctx: GoogleCtx, a: WStop, b: WStop): boolean => a.src !== 'dash' && b.src !== 'dash' && pointsMove(ctx, a, b) !== null;

/** SEG-03, SEG-04 b: home at one end and anything but a customer stop at the other. */
const homeWithOther = (ta: string, tb: string): boolean => (ta === 'home' && !isCustomer(tb)) || (tb === 'home' && !isCustomer(ta));

/** SEG-04 b and c: may two consecutive stops with no activity between them be one? Returns the rule or null. */
function mergeRule(ctx: GoogleCtx, a: WStop, b: WStop): string | null {
  const gap = Math.max(0, b.start - a.end);
  const dist = haversineMeters(a.position.value, b.position.value);
  const ta = typeOfStop(ctx, a).value, tb = typeOfStop(ctx, b).value;
  if (dist > MERGE_STOP_METERS) return null;
  // D-44: stops known to be two places never merge, by (b) or (c).
  if (knownByEvents(ctx, a, b, ta, tb) || pointsShowMove(ctx, a, b)) return null;
  if (gap < MERGE_GAP_MS) {
    if (!homeWithOther(ta, tb)) return 'SEG-04';
  }
  const pa = placeAt(ctx, a), pb = placeAt(ctx, b);
  if (pa !== null && pa === pb && gap <= MERGE_HOME_GAP_MS && eventsIn(ctx.events, a.end + 1, b.start - 1).length === 0) return 'SEG-04';
  return null;
}

/**
 * SEG-05 (D-42): does stop `s`, at the `side` of trip `t`, hold an order event? One attached to it, one in its time
 * range (EVT-01, ends included), or one EVT-03 would move onto it: within 60 s outside its far side, or inside `t`
 * within 60 s of that end and nearer to it. So the answer is the same before and after the events are attached. On a
 * zero-length trip an event on the shared instant is the earlier stop's (EVT-01).
 */
function holdsEvent(ctx: GoogleCtx, s: WStop, t: Pick<WTrip, 'start' | 'end'>, side: 'start' | 'end'): boolean {
  if (s.events.length > 0) return true;
  if (side === 'start') {
    if (eventsIn(ctx.events, s.start - EVENT_EDGE_MS, s.end).length > 0) return true;
  } else if (eventsIn(ctx.events, t.start === t.end ? s.start + 1 : s.start, s.end + EVENT_EDGE_MS).length > 0) return true;
  return eventsIn(ctx.events, t.start, t.end).some((e) => {
    const dS = e.time - t.start, dE = t.end - e.time;
    return side === 'start' ? dS <= EVENT_EDGE_MS && dS <= dE : dE <= EVENT_EDGE_MS && dE < dS;
  });
}

/** SRC-07: the overlap that puts an item in a stretch. */
export const overStretch = (i: { start: number; end: number }, st: { start: number; end: number }): boolean => i.start < st.end && i.end > st.start;
/** SRC-07: does the item reach into a stretch where the Timeline files disagree and the question is open? */
export const inPending = (ctx: GoogleCtx, i: { start: number; end: number }): boolean =>
  ctx.facts.stretches.some((st) => st.resolution === 'pending' && overStretch(i, st));

/** SEG-05 (D-134, D-136): a walk that hands over an order ends at most this far from the car. */
const ON_FOOT_METERS = 200;
/** Does a walk that ended at `end` count as next to the car? */
export const nearCar = (car: LatLng, end: LatLng): boolean => haversineMeters(car, end) <= ON_FOOT_METERS;
/** SEG-05 (D-134): why a longer walk belongs to the stop. */
export const onFootEvidence = (t: TimeRange, car: LatLng, end: LatLng): Evidence =>
  ev('SEG-05', `the order was handed over on foot next to the parked car: a walk of ${Math.round((t.end - t.start) / MINUTE_MS)} min that ended ${distanceText(haversineMeters(car, end))} from it belongs to the stop`);

/**
 * SEG-05 (D-134, issue #589): an order handed over on foot next to the parked car, however long the walk: it ends within
 * 200 m of the car and holds a delivery, or the stop after it does. Never a walk with a pickup, to a venue stop, or from a stop that was more than a place to park.
 */
function deliveredOnFoot(ctx: GoogleCtx, a: WStop, t: WTrip, b: WStop): boolean {
  if (t.mode !== 'walk' || t.noMode || t.untyped || a.end - a.start >= SHORT_MS || holdsEvent(ctx, a, t, 'start')) return false;
  if (placeAt(ctx, a) !== null || placeAt(ctx, b) !== null || typeOfStop(ctx, b).value === 'venue') return false;
  const car = a.leave ?? carAt(a), whole = ctx.facts.activities[t.activities.at(-1)!]!;
  // A piece EVT-02 cuts at a delivery ends at a guessed point: the end of the whole walk decides.
  if (!nearCar(car, b.position.value) || (b.split && !nearCar(car, whole.to))) return false;
  const walked = eventsIn(ctx.events, t.start, t.end);
  return walked.every((e) => e.kind === 'delivery') && (walked.length > 0 || eventsIn(ctx.events, b.start, b.end).some((e) => e.kind === 'delivery'));
}

/**
 * SEG-04 a and SEG-05: does the trip between two stops belong to the stop? Returns the rule or null.
 * Short movement (under 5 min and 500 m; a drive also by the line between its stops) of any mode, except between a venue stop and a customer stop; inside a
 * session any non-drive movement under 5 min; a non-drive loop at home or one labeled place. Never a drive between
 * two stops that each hold an order event (D-42). `drove`: a drive of the car ended at `a`; then a walk that hands over
 * an order next to the car belongs to the stop too (D-134).
 */
export function absorbs(ctx: GoogleCtx, a: WStop, t: WTrip, b: WStop, drove: boolean): string | null {
  // Only movement Google reported is short movement; gap trips (SEG-03) and built drives are not (design 0011).
  if (t.activities.length === 0) return null;
  // SEG-14: distances are measured between the stops' positions, not Google's activity endpoints (issue #94).
  const straight = haversineMeters(a.position.value, b.position.value);
  const noise = t.mode === 'drive' && t.meters !== null && t.meters < MERGE_DRIVE_METERS && straight < MERGE_DRIVE_METERS;
  // SEG-12, SRC-07 (issues #321, #322, #323): a drive that waits for an answer stays, so its question stays and its miles count nowhere until answered. An unsplit SEG-04 a drive carries none.
  if (t.mode === 'drive' && (t.awaiting !== null || inPending(ctx, t)) && !(noise && !t.whole)) return null;
  if (noise) return 'SEG-04';
  if (t.kept) return null; // SEG-12 c: the user said this drive happened (issue #304)
  // SEG-05: a drive between two stops that each hold an order event stays a trip, whatever its length (D-42, issue #98).
  if (t.mode === 'drive') {
    const hA = holdsEvent(ctx, a, t, 'start'), hB = holdsEvent(ctx, b, t, 'end');
    if (hA && hB) return null;
    // An event in the middle makes EVT-02 split the drive later; a piece with an event at both ends is then kept.
    if ((hA || hB) && eventsIn(ctx.events, t.start, t.end).some((e) => e.time - t.start > EVENT_EDGE_MS && t.end - e.time > EVENT_EDGE_MS)) return null;
  }
  const dur = t.end - t.start;
  const ta = typeOfStop(ctx, a).value, tb = typeOfStop(ctx, b).value;
  if (t.mode !== 'drive') {
    const pa = placeAt(ctx, a);
    if (pa !== null && pa === placeAt(ctx, b) && eventsIn(ctx.events, t.start, t.end).length === 0) return 'SEG-05';
  }
  if ((isVenue(ta) && isCustomer(tb)) || (isCustomer(ta) && isVenue(tb))) return null;
  if (t.mode !== 'drive' && dur < SHORT_MS && ctx.sessions.some((s) => s.start <= t.start && t.end <= s.end)) return 'SEG-05';
  if (drove && deliveredOnFoot(ctx, a, t, b)) return 'SEG-05';
  // SEG-05 (issue #311): a drive is never shorter than the line from where the car left the one stop to where it came to the other (DIST-03), whatever Google's distance.
  const line = haversineMeters(a.leave ?? carAt(a), b.arrive ?? carAt(b));
  const meters = t.mode === 'drive' && !ctx.byGoogleDistance ? Math.max(t.meters ?? straight, line) : t.meters ?? straight;
  return dur < SHORT_MS && meters < SHORT_METERS ? 'SEG-05' : null;
}

// ---- SEG-03: a gap trip between two stops ----
/**
 * SEG-03, SEG-04 b (D-44): raw points that show the car at `a`, then at `b`, or null. `p` is the last point near `a`
 * and not near `b` no later than `b`'s start, before `q`, the first such point near `b` no earlier than `a`'s end.
 * Near is within 200 m, or half the distance between the stops when that is less, so a fix at one stop's far side
 * never counts for stops close together. Points inside each stay near its own position count (touching visits, PR
 * #109); a noisy fix near `b` during `a`'s stay does not.
 */
function pointsMove(ctx: GoogleCtx, a: WStop, b: WStop): { p: PathPoint; q: PathPoint } | null {
  const A = a.position.value, B = b.position.value;
  const r = Math.min(GAP_POINT_METERS, haversineMeters(A, B) / 2);
  let p: PathPoint | null = null;
  for (const pt of pointsIn(ctx.facts.points, a.start, b.end)) {
    const nearA = haversineMeters(pt, A) <= r, nearB = haversineMeters(pt, B) <= r;
    if (nearA && !nearB && pt.time <= b.start) p = pt;
    else if (p && nearB && !nearA && pt.time >= a.end && pt.time > p.time) return { p, q: pt };
  }
  return null;
}

/** SEG-13 e (4), SEG-16, D-43: the camera needs about 90 s to get GPS after the car starts (Kirill, issue #228). */
export const CAMERA_INIT_MS = 90_000;

/** SEG-16: one stop at a seam, as the time giving sees it. A fixed edge (the camera saw the car there, or SEG-13 e placed it) gives nothing. */
export interface SeamSide { start: number; end: number; pos: LatLng; fixed: boolean }
export interface SeamTime { start: number; end: number; fromEarlier: number; fromLater: number; line: number }

/**
 * SEG-16 (design 0047): the time of a drive between two stops that touch at `seam`. The allowance is the longer of 90 s
 * and the straight line at 25 mph; the earlier stop gives first, then the later one. A stop keeps its order events
 * (an event at the seam is the earlier stop's, EVT-01) and gives no more than it has; raw points `pts` (SEG-03) bound the drive.
 */
export function seamTime(ctx: GoogleCtx, a: SeamSide, b: SeamSide, seam: number, pts: { p: PathPoint; q: PathPoint } | null): SeamTime {
  const r = seamTimeWith(ctx, a, b, seam, pts);
  // A fixed edge is the camera's: raw points that leave no room against it (a point near the later stop at the seam while
  // the camera still sees the car at the earlier one) are noise next to it, so they bound the drive only when time is left.
  return pts !== null && r.end <= r.start ? seamTimeWith(ctx, a, b, seam, null) : r;
}

function seamTimeWith(ctx: GoogleCtx, a: SeamSide, b: SeamSide, seam: number, pts: { p: PathPoint; q: PathPoint } | null): SeamTime {
  const line = haversineMeters(a.pos, b.pos);
  const allowance = Math.max(CAMERA_INIT_MS, travelMs(a.pos, b.pos));
  let lo = seam;
  if (!a.fixed) {
    const evs = eventsIn(ctx.events, a.start, seam);
    lo = Math.max(a.start, evs.length > 0 ? evs[evs.length - 1]!.time : a.start, pts ? pts.p.time : a.start);
  }
  const start = Math.max(lo, seam - allowance);
  let hi = seam;
  if (!b.fixed) {
    const evs = eventsIn(ctx.events, seam + 1, b.end);
    hi = Math.min(b.end, evs.length > 0 ? evs[0]!.time : b.end, pts ? pts.q.time : b.end);
  }
  const end = Math.min(hi, start + allowance);
  return { start, end, fromEarlier: seam - start, fromLater: end - seam, line };
}

const seamNote = (ms: number, side: 'end of' | 'start of', line: number): string =>
  `${Math.round(ms / 1000)} s taken from the ${side} the stop: the straight line ${distanceText(line)} at 25 mph, at least ${CAMERA_INIT_MS / 1000} s`;
/** SEG-16: the evidence of the drive and of each stop that gave time. */
export const seamEvidence = (r: SeamTime): { drive: Evidence; earlier: Evidence | null; later: Evidence | null } => ({
  drive: ev('SEG-16', `${Math.round((r.end - r.start) / 1000)} s taken from the stops: the straight line ${distanceText(r.line)} at 25 mph, at least ${CAMERA_INIT_MS / 1000} s`),
  earlier: r.fromEarlier > 0 ? ev('SEG-16', seamNote(r.fromEarlier, 'end of', r.line)) : null,
  later: r.fromLater > 0 ? ev('SEG-16', seamNote(r.fromLater, 'start of', r.line)) : null,
});

function gapTrip(ctx: GoogleCtx, a: WStop, b: WStop): WTrip {
  const from = a.position.value, to = b.position.value;
  // D-44: between two places known apart by their order events the move is a drive, whatever the distance.
  const known = knownByEvents(ctx, a, b, typeOfStop(ctx, a).value, typeOfStop(ctx, b).value);
  const move = pointsMove(ctx, a, b);
  let start = a.end, end = b.start;
  let viaPoints = false;
  if (move) {
    const { p, q } = move;
    // A boundary moves only into the gap: a point inside a stay never shortens it by itself (PR #109, touching visits);
    // SEG-16 then gives the drive time from the stops, between these two points.
    const s = p.time - a.end >= GAP_MOVE_MS ? p.time : a.end;
    const e = b.start - q.time >= GAP_MOVE_MS ? q.time : b.start;
    if (s <= e) {
      viaPoints = true;
      start = s; end = e;
      if (s === p.time) a.end = p.time;
      if (e === q.time) b.start = q.time;
    }
  }
  const ta = typeOfStop(ctx, a).value, tb = typeOfStop(ctx, b).value;
  // Exception, as in v1: home at one end and anything but a customer stop at the other.
  const homeException = homeWithOther(ta, tb);
  const line = haversineMeters(from, to);
  const far = known || line > GAP_DRIVE_METERS;
  const mode = homeException ? 'other' : viaPoints || far ? 'drive' : 'other';
  const evidence = [ev('SEG-03', viaPoints ? 'a gap between two stops, the move shown by raw points' : `a gap between two stops ${distanceText(line)} apart`)];
  // SEG-16: a drive between touching stops takes its time from them, also when both stand at one spot (known apart by their
  // orders, D-44): a stop's place can still change when it joins the camera's stop or a venue, and the drive then has miles (issue #313).
  if (mode === 'drive' && start === end) {
    const seam = { start, end, evidence };
    giveSeamTime(ctx, seam, a, b, move);
    ({ start, end } = seam);
  }
  return {
    kind: 'trip', start, end, mode, src: 'google', parts: [{ source: 'timeline', start, end }], activities: [],
    route: mode === 'drive' && !viaPoints ? 'DIST-06' : null, awaiting: null, carryInMeters: 0, offerAt: null, distance: null, category: null, chain: null, vehicle: null, confidence: REVIEW_CONFIDENCE,
    evidence,
    reviews: [gapReview(ctx, 'SEG-03', { start, end, position: from }, line)],
    from, to, noMode: false, lost: false, meters: null,
  };
}

/**
 * SEG-03, SEG-06 (design 0071): the answers to "did you drive?" on the joined timeline, before the order events. A gap lies between two
 * stops, so its mode touches no other trip. A denied SEG-06 piece stood for the car's move until here (SEG-13 d); now it counts no miles.
 */
export function answerGaps(ctx: GoogleCtx, items: readonly WItem[]): void {
  const all = items.flatMap((t) => (t.kind === 'trip' ? t.reviews.filter((r) => r.rule === 'SEG-03') : []));
  items.forEach((t, i) => {
    if (t.kind !== 'trip') return;
    if (t.denied) { t.mode = 'other'; t.route = null; return; }
    const r = t.reviews.find((x) => x.rule === 'SEG-03');
    const a = r && applies(ctx.drove, r, all);
    if (!r || !a) return;
    if (a.drove !== 'car') {
      if (t.mode === 'drive') t.mode = 'other';
      t.route = null;
    } else if (t.mode !== 'drive' && !confirmGap(ctx, t, items[i - 1] as WStop, items[i + 1] as WStop)) {
      noTime(r, a, t);
      return;
    }
    settle(t, r, a, { start: t.start, end: t.end });
  });
}

/** SEG-16 found no time for a drive the user confirmed: the item stays and says so. */
function noTime(r: Review, a: DroveAnswer, t: WTrip): void {
  r.question = `You said that you drove here, but the stops on both sides leave no time for a drive, so its ${distanceText(haversineMeters(t.from, t.to))} is not counted.`;
  r.about = { kind: 'kept', value: a };
}

/** Makes a gap without miles, or a walk SEG-13 d or SEG-18 asks about, a drive of the car; false when SEG-16 finds no time for it. */
function confirmGap(ctx: GoogleCtx, t: WTrip, a: WStop, b: WStop): boolean {
  const walk = t.activities.length > 0;
  const move = walk ? null : pointsMove(ctx, a, b); // a walk's points are not the car's
  if (t.start === t.end && (haversineMeters(a.position.value, b.position.value) === 0 || !giveSeamTime(ctx, t, a, b, move))) return false;
  t.parts = [{ source: 'timeline', start: t.start, end: t.end }];
  t.mode = 'drive'; t.activities = []; t.meters = null; t.noMode = false; t.confidence = REVIEW_CONFIDENCE;
  t.route = move ? null : 'DIST-06';
  t.from = a.position.value; t.to = b.position.value;
  return true;
}

/** SEG-16: a gap drive between touching stops takes its time from them; the camera's stop is fixed (SEG-14 a, b). False when there is none to take. */
function giveSeamTime(ctx: GoogleCtx, t: Pick<WTrip, 'start' | 'end' | 'evidence'>, a: WStop, b: WStop, move: { p: PathPoint; q: PathPoint } | null): boolean {
  const side = (s: WStop): SeamSide => ({ start: s.start, end: s.end, pos: s.position.value, fixed: s.src === 'dash' });
  const r = seamTime(ctx, side(a), side(b), t.start, move);
  if (r.end <= r.start) return false;
  const note = seamEvidence(r);
  t.start = r.start; t.end = r.end;
  t.evidence.push(note.drive);
  if (note.earlier) { a.end = r.start; a.evidence.push(note.earlier); }
  if (note.later) { b.start = r.end; b.evidence.push(note.later); }
  return true;
}

/** Where a drive began or ended: its Google activity's end there; its outermost raw point where lost movement (SEG-06) goes on past the activity (D-37, issue #338) or there is none. */
function driveEnd(ctx: GoogleCtx, t: WTrip, side: 'from' | 'to'): LatLng {
  const i = side === 'from' ? 0 : -1;
  const a = ctx.facts.activities[t.activities.at(i) ?? -1], p = pointsIn(ctx.facts.points, t.start, t.end).at(i);
  const past = a && p && (side === 'from' ? p.time < a.start : p.time > a.end);
  return (past ? p : a?.[side] ?? p) ?? t[side];
}

/** SEG-13 d: the drive the build made for the car's move across a silence (DIST-06 evidence), also when the user answered that it was a taxi; a SEG-03 gap drive has none. */
const isMoveDrive = (t: WTrip): boolean => t.evidence.some((e) => e.rule === 'DIST-06');

/** SEG-13 d: the camera's own time at one side of a silence, and the walk that took over the time up to it. */
export interface SilenceEdge { time: number; trip: WItem | undefined }
/** SEG-13 d: the car's move across a silence, from where the camera last saw it to where it next did. */
export interface CameraMove { from: LatLng; to: LatLng }

/**
 * SEG-13 d (issue #341): `long` when the way from the one camera place through the ends of every made drive to the other is over
 * 150 m longer than the car's move: Google's stops may be where the driver walked, so the ways next to the camera add no
 * miles. `short` when the drives there (a made one the user answered about explains its part) are over 150 m less than the move.
 */
function moveOverrun(out: readonly WItem[], cam: number, dir: 1 | -1, move: CameraMove): { long: boolean; short: boolean } {
  const [near, far] = dir === 1 ? [move.from, move.to] : [move.to, move.from];
  let at = near, last = near, line = 0, counted = 0;
  for (let i = cam + dir; i >= 0 && i < out.length; i += dir) {
    const it = out[i]!;
    if (it.kind === 'stop') { at = it.position.value; if (it.src === 'dash') break; continue; }
    // A run that took the way next to it (SEG-13 c) drives that way.
    if (it.src === 'dash') { counted += haversineMeters(at, far); break; }
    const next = out[i + dir];
    if ((it.mode !== 'drive' && !isMoveDrive(it)) || next?.kind !== 'stop') continue;
    counted += haversineMeters(at, next.position.value);
    if (isMoveDrive(it)) { line += haversineMeters(last, at) + haversineMeters(at, next.position.value); last = next.position.value; }
  }
  const straight = haversineMeters(near, far);
  const way = line + haversineMeters(last, far);
  return { long: way > straight + SAME_PLACE_METERS, short: counted < straight - SAME_PLACE_METERS };
}

/**
 * SEG-13 d (issues #332, #336): `out[cam]` is where the camera last saw the car before (`dir` 1), or first saw it after
 * (`dir` -1), a silence it moved across that holds a drive. The missing way runs from there to the stop next to Google's
 * nearest own drive or the drive made for the move (issue #341), else to the camera's other place; SEG-03 gaps without
 * miles and Google walks on it become drives when all of it together is at most 150 m longer than the straight line, so a
 * detour on foot adds no miles.
 * Read after the join, because a
 * Google stop that merged into the camera's stop took its position.
 */
export function driveToCamera(ctx: GoogleCtx, out: readonly WItem[], cam: number, dir: 1 | -1, edges: { left: SilenceEdge; right: SilenceEdge }, move: CameraMove): void {
  const seen = out[cam];
  if (seen?.kind !== 'stop') return;
  const near = (p: LatLng): boolean => haversineMeters(p, seen.position.value) <= SAME_PLACE_METERS;
  // The trips on the way, from the camera's side; the stop next to Google's nearest drive, and the one next to any nearest drive.
  const legs: { t: WTrip; a: WStop; b: WStop; line: number }[] = [];
  let car = seen, any: WStop | null = null, gaps = 0, made = false;
  for (let i = cam + dir; i >= 0 && i < out.length; i += dir) {
    const it = out[i]!;
    if (it.kind === 'stop') { car = it; if (it.src === 'dash') break; continue; }
    if (it.src === 'dash') break; // a run that took the way next to it (SEG-13 c)
    // The drive made for the move (issue #341) ends the way as Google's own does.
    if (isMoveDrive(it)) { any ??= car; made = true; break; }
    if (it.mode === 'drive') {
      any ??= car;
      // Google's nearest own drive already began or ended where the camera saw the car: the Google stops are not the car's.
      if (it.activities.length > 0 || it.lost) { if (near(driveEnd(ctx, it, dir === 1 ? 'from' : 'to'))) return; break; }
      const p = out[i - 1], q = out[i + 1];
      if (p?.kind !== 'stop' || q?.kind !== 'stop') continue;
      gaps += haversineMeters(carAt(p), carAt(q));
      continue;
    }
    const a = out[i - 1], b = out[i + 1];
    if (a?.kind === 'stop' && b?.kind === 'stop') legs.push({ t: it, a, b, line: haversineMeters(carAt(a), carAt(b)) });
  }
  if (near(carAt(car)) || near(carAt(any ?? car))) return;
  const missing = haversineMeters(carAt(car), seen.position.value);
  const isWalk = (t: WTrip): boolean => t.activities.length > 0;
  // Both sides may ask about one walk (issue #341): one question.
  const ask = (t: WTrip, meters: number): void => { if (!t.reviews.some((r) => r.rule === 'SEG-03')) t.reviews.push(gapReview(ctx, 'SEG-03', { start: t.start, end: t.end, position: t.from }, meters)); };
  let drives = legs;
  const over = made ? moveOverrun(out, cam, dir, move) : null;
  if (over?.long || gaps + legs.reduce((sum, l) => sum + l.line, 0) > missing + SAME_PLACE_METERS) {
    // A detour on foot: only a leg that covers the missing way by itself, or the gap into the camera's stop after the silence (issue #332).
    const covers = (l: { a: WStop; b: WStop }): boolean => {
      const [at, far] = dir === 1 ? [l.a, l.b] : [l.b, l.a];
      return near(carAt(at)) && haversineMeters(carAt(far), carAt(car)) <= SAME_PLACE_METERS;
    };
    const one = over?.long ? undefined : legs.find((l) => l.line > SAME_PLACE_METERS && ((gaps === 0 && covers(l)) || (dir === -1 && l === legs[0] && !isWalk(l.t))));
    drives = one ? [one] : [];
    const walks = legs.filter((l) => isWalk(l.t) && l.t.activities.every((i) => ctx.facts.activities[i]!.mode !== DRIVE_MODE));
    if (!one && walks.length > 0 && (over?.long ? over.short : gaps < missing - SAME_PLACE_METERS)) {
      ask(walks.reduce((x, y) => (y.line > x.line ? y : x)).t, missing);
    }
  }
  for (const leg of drives) {
    const { t, a, b, line } = leg;
    const walk = isWalk(t);
    // A drive the user answered "taxi" or "other" about keeps the answer (SEG-12).
    if (walk ? t.activities.some((i) => ctx.facts.activities[i]!.mode === DRIVE_MODE) : t.evidence.every((e) => e.rule !== 'SEG-03')) continue;
    // SEG-16: a gap without time stays in review; a drive with distance needs time.
    if (line < MERGE_DRIVE_METERS || t.end <= t.start) continue;
    // D-89: home up to 800 m away is most likely the car parked near home, so the way stays in review without miles.
    if (line <= GAP_DRIVE_METERS && homeWithOther(typeOfStop(ctx, a).value, typeOfStop(ctx, b).value)) {
      if (walk) ask(t, line);
      continue;
    }
    // The join gave the time between the walk and the camera's record to the camera's stop; the car was on its way then.
    // The stop keeps its order events: those in its time (EVT-01), and those EVT-03 gives it from the walk's first or last 60 s.
    // Without a drive between them one call can hold the walks at both edges.
    const { left, right } = edges, atLeft = walk && t === left.trip && a.src === 'dash', atRight = walk && t === right.trip && b.src === 'dash';
    if (atLeft) t.start = a.end = Math.min(t.start, eventsIn(ctx.events, left.time, t.start + EVENT_EDGE_MS).at(-1)?.time ?? left.time);
    if (atRight) t.end = b.start = Math.max(t.end, eventsIn(ctx.events, t.end - EVENT_EDGE_MS, right.time)[0]?.time ?? right.time);
    if (atLeft || atRight) t.parts = [{ source: 'timeline', start: t.start, end: t.end }];
    t.mode = 'drive'; t.activities = []; t.meters = null; t.noMode = false; t.confidence = REVIEW_CONFIDENCE;
    // SEG-03: raw points that show the move measure it; without them the route is unknown. A walk's points are not the car's.
    const shown = !walk && pointsMove(ctx, a, b) !== null;
    t.route = shown ? null : 'DIST-06';
    t.from = carAt(a); t.to = carAt(b);
    t.evidence = walk ? [] : t.evidence.filter((e) => e.rule !== 'SEG-03');
    t.evidence.push(ev('SEG-03', walk ? `Google shows only a movement without the car between two stops ${distanceText(line)} apart`
      : shown ? 'a gap between two stops, the move shown by raw points' : `a gap between two stops ${distanceText(line)} apart`));
    const fromCam = (a.src === 'dash') === (b.src === 'dash') ? dir === 1 : a.src === 'dash';
    t.evidence.push(ev('SEG-13', `the car moved while the dashcam was silent, and this is on the way ${fromCam ? 'from where the dashcam last saw it' : 'to where the dashcam next saw it'}`));
    if (walk) ask(t, line);
  }
}

/**
 * SEG-13 d (issue #342): the gap drive into the camera's stop `out[cam]` after a silence starts at a stop the driver may have reached
 * on foot. When the walks to it and the gap are a detour, over 150 m longer than the straight way, the car stood where the last drive
 * left it, so the gap drive runs from there. The stop keeps its position.
 */
export function parkBeforeGap(out: readonly WItem[], cam: number): void {
  const seen = out[cam], gap = out[cam - 1], a = out[cam - 2];
  if (seen?.kind !== 'stop' || gap?.kind !== 'trip' || a?.kind !== 'stop' || a.src === 'dash' || a.carryMeters > 0) return;
  if (gap.mode !== 'drive' || gap.src === 'dash' || gap.activities.length > 0 || gap.lost || isMoveDrive(gap)) return;
  if (gap.route === null) return; // raw points show the car's way: they measure it (SEG-03)
  const to = carAt(seen);
  let at: WStop = a, way = haversineMeters(carAt(a), to);
  for (let i = cam - 3; i > 0 && at.src !== 'dash'; i -= 2) {
    const t = out[i] as WTrip, s = out[i - 1] as WStop;
    if (t.mode === 'taxi' || t.awaiting !== null || t.denied) return;
    if (t.mode === 'drive') break;
    if (t.activities.length === 0 || t.noMode || t.untyped) return; // maybe the car: such a way is asked or answered on its own
    way += haversineMeters(s.position.value, at.position.value);
    at = s;
  }
  const left = at.leave ?? carAt(at);
  if (haversineMeters(left, carAt(a)) <= SAME_PLACE_METERS || way <= haversineMeters(left, to) + SAME_PLACE_METERS) return;
  a.car = left;
  a.evidence.push(ev('SEG-13', `the car stood ${distanceText(haversineMeters(left, a.position.value))} away, where the last drive left it: Google shows no drive from there to this stop`));
  gap.route = 'DIST-06';
  gap.from = left;
  gap.evidence.push(ev('SEG-13', `measured from where the last drive left the car, ${distanceText(haversineMeters(left, to))}: the driver came to the stop before it without the car`));
}

/**
 * SEG-18 (D-111, design 0074): the place where a drive of the car ends is the place where its next one starts. When the two are over
 * 150 m apart, less what other movements between them ask or were answered about, one SEG-03 item goes on the movement that joins them
 * best. It adds no miles until answered; "Yes" makes that movement a drive over the missing way. Then the answers apply.
 * D-137 (issue #590): inside a dash session (SES-01, no visit home on the way) the car's path never breaks: the missing way counts without the question.
 * Issue #463: the camera's stops at the two sides of a time between two files are places of the car too. Not its other stops: inside
 * dashcam time SEG-13 decides.
 */
export function followCar(ctx: GoogleCtx, items: readonly WItem[], dashcamTime: readonly TimeRange[]): void {
  const asks: { t: WTrip; a: WStop; b: WStop; r: Review; way: NonNullable<Trip['way']>; meters: number; within: WStop[] }[] = [];
  const zone = ctx.timeZone;
  const leftAt = (s: WStop): LatLng => s.leave ?? carAt(s);
  /** What "Yes" adds: the way by the road map (DIST-12), as the drive is measured then, else the straight line. */
  const adds = (w: NonNullable<Trip['way']>): { meters: number; road: boolean; from: LatLng; to: LatLng } => {
    const r = ctx.map && missingWay(ctx.map.route, w);
    return typeof r === 'object' && r !== null ? { meters: r.meters, road: true, from: r.drawn.from, to: r.drawn.to } : { meters: haversineMeters(w.from, w.to), road: false, from: w.from, to: w.to };
  };
  const same = (x: LatLng, y: LatLng): boolean => x.lat === y.lat && x.lng === y.lng;
  const nameOf = (s: WStop): string => {
    const k = ctx.places.find((x) => x.kind !== 'venue' && placeHolds(x, s.position.value, s.start, s.end));
    return k ? `at ${k.kind === 'home' ? 'home' : k.label} ` : '';
  };
  // The camera's stops beside a time between two files, with the first and the last such time of each: a file may be one stop.
  const cam = new Map<number, { first: number; last: number }>();
  dashcamTime.forEach((d, k) => {
    const next = dashcamTime[k + 1];
    for (const t of next ? [d.end, next.start] : []) {
      const i = items.findIndex((s) => s.kind === 'stop' && s.src === 'dash' && s.start <= t && s.end >= t);
      if (i >= 0) cam.set(i, { first: cam.get(i)?.first ?? t, last: t });
    }
  });
  // Where the car was left: the stop's index, when, and whether a drive ended there or the camera saw the car.
  interface Left { at: number; time: number; drive: boolean }
  let left: Left | null = null;
  let drove: Left | null = null; // the last drive, while nothing after it has asked
  /** Compares the car's place at `left` with its next one, the stop `at`; true when it asks. */
  const check = (at: number, time: number, drive: boolean): boolean => {
    const p = left && items[left.at], q = items[at];
    if (!left || p === q || p?.kind !== 'stop' || q?.kind !== 'stop') return false;
    const from = leftAt(p), to = q.arrive ?? carAt(q);
    const meters = haversineMeters(from, to);
    let known = 0, other = false;
    let on: { t: WTrip; a: WStop; b: WStop; off: number } | null = null;
    for (let k = left.at + 1; k < at; k += 2) {
      const t = items[k] as WTrip, a = items[k - 1] as WStop, b = items[k + 1] as WStop;
      if (b !== q) known += b.carryMeters; // SEG-05: a drive absorbed on the way counts already, in the next drive
      const free = t.awaiting === null && t.activities.length > 0 && t.activities.every((x) => ctx.facts.activities[x]!.mode !== DRIVE_MODE)
        && !t.closed?.length && !t.reviews.some((r) => r.rule === 'SEG-03');
      if (!free) { other = true; known += haversineMeters(carAt(a), carAt(b)); continue; }
      const off = haversineMeters(from, a.position.value) + haversineMeters(b.position.value, to);
      if (!on || off < on.off) on = { t, a, b, off };
    }
    if (!on || meters - known <= SAME_PLACE_METERS) return false;
    const { t, a, b } = on;
    // Beside a movement with its own question or answer "Yes" is about this movement alone, but never more than the missing way.
    const alone = { from: leftAt(a), to: b.arrive ?? carAt(b) };
    const whole = { from, to }, less = known > 0 && haversineMeters(alone.from, alone.to) < meters;
    // D-137. Another movement on the way with its own question or answer, or a drive beside it that waits for a file answer (SRC-07), leaves a doubt, so that still asks.
    const since = left.time, dash = !other && ctx.sessions.some((x) => x.start <= since && time <= x.end)
      && ![items[left.at - 1], items[at + 1]].some((x) => x && inPending(ctx, x))
      && !items.slice(left.at, at + 1).some((x) => x.kind === 'stop' && x.events.length === 0 && ctx.places.some((k) => k.kind === 'home' && placeHolds(k, x.position.value, x.start, x.end)));
    const way: NonNullable<Trip['way']> = { ...(less ? alone : whole), ...(dash ? { dash } : {}), ...(ctx.map && known > 0 ? { or: less ? whole : alone } : {}) }, yes = adds(way);
    // Issue #487: the whole way holds the short drives absorbed on it (SEG-05), so "Yes" takes their meters off the drive that carries them.
    const within = same(yes.from, from) && same(yes.to, to) ? items.slice(left.at + 1, at).filter((x): x is WStop => x.kind === 'stop' && x.carryMeters > 0) : [];
    // With no drive after them they count nowhere yet, so "Yes" adds the whole way. A piece of a split drive gets its share of the distance only in `finish`.
    const counted = items.slice(at + 1).some(isCarDrive) ? within.reduce((n, x) => n + x.carryMeters, 0) : 0;
    const unsure = counted > 0 && within.some((x) => x.pieces !== undefined), road = yes.road ? ' by road' : '';
    const what = unsure ? `adds at most ${distanceText(yes.meters)}${road}, less a short drive on the way that is already counted`
      : `adds ${distanceText(yes.meters - counted)}${road}${counted > 0 ? ` (${distanceText(counted)} of the way is already counted)` : ''}`;
    const key = { start: t.start, end: t.end, position: { lat: t.from.lat, lng: t.from.lng } };
    const s = ctx.movedAt?.(key);
    const seen = s ? ` Your car moved ${distanceText(s.meters ?? 0)} between ${timeIn(s.start, zone, t.start)} and ${timeIn(s.end, zone, t.start)} while the camera was off.` : '';
    const when = (x: number): string => timeIn(x, zone, t.start), far = distanceText(meters);
    const start = drive ? `your next drive starts ${nameOf(q)}at ${when(time)}` : `${left.drive ? 'the camera' : 'it'} next saw it ${nameOf(q)}at ${when(time)}`;
    const said = left.drive ? `Your drive that ended ${nameOf(p)}at ${when(left.time)} left the car ${far} from where ${start}, and the app knows no drive of your car in between.`
      : `The camera last saw your car ${nameOf(p)}at ${when(left.time)}, and ${start}, ${far} away. The app knows no drive of your car in between.`;
    // The camera saw the car in both places, or a silence it moved across: "I did not go anywhere" cannot be right.
    const r: Review = { rule: 'SEG-03', key, ...(s || (!left.drive && !drive) ? { moved: true as const } : {}),
      question: `${said}${seen} Did you drive it there? "Yes" ${what}, the other answers add nothing.` };
    t.reviews = [...t.reviews.filter((x) => x.rule !== 'SEG-09'), r]; // one question about one movement
    t.evidence.push(ev('SEG-18', left.drive && drive ? `the next drive starts ${far} from where the last one ended` : `the car was next ${far} from where it was left, with a time between two dashcam files there`));
    t.confidence = Math.min(t.confidence, REVIEW_CONFIDENCE);
    asks.push({ t, a, b, r, way, meters: yes.meters, within });
    return true;
  };
  items.forEach((it, i) => {
    if (isCarDrive(it)) {
      // D-111: two drives are compared whole when no camera stop between them led to a question (each step may be under 150 m).
      if (!check(i - 1, it.start, true) && drove && drove !== left) { left = drove; check(i - 1, it.start, true); }
      left = drove = { at: i + 1, time: it.end, drive: true };
      return;
    }
    const seen = cam.get(i);
    if (!seen || isCarDrive(items[i - 1]) || isCarDrive(items[i + 1])) return; // beside a drive, the drive says it
    if (check(i, seen.first, false)) drove = null;
    left = { at: i, time: seen.last, drive: false }; // the car was seen here, so what lies before says nothing about its next move
  });
  // An answer to another SEG-03 item, open or closed, is never taken for one of these.
  const all = items.flatMap((t) => (t.kind === 'trip' ? [...t.reviews, ...(t.closed ?? [])].filter((r) => r.rule === 'SEG-03') : []));
  for (const { t, a, b, r, way, meters, within } of asks) {
    const given = applies(ctx.drove, r, all);
    if (!given && (!way.dash || r.about)) continue; // `about`: an answer the camera contradicts
    if (!given || given.drove === 'car') {
      if (!confirmGap(ctx, t, a, b)) { if (given) noTime(r, given, t); continue; }
      t.way = way;
      if (way.dash) t.confidence = DASH_WAY_CONFIDENCE;
      const inWay = { by: t, meters };
      for (const s of within) s.inWay = inWay; // `finish` takes them off, once the shares are final
    }
    if (given) { settle(t, r, given, way.dash ? undefined : { start: t.start, end: t.end }); continue; }
    t.reviews = t.reviews.filter((x) => x !== r);
    t.evidence.push(ev('SEG-18', 'counted without a question: during a dash the car gets from one place to the other only by driving (D-137)'));
  }
}

/** SEG-05 (issue #417): did a drive of the car end where Google says? Not one that waits for an answer, nor a DIST-02 drive, whose end Google displaces. */
function endKnown(ctx: GoogleCtx, t: WItem | undefined): boolean {
  if (t?.kind !== 'trip' || t.mode !== 'drive' || t.awaiting !== null || t.denied || inPending(ctx, t)) return false;
  return !t.activities.some((i) => dist02Applies(ctx.facts.activities[i]!, ctx.facts.points));
}

/**
 * Appends a stop to `out`: after a stop, SEG-04 b or c merges them, else SEG-03 puts a gap trip between; after a
 * trip, SEG-04 a or SEG-05 may make stop, trip, stop one stop.
 */
export function joinStops(ctx: GoogleCtx, out: WItem[], s: WStop): void {
  const last = out[out.length - 1];
  if (last?.kind === 'stop') {
    const rule = mergeRule(ctx, last, s);
    if (rule !== null) { last.evidence.push(ev(rule, 'two stops with nothing between them but noise or missing data')); mergeStops(last, s); return; }
    out.push(gapTrip(ctx, last, s), s);
    return;
  }
  if (last?.kind === 'trip') {
    const before = out[out.length - 2];
    if (before?.kind === 'stop') {
      const drove = isCarDrive(out[out.length - 3]);
      const rule = absorbs(ctx, before, last, s, drove);
      if (rule !== null) {
        out.pop();
        const from = before.leave ?? carAt(before), to = s.arrive ?? carAt(s);
        // A piece of a split drive carries its own path until `finish` knows its share: `meters` may still be the whole drive's (a SEG-07 dwell).
        const absorbed = last.mode !== 'drive' || rule !== 'SEG-05' ? 0
          : last.whole ? pathMeters([from, ...pointsIn(ctx.facts.points, last.start, last.end), to]) : flooredMeters(last.meters, haversineMeters(from, to));
        // DIST-05 (issue #316): the earliest absorbed piece keeps the parent's start, the latest its end. By time: stitching absorbs pieces before the event pass does.
        if (last.whole) {
          if (!last.whole.head || last.start < last.whole.head.time) last.whole.head = { time: last.start, p: from };
          if (!last.whole.tail || last.end >= last.whole.tail.time) last.whole.tail = { time: last.end, p: to };
        }
        before.evidence.push(absorbs(ctx, before, last, s, false) === null ? onFootEvidence(last, from, s.position.value) : ev(rule, 'a short movement between two stops belongs to the stop'));
        if (!last.whole && absorbed > (last.meters ?? absorbed)) before.evidence.push(ev('DIST-03', `Google's distance for that movement, ${distanceText(last.meters!)}, is under the straight line ${distanceText(absorbed)}; that line is carried`));
        // SEG-05 (D-105, issue #417): the drive ended where Google saw no visit, and the way from there to this visit was without the car.
        const parked = last.mode !== 'drive' && !last.noMode && !last.untyped && before.synthetic && !s.synthetic && before.src !== 'dash' && s.src !== 'dash' && !before.split
          && haversineMeters(from, s.position.value) < SHORT_METERS && endKnown(ctx, out[out.length - 2]);
        if (parked) before.evidence.push(ev('SEG-05', `the car stayed where the drive ended, ${distanceText(haversineMeters(from, s.position.value))} from the visit; the drives around this stop are measured to and from there`));
        mergeStops(before, s, absorbed, parked);
        // DIST-05 (issues #318, #321): a piece of a split drive, merged by SEG-04 a too, carries its share of the parent, known once every position is final.
        if (last.whole && last.mode === 'drive') before.pieces = [...(before.pieces ?? []), { trip: last, meters: absorbed }];
        return;
      }
    }
  }
  out.push(s);
}

// ---- The range ----
interface ActC {
  kind: 'act'; idx: number; start: number; end: number; from: LatLng; to: LatLng;
  mode: WTrip['mode']; noMode: boolean; lost: boolean; meters: number | null; prio: number; awaiting: boolean;
  /** SEG-12: the user answered "my own car, camera off" for this drive. */
  ownCar: boolean;
  /** SEG-19, SEG-20: a drive out of a visit or inside a walk, shown by the points; says what showed it. */
  left?: Evidence;
}
interface VisC { kind: 'visit'; idx: number; start: number; end: number; pos: LatLng; prio: number }
type Cand = ActC | VisC;

const modeOf = (m: string | null): WTrip['mode'] =>
  m === DRIVE_MODE ? 'drive' : m === 'WALKING' || m === 'ON_FOOT' ? 'walk' : m === 'CYCLING' ? 'cycle' : 'other';
const lerp = (a: LatLng, b: LatLng, f: number): LatLng => ({ lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f });
const actAt = (a: ActC, t: number): LatLng => (a.end === a.start ? a.from : lerp(a.from, a.to, Math.min(1, Math.max(0, (t - a.start) / (a.end - a.start)))));

function mkStop(c: { start: number; end: number; pos: LatLng; source: 'timeline_visit' | 'timeline_activity' | 'timeline_point'; visit: number | null; synthetic: boolean; why: string }): WStop {
  return {
    kind: 'stop', start: c.start, end: c.end, src: 'google', synthetic: c.synthetic,
    position: { value: c.pos, confidence: POSITION_CONFIDENCE, evidence: [ev('SEG-14', `${c.why} ${fmtPos(c.pos)}`)], source: c.source },
    type: { value: 'stop', confidence: 0.5, evidence: [], place: null },
    visit: c.visit, halt: null, carryMeters: 0, offer: null, offerPoint: false, personal: null, events: [], split: false,
    confidence: c.synthetic ? POSITION_CONFIDENCE : GOOGLE_CONFIDENCE,
    evidence: [ev('SEG-02', c.synthetic ? 'a zero-length stop at the end of a Google activity' : 'a Google visit')], reviews: [],
  };
}

/**
 * SEG-19 (issue #566): the drives the recorded points show inside a Google visit over [s, e]. Points alone are noise during a long
 * stay (D-54), so each needs a second witness: the delivery, near the points away, of an order picked up in this visit before; or, when
 * the points do not come back, a walk that Google starts away from the visit. In time order; each leaves a part of the visit before it.
 */
function drivesOutOf(ctx: GoogleCtx, v: { start: number; end: number; position: LatLng }, s: number, e: number): { start: number; end: number; to: LatLng; why: string }[] {
  const pts = pointsIn(ctx.facts.points, s, e), evs = eventsIn(ctx.events, v.start, e), acts = ctx.facts.activities;
  const away = (p: LatLng): boolean => haversineMeters(p, v.position) > SHORT_METERS;
  // An order event within EVT-03's edge of the drive's end would join the stop there.
  const clear = EVENT_EDGE_MS + 1000;
  const out: ReturnType<typeof drivesOutOf> = [];
  for (let i = 0; i < pts.length; i++) {
    if (!away(pts[i]!)) continue;
    const from = i;
    while (i + 1 < pts.length && away(pts[i + 1]!)) i++;
    const first = pts[from]!, last = pts[i]!, back = pts[i + 1];
    const left = out.at(-1)?.end ?? s, limit = back?.time ?? e;
    // The latest moment the driver was still there: a point near the visit or a pickup.
    const there = Math.max(left, pts[from - 1]?.time ?? s, ...evs.filter((x) => x.kind === 'pickup' && x.time <= first.time).map((x) => x.time));
    if (haversineMeters(v.position, first) <= WALK_MPS * ((first.time - there) / 1000)) continue; // as slow as a walk
    // Google may also show a stay at the customer during this visit: the car came back after it.
    const stays = ctx.facts.visits.filter((x) => x.start > there && x.start <= last.time + HOLE_MS && x.end < limit && away(x.position));
    const leaves = first.time - travelMs(v.position, first), home = Math.max(last.time + travelMs(last, v.position), ...stays.map((x) => x.end + travelMs(x.position, v.position)));
    const given = evs.filter((x) => x.kind === 'delivery' && x.time > there && x.time <= limit
      && evs.some((p) => p.kind === 'pickup' && p.order === x.order && p.time <= there) && x.time >= leaves - EVENT_EDGE_MS && x.time <= home + EVENT_EDGE_MS);
    // What Google shows after the visit; when it starts away from it, the car did not come back.
    // Not where the camera's time cuts the visit: Google shows it going on there.
    const inside = back !== undefined || e < v.end;
    const act = inside ? undefined : acts.find((a) => a.start > e - HOLE_MS), stay = inside ? undefined : ctx.facts.visits.find((x) => x.start > e - HOLE_MS && x.start <= (act?.start ?? Infinity));
    const next = stay ? { start: stay.start, at: stay.position } : act && { start: act.start, at: act.from };
    const gone = next !== undefined && away(next.at), touches = next !== undefined && next.start < e + HOLE_MS;
    const walks = gone && touches && !stay && act!.mode !== null && modeOf(act!.mode) !== 'drive';
    if (given.length === 0 && !walks) continue;
    const start = Math.max(there, Math.min(leaves, (given[0]?.time ?? Infinity) - clear));
    if (given.length > 0 && given[0]!.time - start < clear) continue;
    let end = e, to: LatLng = gone && touches ? next.at : last;
    const done = given.at(-1)?.time;
    if (!gone && done !== undefined) {
      end = Math.min(Math.max(home, done + clear), limit, ...evs.filter((x) => x.kind === 'pickup' && x.time > done).map((x) => x.time));
      to = v.position;
      if (end - done < clear || end >= e) continue;
    }
    if (start <= left || acts.some((a) => a.start < end && a.end > start)) continue;
    out.push({ start, end, to, why: `the points show the car up to ${distanceText(Math.max(...pts.slice(from, i + 1).map((p) => haversineMeters(p, v.position))))} away during Google's visit, ${given.length > 0 ? 'around the delivery of an order picked up there' : 'and Google starts the next walk away from it'}` });
  }
  return out;
}

/**
 * SEG-20 (issue #597): the drives hidden inside a Google walk over [s, e]: runs of steps between its points at HIDDEN_MPS or faster, with
 * HIDDEN_METERS between their ends. In time order. Not where Google shows anything else then: the points are that record's.
 * Between two of them the points are at a walk's pace, so a drive that starts within a mile (SEG-06's limit) of where the last one ended starts
 * at the car, which stood there.
 */
function drivesInside(ctx: GoogleCtx, a: Activity, s: number, e: number): { start: number; end: number; from: LatLng; to: LatLng; why: string }[] {
  const { facts } = ctx;
  // Google's own ends count only where the range does not cut the walk, and not within a minute of a point: Google can put an end of a walk over 1 km from a point 2 s away.
  const pts = pointsIn(facts.points, s, e);
  const steps: TimedPoint[] = [...(s === a.start && !(pts[0] && pts[0].time - s < MINUTE_MS) ? [{ ...a.from, time: s }] : []), ...pts,
    ...(e === a.end && !(pts.length > 0 && e - pts.at(-1)!.time < MINUTE_MS) ? [{ ...a.to, time: e }] : [])];
  const fast = (i: number): boolean => i < steps.length && haversineMeters(steps[i - 1]!, steps[i]!) >= HIDDEN_MPS * (Math.max(PATH_TIME_STEP_MS, steps[i]!.time - steps[i - 1]!.time) / 1000);
  const out: ReturnType<typeof drivesInside> = [];
  for (let i = 1; i < steps.length; i++) {
    if (!fast(i)) continue;
    const first = steps[i - 1]!, step = i;
    while (fast(i + 1)) i++;
    const last = steps[i]!, meters = haversineMeters(first, last);
    if (meters < HIDDEN_METERS) continue;
    // One stray point: a single step away, and the next point is back.
    if (i === step && steps[i + 1] && haversineMeters(first, steps[i + 1]!) < HIDDEN_METERS) continue;
    const during = (x: TimeRange): boolean => x.start < last.time && x.end > first.time;
    if (facts.activities.some((x) => x !== a && during(x)) || facts.visits.some(during)) continue;
    const car = out.at(-1)?.to, atCar = car !== undefined && haversineMeters(car, first) <= LOST_MIN_METERS;
    // `first` is then a point on foot, so the drive starts after it and its distance does not run through it.
    out.push({ start: first.time + (atCar ? 1000 : 0), end: last.time, from: atCar ? car : first, to: last, why: `Google shows one walk here, but its points go ${distanceText(meters)} in ${Math.round((last.time - first.time) / MINUTE_MS)} min, too fast for a walk` });
  }
  return out;
}

/**
 * SEG-02 to SEG-10 over the facts clipped to one range. The result alternates stop and trip; it starts or ends
 * with a trip only at a side that meets the dashcam ("seam"), where the build joins it.
 */
export function buildGoogleRange(spec: RangeSpec, ctx: GoogleCtx): WItem[] {
  const { facts } = ctx;
  const { start: rs, end: re } = spec;
  const pts = pointsIn(facts.points, rs, re);
  const answerFor = (a: Activity) => driveAnswer(ctx.drives, a);

  // SEG-12 (D-91, D-96): over the time of a disputed drive, or of one that waits beside a taxi, an answered drive wins, and one with no answer never counts instead of it.
  const waitingActs = [...(spec.disputed ?? []), ...(spec.besideTaxi ?? [])].map((i) => facts.activities[i]!);
  const driveRank = (a: Activity, idx: number, disputed: boolean, answered: boolean): number =>
    disputed ? 2.5 : spec.besideTaxi?.has(idx) ? 2.45 : !answered && waitingActs.some((d) => d.start < a.end && d.end > a.start) ? 2.4 : 3;

  // Clip the facts.
  const cands: Cand[] = [];
  facts.activities.forEach((a, idx) => {
    const s = Math.max(a.start, rs), e = Math.min(a.end, re);
    if (e <= s || spec.leftOut?.has(idx)) return;
    const drive = a.mode === DRIVE_MODE;
    // SEG-13 b: a drive that reaches at most 3 min into the range from a closed side is cut off.
    if (drive && spec.leftClosed && a.start < rs && a.end <= rs + CUT_MS) return;
    if (drive && spec.rightClosed && a.end > re && a.start >= re - CUT_MS) return;
    const whole = s === a.start && e === a.end;
    const disputed = drive && spec.disputed?.has(idx) === true;
    const ans = drive && !disputed ? answerFor(a) : undefined;
    const mode: WTrip['mode'] = ans ? (ans.answer === 'own_car' ? 'drive' : ans.answer) : modeOf(a.mode);
    const c: ActC = {
      kind: 'act', idx, start: s, end: e, from: a.from, to: a.to, mode, noMode: a.mode === null, lost: false,
      meters: whole ? googleMeters(a, facts.points, a.from, a.to) : null,
      prio: drive ? driveRank(a, idx, disputed, ans !== undefined) : 1, awaiting: disputed || (drive && (spec.awaiting.has(idx) || spec.besideTaxi?.has(idx) === true) && !ans), ownCar: ans?.answer === 'own_car',
    };
    if (!whole) { c.from = s === a.start ? a.from : actAt({ ...c, from: a.from, to: a.to, start: a.start, end: a.end }, s); c.to = e === a.end ? a.to : actAt({ ...c, from: a.from, to: a.to, start: a.start, end: a.end }, e); }
    // SEG-20: a walk that hides drives becomes the drives and the time on foot around them.
    const hidden = spec.outside && mode === 'walk' ? drivesInside(ctx, a, s, e) : [];
    let at = { time: s, p: c.from };
    for (const d of hidden) {
      if (d.start > at.time) cands.push({ ...c, start: at.time, end: d.start, from: at.p, to: d.from, meters: null });
      cands.push({ ...c, idx: -1, start: d.start, end: d.end, from: d.from, to: d.to, mode: 'drive', lost: true, left: ev('SEG-20', d.why), meters: null });
      at = { time: d.end, p: d.to };
    }
    if (hidden.length === 0) cands.push(c);
    else if (e > at.time) cands.push({ ...c, start: at.time, from: at.p, meters: null });
  });
  const stays: { v: TimelineFacts['visits'][number]; idx: number; start: number; end: number }[] = [];
  facts.visits.forEach((v, idx) => {
    const s = Math.max(v.start, rs);
    let e = Math.min(v.end, re);
    // SEG-13 b (D-43): the mirror of the closed-side cut, at the right side only (where the camera starts up). A Google stop that reaches a side where the dashcam saw the car
    // elsewhere lags behind the car (the camera was acquiring GPS): it ends 3 min before that side.
    if (v.end >= re && spec.rightFix && haversineMeters(v.position, spec.rightFix) > MOVED_METERS) e = Math.min(e, re - CUT_MS);
    if (e > s) stays.push({ v, idx, start: s, end: e });
  });
  // SEG-19: the car left during a visit. Every visit at that place is cut, since Google often records two there at once; a stay elsewhere is not.
  const left: { start: number; end: number; from: LatLng }[] = [];
  for (const { v, start, end } of spec.outside ? stays : []) {
    for (const d of drivesOutOf(ctx, v, start, end)) {
      if (left.some((x) => x.start < d.end && x.end > d.start)) continue;
      left.push({ start: d.start, end: d.end, from: v.position });
      cands.push({ kind: 'act', idx: -1, start: d.start, end: d.end, from: v.position, to: d.to, mode: 'drive', noMode: false, lost: true, left: ev('SEG-19', d.why), meters: null, prio: 1, awaiting: false, ownCar: false });
    }
  }
  left.sort((a, b) => a.start - b.start);
  for (const { v, idx, start, end } of stays) {
    let s = start;
    for (const d of left) {
      if (d.start >= end || d.end <= s || haversineMeters(d.from, v.position) > SHORT_METERS) continue;
      if (d.start > s) cands.push({ kind: 'visit', idx, start: s, end: d.start, pos: v.position, prio: 2 });
      s = d.end;
    }
    if (end > s) cands.push({ kind: 'visit', idx, start: s, end, pos: v.position, prio: 2 });
  }
  // SEG-06: consecutive points 10 min or more and over 1 mile apart, with no activity over that time and no
  // visit holding both, mean the driver moved. It covers only time no visit covers (issue #97): it ranks below a
  // visit in the SEG-02 order, and needs no rank against other movement, which it never overlaps. When visits
  // cover all of its time it keeps a drive's rank, so the movement still becomes a SEG-06 drive, not a SEG-03 gap.
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i - 1]!, q = pts[i]!;
    if (q.time - p.time < LOST_MIN_MS || haversineMeters(p, q) <= LOST_MIN_METERS) continue;
    if (facts.activities.some((a) => a.start < q.time && a.end > p.time)) continue;
    if (facts.visits.some((v) => v.start <= p.time && v.end >= q.time)) continue;
    let covered = p.time; // visits cover [p.time, covered) without a hole
    for (const v of [...facts.visits].sort((x, y) => x.start - y.start)) if (v.start <= covered && v.end > covered) covered = v.end;
    cands.push({ kind: 'act', idx: -1, start: p.time, end: q.time, from: p, to: q, mode: 'drive', noMode: false, lost: true, meters: null, prio: covered < q.time ? 1 : 3, awaiting: false, ownCar: false });
  }

  // SEG-02: at each instant a Google drive wins over a visit and a visit over other movement and lost movement.
  const sorted = [...cands].sort((x, y) => x.start - y.start || y.end - x.end);
  const times = [...new Set(sorted.flatMap((c) => [c.start, c.end]))].sort((x, y) => x - y);
  const pieces: { c: Cand; start: number; end: number }[] = [];
  // The start of the whole drive or stop, also where this range clips it: the later drive starts where the earlier one ends (SEG-17).
  const began = (c: Cand): number => (c.idx < 0 ? c : c.kind === 'act' ? facts.activities[c.idx]! : facts.visits[c.idx]!).start;
  let active: Cand[] = [];
  let next = 0;
  for (let i = 0; i + 1 < times.length; i++) {
    const t = times[i]!, t2 = times[i + 1]!;
    while (next < sorted.length && sorted[next]!.start <= t) active.push(sorted[next++]!);
    active = active.filter((c) => c.end > t);
    let win: Cand | undefined;
    for (const c of active) if (!win || c.prio > win.prio || (c.prio === win.prio && (began(c) < began(win) || (began(c) === began(win) && c.end > win.end)))) win = c;
    if (!win) continue;
    const lastP = pieces[pieces.length - 1];
    if (lastP && lastP.c === win && lastP.end === t) lastP.end = t2; else pieces.push({ c: win, start: t, end: t2 });
  }

  // Candidates in order, with zero-length stops at activity ends that have no visit (SEG-02) and Q1 (D-37).
  const seq: WItem[] = [];
  const stopFor = (t: number, pos: LatLng, why: string) => mkStop({ start: t, end: t, pos, source: 'timeline_activity', visit: null, synthetic: true, why });
  const tripOf = (c: ActC, start: number, end: number): WTrip => ({
    kind: 'trip', start, end, mode: c.mode, src: 'google', parts: [{ source: 'timeline', start, end }],
    activities: c.idx >= 0 ? [c.idx] : [], route: c.lost && !c.left ? 'DIST-06' : null, awaiting: c.awaiting ? 'SEG-12' : null, carryInMeters: 0, offerAt: null, distance: null, category: null, chain: null, vehicle: null,
    confidence: c.left ? LEFT_CONFIDENCE : c.lost || c.awaiting ? REVIEW_CONFIDENCE : GOOGLE_CONFIDENCE,
    evidence: [c.left ?? ev(c.lost ? 'SEG-06' : 'SEG-02', c.lost ? 'consecutive raw points far apart in time and space: the driver moved' : 'a Google activity')],
    reviews: [], from: actAt(c, start), to: actAt(c, end), noMode: c.noMode, lost: c.lost, meters: c.meters,
    ...(spec.kept?.has(c.idx) ? { kept: true } : {}), ...(c.left ? { left: c.left.rule === 'SEG-20' ? 'walk' : 'visit' } : {}),
  });
  // SEG-12: the one place that records an own-car answer; VEH-04 reads it so such a drive is never silently taxi.
  const withAnswer = (t: WTrip, c: ActC): WTrip => { if (c.ownCar) t.evidence.push(ev('SEG-12', SEG12_ANSWERED)); return t; };
  const lost = new Map(pieces.flatMap((p) => (p.c.kind === 'act' && p.c.lost && !p.c.left ? [[p, gapReview(ctx, 'SEG-06', { start: p.start, end: p.end, position: p.c.from }, haversineMeters(p.c.from, p.c.to), p.c.prio === 3)] as const] : [])));
  for (const p of pieces) {
    const c = p.c;
    if (c.kind === 'visit') {
      const before = seq[seq.length - 1];
      if (before?.kind === 'trip' && p.start > before.end) {
        // SEG-03's 60 s tolerance: a smaller hole counts as touching, and the visit starts when the trip ends.
        if (p.start - before.end >= HOLE_MS) seq.push(stopFor(before.end, before.to, 'the end of the activity'));
        else p.start = before.end;
      }
      seq.push(mkStop({ start: p.start, end: p.end, pos: c.pos, source: 'timeline_visit', visit: c.idx, synthetic: false, why: 'the Google visit' }));
      continue;
    }
    const trip = withAnswer(tripOf(c, p.start, p.end), c);
    if (c.lost && !c.left) {
      const r = lost.get(p)!;
      trip.reviews.push(r);
      // Design 0071: answered here, before D-37 (1) joins it, so a denied piece takes no Google drive with it.
      const a = applies(ctx.drove, r, [...lost.values()]);
      if (a) { settle(trip, r, a, r.key); if (a.drove !== 'car') trip.denied = true; }
    }
    if (c.awaiting && !spec.disputed?.has(c.idx)) trip.reviews.push({ rule: 'SEG-12', question: driveQuestion(facts.activities[c.idx]!, spec.why?.(c.idx) ?? WHY_EDGE, ctx.timeZone), key: { start: facts.activities[c.idx]!.start, end: facts.activities[c.idx]!.end } }); // the whole drive's time, not the part in this range: an answer matches on it (issue #377)
    const last = seq[seq.length - 1];
    if (last?.kind === 'trip') {
      if (last.mode === trip.mode && p.start <= last.end && last.awaiting === trip.awaiting && !last.denied && !trip.denied && last.left !== 'walk' && trip.left !== 'walk') {
        // Q1 (D-37): the same mode back to back with no visit between is one trip. Not a SEG-20 drive: Google's distance for the other would stand for both.
        // SEG-09: joined to a movement whose type is known, only the untyped time asks "did you drive?".
        if (last.noMode !== trip.noMode || last.untyped) last.untyped = [...untypedOf(last), ...untypedOf(trip)];
        last.parts = tileParts([...last.parts, ...trip.parts]);
        last.end = trip.end; last.to = trip.to;
        if (c.idx < 0 || !last.activities.includes(c.idx)) { // a second piece of one drive (around a disputed one) adds its distance once
          last.activities.push(...trip.activities);
          last.meters = last.meters !== null && trip.meters !== null ? last.meters + trip.meters : null;
        }
        last.reviews.push(...trip.reviews.filter((r) => !last.reviews.some((x) => x.rule === r.rule && x.key.start === r.key.start && x.key.end === r.key.end))); // two pieces of one waiting drive ask once
        last.noMode = last.noMode || trip.noMode; last.lost = last.lost && trip.lost;
        if (!trip.lost) delete last.left; // SEG-19, SEG-20: the joined drive holds Google's own way
        if (trip.kept) last.kept = true;
        if (trip.guessed) last.guessed = [...(last.guessed ?? []), ...trip.guessed];
        if (trip.closed) { last.closed = [...(last.closed ?? []), ...trip.closed]; last.evidence.push(...trip.evidence.filter((e) => e.rule === 'SEG-06')); }
        continue;
      }
      // SEG-17 (e): a counted drive that cuts a waiting one short starts at its own point: a point read off the waiting drive would move miles from one to the other.
      const cutShort = last.awaiting !== null && trip.awaiting === null && p.start <= last.end && facts.activities[last.activities.at(-1)!]!.end > last.end;
      seq.push(cutShort ? stopFor(last.end, trip.from, 'the start of the activity') : stopFor(last.end, last.to, 'the end of the activity'));
      if (p.start > last.end) seq.push(stopFor(p.start, trip.from, 'the start of the activity'));
    } else if (!last) {
      if (spec.left === 'data') seq.push(stopFor(p.start, trip.from, 'the start of the activity'));
    } else if (last.kind === 'stop' && p.start > last.end && p.start - last.end < HOLE_MS) {
      last.end = p.start; // a hole under 60 s counts as touching
    } else if (last.kind === 'stop' && p.start > last.end) {
      // SEG-02: an activity that does not touch the visit before it gets a zero-length stop at its start point;
      // the sweep merges it (SEG-04 b) or joins it with a reviewed gap trip (SEG-03).
      seq.push(stopFor(p.start, trip.from, 'the start of the activity'));
    }
    seq.push(trip);
  }
  const tail = seq[seq.length - 1];
  if (tail?.kind === 'trip' && spec.right === 'data') seq.push(stopFor(tail.end, tail.to, 'the end of the activity'));

  // The sweep: merges, absorption, gap trips.
  const out: WItem[] = [];
  for (const it of seq) {
    if (it.kind === 'trip') out.push(it);
    else joinStops(ctx, out, it);
  }

  // SEG-07, then SEG-08 on a drive SEG-07 left whole (issue #228), each through splitTrip.
  let items: Item[] = out;
  for (let i = 0; i < items.length; ) {
    const t = items[i] as WItem;
    if (t.kind !== 'trip' || t.mode !== 'drive' || t.lost) { i++; continue; }
    const skip: TimeRange[] = [];
    const split = splitDwell(ctx, items, i, t, skip) ?? (t.activities.length === 1 ? splitLoop(ctx, items, i, t, skip) : null);
    if (split) { items = split; i += 3; } else i++;
  }
  // SEG-15 on every drive piece left by SEG-07 and SEG-08.
  for (let i = 0; i < items.length; i++) {
    const t = items[i] as WItem;
    if (t.kind === 'trip' && t.mode === 'drive' && !t.lost) items = trimEdges(ctx, items, i, t) ?? items;
  }
  return items as WItem[];
}

/** SEG-09: the untyped movements of a Google trip, before the next one joins it. */
const untypedOf = (t: WTrip): Untyped[] => t.untyped ?? (t.noMode ? [{ start: t.start, end: t.end, from: t.from, to: t.to, meters: t.meters, activities: [...t.activities] }] : []);

/** Parts of a merged trip: contiguous, from `start` to `end`, no overlaps. */
function tileParts(parts: WTrip['parts']): WTrip['parts'] {
  const out: WTrip['parts'] = [];
  for (const p of parts) {
    const last = out[out.length - 1];
    if (last && last.source === 'timeline' && p.source === 'timeline') last.end = Math.max(last.end, p.end);
    else out.push({ ...p });
  }
  return out;
}

// ---- SEG-08 ----
function stopAt(t: number, pos: LatLng, source: 'timeline_point', why: string, rule: string): WStop {
  const s = mkStop({ start: t, end: t, pos, source, visit: null, synthetic: true, why });
  s.confidence = REVIEW_CONFIDENCE;
  s.evidence = [ev(rule, why)];
  return s;
}

/**
 * SEG-14: the positions of the stops on both sides of trip `i`. A range that ends in this trip (it meets the dashcam
 * side, SEG-13 c) has no stop there yet: that end is the trip's own point.
 */
function endStops(items: readonly Item[], i: number, t: WTrip): [LatLng, LatLng] {
  const end = (k: number, own: LatLng): LatLng => (items[k]?.kind === 'stop' ? (items[k] as Stop).position.value : own);
  return [end(i - 1, t.from), end(i + 1, t.to)];
}

/** SEG-08: a drive that starts and ends at one place with DIST-02's distance is split at the waypoint nearest a known place. */
function splitLoop(ctx: GoogleCtx, items: readonly Item[], i: number, t: WTrip, skip: readonly TimeRange[]): Item[] | null {
  const a = ctx.facts.activities[t.activities[0]!]!;
  if (t.parts.length !== 1 || t.start !== a.start || t.end !== a.end) return null;
  // SEG-14: "the same place" and "the ends" are the end stops' positions, not Google's activity endpoints (issue #103).
  const [from, to] = endStops(items, i, t);
  if (haversineMeters(from, to) >= LOOP_METERS || !dist02Applies(a, ctx.facts.points)) return null;
  let best: { p: PathPoint; d: number; k: KnownPlace } | null = null;
  for (const p of pointsIn(ctx.facts.points, t.start, t.end)) {
    if (skip.some((w) => p.time >= w.start && p.time <= w.end)) continue; // SEG-08: not inside a stay SEG-07 rejected (design 0048)
    if (haversineMeters(p, from) <= LOOP_END_METERS || haversineMeters(p, to) <= LOOP_END_METERS) continue;
    for (const k of ctx.places) {
      if (!placeHolds(k, p, p.time, p.time)) continue; // LOC-01: a home only within its window (issue #85)
      const d = haversineMeters(p, k.center);
      if (!best || d < best.d) best = { p, d, k };
    }
  }
  if (!best) return null;
  const key = { start: best.p.time, end: best.p.time, position: { lat: best.p.lat, lng: best.p.lng } };
  // Design 0071: "No, it was one drive" keeps the loop whole; the next nearest place is not tried.
  if (ctx.noStops.some((n) => n.rule === 'SEG-08' && keptKeyMatches(n, key))) {
    t.evidence = [...t.evidence, ev('SEG-08', `no stop at ${best.k.label} at ${new Date(key.start).toISOString()}, by your answer (${ONE_DRIVE})`)];
    t.closed = [...(t.closed ?? []), { rule: 'SEG-08', key }];
    return null;
  }
  const stop = stopAt(best.p.time, best.p, 'timeline_point', 'the drive passes a known place; split at the nearest waypoint (zero duration)', 'SEG-08');
  stop.reviews.push({ rule: 'SEG-08', question: `This round trip passed ${best.k.kind === 'home' ? 'your home' : best.k.label} at ${timeIn(key.start, ctx.timeZone, key.start)}. Did you stop there?`, key });
  return splitTrip(items, i, stop);
}

// ---- SEG-07 and SEG-15 ----
type Vertex = LatLng & { time: number };
/** SEG-07, SEG-15: a step between two waypoints is stationary when it is at most 3 mph. */
const still = (a: Vertex, b: Vertex): boolean => {
  const dt = (b.time - a.time) / 1000;
  return dt > 0 && haversineMeters(a, b) / dt <= DWELL_MAX_MPS;
};
/** SEG-07 a, SEG-13 e, SEG-15 (issue #135): the time to drive the straight line at a city speed of 25 mph. */
export const travelMs = (a: LatLng, b: LatLng): number => Math.round((haversineMeters(a, b) / GAP_CITY_MPS) * 1000);

/** SEG-07 a, SEG-13 e, SEG-15 (issue #228, D-68): is `p` at a known place (a home within its validity window, or a labeled place) during [start, end]? */
export const knownPlaceAt = (places: readonly KnownPlace[], p: LatLng, start: number, end: number): KnownPlace | undefined =>
  places.find((k) => (k.kind === 'home' || k.kind === 'place') && placeHolds(k, p, start, end));

/**
 * SEG-15 (start side) and SEG-13 e (issue #228): when the car left the stop at `v[0]`. `v` runs from the stop through
 * the vertices after it. The car stood while each vertex lies within 200 m of the stop and each step is at most 3 mph
 * (two vertices at one instant count as standing). `k` is the last vertex of that walk. After it the next vertex is
 * away: when `gap(k)` allows, the car left shortly before it, at 25 mph over the straight line from the last vertex at
 * the stop and never before that vertex (issue #135); otherwise it left at the last vertex.
 */
export function walkToDeparture(v: readonly Vertex[], stop: LatLng, gap: (k: number) => boolean): { k: number; at: number } {
  let k = 0;
  while (k + 1 < v.length && haversineMeters(v[k + 1]!, stop) <= DWELL_END_METERS && (v[k]!.time === v[k + 1]!.time || still(v[k]!, v[k + 1]!))) k++;
  const last = v[k]!, next = v[k + 1];
  return { k, at: next && gap(k) ? Math.max(last.time, next.time - travelMs(last, next)) : last.time };
}

/**
 * SEG-15 (issue #121): a stationary period of 20 min (5 min at a known place, issue #228) at the start or end of a drive, within 200 m of that
 * end's stop, belongs to the stop: the trip starts at the period's last waypoint (or ends at its first), or, when a
 * gap with no points follows and the next point is already away, shortly before that point (issue #135). The stop
 * grows to meet it, so the sequence stays a tiling. No review: the raw points decide (Kirill, 2026-12-09, #74).
 */
function trimEdges(ctx: GoogleCtx, items: readonly Item[], i: number, t: WTrip): Item[] | null {
  const before = items[i - 1], after = items[i + 1];
  const wp = pointsIn(ctx.facts.points, t.start, t.end);
  if (wp.length === 0) return null;
  const [from, to] = endStops(items, i, t);
  const near = (p: Vertex, e: LatLng) => haversineMeters(p, e) <= DWELL_END_METERS;
  // The stop itself, at the trip's start or end, is the first vertex of the walk: a phone logs few points while
  // standing, so the period runs from the trip's edge, not from its first waypoint.
  const anchor = (e: LatLng, time: number): PathPoint => ({ ...wp[0]!, lat: e.lat, lng: e.lng, time });
  // Two vertices at one instant, both near the stop (a waypoint on the trip's edge), stay put.
  const stays = (a: Vertex, b: Vertex) => a.time === b.time || still(a, b);
  // A point is moving when the step to (or from) its neighbour is faster than standing; a gap with no movement on
  // either side cannot tell when the car left, so it stays as it is.
  const moving = (a: Vertex, b: Vertex) => a.time !== b.time && !still(a, b);
  // Issue #228: the standing minimum, and the gap's, are 5 min when the stop lies at a known place.
  const minAt = (e: LatLng, time: number) => (knownPlaceAt(ctx.places, e, time, time) ? KNOWN_DWELL_MIN_MS : DWELL_MIN_MS);
  let start = t.start, end = t.end, leftInGap = false, cameInGap = false;
  if (before?.kind === 'stop') {
    const min = minAt(from, t.start);
    const v = [anchor(from, t.start), ...wp];
    // Issue #135: after standing at the stop the points stop, and the next one is already away and moving: the car
    // left shortly before it, at a city speed over the straight line, never before the last point at the stop.
    const { k, at: s } = walkToDeparture(v, from, (k) => {
      const next = v[k + 1]!;
      return v[k]!.time > t.start && !near(next, from) && next.time - v[k]!.time >= min && moving(next, v[k + 2] ?? anchor(to, t.end));
    });
    if (s - t.start >= min) { start = s; leftInGap = s > v[k]!.time; }
  }
  if (after?.kind === 'stop') {
    const min = minAt(to, t.end);
    const v = [...wp, anchor(to, t.end)];
    let k = v.length - 1;
    while (k > 0 && near(v[k - 1]!, to) && stays(v[k - 1]!, v[k]!)) k--;
    // Issue #135, mirrored: a gap before the first point at the stop, after a point away and moving: the car arrived
    // shortly after that point.
    const first = v[k]!, prev = v[k - 1];
    let e = first.time;
    if (first.time < t.end && prev && !near(prev, to) && first.time - prev.time >= min && moving(v[k - 2] ?? anchor(from, t.start), prev)) {
      e = Math.min(first.time, prev.time + travelMs(prev, first));
    }
    if (t.end - e >= min) { end = e; cameInGap = e < first.time; }
  }
  // A drive whose points never leave its stops stays as it is (nothing shows when it moved).
  if ((start === t.start && end === t.end) || start >= end) return null;
  const mins = (ms: number) => Math.round(ms / MINUTE_MS);
  const trip = clipTrip(t, start, end);
  // Reviews stay: their keys are the activity's times, which answers match on (a SEG-12 question must survive).
  trip.reviews = [...t.reviews];
  // DIST-05: the trip is measured as a part of the drive as built; the time cut off is recorded on that drive, for
  // every piece of it, because it carries no distance under a DIST-01 total (issue #124).
  const whole = parentOf(t);
  addStanding(whole, { start: t.start, end: start }, { start: end, end: t.end });
  trip.whole = whole;
  const cut = [start > t.start ? `${mins(start - t.start)} min at the start` : '', end < t.end ? `${mins(t.end - end)} min at the end` : ''].filter(Boolean).join(' and ');
  const gap = [leftInGap ? 'the departure' : '', cameInGap ? 'the arrival' : ''].filter(Boolean).join(' and ');
  const placed = gap ? `; ${gap} fell in a gap with no points, placed at 25 mph over the straight line to the nearest point away` : '';
  trip.evidence.push(ev('SEG-15', `the car stood at its stop for ${cut} of the Google drive; that time belongs to the stop${placed}`));
  const out = [...items];
  out[i] = trip;
  if (start > t.start) {
    const s = before as WStop;
    out[i - 1] = { ...s, end: start, evidence: [...s.evidence, ev('SEG-15', `the car stood here ${mins(start - t.start)} min into the Google drive after it`)] };
  }
  if (end < t.end) {
    const s = after as WStop;
    out[i + 1] = { ...s, start: end, evidence: [...s.evidence, ev('SEG-15', `the car stood here for the last ${mins(t.end - end)} min of the Google drive before it`)] };
  }
  return out;
}

/**
 * SEG-07: a drive with a stationary period becomes trip, stop, trip (issue #228, D-68). (a) At a known place: the
 * consecutive waypoints inside it, one being enough, stretched into the gaps on both sides at 25 mph (as SEG-15's gap
 * clause), from 5 min, in a drive of any length. (b) Elsewhere: 3 mph steps for 15 min, in a drive of 15 min or more (issue #244);
 * one that reaches the drive's start or end gives the way there its time and keeps at least 5 min (issue #309).
 * Only the longest period; a (b) period that overlaps an (a) period does not count. `skip` receives the windows of the
 * periods the user rejected (design 0048), for SEG-08.
 */
function splitDwell(ctx: GoogleCtx, items: readonly Item[], i: number, t: WTrip, skip: TimeRange[]): Item[] | null {
  const wp = pointsIn(ctx.facts.points, t.start, t.end);
  // SEG-14: "both end stops" are the stops' positions, not Google's activity endpoints (issue #94).
  const ends = endStops(items, i, t);
  const ok = (k: number) => ends.every((e) => haversineMeters(wp[k]!, e) > DWELL_END_METERS);
  interface Period { from: number; to: number; start: number; end: number; place?: KnownPlace; gap: boolean; atStart?: boolean; atEnd?: boolean; /** The stay's own waypoint times, before it gave any. */ seen?: TimeRange }
  const periods: Period[] = [];
  // SEG-07 (a)
  for (let k = 0; k < wp.length; ) {
    const place = ok(k) ? knownPlaceAt(ctx.places, wp[k]!, wp[k]!.time, wp[k]!.time) : undefined;
    if (!place) { k++; continue; }
    let j = k;
    while (j + 1 < wp.length && ok(j + 1) && placeHolds(place, wp[j + 1]!, wp[j + 1]!.time, wp[j + 1]!.time)) j++;
    const prev = wp[k - 1], next = wp[j + 1];
    // Stretch into a side's gap only when that gap is 5 min or more (design 0046): slow traffic is no stay.
    const before = prev?.time ?? t.start, after = next?.time ?? t.end;
    const start = wp[k]!.time - before >= KNOWN_DWELL_MIN_MS ? Math.min(wp[k]!.time, before + travelMs(prev ?? ends[0], wp[k]!)) : wp[k]!.time;
    const end = after - wp[j]!.time >= KNOWN_DWELL_MIN_MS ? Math.max(wp[j]!.time, after - travelMs(wp[j]!, next ?? ends[1])) : wp[j]!.time;
    if (end - start >= KNOWN_DWELL_MIN_MS && start > t.start && end < t.end) periods.push({ from: k, to: j, start, end, place, gap: start < wp[k]!.time || end > wp[j]!.time });
    k = j + 1;
  }
  // SEG-07 (b): only in a drive of 15 min or more, and only where no (a) period lies.
  if (t.end - t.start >= AWAY_DWELL_MIN_MS) {
    const known = periods.length;
    let from = -1;
    const flush = (to: number) => {
      if (from < 0 || to <= from || wp[to]!.time - wp[from]!.time < AWAY_DWELL_MIN_MS) return;
      const seen = { start: wp[from]!.time, end: wp[to]!.time };
      if (periods.slice(0, known).some((a) => a.start < seen.end && a.end > seen.start)) return;
      // Issue #309: a stay that reaches the drive's start or end gives the way to it or from it its time, at 25 mph (SEG-01). It keeps
      // at least 5 min, so the stop and its question never disappear, and its order events (SEG-16).
      const atStart = seen.start <= t.start, atEnd = seen.end >= t.end;
      const wantStart = atStart ? travelMs(ends[0], wp[from]!) : 0, wantEnd = atEnd ? travelMs(wp[to]!, ends[1]) : 0;
      const part = Math.min(1, (seen.end - seen.start - KNOWN_DWELL_MIN_MS) / Math.max(1, wantStart + wantEnd));
      const evs = eventsIn(ctx.events, seen.start + 1, seen.end - 1);
      const start = Math.min(seen.start + Math.round(wantStart * part), evs[0]?.time ?? Infinity);
      const end = Math.max(seen.end - Math.round(wantEnd * part), evs.at(-1)?.time ?? -Infinity);
      periods.push({ from, to, start, end, gap: false, atStart, atEnd, seen });
    };
    for (let k = 0; k < wp.length; k++) {
      if (!ok(k)) { flush(k - 1); from = -1; continue; }
      if (from < 0) { from = k; continue; }
      if (!still(wp[k - 1]!, wp[k]!)) { flush(k - 1); from = k; }
    }
    flush(wp.length - 1);
  }
  const meanOf = (p: Period): LatLng => {
    const r = wp.slice(p.from, p.to + 1);
    return { lat: r.reduce((x, q) => x + q.lat, 0) / r.length, lng: r.reduce((x, q) => x + q.lng, 0) / r.length };
  };
  // SEG-07 (design 0048): a period the user answered "No stop here" to does not count; an answer that matches no period does nothing.
  // An answer given on the stay's waypoint times, before it gave time to the ways around it (issue #309), still counts.
  const answerFor = (p: Period): NoStop | undefined => ctx.noStops.find((n) => n.rule === 'SEG-07' && [p, p.seen ?? p].some((r) => keptKeyMatches(n, { start: r.start, end: r.end, position: meanOf(p) })));
  const rejected = periods.filter((p) => answerFor(p) !== undefined);
  // SEG-08 reads these: each rejected period joined with its answer's window.
  for (const p of rejected) { const n = answerFor(p)!, s = p.seen ?? p; skip.push({ start: Math.min(s.start, n.start), end: Math.max(s.end, n.end) }); }
  let best: Period | null = null;
  // The longest as the waypoints show it, before it gave any time.
  const length = (p: Period): number => (p.seen ?? p).end - (p.seen ?? p).start;
  for (const p of periods.filter((q) => !rejected.includes(q))) if (!best || length(p) > length(best)) best = p;
  if (!best) {
    if (rejected.length > 0) {
      const r = rejected.reduce((x, y) => (y.end - y.start > x.end - x.start ? y : x));
      t.evidence = [...t.evidence, ev('SEG-07', `no stop for the stay of ${Math.round((r.end - r.start) / MINUTE_MS)} min from ${new Date(r.start).toISOString()} to ${new Date(r.end).toISOString()}, by your answer (No stop here)`)];
    }
    return null;
  }
  const b: Period = best;
  const run = wp.slice(b.from, b.to + 1);
  const mean = meanOf(b);
  const stop = stopAt(b.start, mean, 'timeline_point', 'a stationary period inside a Google drive, at its mean position', 'SEG-07');
  stop.end = b.end;
  if (b.place) {
    const mins = Math.round((b.end - b.start) / MINUTE_MS);
    stop.evidence = [ev('SEG-07', `a stay of ${mins} min at the known place ${b.place.id} inside a Google drive, at the mean position of ${run.length} waypoint(s)${b.gap ? '; its start or end was placed in a gap with no points, at 25 mph over the straight line to the nearest point' : ''}`)];
  }
  if (b.atStart || b.atEnd) stop.evidence.push(ev('SEG-07', 'the points stood here from the start or to the end of the Google drive; the time of the way to or from the stop next to it was taken from the stay, at 25 mph over the straight line; the stay keeps at least 5 min and its order events'));
  stop.reviews.push({ rule: 'SEG-07', question: `The car stood still from ${timeIn(stop.start, ctx.timeZone, stop.start)} to ${timeIn(stop.end, ctx.timeZone, stop.start)} during this drive, so the app shows a stop there.`, key: { start: stop.start, end: stop.end, position: mean } });
  const out = splitTrip(items, i, stop);
  // Issue #309: no point shows the way to or from a stay that reaches the drive's edge, so its route is unknown (DIST-06 asks).
  const [to, from] = [out[i], out[i + 2]] as [WTrip, WTrip];
  if (b.atStart) to.route = 'DIST-06';
  if (b.atEnd) from.route = 'DIST-06';
  // DIST-05: when Google's movement itself begins (or ends) at the stay, its distance holds nothing of that way: all of it is the other piece's.
  if (b.atStart !== b.atEnd && t.whole === undefined) {
    const acts = t.activities.map((k) => ctx.facts.activities[k]!).sort((x, y) => x.start - y.start);
    const edge = b.atStart ? acts[0]?.from : acts.at(-1)?.to;
    if (edge && haversineMeters(edge, mean) < haversineMeters(edge, ends[b.atStart ? 0 : 1])) {
      const own = parentOf(t);
      if (b.atStart) from.whole = { ...own, from: mean, head: { time: t.start, p: mean }, standing: [{ start: t.start, end: stop.end }] };
      else to.whole = { ...own, to: mean, tail: { time: t.end, p: mean }, standing: [{ start: stop.start, end: t.end }] };
    }
  }
  return out;
}

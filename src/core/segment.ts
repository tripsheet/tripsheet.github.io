// Timeline builder: stop -> trip -> stop, dashcam first (design 0011; rules SEG-01 to SEG-14).
// Pure: no DOM, network, storage, clock or randomness. Times are epoch ms UTC; ranges are [start, end].
import type { PickedVenue } from './candidates';
import type { ClockPeriod, ClockQuestion } from './dashcam';
import { absorbedGoogle, absorbedShare, countedBefore, measureInto, type DistCtx } from './distance';
import { orderEvents, type Order, type OrderEvent } from './doordash';
import { distanceText, haversineMeters, type LatLng } from './geo';
import type { Category } from './golden';
import type { Offer } from './sms';
import { attachEvents, INTERPOLATED_CONFIDENCE, type EventCtx } from './segment-events';
import { absorbs, SEG12_ANSWERED, addVia, BESIDE_TAXI_QUESTION, buildGoogleRange, CAMERA_INIT_MS, driveAnswer, DWELL_MIN_MS, EVENT_EDGE_MS, eventsIn, driveToCamera, joinStops, KNOWN_DWELL_MIN_MS, knownPlaceAt, inPending, MERGE_DRIVE_METERS, mergeStops, overStretch, seamEvidence, seamTime, splitTrip, stopType, travelMs, typeOfStop, walkToDeparture, type GoogleCtx, type NoStop, type SeamSide, type SeamTime } from './segment-google';
import type { TimelineFacts, TimeRange } from './timeline';
import { googleMeters, pointsIn, SHORT_METERS, trackMeters, type TimedPoint } from './track';
import type { IntervalAnswer, IntervalFacts } from './vehicles';
import { buildRegistry, learnedCenter, siteCount, type ManualVenue, type PickupObservation, type Registry } from './venues';

/** SEG-12: the evidence note of a drive the user answered; VEH-04 (a) reads it. */
export { SEG12_ANSWERED } from './segment-google';

export { stopType, splitTrip };

// ---- Numbers (starting values, to check on golden data; design 0011) ----
const SECOND_MS = 1000;
const MINUTE_MS = 60_000;
/** SEG-11: a moving step joins two fixes at most this far apart in time, at over MOVING_MPS. */
const STEP_MAX_MS = 5 * SECOND_MS;
const MOVING_MPS = 2;
/** SEG-11: a run covers at least this much track (DIST-07 b); it has no minimum duration (issue #95). */
const RUN_MIN_METERS = 500;
/** SEG-11 (D-42), as SEG-04 a: moving steps under this in both track and straight line are GPS noise at one place. */
const NOISE_METERS = 20;
/** SEG-11: the pause that ends a run, and the shorter one at a Timeline stop or order event. */
const PAUSE_MS = 3 * MINUTE_MS;
const PAUSE_AT_STOP_MS = 1 * MINUTE_MS;
/** SEG-11 c: a halt with no visit, event or silence shorter than this stays in the drive trip (traffic). */
const TRAFFIC_HALT_MS = 5 * MINUTE_MS;
/** SEG-13 / DIST-07 a: a fix gap over this is a silence. */
const GAP_MS = 60 * SECOND_MS;
/** SEG-13 a: the car moved when the fixes around a silence are farther apart than this. */
const MOVED_METERS = 150;
/** SEG-13 b: a Google drive reaching at most this far into a silence from a closed side is cut off. */
const CUT_MS = 3 * MINUTE_MS;
/** SEG-11, SEG-14 b (D-43): a standstill shorter than this after a silence is not a stop: the camera was acquiring GPS. */
const LEAD_MS = 60 * SECOND_MS;
/** SEG-12 b: a Google drive of at least this long (0.5 mi) in a silence where the car did not move asks a question. */
const HALF_MILE_METERS = 804.672;
/** SEG-11 c answers and SEG-12 answers match a fact within this long. */
const ANSWER_TOLERANCE_MS = 2 * MINUTE_MS;
const HALT_ANSWER_METERS = 200;
const DASH_CONFIDENCE = 0.95;
const TRAFFIC_CONFIDENCE = 0.9;
const GOOGLE_CONFIDENCE = 0.8;
const SILENCE_STOP_CONFIDENCE = 0.9;
const REVIEW_CONFIDENCE = 0.5;
const POSITION_GOOGLE_CONFIDENCE = 0.7;
const VISIT_MATCH_METERS = 200;
const EVENT_NEAR_MS = 2 * MINUTE_MS;

// ---- Types (design 0011, section 4) ----
export interface Evidence { rule: string; note: string }
export interface Inferred<T> { value: T; confidence: number; evidence: Evidence[] }
/** key: what an answer is stored against (source facts, never an item index). */
export interface Review {
  rule: string; question: string; key: TimeRange & { position?: LatLng };
  /** SRC-07: the Timeline files (SRC-05 file ids) to choose from, the latest import first. */
  files?: string[];
  /** VEH-03 (a), REV-07 (c): the stored vehicle answer this item is about (deleted vehicle, lost, camera). */
  answer?: { start: number; end: number; vehicle: string; keptFacts?: string[] };
  /** REV-07: the fact keys (`order:<SRC-04 id>`, `dashcam:<file id>`) that contradict the answer; Keep adds them to its kept facts. */
  facts?: string[];
  /** REV-07 (a) to (c): the stored category or drive answer this item is about, and the computed value it replaced (null when none). SEG-12: the answer that an overlapping drive's answer disputes (D-90). */
  about?: { kind: 'categories'; value: TimeRange & { category: Category; keptFacts?: string[] } } | { kind: 'drives'; value: DriveAnswer };
  computed?: string | null;
  /** SRC-06 (e): the clock period this item asks about (design 0039). */
  clock?: ClockQuestion;
  /** VEH-09 (design 0040): the answer "Explained" stores, with the interval's numbers; `interval` null for a stored answer no interval matches. */
  odometer?: { answer: IntervalAnswer; interval: IntervalFacts | null };
  /** DIST-09: the stored road answer (its time range, the answer's key) this stale item is about, and its accepted meters. */
  road?: { start: number; end: number; meters: number };
}

/**
 * REV-07 (D-47, design 0019): the item about an answer that clear facts contradict, or null when the answer already
 * keeps every one of them (the same evidence never asks again). Keyed to the answer's time range.
 */
export function contradiction(answer: TimeRange & { keptFacts?: readonly string[] }, facts: readonly string[], question: string, more: Pick<Review, 'answer' | 'about' | 'computed'>): Review | null {
  const kept = new Set(answer.keptFacts ?? []);
  if (facts.length === 0 || facts.every((f) => kept.has(f))) return null;
  return { rule: 'REV-07', question, key: { start: answer.start, end: answer.end }, facts: [...new Set(facts)].sort(), ...more };
}

/** Kind of a user label (LOC-03, LOC-05; design 0012). */
export type LabelKind = 'home' | 'work' | 'flex_station' | 'other';
export interface KnownPlace {
  kind: 'home' | 'place' | 'venue'; id: string; label: string;
  center: LatLng; reach: number;
  /** LOC-01 (issue #85): a home's validity window, epoch ms, ends included; absent means open. Test with placeHolds. */
  from?: number; until?: number;
  /** Which label made a 'place' (LOC-05, CAN-03, FLX-02; design 0012). */
  tag?: LabelKind;
}
/** `keptFacts`: REV-07's kept facts, `dashcam:<sha256>` each. */
export interface DriveAnswer extends TimeRange { answer: 'own_car' | 'taxi' | 'other'; keptFacts?: string[] }
export interface HaltAnswer extends TimeRange { position: LatLng; answer: 'traffic' | 'stop' }

export interface FixRef { period: number; index: number }
export interface Run {
  start: number; end: number; period: number; first: number; last: number; meters: number;
  /** SEG-11 (D-43): the silence-edge clause moved the start to the first fix after a silence, or kept the run under 500 m. */
  edge: boolean;
  /** SEG-11 (D-42): moving steps under 500 m kept because the standstills on both sides each hold an order event. */
  orderStops: boolean;
}
export interface Silence {
  start: number; end: number;
  before: FixRef | null; after: FixRef | null;
  open: [boolean, boolean];
  meters: number | null;
  verdict: 'moved' | 'not_moved' | 'one_sided';
}

export type StopKind = 'home' | 'venue' | 'customer' | 'venue+customer' | 'place' | 'stop';
export type PositionSource = 'dashcam_arrival' | 'dashcam_fix' | 'timeline_visit'
  | 'timeline_activity' | 'timeline_point' | 'event_fix' | 'interpolated' | 'fuel_tap';
/** EVT-01: which rule put an event on its stop (design 0013). */
export type AttachRule = 'EVT-01' | 'EVT-02' | 'EVT-03' | 'EVT-07';
export interface AttachedEvent extends OrderEvent { rule: AttachRule; confidence: number; evidence: Evidence[] }
export interface Stop {
  kind: 'stop'; start: number; end: number;
  position: Inferred<LatLng> & { source: PositionSource };
  type: Inferred<StopKind> & { place: string | null };
  visit: number | null;
  halt: number | null;
  carryMeters: number;
  /** SEG-05: where the car left this stop, when an absorbed drive ended away from `position`; absent means at `position`. The next drive is measured from here (issue #314). */
  leave?: LatLng;
  /** EVT-08: the paired offer whose effective point T' is the end of this stop (an offer point or the stop holding the offer). */
  offer: Offer | null;
  /** EVT-08 c: a zero-length stop made at an offer; inert for every other rule. */
  offerPoint: boolean;
  /** CAN-07 (e): set by classify from the user's "Personal stop" answer: `short` is passed through (the IRS log joins its trips), `long` splits the dash session; null elsewhere. */
  personal: 'short' | 'long' | null;
  /** VEN-06, LOC-06 (design 0063): the place the user picked with "Cancelled order" on the trip into this stop; absent when none. */
  picked?: PickedVenue;
  /** EVT-01 to EVT-07: the order events on this stop, in time order. */
  events: AttachedEvent[];
  confidence: number; evidence: Evidence[]; reviews: Review[];
  /** REV-08 (design 0052): the items (rule and key) a "Leave as computed" answer closed here; absent when none. */
  closed?: { rule: string; key: Review['key'] }[];
}
export type TripPart =
  | { source: 'dashcam'; start: number; end: number; period: number; first: number; last: number }
  | { source: 'timeline'; start: number; end: number };
export type DistanceSource =
  | 'track'       // DIST-07 c: covered by the dashcam
  | 'track_gaps'  // DIST-07 d: dashcam with gaps joined through Timeline points
  | 'activity'    // DIST-01/02: Google's activity distance, or its DIST-05 share
  | 'points'      // a path through Timeline points between the stops: DIST-07 g, SEG-03, DIST-03
  | 'line'        // DIST-06: straight line, route unknown
  | 'road';       // DIST-09: the road distance the user accepted
/** `track`: DIST-09, VEH-09: of an accepted road distance, the meters of DIST-07 b track it kept (a partly covered trip). */
export type Distance = Inferred<number> & { source: DistanceSource; track?: number };
/** OUT-12: `straight`: anchors at both ends and only offer points inside; `homes`: ids of the homes (LOC-01) holding either end stop. */
export interface TripChain { straight: boolean; homes: string[] }
export interface Trip {
  kind: 'trip'; start: number; end: number;
  mode: 'drive' | 'walk' | 'cycle' | 'other' | 'taxi';
  parts: TripPart[];
  activities: number[];
  route: 'DIST-06' | null;
  /** SEG-12 or SRC-07: a drive trip waiting for that answer counts in no total (OUT-01). */
  awaiting: 'SEG-12' | 'SRC-07' | null;
  carryInMeters: number;
  /** EVT-08 b: T', set on the trip into a session's first pickup that starts at or after it; null otherwise. */
  offerAt: number | null;
  /** DIST-01 to DIST-08: null for a trip that is not a drive; set once, as the last step of the build (design 0014). */
  distance: Distance | null;
  /** CLS-01 to CLS-14: null from the builder; classify sets it on drive trips (design 0015). */
  category: Inferred<Category> | null;
  /** OUT-12 (design 0034): set by classify on drive trips from the chain it builds; null elsewhere and from the builders. */
  chain: TripChain | null;
  /** VEH-03: the vehicle id of a drive trip; null for other modes and for "Unassigned" drives; with no vehicle entered, the assumed car (VEH-01). Set by assignVehicles. */
  vehicle: Inferred<string> | null;
  confidence: number; evidence: Evidence[]; reviews: Review[];
  /** REV-08 (design 0052): the items (rule and key) a "Leave as computed" answer closed here; absent when none. */
  closed?: { rule: string; key: Review['key'] }[];
}
export type Item = Stop | Trip;
export interface Timeline {
  items: Item[]; runs: Run[]; silences: Silence[]; dashcamTime: TimeRange[];
  /** VEN-01 to VEN-07, built inside the same call (design 0013). */
  registry: Registry;
  /** EVT-01: order events outside the data span, on no stop listed as information with no review (D-39). */
  unattached: OrderEvent[];
}

export interface BuildInput {
  periods: readonly ClockPeriod[];
  facts: TimelineFacts;
  orders: readonly Order[];
  sessions: readonly TimeRange[];
  places: readonly KnownPlace[];
  answers: { drives: readonly DriveAnswer[]; halts: readonly HaltAnswer[]; /** SEG-07: stays answered "No stop here" (design 0048) */ noStops: readonly NoStop[]; /** LOC-07: added gas station stops, in any order. */ taps?: readonly { time: number; position: LatLng }[] };
  /** VEN-07: venues placed by hand (the vault); [] until phase 3. */
  venues: readonly ManualVenue[];
  /** SEG-12 (a): whether a Google drive at the edge of camera time starting at `t` may ask; absent means always. Not read by (b), (c), which keep asking on every date (D-60). */
  seg12Asks?: (t: number) => boolean;
  /** STO-13: before `at` the registry learns from the preserved pickups, from `at` on from this run's. */
  preserved?: { at: number; pickups: readonly PickupObservation[] } | null;
}

/** Working items: the output types plus what the build needs and then drops. */
export type Src = 'dash' | 'google';
export interface WStop extends Stop {
  src: Src; synthetic: boolean;
  /** EVT-02, EVT-07: a zero-length stop made by splitting a trip at an order event. */
  split: boolean;
  /** SEG-05: where the car came to this stop, when an absorbed drive began away from `position`; absent means at `position`. */
  arrive?: LatLng;
  /** SEG-04 a, SEG-05, DIST-05 (issues #318, #321): the absorbed pieces of split drives, with the meters each put in `carryMeters`; `finish` replaces those by the piece's share. */
  pieces?: { trip: WTrip; meters: number }[];
}
export interface WTrip extends Trip {
  src: Src; from: LatLng; to: LatLng;
  noMode: boolean; lost: boolean; meters: number | null;
  /** SEG-05, SEG-12 c: a drive the user answered about; never absorbed into a stop. */
  kept?: boolean;
  /** The trip's end came from a Google part joined to a run: a later hole goes to the stop. */
  gEnd?: boolean;
  /**
   * DIST-05: the trip as built before its first split; set by splitTrip, shared by its pieces. `standing` lists the
   * time it gave to stops: SEG-15 edges, a SEG-07 dwell, EVT-03 clips (issues #124, #126). addStanding mutates this
   * one object in place so every piece sees it: never copy it (no spread, no structured clone) between stages.
   */
  whole?: {
    start: number; end: number; from: LatLng; to: LatLng; standing?: readonly { start: number; end: number }[];
    /** DIST-05, VEN-03: the split stops moved to a store center, in time order; the share runs along the path through them. Mutated in place like `standing`. */
    via?: { time: number; p: LatLng }[];
    /** DIST-05, SEG-05 (issue #316): where the parent began and ended, read when joinStops absorbed its first or last piece (the first piece's start, the last one's end): the merged stop may stand elsewhere. */
    head?: { time: number; p: LatLng }; tail?: { time: number; p: LatLng };
    /** DIST-06 (issue #318): the parent holds lost movement, so no piece's share of Google's distance is known; its review stays on one piece only. */
    routeUnknown?: true;
    /**
     * EVT-08 b (issue #252): a finished trip whose Google activity reaches outside it is split again as a parent of its
     * own; its trusted total is its own Google share (DIST-05), less what SEG-05 carried into it.
     */
    total?: number;
  };
}
export type WItem = WStop | WTrip;

// ---- SEG-01: the checker ----
/** SEG-01: every violation of the alternating sequence, in words; [] when valid. Empty input is valid. */
export function checkTimeline(items: readonly Item[]): string[] {
  const problems: string[] = [];
  if (items.length === 0) return problems;
  if (items[0]!.kind !== 'stop') problems.push('the first item is not a stop');
  if (items[items.length - 1]!.kind !== 'stop') problems.push('the last item is not a stop');
  items.forEach((it, i) => {
    if (it.end < it.start) problems.push(`item ${i} ends before it starts`);
    if (!(it.confidence >= 0 && it.confidence <= 1)) problems.push(`item ${i} has a confidence outside 0 to 1`);
    if (it.evidence.length === 0) problems.push(`item ${i} has no evidence`);
    const prev = items[i - 1];
    if (prev) {
      if (prev.kind === it.kind) problems.push(`items ${i - 1} and ${i} are both ${it.kind}s`);
      if (it.start > prev.end) problems.push(`gap between items ${i - 1} and ${i}`);
      if (it.start < prev.end) problems.push(`overlap between items ${i - 1} and ${i}`);
    }
    if (it.kind === 'trip') {
      let at = it.start;
      let tiles = it.parts.length > 0;
      for (const p of it.parts) { if (p.start !== at || p.end < p.start) tiles = false; at = p.end; }
      if (!tiles || at !== it.end) problems.push(`trip ${i} has parts that do not tile it`);
      // SEG-01, SEG-16: a drive with distance has a positive duration.
      if (it.mode === 'drive' && it.distance !== null && it.distance.value > 0 && it.end <= it.start) problems.push(`drive ${i} covers ${distanceText(it.distance.value)} in no time`);
    }
  });
  return problems;
}

// ---- SEG-11: runs ----
/** Index of the first element with time >= t. */
function lowerBoundBy<T>(xs: readonly T[], t: number, time: (x: T) => number): number {
  let lo = 0, hi = xs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (time(xs[mid]!) < t) lo = mid + 1; else hi = mid; }
  return lo;
}

/**
 * Ranges sorted by start, with the running maximum of their ends, so "does any range overlap (s, e)" is one binary search
 * (issue #267: a scan of every Timeline stop at every moving fix grew with the square of the history).
 */
interface SortedRanges { starts: number[]; maxEnd: number[] }
export const sortRanges = (xs: readonly TimeRange[]): SortedRanges => {
  const sorted = [...xs].sort((a, b) => a.start - b.start);
  const maxEnd: number[] = [];
  sorted.forEach((x, i) => { maxEnd.push(i === 0 ? x.end : Math.max(maxEnd[i - 1]!, x.end)); });
  return { starts: sorted.map((x) => x.start), maxEnd };
};
/** Some range has start < e and end > s: among the ranges starting before e, the latest end is after s. */
export const overlapsRange = (r: SortedRanges, s: number, e: number): boolean => {
  const n = lowerBoundBy(r.starts, e, (x) => x);
  return n > 0 && r.maxEnd[n - 1]! > s;
};

/**
 * SEG-11: the runs of every usable period (offset settled), each period on its own. `stops` are the Timeline
 * stops that shorten the pause to 1 min, `eventTimes` the order events (sorted) that do the same.
 */
export function findRuns(periods: readonly ClockPeriod[], stops: readonly TimeRange[], eventTimes: readonly number[]): Run[] {
  const runs: Run[] = [];
  const sortedStops = sortRanges(stops);
  periods.forEach((period, pi) => {
    if (period.status === 'review') return;
    const fx = period.fixes;
    // Moving steps as [first fix, last fix] index pairs, grouped while the pause is short enough.
    let group: { first: number; last: number } | null = null;
    // Every group in time order: runs, and hops (null) that stay in the halt unless D-42 keeps them.
    const groups: { first: number; last: number; run: Run | null }[] = [];
    const close = (g: { first: number; last: number }) => {
      // SEG-11 (D-43): after a silence, or at the period's first fix, the run starts at the first fix when its first
      // moving step comes less than 60 s later: the camera got its fix with the car already moving or about to move.
      let j = g.first;
      while (j > 0 && fx[g.first]!.time - fx[j]!.time < LEAD_MS && fx[j]!.time - fx[j - 1]!.time <= GAP_MS) j--;
      const silenceBefore = j > 0 && fx[j]!.time - fx[j - 1]!.time > GAP_MS;
      const leads = (j === 0 || silenceBefore) && fx[g.first]!.time - fx[j]!.time < LEAD_MS;
      const first = leads ? j : g.first;
      const start = fx[first]!.time, end = fx[g.last]!.time;
      const meters = trackMeters(fx, start, end);
      // SEG-11: groups with less track are hops and stay in the halt, except an edge run: the two fixes around the
      // silence and the run's own ends are each more than 150 m apart, so the car moved across the silence and
      // these fixes are the end of that drive.
      // The run must also end more than 150 m from where the car stood before the silence (fix j - 1): a bad first fix
      // after the silence and a short move back to the parking place is not a drive.
      const edgeRun = leads && silenceBefore && haversineMeters(fx[j - 1]!, fx[j]!) > MOVED_METERS && haversineMeters(fx[j]!, fx[g.last]!) > MOVED_METERS
        && haversineMeters(fx[j - 1]!, fx[g.last]!) > MOVED_METERS;
      // edge only after a silence (not at a period's first fix, where nothing came before).
      const run = meters >= RUN_MIN_METERS || edgeRun
        ? { start, end, period: pi, first, last: g.last, meters, edge: silenceBefore && ((leads && first < g.first) || meters < RUN_MIN_METERS), orderStops: false }
        : null;
      if (run) runs.push(run);
      groups.push({ first: run ? first : g.first, last: g.last, run });
    };
    for (let i = 1; i < fx.length; i++) {
      const a = fx[i - 1]!, b = fx[i]!;
      const dt = b.time - a.time;
      if (dt <= 0 || dt > STEP_MAX_MS || haversineMeters(a, b) / (dt / SECOND_MS) <= MOVING_MPS) continue;
      if (group === null) { group = { first: i - 1, last: i }; continue; }
      const from = fx[group.last]!.time, to = a.time;
      const short = overlapsRange(sortedStops, from, to) || eventTimes[lowerBoundBy(eventTimes, from, (x) => x)] !== undefined && eventTimes[lowerBoundBy(eventTimes, from, (x) => x)]! <= to;
      if (to - from < (short ? PAUSE_AT_STOP_MS : PAUSE_MS)) group.last = i;
      else { close(group); group = { first: i - 1, last: i }; }
    }
    if (group !== null) close(group);
    if (eventTimes.length > 0) runs.push(...orderStopRuns(fx, pi, groups, eventTimes));
  });
  return runs.sort((a, b) => a.start - b.start);
}

/**
 * SEG-11 (D-42, issue #114): a hop (moving steps under 500 m) between two standstills that each hold an order event is a
 * run, however short: two pickups at neighboring restaurants are two stops with a drive between. The standstill on each
 * side reaches from the hop to the next group of moving steps, the period end or a silence where the car moved (SEG-13 a),
 * so an event across such a silence never counts; a silence where the car stood stays in the standstill. An event inside the hop within 60 s of an end goes to the nearer side (EVT-03's
 * edge, as SEG-05's test, the earlier side on a tie). Each pair is tested on its own: a hop next to a standstill with no
 * event stays in the halt. A hop with a silence inside, or under 20 m of track and of straight line (GPS noise at one
 * place, SEG-04 a), is no such run.
 */
function orderStopRuns(fx: readonly TimedPoint[], period: number, groups: readonly { first: number; last: number; run: Run | null }[], eventTimes: readonly number[]): Run[] {
  const out: Run[] = [];
  const anyIn = (s: number, e: number) => { const t = eventTimes[lowerBoundBy(eventTimes, s, (x) => x)]; return t !== undefined && t <= e; };
  groups.forEach((g, k) => {
    if (g.run !== null) return;
    for (let i = g.first; i < g.last; i++) if (fx[i + 1]!.time - fx[i]!.time > GAP_MS) return;
    const lo = k === 0 ? 0 : groups[k - 1]!.last, hi = k === groups.length - 1 ? fx.length - 1 : groups[k + 1]!.first;
    // A silence where the car moved (SEG-13 a) ends the standstill; one where it stood (the engine off at a pickup) does not.
    const moved = (k2: number) => fx[k2 + 1]!.time - fx[k2]!.time > GAP_MS && haversineMeters(fx[k2]!, fx[k2 + 1]!) > MOVED_METERS;
    let i = g.first; while (i > lo && !moved(i - 1)) i--;
    let j = g.last; while (j < hi && !moved(j)) j++;
    const start = fx[g.first]!.time, end = fx[g.last]!.time, mid = (start + end) / 2;
    const left = anyIn(fx[i]!.time, start) || anyIn(start, Math.min(start + EVENT_EDGE_MS, mid));
    const right = anyIn(end, fx[j]!.time) || anyIn(Math.max(end - EVENT_EDGE_MS, mid + 1e-3), end);
    if (!left || !right) return;
    const meters = trackMeters(fx, start, end);
    if (meters < NOISE_METERS && haversineMeters(fx[g.first]!, fx[g.last]!) < NOISE_METERS) return;
    out.push({ start, end, period, first: g.first, last: g.last, meters, edge: false, orderStops: true });
  });
  return out;
}

/**
 * SEG-14 b (D-43): the first standing fix of a stop that starts at fix `idx`: follow the moving steps (SEG-11) that start
 * the stop, each starting less than 60 s after the last, to where the car comes to rest; `idx` itself when the stop
 * starts standing. The moving fixes right after a silence are the end of the drive, not the stop's place.
 */
function standingFix(fx: readonly TimedPoint[], idx: number, limit: number): number {
  let end = idx;
  for (let k = idx; k < limit && fx[k]!.time - fx[end]!.time < LEAD_MS; k++) {
    const a = fx[k]!, b = fx[k + 1]!, dt = b.time - a.time;
    if (dt > 0 && dt <= STEP_MAX_MS && haversineMeters(a, b) / (dt / SECOND_MS) > MOVING_MPS) end = k + 1;
  }
  return end;
}

// ---- helpers ----
const evidence = (rule: string, note: string): Evidence => ({ rule, note });
const fmtPos = (p: LatLng): string => `(${p.lat.toFixed(5)}, ${p.lng.toFixed(5)})`;

/** Dashcam spans of fixes first..last, split at fix gaps over 60 s, with timeline parts between (DIST-07 a, d). */
function runParts(period: number, fx: readonly TimedPoint[], first: number, last: number): TripPart[] {
  const parts: TripPart[] = [];
  let from = first;
  for (let i = first + 1; i <= last; i++) {
    if (fx[i]!.time - fx[i - 1]!.time > GAP_MS) {
      parts.push({ source: 'dashcam', start: fx[from]!.time, end: fx[i - 1]!.time, period, first: from, last: i - 1 });
      parts.push({ source: 'timeline', start: fx[i - 1]!.time, end: fx[i]!.time });
      from = i;
    }
  }
  parts.push({ source: 'dashcam', start: fx[from]!.time, end: fx[last]!.time, period, first: from, last });
  return parts;
}

/** Extends a trip over a hole [s, e] with a timeline part, or shrinks nothing. */
function growTrip(t: WTrip, start: number, end: number): void {
  if (end > t.end) { t.parts.push({ source: 'timeline', start: t.end, end }); t.end = end; }
  if (start < t.start) { t.parts.unshift({ source: 'timeline', start, end: t.start }); t.start = start; }
}

/** SEG-13 a: the camera's fixes show the car moved across the silence, whatever verdict an own-car answer gave it (SEG-12 b). */
const carMoved = (s: Silence): boolean => s.meters !== null && s.meters > MOVED_METERS;

/** SEG-13 b: a Google drive the silence cuts off: from a closed side it reaches at most 3 min in, so it is a drive over standing (SEG-12 c). */
const cutOff = (s: Silence, a: TimeRange): boolean =>
  (!s.open[0] && a.start < s.start && a.end <= s.start + CUT_MS) || (!s.open[1] && a.end > s.end && a.start >= s.end - CUT_MS);

// ---- Build ----
interface DashRange { start: number; end: number; period: number; first: number; last: number }

/** SEG-12, Q2 (D-37): usable periods from first to last fix, cut where two files are more than 60 s apart. */
function dashRanges(periods: readonly ClockPeriod[]): { ranges: DashRange[]; overlaps: TimeRange[] } {
  const out: DashRange[] = [];
  periods.forEach((p, pi) => {
    if (p.status === 'review' || p.fixes.length === 0) return;
    let first = 0;
    const close = (last: number) => {
      const start = p.fixes[first]!.time, end = p.fixes[last]!.time;
      if (end > start) out.push({ start, end, period: pi, first, last });
    };
    for (let i = 1; i < p.fixes.length; i++) {
      const a = p.fixes[i - 1]!, b = p.fixes[i]!;
      if (a.origin.fileId !== b.origin.fileId && b.time - a.time > GAP_MS) { close(i - 1); first = i; }
    }
    close(p.fixes.length - 1);
  });
  out.sort((a, b) => a.start - b.start);
  // Two settled periods that overlap in corrected time are an SRC-06 problem: the later range starts where the
  // earlier one ends, and the overlap is reviewed (design 0011).
  const kept: DashRange[] = [];
  const overlaps: TimeRange[] = [];
  for (const r of out) {
    const prev = kept[kept.length - 1];
    if (!prev || r.start >= prev.end) { kept.push(r); continue; }
    overlaps.push({ start: r.start, end: Math.min(r.end, prev.end) });
    const fx = periods[r.period]!.fixes;
    let first = r.first;
    while (first < r.last && fx[first]!.time < prev.end) first++;
    if (first < r.last) kept.push({ ...r, start: fx[first]!.time, first });
  }
  return { ranges: kept, overlaps };
}

/** SEG-12 (D-90): the item about one of two answers that differ on overlapping drives; D-99: about a move the camera shows the car made. */
const disputeReview = (given: DriveAnswer, camera: 'standing' | 'moved' | 'run' | 'held' | 'car' | null): Review => ({
  rule: 'SEG-12', question: camera === 'held' // SEG-17, Q5
    ? 'You answered this drive as your own car, but your answers about other Google drives in the same silence of the camera differ, and the car did not move there. Inside the camera\'s record this drive does not count until those answers agree. If the answer below is wrong, change it or undo it here.'
    : camera === 'car' // SEG-17 (7)
    ? 'You answered this drive as a taxi or another vehicle, but the camera shows your car moved while it recorded nothing then. That move counts as your own car\'s drive. Is your answer right? If it is wrong, change it or undo it here.'
    : camera === 'moved'
    ? 'Your answers about two Google drives at the same time differ, and the camera shows your car moved then. Until the answers agree, that move counts as your own car\'s drive. Which one is right? If the answer below is the wrong one, change it or undo it here.'
    : camera === 'run'
    ? 'Your answers about two Google drives at the same time differ, and the camera recorded your car driving then. Until the answers agree, the recorded drive counts no miles. Which one is right? If the answer below is the wrong one, change it or undo it here.'
    : `Your answers about two Google drives at the same time differ${camera === 'standing' ? ', and the camera saw the car standing' : ''}. Neither drive counts until the answers agree. Which one is right? If the answer below is the wrong one, change it or undo it here.`,
  key: { start: given.start, end: given.end }, about: { kind: 'drives', value: given },
});

/** A silence (SEG-13) and the index of the fix before it. */
interface Sil { s: Silence; k: number }

/** A dashcam range with its runs, clipped to it, and the silences between them. */
interface RangeRuns { D: DashRange; myRuns: (Run & { extStart: number; extEnd: number })[]; sils: Sil[] }

/** SEG-13: the silences of a dashcam range outside its runs. */
function rangeSilences(fx: readonly TimedPoint[], D: DashRange, runs: readonly Run[]): Sil[] {
  const out: Sil[] = [];
  for (let k = D.first; k < D.last; k++) {
    const a = fx[k]!, b = fx[k + 1]!;
    if (b.time - a.time <= GAP_MS || runs.some((r) => k >= r.first && k < r.last)) continue;
    const meters = haversineMeters(a, b);
    out.push({ k, s: {
      start: a.time, end: b.time, before: { period: D.period, index: k }, after: { period: D.period, index: k + 1 },
      open: [runs.some((r) => r.last === k), runs.some((r) => r.first === k + 1)], meters, verdict: meters > MOVED_METERS ? 'moved' : 'not_moved',
    } });
  }
  return out;
}

/** SEG-12: an answer that could be about this drive: both ends lie within 2 min of the drive's. */
const isAnswerOf = (d: TimeRange, a: TimeRange): boolean => Math.abs(d.start - a.start) <= ANSWER_TOLERANCE_MS && Math.abs(d.end - a.end) <= ANSWER_TOLERANCE_MS;

/** SEG-12 b: an own-car answer on this drive opens the silence: the car did not move across it, and it does not cut the drive off. */
const opens = (s: Silence, a: TimeRange): boolean => !carMoved(s) && a.start < s.end && a.end > s.start && !cutOff(s, a);

/**
 * SEG-12 a, SEG-13 b: what a Google drive that straddles an edge of dashcam time takes there. `to` (`from`): how far into the
 * range it reaches, up to the first (from the last) run; `asks`: over 3 min of recorded standing; `cuts`: the drive has that
 * time, because it asks or reaches the run. Null where the drive does not straddle that edge or a run lies on it.
 */
function edgeDrive({ D, myRuns }: RangeRuns, a: TimeRange): { left: { to: number; asks: boolean; cuts: boolean } | null; right: { from: number; asks: boolean; cuts: boolean } | null } {
  const first = myRuns[0], last = myRuns[myRuns.length - 1];
  let left = null, right = null;
  if (a.start < D.start && a.end > D.start && !(first && first.start <= D.start)) {
    const to = Math.min(a.end, first?.start ?? D.end), asks = to - D.start > CUT_MS;
    left = { to, asks, cuts: asks || (first !== undefined && a.end > first.start) };
  }
  if (a.start < D.end && a.end > D.end && !(last && last.end >= D.end)) {
    const from = Math.max(a.start, last?.end ?? D.start), asks = D.end - from > CUT_MS;
    right = { from, asks, cuts: asks || (last !== undefined && a.start < last.end) };
  }
  return { left, right };
}

/** The time two ranges share, 0 when they share none. */
const overlapMs = (a: TimeRange, b: TimeRange): number => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
/** SEG-17 (2): this much shared time has a say: over 2 min, or over half of the shortest of the ranges. */
const hasSay = (ms: number, ...of: readonly TimeRange[]): boolean => ms > ANSWER_TOLERANCE_MS || 2 * ms > Math.min(...of.map((r) => r.end - r.start));
/** What is left of a range outside others. */
const outsideOf = (r: TimeRange, others: readonly TimeRange[]): TimeRange[] =>
  others.reduce<TimeRange[]>((rest, o) => rest.flatMap((x) => [{ start: x.start, end: Math.min(x.end, o.start) }, { start: Math.max(x.start, o.end), end: x.end }].filter((y) => y.end > y.start)), [r]);

/** SEG-17: what the answers about Google drives do in each place, before anything is built. */
interface AnswersByPlace {
  /** (3): an overlapping drive's answer differs, so this one applies nowhere. */
  disputed: Set<DriveAnswer>;
  /** (3), D-93, D-98: a disputed taxi or other answer that still applies to the recorded drives its drive reaches. */
  onRun: Set<DriveAnswer>;
  /** D-93: those of `onRun` where the own-car drive reaches a recorded drive too. */
  bothOnRun: Set<DriveAnswer>;
  /** Where a disputed answer's shared time starts inside the camera's record: the stop there shows its item. */
  where: Map<DriveAnswer, number>;
  /** Disputed answers that share time where the camera saw the car standing, or not moved: the question says so. */
  standing: Set<DriveAnswer>;
  /** D-99: disputed answers that share only time in silences the car moved across: that move is the car's own drive, in review. */
  moves: Set<DriveAnswer>;
  /** Q5 (D-103): silences the car did not move across that stay a stop as a whole, because a disputed answer has a say there. */
  held: Set<Silence>;
  /** Q5: own-car answers with a say in such a silence: inside the camera's record their drives wait for the others to agree. */
  waiting: Set<DriveAnswer>;
  /** (2): a drive that starts at most 2 min before an earlier one with a different answer ends has its time from that end on. */
  startsAt: Map<TimeRange, number>;
}

/**
 * SEG-17 (design 0067, D-103), principles 2 and 3 for recorded standing, silences the car did not move across and time
 * outside the record. Two drives whose answers differ and that share time settle nothing: neither answer applies. The
 * exception is a recorded drive: inside the record a taxi or other answer keeps the recorded drives it reaches (D-93, D-98).
 */
function answersByPlace(ranges: readonly RangeRuns[], drives: readonly { a: TimeRange; answer: DriveAnswer }[], all: readonly TimeRange[]): AnswersByPlace {
  const out: AnswersByPlace = { disputed: new Set(), onRun: new Set(), bothOnRun: new Set(), where: new Map(), standing: new Set(), moves: new Set(), held: new Set(), waiting: new Set(), startsAt: new Map() };
  const overRun = (a: TimeRange): boolean => ranges.some(({ myRuns }) => myRuns.some((r) => overlapMs(a, r) > 0));
  const at = (d: DriveAnswer, t: number): void => { out.where.set(d, Math.min(out.where.get(d) ?? Infinity, t)); };
  type Told = (typeof drives)[number];
  // A silence that a drive at the edge of the record takes time from (SEG-13 b) shows no move of its own.
  const whole = new Set(ranges.flatMap((r) => {
    const edges = all.map((a) => edgeDrive(r, a));
    const lo = Math.max(r.D.start, ...edges.map(({ left }) => (left?.cuts ? left.to : r.D.start))), hi = Math.min(r.D.end, ...edges.map(({ right }) => (right?.cuts ? right.from : r.D.end)));
    return r.sils.map(({ s }) => s).filter((s) => s.start >= lo && s.end <= hi);
  }));
  const inMoves: [Told, Told][] = [], brief: [Told, Told][] = [];
  drives.forEach((x, i) => drives.slice(i + 1).forEach((y) => {
    const ms = overlapMs(x.a, y.a);
    if (ms === 0 || x.answer.answer === y.answer.answer) return;
    if (!hasSay(ms, x.a, y.a)) {
      brief.push(x.a.start <= y.a.start ? [x, y] : [y, x]);
      return;
    }
    const shared: TimeRange = { start: Math.max(x.a.start, y.a.start), end: Math.min(x.a.end, y.a.end) };
    const outside = outsideOf(shared, ranges.map(({ D }) => D));
    // SEG-13 decides a move, unless the silence cuts one of the drives off.
    const moved = ranges.flatMap(({ sils }) => sils.map(({ s }) => s).filter((s) => carMoved(s) && whole.has(s) && overlapMs(s, shared) > 0 && !cutOff(s, x.a) && !cutOff(s, y.a)));
    const still = outsideOf(shared, [...outside, ...moved, ...ranges.flatMap(({ myRuns }) => myRuns)]);
    const pair = [x, y], both = pair.every((d) => overRun(d.a));
    // D-91, D-92: time shared outside the record, or in the recorded standing this drive takes at an edge (SEG-13 b): the camera's drives stay the car's (Q6 is #407).
    const past = (d: Told): boolean => outside.length > 0 || ranges.some((r) => {
      const { left, right } = edgeDrive(r, d.a);
      return still.some((t) => (left?.cuts && t.start < left.to && t.end > r.D.start) || (right?.cuts && t.end > right.from && t.start < r.D.end));
    });
    if (outside.length === 0 && still.length === 0) {
      if (moved.length === 0) return; // on a recorded drive alone REV-07 (c) decides (D-93)
      // A drive that goes past the edge of the record without reaching a recorded drive is disputed whole (D-91).
      const edge = pair.some((d) => !overRun(d.a) && !ranges.some(({ D }) => d.a.start >= D.start && d.a.end <= D.end));
      if (!edge || pair.some((d) => overRun(d.a))) { inMoves.push([x, y]); return; }
    }
    for (const d of pair) {
      if (still.length > 0) { at(d.answer, still[0]!.start); out.standing.add(d.answer); }
      if (d.answer.answer === 'own_car' || past(d) || !overRun(d.a)) out.disputed.add(d.answer);
      else { out.onRun.add(d.answer); if (both) out.bothOnRun.add(d.answer); }
    }
  }));
  // D-99: answers that differ only about a move. An own-car drive beside a taxi run's, or an answer that is disputed anyway, is asked about.
  for (let size = -1; size !== out.disputed.size + out.onRun.size; ) {
    size = out.disputed.size + out.onRun.size;
    for (const pair of inMoves) {
      const own = pair.find((d) => d.answer.answer === 'own_car' && !overRun(d.a)), run = pair.find((d) => d.answer.answer !== 'own_car' && overRun(d.a));
      if (own && run) {
        const move = ranges.flatMap(({ sils }) => sils.map(({ s }) => s)).find((s) => carMoved(s) && overlapMs(s, own.a) > 0 && overlapMs(s, run.a) > 0)!;
        for (const d of pair) { at(d.answer, move.start); out.moves.add(d.answer); }
        out.disputed.add(own.answer); out.onRun.add(run.answer);
      } else if (pair.some((d) => out.disputed.has(d.answer))) for (const d of pair) out.disputed.add(d.answer);
    }
  }
  for (const d of out.disputed) out.onRun.delete(d);
  for (const [first, second] of brief) if (!out.disputed.has(first.answer)) out.startsAt.set(second.a, Math.max(out.startsAt.get(second.a) ?? 0, first.a.end));
  for (const { sils } of ranges) for (const { s } of sils) {
    if (carMoved(s)) continue;
    const says = drives.filter(({ a }) => !cutOff(s, a) && hasSay(overlapMs(s, a), s, a));
    if (!says.some(({ answer }) => out.disputed.has(answer) || out.onRun.has(answer))) continue;
    out.held.add(s);
    for (const { answer } of says) if (answer.answer === 'own_car' && !out.disputed.has(answer)) out.waiting.add(answer);
  }
  return out;
}

interface Block {
  kind: 'dash' | 'outside' | 'silence' | 'answered'; start: number; end: number; items: WItem[]; silence?: Silence;
  /** SRC-07 (issue #322): a silence's items built as if no file question were open; absent when none reaches it. */ settled?: WItem[];
  /** SEG-13 d (D-99, issue #393): a disputed own-car answer is about the move across this silence, so a run of another mode next to it does not take the move. */ disputedMove?: boolean;
  /** SEG-13 d (D-102, issue #368): a taxi or other answer has time in this silence the car moved across, so a run that stays the car's does not take the move. */ taxiMove?: boolean;
}

const isDriveTrip = (i: WItem): i is WTrip => i.kind === 'trip' && i.mode === 'drive';

/** SEG-01 to SEG-14: builds the whole timeline from the merged facts. */
export function buildTimeline(input: BuildInput): Timeline {
  const { periods, facts, orders, sessions, places, answers, venues } = input;
  const events = orderEvents(orders);
  const eventTimes = events.map((e) => e.time);
  const ctx: GoogleCtx = { facts, events, eventTimes, sessions, places, drives: answers.drives, noStops: answers.noStops };
  const runs = findRuns(periods, facts.visits, eventTimes);
  const { ranges, overlaps } = dashRanges(periods);
  const dashcamTime: TimeRange[] = ranges.map((r) => ({ start: r.start, end: r.end }));
  const silences: Silence[] = [];

  // The span of the data: visits, activities and usable fixes (path points alone are not data).
  let lo = Infinity, hi = -Infinity;
  const see = (s: number, e: number) => { if (s < lo) lo = s; if (e > hi) hi = e; };
  facts.visits.forEach((v) => see(v.start, v.end));
  facts.activities.forEach((a) => see(a.start, a.end));
  periods.forEach((p) => { if (p.status !== 'review' && p.fixes.length > 0) see(p.fixes[0]!.time, p.fixes[p.fixes.length - 1]!.time); });
  if (lo > hi) return { items: [], runs, silences, dashcamTime, registry: buildRegistry(input.preserved?.pickups ?? [], venues, []), unattached: events };

  const driveActs = facts.activities.map((a, idx) => ({ a, idx })).filter(({ a }) => a.mode === 'IN_PASSENGER_VEHICLE')
    .sort((x, y) => x.a.start - y.a.start || y.a.end - x.a.end); // of drives that start together the longer first, as SEG-02
  const answerFor = (a: { start: number; end: number }) => driveAnswer(answers.drives, a);

  const blocks: Block[] = [];
  const awaiting = new Set<number>();
  const seg12Asks = input.seg12Asks ?? (() => true);
  let haltCounter = 0;
  const skipped = new Map<number, string>();
  const effective: (TimeRange & { startFix?: LatLng })[] = []; // the part of dashcam time the dashcam builds; the fix where an open start is
  // REV-07 (b): own-car answers on drives over a whole standing range, with the camera files of those ranges, by activity.
  const wholeStanding = new Map<number, Set<string>>();
  // REV-07 (c): run trips a taxi or other answer applies to, with the camera files of each run.
  const answeredRuns: { trip: WTrip; answer: DriveAnswer; facts: string[] }[] = [];
  // REV-07 (c), D-95: run trips a taxi or other answer covers only part of, so it does not apply to them.
  const partRuns: typeof answeredRuns = [];
  const trafficTrips: WTrip[] = []; // SEG-11 c: halts taken as traffic, part of the drive around them

  const rangeRuns = ranges.map((D): RangeRuns => {
    const fx = periods[D.period]!.fixes;
    // A run that straddles the trim point of an overlapping range is clipped to the range, starting at its fix.
    // SEG-11 (issue #80): a clipped run is checked again against the run minimum; a shorter piece stays in the halt.
    // Ranges are trimmed only at their start, so a clipped run no longer starts after a silence (not an edge run).
    const myRuns = runs.filter((r) => r.period === D.period && r.last > D.first && r.first < D.last).flatMap((r) => {
      const first = Math.max(r.first, D.first), last = Math.min(r.last, D.last);
      if (last <= first) return [];
      const start = fx[first]!.time, end = fx[last]!.time;
      if (first === r.first && last === r.last) return [{ ...r, extStart: start, extEnd: end }];
      const meters = trackMeters(fx, start, end);
      if (meters < RUN_MIN_METERS) return [];
      return [{ ...r, first, last, start, end, meters, edge: false, orderStops: false, extStart: start, extEnd: end }];
    });
    return { D, myRuns, sils: rangeSilences(fx, D, myRuns) };
  });
  // SEG-17: what the answers do in each place.
  const { disputed, onRun, bothOnRun, where, standing: sharedStanding, moves, held, waiting, startsAt } = answersByPlace(rangeRuns, driveActs.flatMap(({ a }) => { const answer = answerFor(a); return answer ? [{ a, answer }] : []; }), driveActs.map(({ a }) => a));
  ctx.disputed = disputed;
  const isDisputed = (a: TimeRange): boolean => { const d = answerFor(a); return d !== undefined && disputed.has(d); };
  const asked = new Set<DriveAnswer>(); // a disputed answer is asked about once
  const unplaced: Review[] = []; // SEG-12 (issue #346): questions about drives with no answer whose halt has no stop left

  type LiveRun = RangeRuns['myRuns'][number];
  interface Halt { start: number; end: number; prev: LiveRun | null; next: LiveRun | null; ia: number; ib: number }
  // First the edges and halts of every range, then what is outside them, then the ranges themselves: whether an answer applies to a run depends on the trips outside.
  const built: { range: RangeRuns; lo2: number; hi2: number; live: LiveRun[]; halts: Halt[]; haltSils: Sil[][]; allSils: Silence[] }[] = [];
  for (const range of rangeRuns) {
    const { D, myRuns } = range;
    const fx = periods[D.period]!.fixes;
    // SEG-12 a, SEG-13 b at the edges of dashcam time: a Google drive that straddles an edge.
    let lo2 = D.start, hi2 = D.end;
    const leftOpen = myRuns.length > 0 && myRuns[0]!.start <= D.start;
    const touched: number[] = [];
    for (const { a, idx } of driveActs) {
      const given = answerFor(a);
      if (given && (disputed.has(given) || waiting.has(given))) continue; // D-90 (issue #349), SEG-17 (Q5): the camera's record stays as it is
      const { left, right } = edgeDrive(range, a);
      // SEG-17 (2): an answered drive takes nothing from a silence it has no say in, so another answer there still applies.
      const barely = (t: number): Silence | undefined => (given ? range.sils.map(({ s }) => s).find((s) => s.start < t && s.end > t && !hasSay(overlapMs(s, a), s, a)) : undefined);
      if (left?.cuts) lo2 = Math.max(lo2, barely(left.to)?.start ?? left.to);
      if (right?.cuts) hi2 = Math.min(hi2, barely(right.from)?.end ?? right.from);
      for (const side of [left, right]) if (side?.asks) { if (seg12Asks(a.start)) awaiting.add(idx); touched.push(idx); } // SEG-12 (a): the period gate
    }
    if (hi2 < lo2) hi2 = lo2;
    // SEG-13 b (D-43): the dashcam fix where dashcam time starts open (a run starts there: the camera starts up) for the Google stop before it.
    if (hi2 > lo2) effective.push({ start: lo2, end: hi2, ...(leftOpen && lo2 === D.start ? { startFix: fx[D.first]! } : {}) });
    else {
      // A drive covers the whole range with the car standing: the range is left to the drive, which asks SEG-12 (design 0011).
      for (const idx of touched) awaiting.add(idx); // D-60: this case keeps asking on every date; the gate is for the plain edge drive
      for (const idx of touched) skipped.set(idx, `it covers dashcam time ${D.start} to ${D.end}, which the dashcam saw standing and is not built`);
      for (const idx of touched) { // REV-07 (b): an own-car answer over the whole standing range
        if (answerFor(facts.activities[idx]!)?.answer !== 'own_car') continue;
        const set = wholeStanding.get(idx) ?? new Set<string>();
        fixFiles(fx, D.first, D.last).forEach((f) => set.add(f));
        wholeStanding.set(idx, set);
      }
      continue;
    }
    if (lo2 > D.start) silences.push({ start: D.start, end: lo2, before: null, after: null, open: [false, false], meters: null, verdict: 'one_sided' });
    if (hi2 < D.end) silences.push({ start: hi2, end: D.end, before: null, after: null, open: [false, false], meters: null, verdict: 'one_sided' });

    const idxAtOrAfter = (t: number) => lowerBoundBy(fx, t, (f) => f.time);
    const live = myRuns.filter((r) => r.end > lo2 && r.start < hi2);

    // Halts between the runs (SEG-11 b).
    const halts: Halt[] = [];
    let cur = lo2, prev: typeof live[number] | null = null;
    for (const r of live) {
      if (r.start > cur) halts.push({ start: cur, end: r.start, prev, next: r, ia: prev ? prev.last : idxAtOrAfter(cur), ib: r.first });
      cur = r.end; prev = r;
    }
    if (hi2 > cur) halts.push({ start: cur, end: hi2, prev, next: null, ia: prev ? prev.last : idxAtOrAfter(cur), ib: Math.min(D.last, lowerBoundBy(fx, hi2 + 1, (f) => f.time) - 1) });

    // Silences of each halt (SEG-13) and what they do to the runs next to them.
    const haltSils = halts.map((h) => range.sils.filter(({ s, k }) => k >= h.ia && k < h.ib && s.start >= h.start && s.end <= h.end));
    const allSils = haltSils.flat().map(({ s }) => s);
    built.push({ range, lo2, hi2, live, halts, haltSils, allSils });
  }

  // Google ranges: everything the dashcam does not build (SEG-02 to SEG-10).
  const outside: Block[] = [];
  let cursor = lo;
  const ahead = [...effective];
  const rangesOut: { start: number; end: number; left: 'data' | 'seam'; right: 'data' | 'seam'; rightFix?: LatLng }[] = [];
  ahead.forEach((e, i) => {
    if (e.start > cursor) rangesOut.push({ start: cursor, end: e.start, left: i === 0 ? 'data' : 'seam', right: 'seam', ...(e.startFix ? { rightFix: e.startFix } : {}) });
    cursor = e.end;
  });
  if (ahead.length === 0) rangesOut.push({ start: lo, end: hi, left: 'data', right: 'data' });
  else if (hi > cursor) rangesOut.push({ start: cursor, end: hi, left: 'seam', right: 'data' });
  // D-90 (issues #349, #355): outside the camera's record a drive with a disputed answer waits, so nothing else fills its time with miles.
  const disputedDrives = new Set(driveActs.filter(({ a }) => isDisputed(a)).map(({ idx }) => idx));
  // SEG-17 (4), D-96 (issue #376): a drive with no answer that shares time there with a drive answered taxi or other, disputed or not, waits on every date.
  const taxis = driveActs.filter(({ a }) => { const d = answerFor(a); return d !== undefined && d.answer !== 'own_car'; });
  const besideTaxi = new Set(driveActs.filter(({ a }) => !answerFor(a)
    && taxis.some(({ a: t }) => rangesOut.some((r) => hasSay(Math.min(a.end, t.end, r.end) - Math.max(a.start, t.start, r.start), a, t, r)))).map(({ idx }) => idx));
  const waitsOutside = new Set<TimeRange>([...besideTaxi].map((i) => facts.activities[i]!));
  for (const r of rangesOut) {
    const items = buildGoogleRange({ ...r, leftClosed: false, rightClosed: false, awaiting, disputed: disputedDrives, besideTaxi }, ctx);
    for (const it of items) {
      if (it.kind !== 'trip') continue;
      for (const idx of it.activities) { const why = skipped.get(idx); if (why) it.evidence.push(evidence('SEG-12', `Google drive: ${why}`)); }
    }
    for (const [idx, files] of wholeStanding) {
      const on = items.filter((it) => it.kind === 'trip' && it.activities.includes(idx));
      if (on.length > 0) standingReview(on, answerFor(facts.activities[idx]!)!, [...files]);
    }
    outside.push({ kind: 'outside', start: r.start, end: r.end, items });
  }
  // SEG-12, REV-07 (c): the taxi and other answers that a Google trip outside dashcam time took. Such an answer applies to a run only
  // when it covers more than half of it; one that covers less is asked about (issue #366). A trip the answer made in a silence takes
  // nothing from the run (issue #361). D-95 is about a drive that goes on outside the camera's record: one inside a dashcam range
  // keeps its answer for the run even where another drive waiting at the range's edge leaves part of it to Google (issue #386).
  const used = new Set<DriveAnswer>();
  for (const b of outside) {
    for (const it of b.items) {
      if (it.kind !== 'trip' || (it.mode !== 'taxi' && it.mode !== 'other')) continue;
      for (const idx of it.activities) { // every answer that could match the activity, whichever of them applied
        const a = facts.activities[idx]!;
        if (rangeRuns.some(({ D }) => a.start >= D.start && a.end <= D.end)) continue;
        for (const d of answers.drives) if (isAnswerOf(d, a)) used.add(d);
      }
    }
  }

  // D-94: drives with no answer already asked about; one that waits outside dashcam time has its question there (SEG-12 a), about the whole drive.
  const askedOut = new Set(outside.flatMap((b) => b.items.flatMap((it) => (it.kind === 'trip' && it.awaiting === 'SEG-12' ? it.activities : []))));
  for (const { range: { D }, lo2, hi2, live, halts, haltSils, allSils } of built) {
    const fx = periods[D.period]!.fixes;
    const idxAtOrAfter = (t: number) => lowerBoundBy(fx, t, (f) => f.time);
    /** The user's answer about a drive, unless it is disputed or waits for others to agree (SEG-17, Q5). */
    const settledAnswer = (a: TimeRange): DriveAnswer | undefined => { const d = answerFor(a); return d && !disputed.has(d) && !waiting.has(d) ? d : undefined; };
    // SEG-12 b answered "own car": the silence becomes a Google stretch.
    // A drive this silence cuts off is a SEG-12 c drive with a stretch of its own: it says nothing about the silence.
    for (const s of allSils) if (!held.has(s) && driveActs.some(({ a: d }) => d.start < s.end && d.end > s.start && !cutOff(s, d) && settledAnswer(d)?.answer === 'own_car')) s.verdict = 'moved';
    // SEG-13 e (issue #228, D-68): at a closed left side the camera last saw the car standing at a known place; it stood
    // there until it left. The departure comes from SEG-15's walk over the Timeline points in the silence, ending at the
    // first fix after it; the camera was off, so no moving test applies. Time under the standing minimum changes nothing.
    const departures = new Map<Silence, { at: number; last: LatLng; vertex: LatLng; why: string; known: boolean }>();
    for (const { s, k } of haltSils.flat()) {
      if (s.open[0]) continue;
      const a = fx[k]!, b = fx[k + 1]!;
      const inside = pointsIn(facts.points, s.start + 1, s.end - 1);
      const here = [{ lat: a.lat, lng: a.lng, time: s.start }, ...inside];
      // Not moved, right side closed: the first fix after the silence ends the walk. Open right side: that fix already
      // shows the car moving, so it is no vertex of the walk. Moved (also 150 to 200 m): it is away by definition, so the
      // car left shortly before it (never a zero-length stretch).
      const moved = s.verdict === 'moved';
      const v = moved || s.open[1] ? here : [...here, { lat: b.lat, lng: b.lng, time: s.end }];
      const w = walkToDeparture(v, a, () => true);
      const last = v[w.k]!;
      // SEG-13 e (4): the camera needs about 90 s to get GPS after the car starts; the straight line at 25 mph can take longer.
      const reached = moved && w.k === v.length - 1;
      let at = reached ? Math.max(last.time, s.end - Math.max(CAMERA_INIT_MS, travelMs(last, b))) : w.at;
      let vertex: LatLng = reached ? b : v[Math.min(w.k + 1, v.length - 1)]!;
      let why = reached ? 'the first fix after the silence less 90 s or the straight line at 25 mph' : w.k + 1 < v.length ? 'the first Timeline point away from the stop less the straight line at 25 mph' : w.k === v.length - 1 && !moved && !s.open[1] ? 'the first fix after the silence' : 'the last Timeline point at the stop';
      // SEG-13 e (5), D-43: a Google stop at the car's place that ends inside the silence saw it leave.
      for (const vis of facts.visits) if (vis.end > s.start && vis.end < s.end && haversineMeters(vis.position, a) <= VISIT_MATCH_METERS && vis.end < at) { at = vis.end; vertex = vis.position; why = 'the end of the Google stop at the car\'s place'; }
      // SEG-13 e (6): a Google stop at the first fix's place that starts inside a moved silence says the car was already there:
      // the departure is at most its start less the straight line at 25 mph. Before the last vertex at the stop that leaves
      // no standing time: D-43 stands and the trip starts with the silence (never a zero-length drive).
      let dropped = false;
      if (moved) for (const vis of facts.visits) if (vis.start > s.start && vis.start < s.end && haversineMeters(vis.position, b) <= VISIT_MATCH_METERS) {
        const cap = vis.start - travelMs(last, b);
        if (cap < last.time) dropped = true;
        else if (cap < at) { at = cap; vertex = vis.position; why = 'the start of the Google stop at the first fix\'s place less the straight line at 25 mph'; }
      }
      if (dropped) continue;
      // A Google stop that ended before the last Timeline point at the stop is no departure: that point is (evidence only).
      if (at < last.time) { vertex = last; why = 'the last Timeline point at the stop'; }
      at = Math.min(Math.max(at, last.time), s.end);
      // The standing minimum: 5 min at a known place (SEG-07 a), 20 min elsewhere (Kirill, issue #228 Q1).
      const known = knownPlaceAt(places, a, s.start, s.end) !== undefined;
      if (at - s.start < (known ? KNOWN_DWELL_MIN_MS : DWELL_MIN_MS)) continue;
      departures.set(s, { at, last: a, vertex, why, known });
    }
    // SEG-13 b at open sides of silences where the car did not move: an edge drive joins the run (never before SEG-13 e's departure).
    // A drive whose answer differs from another's in a silence the car stood in takes nothing there (issues #360, #364, #375). A taxi or other
    // drive joins only a run such an answer applies to: it never extends the car's own drive (issue #370). Nor does a drive with no
    // answer over time a taxi or other drive covers: that time stays the stop's, and the drive is asked about (D-94, issue #373).
    const shared = (d: TimeRange, r: TimeRange): number => Math.min(d.end, r.end) - Math.max(d.start, r.start);
    /** The undisputed taxi or other answers whose drive a run overlaps by more than 2 min or more than half of the run (issue #382), in save order. */
    const about = (r: TimeRange): DriveAnswer[] =>
      answers.drives.filter((d) => d.answer !== 'own_car' && !disputed.has(d) && (shared(d, r) > ANSWER_TOLERANCE_MS || 2 * shared(d, r) > r.end - r.start));
    /** The time of the run that the undisputed own-car answers, or the undisputed taxi and other answers, cover together. */
    const covered = (r: TimeRange, own: boolean): number => {
      let ms = 0, to = r.start;
      for (const d of answers.drives.filter((x) => (x.answer === 'own_car') === own && !disputed.has(x)).sort((x, y) => x.start - y.start)) {
        const from = Math.max(d.start, to), end = Math.min(d.end, r.end);
        if (end > from) { ms += end - from; to = end; }
      }
      return ms;
    };
    /**
     * Own-car answers cover more of the run, so they decide it, not this answer (D-100, issue #367). All answers of a side count together, as
     * Google may split a drive; one with a trip outside dashcam time is weighed alone (D-95). Where the two drives clash, neither outweighs the other.
     */
    const outweighed = (d: DriveAnswer, r: TimeRange): boolean =>
      !clashes(d, r) && (used.has(d) ? ownOver(r).some((o) => shared(o, r) > shared(d, r)) : covered(r, true) > covered(r, false));
    /** The undisputed own-car answers that reach the run. */
    const ownOver = (r: TimeRange): DriveAnswer[] => answers.drives.filter((o) => o.answer === 'own_car' && !disputed.has(o) && shared(o, r) > 0);
    /** D-101 (issue #397): two drives that share 2 min or less are taken as one after the other; with more, their different answers cannot both be right. */
    const differ = (o: TimeRange, d: TimeRange): boolean => shared(o, d) > ANSWER_TOLERANCE_MS;
    /** D-93, D-101: such an own-car drive reaches the run too, so the run keeps this answer, however much of it each covers, and both are asked about. */
    const clashes = (d: DriveAnswer, r: TimeRange): boolean => ownOver(r).some((o) => differ(o, d));
    /**
     * SEG-12, REV-07 (c) (design 0019 Q2): the taxi or other answer that applies to a run: the latest about it that no own-car answer
     * outweighs (D-100). One that also has a trip outside dashcam time must cover more than half of the run too (issue #366). Except under D-93.
     */
    const toldOf = (r: TimeRange): DriveAnswer | undefined => about(r).filter((d) => bothOnRun.has(d) || clashes(d, r) || (!outweighed(d, r) && (!used.has(d) || 2 * shared(d, r) > r.end - r.start))).at(-1);
    const answerApplies = (r: TimeRange): boolean => toldOf(r) !== undefined;
    /** D-95 (issue #366): where no answer applies to the run, the answers that cover part of it and apply only to their time outside dashcam time. */
    const partsOf = (r: TimeRange): DriveAnswer[] => (answerApplies(r) ? [] : about(r).filter((d) => !outweighed(d, r)));
    /** SEG-17 (4), D-94: a drive answered taxi or other, disputed or not, has a say in the time this drive would take in the silence (never before SEG-13 e's departure). */
    const sharesTaxi = (s: Silence, a: TimeRange): boolean => {
      const from = Math.max(a.start, s.start, departures.get(s)?.at ?? s.start), to = Math.min(a.end, s.end);
      return driveActs.some(({ a: t }) => { const d = answerFor(t); return d !== undefined && d.answer !== 'own_car' && hasSay(overlapMs(t, { start: from, end: to }), t, { start: from, end: to }); });
    };
    /** The runs at the silence's open sides that this drive reaches. */
    const runsAt = (h: Halt, s: Silence, a: TimeRange): LiveRun[] => [s.open[0] ? h.prev : null, s.open[1] ? h.next : null].filter((r): r is LiveRun => r !== null && a.start < r.end && a.end > r.start);
    /** D-94 (issue #373), D-96 (issue #376: one that waits outside dashcam time): a drive with no answer that a taxi or other drive keeps out of a silence the car stood in, also one an own-car answer opened (SEG-12 b). */
    const keptOut = (h: Halt, s: Silence, a: TimeRange): boolean =>
      !carMoved(s) && !answerFor(a) && (held.has(s) ? overlapMs(s, a) > 0 && runsAt(h, s, a).length > 0 // SEG-17, Q5
        : runsAt(h, s, a).some((r) => s.verdict === 'moved' || !answerApplies(r)) && (waitsOutside.has(a) || sharesTaxi(s, a)));
    const joins = (h: Halt, s: Silence, a: TimeRange, r: TimeRange): boolean => {
      if (held.has(s)) return false; // SEG-17, Q5: the whole silence stays the stop's
      const d = answerFor(a);
      if (!d) return !keptOut(h, s, a);
      if (disputed.has(d) || onRun.has(d) || waiting.has(d)) return false;
      return d.answer === 'own_car' || answerApplies(r);
    };
    halts.forEach((h, hi3) => {
      for (const { s } of haltSils[hi3]!) {
        if (s.verdict !== 'not_moved') continue;
        if (s.open[0] && h.prev) for (const { a } of driveActs) if (joins(h, s, a, h.prev) && a.start < h.prev.end && a.end > h.prev.start && a.end > s.start) h.prev.extEnd = Math.max(h.prev.extEnd, Math.min(a.end, s.end));
        if (s.open[1] && h.next) for (const { a } of driveActs) if (joins(h, s, a, h.next) && a.end > h.next.start && a.start < h.next.end && a.start < s.end) h.next.extStart = Math.min(h.next.extStart, Math.max(a.start, s.start, departures.get(s)?.at ?? s.start));
        // SEG-13 b on both sides: edge drives that meet or cross make both runs and the silence one trip.
        if (h.prev && h.next && h.prev.extEnd >= h.next.extStart) h.next.extStart = h.prev.extEnd;
      }
    });

    // Order of blocks: halt, run, halt, run, ...
    let haltAt = 0;
    const pushRun = (r: typeof live[number]) => {
      const trip: WTrip = {
        kind: 'trip', start: r.extStart, end: r.extEnd, mode: 'drive', src: 'dash',
        parts: runParts(D.period, fx, r.first, r.last), activities: [], route: null, awaiting: null, carryInMeters: 0, offerAt: null, distance: null, category: null, chain: null, vehicle: null,
        confidence: DASH_CONFIDENCE, evidence: [evidence('SEG-11', `run of ${distanceText(r.meters)} of track`)], reviews: [],
        from: fx[r.first]!, to: fx[r.last]!, noMode: false, lost: false, meters: r.meters,
      };
      if (r.edge) {
        trip.evidence.push(evidence('SEG-11', 'starts at the first fix after the dashcam silence (GPS acquiring)'));
        if (r.meters < RUN_MIN_METERS) trip.evidence.push(evidence('SEG-11', `kept though under ${distanceText(RUN_MIN_METERS)}: the car moved ${distanceText(haversineMeters(fx[r.first - 1] ?? fx[r.first]!, fx[r.first]!))} across the silence`));
      }
      if (r.orderStops) trip.evidence.push(evidence('SEG-11', 'kept whatever its length: the stops on both sides each hold an order event (D-42)'));
      const told = toldOf(r); // applied below
      if (told !== undefined) {
        answeredRuns.push({ trip, answer: told, facts: fixFiles(fx, r.first, r.last) });
        // D-93, D-101: REV-07 asks about the answer that applies; the own-car answer about an overlapping drive is asked about too, once.
        for (const o of ownOver(r)) if (about(r).some((d) => differ(o, d)) && !asked.has(o)) { asked.add(o); trip.reviews.push(disputeReview(o, 'run')); }
      }
      for (const answer of partsOf(r)) partRuns.push({ trip, answer, facts: fixFiles(fx, r.first, r.last) });
      if (told === undefined) for (const d of about(r)) if (outweighed(d, r)) trip.evidence.push(evidence('REV-07', `your answer "${d.answer === 'taxi' ? 'a taxi' : 'another vehicle'}" covers less of this recorded drive than what you answered as your own car, so it is not applied to it (D-100)`));
      if (r.extStart < r.start) { trip.parts.unshift({ source: 'timeline', start: r.extStart, end: r.start }); trip.start = r.extStart; }
      if (r.extEnd > r.end) { trip.parts.push({ source: 'timeline', start: r.end, end: r.extEnd }); trip.end = r.extEnd; }
      // SEG-11 a, D-35 (3): Google activities over the run belong to its trip.
      facts.activities.forEach((a, i) => { if (a.start < r.end && a.end > r.start) trip.activities.push(i); });
      trip.evidence.push(...(trip.activities.length > 0 ? [evidence('SEG-09', 'a trip that contains a dashcam run is a drive whatever Google says')] : []));
      blocks.push({ kind: 'dash', start: trip.start, end: trip.end, items: [trip] });
    };
    const pushHalt = () => {
      const h = halts[haltAt]!;
      const sils = haltSils[haltAt]!;
      haltAt++;
      const hs = h.prev ? h.prev.extEnd : h.start, he = h.next ? h.next.extStart : h.end;
      if (he < hs || (he === hs && h.prev !== null && h.next !== null)) return;
      // SEG-11 c: a halt between two runs that overlaps no visit, no event and no silence.
      const onlyHalt = sils.length === 0 && h.prev !== null && h.next !== null && hs === h.start && he === h.end;
      const visitOver = facts.visits.some((v) => v.start < he && v.end > hs);
      // D-42: an event the run's 60 s edge gave to this halt (orderStopRuns) counts as in it, so the halt is no traffic.
      // Capped at the run's middle, as orderStopRuns splits a short run's events (a tie goes to the earlier side).
      const edgeOf = (r: { start: number; end: number; orderStops: boolean } | null, tie: number) => (r?.orderStops ? Math.min(EVENT_EDGE_MS, (r.end - r.start) / 2 - tie) : 0);
      const es = hs - edgeOf(h.prev, 1), ee = he + edgeOf(h.next, 0);
      const eventIn = eventTimes[lowerBoundBy(eventTimes, es, (x) => x)] !== undefined && eventTimes[lowerBoundBy(eventTimes, es, (x) => x)]! <= ee;
      const traffic = onlyHalt && !visitOver && !eventIn;
      const arrival = h.prev ? fx[h.prev.last]! : null;
      const haltPos: LatLng = arrival ?? fx[standingFix(fx, Math.max(h.ia, idxAtOrAfter(hs)), Math.max(h.ib, Math.max(h.ia, idxAtOrAfter(hs))))]!;
      const ans = traffic ? answers.halts.find((x) => Math.abs(x.start - hs) <= ANSWER_TOLERANCE_MS && Math.abs(x.end - he) <= ANSWER_TOLERANCE_MS && haversineMeters(x.position, haltPos) <= HALT_ANSWER_METERS) : undefined;
      // SEG-11 c: an answer wins; with none, a halt shorter than N is traffic and a longer one a stop, no review.
      const shortHalt = traffic && !ans && he - hs < TRAFFIC_HALT_MS;
      if (traffic && (ans?.answer === 'traffic' || shortHalt)) {
        const ia = h.ia, ib = h.ib;
        const traffic: WTrip = {
          kind: 'trip', start: hs, end: he, mode: 'drive', src: 'dash',
          parts: [{ source: 'dashcam', start: hs, end: he, period: D.period, first: ia, last: ib }], activities: [], route: null, awaiting: null,
          carryInMeters: 0, offerAt: null, distance: null, category: null, chain: null, vehicle: null, confidence: shortHalt ? TRAFFIC_CONFIDENCE : DASH_CONFIDENCE,
          evidence: [evidence('SEG-11', shortHalt ? `a halt of ${Math.floor((he - hs) / MINUTE_MS)} min ${Math.floor(((he - hs) % MINUTE_MS) / 1000)} s between two runs, taken as traffic` : 'a short halt between two runs, answered as traffic')],
          reviews: [], from: haltPos, to: haltPos, noMode: false, lost: false, meters: null,
        };
        trafficTrips.push(traffic);
        blocks.push({ kind: 'dash', start: hs, end: he, items: [traffic] });
        return;
      }
      // SEG-12 b and c: Google drives with the camera saying the car stood.
      const overlapsRun = (a: { start: number; end: number }) =>
        (h.prev !== null && a.start < h.prev.end && a.end > h.prev.start) || (h.next !== null && a.start < h.next.end && a.end > h.next.start);
      const silenceOf = (a: TimeRange) => sils.map(({ s }) => s).find((s) => a.start < s.end && a.end > s.start && !cutOff(s, a));
      // SEG-13 b: a Google drive that continues over a silence's open side joins that run, whether or not the car moved across the silence.
      const joinsRun = (s: Silence, a: TimeRange) => runsAt(h, s, a).length > 0;
      const questions: { at: number; review: Review }[] = [];
      // A Google stretch of the halt: the moved silences in it (none for a drive over standing alone) and the own-car answers over standing.
      interface GPiece { start: number; end: number; silences: Silence[]; answered: number[]; standing: { idx: number; answer: DriveAnswer; facts: string[] }[] }
      let gPieces: GPiece[] = [];
      const taken: TimeRange[] = []; // the answered drives already in a stretch
      // SEG-13 e: a Google stretch of a moved silence starts at the departure, not at the silence's start.
      for (const { s } of sils) {
        if (s.verdict !== 'moved') continue;
        const from = departures.get(s)?.at ?? s.start;
        if (s.end > from) gPieces.push({ start: from, end: s.end, silences: [s], answered: [], standing: [] });
      }
      // SEG-17, Q5: an own-car answer that waits for the answers that differ in this silence is asked about on its stop.
      const heldHere = sils.map(({ s }) => s).filter((s) => held.has(s));
      for (const s of heldHere) for (const { a } of driveActs) {
        const d = answerFor(a);
        if (!d || !waiting.has(d) || !opens(s, a) || asked.has(d) || questions.some((q) => q.review.about?.value === d)) continue;
        questions.push({ at: s.start, review: disputeReview(d, 'held') });
      }
      for (const { a, idx } of driveActs) {
        if (a.end <= h.start || a.start >= h.end) continue;
        const out = sils.map(({ s }) => s).find((s) => keptOut(h, s, a));
        if (out && !askedOut.has(idx)) {
          askedOut.add(idx);
          questions.push({ at: out.start, review: { rule: 'SEG-12', question: held.has(out) && !sharesTaxi(out, a)
            ? 'The camera was off and the car did not move, and Google shows this drive next to drives whose answers disagree. Was this your car, a taxi, or another vehicle?'
            : 'The camera was off and the car did not move, but Google shows this drive at the same time as one you answered as a taxi or another vehicle. Was this your car, a taxi, or another vehicle?', key: { start: a.start, end: a.end } } });
        }
        if (a.start < D.start || a.end > D.end) continue; // an edge drive: cut or extended above
        const given = answerFor(a);
        const differs = given !== undefined && (disputed.has(given) || onRun.has(given));
        // A drive over a run is asked about here only when its answer differs from another one's and it has time in a silence of this halt the car stood in (issues #360, #364, #375).
        const overRun = overlapsRun(a);
        const sil = overRun ? sils.map(({ s }) => s).find((s) => opens(s, a)) : silenceOf(a);
        if (overRun && !(sil && differs)) continue;
        if (differs) {
          // D-99: an answer about a move is asked where the move starts, below.
          if (!moves.has(given) && !asked.has(given) && !questions.some((q) => q.review.about?.value === given)) questions.push({ at: sil?.start ?? Math.max(a.start, hs), review: disputeReview(given, (sil && carMoved(sil) && a.start >= sil.start && a.end <= sil.end) ? 'moved' : 'standing') });
          continue;
        }
        if (given && waiting.has(given)) continue; // asked about above
        if (a.end <= hs || a.start >= he) continue; // a drive that joined a run has this time (SEG-13 b); a disputed answer above is asked about all the same
        const answered = answerFor(a);
        if (sil && answered?.answer !== 'own_car') {
          // (b) the car did not move in this silence: a Google drive of 0.5 mi or more asks, nothing counts, also when an own-car answer about another drive made it a stretch (issue #344).
          if (!carMoved(sil) && !answered && googleMeters(a, facts.points, a.from, a.to) >= HALF_MILE_METERS) {
            questions.push({ at: sil.start, review: { rule: 'SEG-12', question: 'The camera saw the car stay put, but Google shows a drive. Did you move in another vehicle?', key: { start: a.start, end: a.end } } });
          }
        }
        if (answered) {
          // (c) answered, or (b) answered own car (issue #306): the drive's time becomes a Google stretch with the answered mode.
          // SEG-17: a taxi or other answer has no time in a silence it has a say in, only over the recorded standing around it; nobody's drive has time in a held one.
          const own = answered.answer === 'own_car';
          // SEG-17: an own-car drive and every move it reaches are one trip, also by the minutes it shares with an earlier taxi.
          const begins = Math.max(a.start, hs), after = Math.max(begins, startsAt.get(a) ?? 0);
          const reached = own ? gPieces.filter((g) => g.silences.length > 0 && g.start < after && g.end > begins).map((g) => Math.max(begins, g.start)) : [];
          const whole = { start: Math.min(after, ...reached), end: Math.min(a.end, he) };
          const without = own ? heldHere : sil ? sils.map(({ s }) => s) : heldHere;
          const left = outsideOf(whole, without);
          for (const { start: s, end: e } of left) {
            if (!own && e - s < whole.end - whole.start && !hasSay(e - s, a)) continue; // a taxi's minutes beside a silence
            // Overlapping drives here carry the same answer (SEG-17 (3) took the others): one with time of its own adds it, and SEG-02 joins them into one trip (issue #348).
            if (e <= s || taken.some((x) => x.start <= s && x.end >= e)) continue;
            taken.push({ start: s, end: e });
            if (own) {
              // The car itself drove, so a moved silence the drive reaches into and the drive are one stretch (issue #304).
              // REV-07 (b): an own-car answer over time the camera recorded the car standing; the facts are the files of the halt's fixes over it.
              // The silence counts from its own start: the drive says when the car left, not SEG-13 e's departure.
              const over = gPieces.filter((g) => Math.min(g.start, g.silences[0]?.start ?? g.start) < e && g.end > s);
              // A drive inside one silence lies over no recorded standing: the fixes at the silence's two ends are no contradiction.
              const facts = sil && s >= sil.start && e <= sil.end ? [] : fixFiles(fx, idxAtOrAfter(s), Math.min(D.last, lowerBoundBy(fx, e + 1, (f) => f.time) - 1));
              // One answer can match two near-equal drives: it is one item, with the camera files of both.
              const known = over.flatMap((g) => g.standing);
              const same = known.find((x) => x.answer === answered);
              const standing = same ? known.map((x) => (x === same ? { ...x, facts: [...new Set([...x.facts, ...facts])].sort() } : x)) : [...known, { idx, answer: answered, facts }];
              gPieces = gPieces.filter((g) => !over.includes(g));
              gPieces.push({
                start: Math.min(s, ...over.map((g) => g.start)), end: Math.max(e, ...over.map((g) => g.end)),
                silences: [...new Set(over.flatMap((g) => g.silences))], answered: [...over.flatMap((g) => g.answered), idx], standing,
              });
            } else {
              // A taxi is not the car: where the car moved, the silence keeps its time and the drive has the time around it (issue #304).
              let at = s;
              let mate: GPiece | undefined; // the stretch of an overlapping drive with the same answer: it grows by this drive's own time (issue #348)
              const fill = (end: number): void => {
                if (end <= at) return;
                if (mate) { mate.end = end; mate.answered.push(idx); } else gPieces.push({ start: at, end, silences: [], answered: [idx], standing: [] });
              };
              for (const g of gPieces.filter((x) => x.start < e && x.end > s).sort((x, y) => x.start - y.start)) {
                fill(g.start);
                at = Math.max(at, g.end);
                mate = g.silences.length === 0 ? g : undefined;
              }
              fill(e);
            }
          }
        } else if (!sil) {
          questions.push({ at: Math.max(a.start, hs), review: { rule: 'SEG-12', question: 'Google shows a drive over time the camera saw the car standing. Was this your car with the camera off, a taxi, or another vehicle?', key: { start: a.start, end: a.end } } });
        }
      }
      gPieces.sort((x, y) => x.start - y.start);
      // Pieces of the halt: stop pieces and Google stretches in between.
      const piecesOf: { start: number; end: number; google?: GPiece }[] = [];
      let at = hs;
      for (const g of gPieces) {
        const openLeft = g.silences[0]?.open[0] ?? false;
        if (g.start > at || !openLeft) piecesOf.push({ start: at, end: Math.max(at, g.start) });
        piecesOf.push({ start: g.start, end: g.end, google: g });
        at = g.end;
      }
      const lastG = gPieces[gPieces.length - 1];
      if (he > at || piecesOf.length === 0 || (!h.next && !lastG?.silences.at(-1)?.open[1])) piecesOf.push({ start: at, end: Math.max(at, he) });
      // SEG-12: a question whose moment an answered stretch covers goes to the next stop piece of the halt, or the last one before a run (issue #306).
      const stopPieces = piecesOf.filter((p) => !p.google);
      for (const q of questions) {
        const on = stopPieces.find((p) => p.end >= q.at) ?? stopPieces.at(-1);
        if (on) q.at = Math.min(Math.max(q.at, on.start), on.end);
        else if (q.review.about === undefined) unplaced.push(q.review); // a disputed answer (`about`) is placed below, by `asked`
      }
      let firstPiece = true;
      let haltId = haltCounter++;
      for (const p of piecesOf) {
        if (p.google) {
          const { silences: moved, answered, standing } = p.google;
          const first = moved[0], last = moved.at(-1);
          // SEG-12 b, c (issue #344): where the car stood only an answer makes a drive. One with no answer is built only where it reaches a silence of this stretch across which the car moved (SEG-13 c), or joins a run at its open side (SEG-13 b) with no taxi over that time (D-94). One with a disputed answer is built nowhere (D-90): the car's own move there is SEG-13 d's.
          // An answered drive that reaches a run or an edge of dashcam time has no time over the standing past it, so it takes none from the drive answered here (issue #358): it is built only where the car moved, in a silence at whose open side it joins a run (SEG-13 b), or in one its own-car answer opened (b).
          const reaches = (a: TimeRange, opened: boolean): boolean => moved.some((s) => (opened || carMoved(s) || (joinsRun(s, a) && !keptOut(h, s, a))) && a.start < s.end && a.end > s.start && !cutOff(s, a));
          const elsewhere = (a: TimeRange): boolean => a.start < D.start || a.end > D.end || live.some((r) => a.start < r.end && a.end > r.start);
          const leftOut = new Set(driveActs.filter(({ a, idx }) => {
            const given = settledAnswer(a);
            if (given) return elsewhere(a) && !answered.includes(idx) && !reaches(a, given.answer === 'own_car');
            return answerFor(a) !== undefined || !reaches(a, false);
          }).map(({ idx }) => idx));
          const google = (c: GoogleCtx): WItem[] => {
            const items = buildGoogleRange({
              start: p.start, end: p.end, left: 'seam', right: 'seam', leftClosed: first ? !first.open[0] : false, rightClosed: last ? !last.open[1] : false,
              awaiting: new Set<number>(), kept: new Set(answered), leftOut,
              // SEG-13 b (D-43): in a silence where the car moved, a Google stop reaching its right side from afar is cut.
              ...(last ? { rightFix: fx[Math.min(D.last, idxAtOrAfter(p.end))]! } : {}),
            }, c);
            for (const it of items) {
              if (it.kind !== 'trip' || it.mode !== 'drive') continue;
              if (first) {
                // SEG-13 d: each drive of a stretch is a drive of the car, confidence 0.8, evidence both fixes and the distance.
                if (!it.lost && it.evidence.every((e) => e.rule !== 'SEG-03')) it.confidence = Math.min(it.confidence, GOOGLE_CONFIDENCE);
                for (const s of moved) it.evidence.push(evidence('SEG-13', `the car moved ${distanceText(s.meters ?? 0)} between fixes ${fmtPos(fx[s.before!.index]!)} and ${fmtPos(fx[s.after!.index]!)}`));
              }
            }
            for (const x of standing) {
              const on = items.filter((it) => it.kind === 'trip' && it.activities.includes(x.idx));
              standingReview(on.length > 0 ? on : items, x.answer, x.facts);
            }
            return items;
          };
          const settled = first && inPending(ctx, p) ? google(settledCtx(ctx)) : null;
          // D-99 (issue #393): a disputed own-car answer about the move leaves the move the car's own (SEG-13 d).
          const disputedMove = first !== undefined && carMoved(first) && driveActs.some(({ a }) => { const d = answerFor(a); return d?.answer === 'own_car' && moves.has(d) && a.start < first.end && a.end > first.start && !cutOff(first, a); });
          const taxiMove = !disputedMove && first !== undefined && carMoved(first) && driveActs.some(({ a }) => { const d = settledAnswer(a); return d !== undefined && d.answer !== 'own_car' && a.start < first.end && a.end > first.start && !cutOff(first, a); });
          blocks.push({ kind: first ? 'silence' : 'answered', start: p.start, end: p.end, items: google(ctx), ...(first ? { silence: first } : {}), ...(settled ? { settled } : {}), ...(disputedMove ? { disputedMove } : {}), ...(taxiMove ? { taxiMove } : {}) });
          firstPiece = false;
          haltId = haltCounter++;
          continue;
        }
        // A stop piece, with Google walks and the like inside it as trips of the same halt (SEG-11 b).
        const startsAfterRun = firstPiece && h.prev !== null && p.start === h.prev.extEnd;
        // SEG-14 b: the standing fix is looked for inside the stop piece only, never in the run after it.
        // A piece that starts and ends inside a moved silence (an answered drive ended there, the car left later) has no fix: the car is at the last fix before it.
        const inside = sils.find(({ s }) => s.verdict === 'moved' && p.start > s.start && p.end < s.end);
        const pFrom = inside ? inside.k : Math.min(D.last, idxAtOrAfter(p.start));
        const pTo = Math.max(pFrom, Math.min(D.last, lowerBoundBy(fx, p.end + 1, (f) => f.time) - 1));
        const fixAt = startsAfterRun && arrival ? arrival : fx[standingFix(fx, pFrom, pTo)]!;
        const pos: LatLng = { lat: fixAt.lat, lng: fixAt.lng };
        const source: PositionSource = startsAfterRun ? 'dashcam_arrival' : 'dashcam_fix';
        const thisHalt = haltId;
        const mkStop = (s: number, e: number): WStop => ({
          kind: 'stop', start: s, end: e, src: 'dash', synthetic: false, split: false,
          position: { value: pos, confidence: DASH_CONFIDENCE, evidence: [evidence('SEG-14', `${source === 'dashcam_arrival' ? 'the last moving fix of the run' : 'the first standing fix in the stop'} ${fmtPos(pos)}`)], source },
          type: { value: 'stop', confidence: 0.5, evidence: [], place: null },
          visit: null, halt: thisHalt, carryMeters: 0, offer: null, offerPoint: false, personal: null, events: [], confidence: DASH_CONFIDENCE,
          evidence: [evidence('SEG-11', 'the car standing, from the dashcam')], reviews: [],
        });
        const items: WItem[] = [];
        const walks = facts.activities.map((a, idx) => ({ a, idx })).filter(({ a }) => a.mode !== 'IN_PASSENGER_VEHICLE' && a.start < p.end && a.end > p.start && a.end > a.start)
          .sort((x, y) => x.a.start - y.a.start);
        let tailStart = p.start;
        for (const { a, idx } of walks) {
          const ws = Math.max(a.start, tailStart), we = Math.min(a.end, p.end);
          if (we <= ws) continue;
          const before = mkStop(tailStart, ws), after = mkStop(we, p.end);
          const mode = a.mode === 'WALKING' || a.mode === 'ON_FOOT' ? 'walk' : a.mode === 'CYCLING' ? 'cycle' : 'other';
          const meters = a.start === ws && a.end === we ? googleMeters(a, facts.points, pos, pos) : null;
          const trip: WTrip = {
            kind: 'trip', start: ws, end: we, mode, src: 'dash', parts: [{ source: 'timeline', start: ws, end: we }], activities: [idx],
            route: null, awaiting: null, carryInMeters: 0, offerAt: null, distance: null, category: null, chain: null, vehicle: null, confidence: GOOGLE_CONFIDENCE,
            evidence: [evidence('SEG-11', 'a Google movement inside a halt is a trip of its own mode')], reviews: [],
            from: pos, to: pos, noMode: false, lost: false, meters,
          };
          if (absorbs(ctx, before, trip, after) !== null) continue;
          items.push(before, trip);
          tailStart = we;
        }
        const stop = mkStop(tailStart, p.end);
        items.push(stop);
        const stopsOf = items.filter((i): i is WStop => i.kind === 'stop');
        const stopAt = (t: number) => stopsOf.find((i) => i.end >= t) ?? stop;
        // SEG-13 a: silences where the car did not move stay in the stop.
        for (const { s } of sils) {
          if (s.verdict !== 'not_moved' || s.start < p.start || s.end > p.end) continue;
          const target = stopAt(s.start);
          target.confidence = Math.min(target.confidence, SILENCE_STOP_CONFIDENCE);
          target.evidence.push(evidence('SEG-13', `the car did not move across the silence: fixes ${fmtPos(fx[s.before!.index]!)} and ${fmtPos(fx[s.after!.index]!)} are ${distanceText(s.meters ?? 0)} apart`));
        }
        // SEG-13 e: the standing before a silence belongs to this stop, with evidence of where the departure was placed.
        for (const { s } of sils) {
          const d = departures.get(s);
          if (!d || d.at <= p.start || d.at > p.end) continue;
          const from = Math.max(s.start, p.start); // an answered drive may have used the silence's first minutes
          const target = stopAt(from);
          target.confidence = Math.min(target.confidence, SILENCE_STOP_CONFIDENCE);
          target.evidence.push(evidence('SEG-13', `the car stood at ${d.known ? 'the known place' : 'a place'} ${fmtPos(d.last)} until it left: ${Math.round((d.at - from) / MINUTE_MS)} min of the silence belong to the stop; the departure was placed by ${d.why} ${fmtPos(d.vertex)}`));
        }
        for (const q of questions) {
          if (q.at < p.start || q.at > p.end) continue;
          const target = stopAt(q.at);
          target.confidence = Math.min(target.confidence, REVIEW_CONFIDENCE);
          target.reviews.push(q.review);
          if (q.review.about?.kind === 'drives') asked.add(q.review.about.value);
        }
        blocks.push({ kind: 'dash', start: p.start, end: p.end, items });
        firstPiece = false;
      }
    };
    let ri = 0;
    // Interleave halts and runs in time order.
    while (haltAt < halts.length || ri < live.length) {
      const nextHalt = halts[haltAt], nextRun = live[ri];
      if (nextHalt && (!nextRun || nextHalt.start <= nextRun.start)) pushHalt();
      else { pushRun(nextRun!); ri++; }
    }
    for (const { s } of haltSils.flat()) silences.push(s);
  }

  // One item per answer, naming the files of every run it applies to or covers part of, on each of those trips.
  const runFacts = new Map<DriveAnswer, Set<string>>();
  for (const { answer, facts: f } of [...answeredRuns, ...partRuns]) { const u = runFacts.get(answer) ?? new Set<string>(); f.forEach((x) => u.add(x)); runFacts.set(answer, u); }
  // The queue shows an answer's items once, so one that applies to a run and not to another says both on each (D-95).
  const reviewOf = (answer: DriveAnswer): Review | null => {
    const said = answer.answer === 'taxi' ? 'a taxi' : 'another vehicle';
    const applies = answeredRuns.some((x) => x.answer === answer), part = partRuns.some((x) => x.answer === answer);
    const what = !part ? 'the camera recorded your car driving then.'
      : applies ? "the camera recorded your car driving then. Your answer applies to a recorded drive it covers more than half of. Another recorded drive, which it covers no more than half of, stays your car's."
        : "that covers no more than half of a drive the camera recorded. The recorded drive stays your car's, and your answer applies only to its time outside the camera's record.";
    return contradiction(answer, [...runFacts.get(answer)!], `You said this was ${said}, but ${what} Keep your answer?`, { about: { kind: 'drives', value: answer }, computed: 'own_car' });
  };
  for (const { trip, answer } of answeredRuns) {
    trip.mode = answer.answer as 'taxi' | 'other';
    trip.evidence.push(evidence('SEG-12', `the user answered ${answer.answer === 'taxi' ? 'a taxi or ride-share' : 'another vehicle, or on foot'}`));
    // SEG-11 c: a traffic halt next to the run is part of that drive and takes the answer too, so the trips stay one.
    for (const t of trafficTrips) if (t.mode === 'drive' && (t.start === trip.end || t.end === trip.start)) t.mode = trip.mode;
    const review = reviewOf(answer);
    if (review === null) continue;
    trip.reviews.push(review);
    trip.evidence.push(evidence('REV-07', 'the camera recorded this drive (D-19)'));
  }
  for (const { trip, answer } of partRuns) {
    trip.evidence.push(evidence('REV-07', `your answer "${answer.answer === 'taxi' ? 'a taxi' : 'another vehicle'}" covers no more than half of this recorded drive, so it is not applied to it (D-95)`));
    const review = reviewOf(answer);
    if (review !== null) trip.reviews.push(review);
  }
  // Empty gaps between dashcam ranges are blocks too, so the stitch sees every hole.
  const all = [...blocks, ...outside].sort((a, b) => a.start - b.start || a.end - b.end);
  const taps = [...(answers.taps ?? [])].sort((a, b) => a.time - b.time);
  const eventCtx: EventCtx = { ...ctx, periods, taps, storeOf: new Map(orders.map((o) => [o.id, o.store])) };
  const out = stitch(all, eventCtx);
  // D-90 (issue #349): a disputed answer no halt asked about is asked on its waiting trip, else on the camera's stop or another waiting trip over it, else on the nearest stop (never on a trip that counts).
  const stops = out.filter((it): it is WStop => it.kind === 'stop');
  const awayFrom = (t: TimeRange) => (it: WStop): number => Math.max(0, it.start - t.end, t.start - it.end);
  const nearestStop = (t: TimeRange): WStop | undefined => { const away = awayFrom(t); return [...stops].sort((x, y) => away(x) - away(y))[0]; };
  for (const given of [...disputed, ...onRun, ...waiting]) {
    if (asked.has(given)) continue;
    const away = awayFrom(given);
    const on = out.find((it) => it.kind === 'trip' && it.awaiting === 'SEG-12' && it.activities.some((i) => answerFor(facts.activities[i]!) === given))
      ?? stops.find((it) => it.src === 'dash' && where.has(given) && it.start <= where.get(given)! && it.end > where.get(given)!)
      ?? stops.find((it) => it.src === 'dash' && moves.has(given) && it.end === where.get(given)) // D-99: the stop where the move starts
      ?? stops.find((it) => it.src === 'dash' && away(it) === 0)
      ?? out.find((it) => it.kind === 'trip' && it.awaiting === 'SEG-12' && it.start < given.end && it.end > given.start)
      ?? nearestStop(given);
    if (!on) continue;
    on.confidence = Math.min(on.confidence, REVIEW_CONFIDENCE);
    on.reviews.push(disputeReview(given, waiting.has(given) ? 'held' : moves.has(given) ? 'moved' : sharedStanding.has(given) ? 'standing' : null));
  }
  // SEG-17 (7): until #408 makes such a move wait, a taxi or other answer over a move that counts as the car's gets its item too.
  for (const { a } of driveActs) {
    const given = answerFor(a);
    if (!given || given.answer === 'own_car' || out.some((it) => it.reviews.some((r) => r.about?.value === given))) continue;
    // An own-car answer that is about no Google drive is about the move itself, and settles it.
    const settled = (t: TimeRange): boolean => answers.drives.some((d) => d.answer === 'own_car' && d.start <= t.start + ANSWER_TOLERANCE_MS && d.end >= t.end - ANSWER_TOLERANCE_MS && !driveActs.some((x) => isAnswerOf(x.a, d)));
    const counts = rangeRuns.some(({ D, sils }) => a.start >= D.start && a.end <= D.end && sils.some(({ s }) => carMoved(s) && !cutOff(s, a) && hasSay(overlapMs(s, a), s, a)
      && !settled({ start: Math.max(s.start, a.start), end: Math.min(s.end, a.end) })
      && out.some((it) => { const move = { start: Math.max(s.start, a.start), end: Math.min(s.end, a.end) }; return isDriveTrip(it) && it.awaiting === null && hasSay(overlapMs(it, move), it, move); })));
    const on = counts ? nearestStop(given) : undefined;
    if (!on) continue;
    on.confidence = Math.min(on.confidence, REVIEW_CONFIDENCE);
    on.reviews.push(disputeReview(given, 'car'));
  }
  // D-96 (issue #376): a drive whose whole time other drives took has no trip to ask on. One under 20 m is noise (SEG-04 a).
  for (const idx of besideTaxi) {
    const a = facts.activities[idx]!;
    const asks = (q: Review): boolean => q.rule === 'SEG-12' && q.about === undefined && q.key.start === a.start && q.key.end === a.end;
    if (unplaced.some(asks) || out.some((it) => it.reviews.some(asks)) || googleMeters(a, facts.points, a.from, a.to) < MERGE_DRIVE_METERS) continue;
    unplaced.push({ rule: 'SEG-12', question: BESIDE_TAXI_QUESTION, key: { start: a.start, end: a.end } });
  }
  // SEG-12 (issue #346): one drive joined the runs on both sides of the halt, so a question in it goes to the nearest stop, never to the trip that counts.
  for (const review of unplaced) {
    const on = nearestStop(review.key);
    if (!on) continue;
    on.confidence = Math.min(on.confidence, REVIEW_CONFIDENCE);
    on.reviews.push(review);
  }
  // EVT-01 to EVT-07 inside the build, after the stitch: no later repair pass (design 0013).
  const attached = attachEvents(out, eventCtx);
  const { items, registry } = finish(attached.items, ctx, overlaps, orders, venues, { facts, periods, dashcamTime, silences }, input.preserved ?? null);
  return { items, runs, silences: silences.sort((a, b) => a.start - b.start), dashcamTime, registry, unattached: attached.unattached };
}

/** REV-07: the fact keys of the camera files of fixes `first` to `last` of a period. */
function fixFiles(fx: readonly { origin: { fileId: string } }[], first: number, last: number): string[] {
  const ids = new Set<string>();
  for (let i = Math.max(0, first); i <= last && i < fx.length; i++) ids.add(`dashcam:${fx[i]!.origin.fileId}`);
  return [...ids].sort();
}

/** REV-07 (b): the item about an own-car answer over recorded standing, on the first drive trip of the stretch the answer made. */
function standingReview(items: readonly WItem[], answer: DriveAnswer, facts: readonly string[]): void {
  const review = contradiction(answer, facts, 'You said this was your own car with the camera off, but the camera recorded your car standing then. Keep your answer?', { about: { kind: 'drives', value: answer }, computed: null });
  if (review === null) return;
  const on = items.find(isDriveTrip) ?? items.find((i) => i.kind === 'trip') ?? items[0];
  if (on === undefined) return;
  on.reviews.push(review);
  on.evidence.push(evidence('REV-07', 'the camera recorded the car standing over this drive (D-19)'));
}

// ---- Stitching (SEG-01, SEG-13 c): one appender, no repair ----
/** SEG-13 d, DIST-06: the car's own move across a silence, with no route: a drive in review. */
function silenceDrive(start: number, end: number, from: LatLng, to: LatLng, why: string): WTrip {
  return {
    kind: 'trip', start, end, mode: 'drive', src: 'google', parts: [{ source: 'timeline', start, end }], activities: [], route: 'DIST-06',
    awaiting: null, carryInMeters: 0, offerAt: null, distance: null, category: null, chain: null, vehicle: null, confidence: REVIEW_CONFIDENCE,
    evidence: [evidence('SEG-13', why), evidence('DIST-06', 'route unknown')],
    reviews: [{ rule: 'DIST-06', question: 'The route of this drive is estimated. Was the dashcam off for this drive?', key: { start, end } }],
    from, to, noMode: false, lost: false, meters: null,
  };
}

/** SEG-13 d (D-97, D-102): the user's answer about the car's move across a hole in the camera's record, or the wait for it. */
function decideMove(ctx: GoogleCtx, drive: WTrip, moved: number): void {
  const gap: TimeRange = { start: drive.start, end: drive.end };
  const found = driveAnswer(ctx.drives, gap);
  // D-99 (issue #393): a disputed own-car answer about the move neither decides it nor makes it wait: the move is the car's, in review, and both answers are asked about.
  const own = found && !(found.answer === 'own_car' && ctx.disputed?.has(found)) ? found : undefined;
  if (own) {
    // The user answered the move itself (SEG-12).
    drive.evidence.push(evidence('SEG-12', own.answer === 'own_car' ? SEG12_ANSWERED : `the user answered ${own.answer === 'taxi' ? 'a taxi or ride-share' : 'another vehicle, or on foot'}`));
    if (own.answer !== 'own_car') { drive.mode = own.answer; drive.route = null; drive.reviews = []; }
  } else if (!found && ctx.drives.some((d) => d.answer !== 'own_car' && d.start < gap.end && d.end > gap.start)) {
    // D-97 (issue #383): the camera shows the car moved over time answered as a taxi or another vehicle, so the move
    // waits for the user's answer and counts in no total (OUT-01).
    drive.awaiting = 'SEG-12';
    drive.reviews = [{ rule: 'SEG-12', question: `The camera shows your car moved ${distanceText(moved)} while it recorded nothing, but you answered this time as a taxi or another vehicle. Was this your car, a taxi, or another vehicle?`, key: gap }];
  }
}

function zeroStop(t: number, pos: LatLng, source: PositionSource, why: string, src: Src): WStop {
  return {
    kind: 'stop', start: t, end: t, src, synthetic: true, split: false,
    position: { value: pos, confidence: source === 'dashcam_arrival' || source === 'dashcam_fix' ? DASH_CONFIDENCE : POSITION_GOOGLE_CONFIDENCE, evidence: [evidence('SEG-14', why)], source },
    type: { value: 'stop', confidence: 0.5, evidence: [], place: null },
    visit: null, halt: null, carryMeters: 0, offer: null, offerPoint: false, personal: null, events: [], confidence: POSITION_GOOGLE_CONFIDENCE,
    evidence: [evidence('SEG-01', 'a zero-length stop, because a trip needs a stop at both ends')], reviews: [],
  };
}

/** SRC-07 (issue #322): the same facts read as if no file question were open. */
const settledCtx = <C extends GoogleCtx>(ctx: C): C => ({ ...ctx, facts: { ...ctx.facts, stretches: [] } });

/**
 * SEG-13 d (issue #307): the drives of a moved silence's stretch when joining it to the dashcam stops around it would absorb
 * every one of them (SEG-05, SEG-04 a), at once or as the pieces EVT-02 splits them into (issue #312), else []. They do not
 * show the car's move, so the stretch counts as holding no Google drive. The answer comes from the real join and split, run
 * on copies. Next to a trip a drive is never lost: it joins it.
 * A drive short by Google's distance alone does not explain the move either, however far the camera saw the car go; one between
 * two of the stretch's own Google stops over 500 m apart does, unless joining those
 * to the dashcam stops leaves it short (issue #311).
 * Read as if no SRC-07 question were open: a drive kept only because it waits (issue #322) does not explain the move either.
 */
function onlyShortDrives(items: readonly WItem[], block: Block, prev: WItem | undefined, after: Block | undefined, ctx: EventCtx): WTrip[] {
  const next = after?.items[0];
  const drives = items.filter(isDriveTrip);
  if (drives.length === 0 || prev?.kind !== 'stop' || !after || next?.kind !== 'stop') return [];
  // SEG-05 never absorbs a drive with no activity of Google's (lost movement). In the join below such a drive can only be
  // the SEG-03 gap to the dashcam stop after the silence.
  if (drives.some((t) => t.activities.length === 0)) return [];
  const between = items.some((t, i) => {
    const a = items[i - 1], b = items[i + 1];
    return isDriveTrip(t) && a?.kind === 'stop' && b?.kind === 'stop' && haversineMeters(a.leave ?? a.position.value, b.arrive ?? b.position.value) >= SHORT_METERS;
  });
  const out: WItem[] = [structuredClone(prev)];
  // The join still decides: a Google stop that merges into the dashcam stop may leave even such a drive short.
  const byGoogle = { ...settledCtx(ctx), byGoogleDistance: !between };
  for (const it of items) append(out, structuredClone(it), block, byGoogle);
  append(out, structuredClone(next), after, byGoogle);
  if (!out.some((i) => isDriveTrip(i) && i.activities.length > 0)) return drives;
  // EVT-02 (issue #312): an order event inside a drive kept it above, but SEG-05 may absorb the pieces; then any drive left shows the move.
  return attachEvents(out, byGoogle).items.some(isDriveTrip) ? [] : drives;
}

/** SEG-13 d (issue #312): the stretch without `short`; two Google stops of one place (at most 150 m apart) around such a drive are one stop, as SEG-05 joins them. */
function withoutDrives(items: readonly WItem[], short: readonly WTrip[]): WItem[] {
  const out: WItem[] = [];
  items.forEach((it, i) => {
    if (short.some((t) => t === it)) return;
    const last = out[out.length - 1];
    if (it.kind === 'stop' && last?.kind === 'stop' && short.some((t) => t === items[i - 1])
      && haversineMeters(last.position.value, it.position.value) <= MOVED_METERS) mergeStops(last, it);
    else out.push(it);
  });
  return out;
}

function stitch(blocks: Block[], ctx: EventCtx): WItem[] {
  const out: WItem[] = [];
  // SEG-13 d (issue #332): the block before is a silence the car moved across that keeps a Google drive.
  let kept = false;
  blocks.forEach((block, bi) => {
    const seen = kept;
    kept = false;
    let items = block.items;
    // SEG-13 d: a moved silence with no drive trip.
    if (block.kind === 'silence' && block.silence) {
      if (block.settled) items = block.settled;
      const s = block.silence;
      const prev = out[out.length - 1];
      const next = blocks[bi + 1]?.items[0];
      const short = s.meters !== null && s.meters > MOVED_METERS ? onlyShortDrives(items, block, prev, blocks[bi + 1], ctx) : [];
      if (short.length > 0) items = withoutDrives(items, short);
      const shown = short.length === 0 ? 'Google shows no drive' : `Google shows only a short drive of ${short.map((t) => distanceText(t.meters ?? haversineMeters(t.from, t.to))).join(' and ')} that does not explain the move (SEG-05)`;
      const mk = (start: number, end: number, from: LatLng, to: LatLng): WTrip => silenceDrive(start, end, from, to, `the car moved ${distanceText(s.meters ?? 0)} while the dashcam was silent and ${shown}`);
      // SEG-16: set the drive's time and the stops' edges from the result; the evidence names the stops that gave.
      const giveTime = (drive: WTrip, r: SeamTime, earlier: WStop | null, later: WStop | null): void => {
        const note = seamEvidence(r);
        drive.start = r.start; drive.end = r.end;
        drive.parts = [{ source: 'timeline', start: r.start, end: r.end }];
        drive.evidence.push(note.drive);
        drive.reviews = drive.reviews.map((x) => ({ ...x, key: { start: r.start, end: r.end } }));
        if (earlier && note.earlier) { earlier.end = r.start; earlier.evidence.push(note.earlier); }
        if (later && note.later) { later.start = r.end; later.evidence.push(note.later); }
      };
      // SEG-16: the drive between the camera side and the Google stop `only` that fills the stretch's edge there.
      const seamDriveAt = (only: WStop, gives: 'earlier' | 'later', camPos: LatLng, farOpen: boolean): WItem[] => {
        const seam = gives === 'later' ? only.start : only.end;
        const cam: SeamSide = { start: seam, end: seam, pos: camPos, fixed: true };
        const g: SeamSide = { start: only.start, end: only.end, pos: only.position.value, fixed: false };
        const r = gives === 'later' ? seamTime(ctx, cam, g, seam, null) : seamTime(ctx, g, cam, seam, null);
        const drive = gives === 'later' ? mk(seam, seam, camPos, only.position.value) : mk(seam, seam, only.position.value, camPos);
        if (r.end <= r.start) return gives === 'later' ? [drive, only] : [only, drive];
        giveTime(drive, r, gives === 'earlier' ? only : null, gives === 'later' ? only : null);
        // A stop that gave all its time is dropped; the drive runs to the camera side.
        const gone = gives === 'later' ? only.start >= only.end : only.end <= only.start;
        // SEG-13 c: with the other side open the empty stretch extends that run instead; no DIST-06 drive.
        if (gone) return farOpen ? [] : [drive];
        return gives === 'later' ? [drive, only] : [only, drive];
      };
      let made = false;
      if (!items.some(isDriveTrip)) {
        const stops = items.filter((i): i is WStop => i.kind === 'stop');
        const posOf = (it: WItem | undefined, side: 'prev' | 'next'): LatLng | null =>
          it === undefined ? null : it.kind === 'stop' ? it.position.value : side === 'prev' ? it.to : it.from;
        const pl = posOf(prev, 'prev'), pr = posOf(next, 'next');
        // SEG-13 c, D-43: a side is open when its neighbor is a trip; the movement next to it belongs to that trip
        // (the hole rule below), so SEG-13 d's DIST-06 drive is made only between two stops.
        // D-99 (issue #393): where a disputed answer is about the move, a run of another mode (REV-07 c) keeps its own time and the move is this drive.
        const takes = (t: WItem | undefined): boolean => t?.kind === 'trip' && !(block.disputedMove && t.mode !== 'drive');
        // D-102 (issue #368): next to a run that is the car's, the way between the camera and the nearest Google stop (the whole silence with
        // no stop) that a taxi or other answer covers is a drive of its own; the run takes it only when the user answered it "own car".
        const isRun = (t: WItem | undefined): boolean => t?.kind === 'trip' && t.mode === 'drive';
        const waits = block.taxiMove === true && (isRun(prev) || isRun(next));
        const holds = (t: WItem | undefined, way: TimeRange): boolean => waits && (t?.kind === 'stop' || isRun(t))
          && ctx.drives.some((d) => d.answer !== 'own_car' && !ctx.disputed?.has(d) && d.start < way.end && d.end > way.start)
          && !(isRun(t) && driveAnswer(ctx.drives, way)?.answer === 'own_car');
        const heldL = holds(prev, { start: block.start, end: stops[0]?.start ?? block.end }), heldR = holds(next, { start: stops.at(-1)?.end ?? block.start, end: block.end });
        const openL = takes(prev) && !heldL, openR = takes(next) && !heldR;
        if (stops.length === 0) {
          if (openL || openR) items = [];
          else if (pl && pr) {
            const from = items.length > 0 ? (items[0] as WTrip).from : pl;
            const to = items.length > 0 ? (items[items.length - 1] as WTrip).to : pr;
            items = [mk(block.start, block.end, from, to)];
          }
        } else if (stops.length === 1 && pl && pr) {
          // SEG-13 d: the car moved, so a drive joins the Google stop to the dashcam side farther from it; an open far side keeps the stop alone.
          const only = stops[0]!;
          const farLeft = haversineMeters(only.position.value, pl) >= haversineMeters(only.position.value, pr);
          // SEG-16: when the Google stop reaches the stretch's edge there, the drive has no time; the stop gives it. The camera side is fixed.
          if (farLeft) {
            if (openL) items = [only];
            else if (block.start === only.start && haversineMeters(pl, only.position.value) > 0) items = seamDriveAt(only, 'later', pl, openR);
            else items = [mk(block.start, only.start, pl, only.position.value), only];
          } else if (openR) items = [only];
          else if (only.end === block.end && haversineMeters(pr, only.position.value) > 0) items = seamDriveAt(only, 'earlier', pr, openL);
          else items = [only, mk(only.end, block.end, only.position.value, pr)];
        } else if (stops.length >= 2) {
          const first = stops[0]!, last = stops[stops.length - 1]!;
          const a = items.indexOf(first), b = items.indexOf(last);
          const drive = mk(first.end, last.start, first.position.value, last.position.value);
          // SEG-16: touching Google stops, both free: the earlier gives first.
          if (drive.start === drive.end && haversineMeters(drive.from, drive.to) > 0) {
            const r = seamTime(ctx, { start: first.start, end: first.end, pos: drive.from, fixed: false }, { start: last.start, end: last.end, pos: drive.to, fixed: false }, drive.start, null);
            if (r.end > r.start) giveTime(drive, r, first, last);
          }
          items = [...items.slice(0, a + 1), drive, ...items.slice(b)];
        }
        // D-102: a held way with no drive yet, at the camera side nearer to the stop, gets its own; then each waits for the user's answer, as between two runs (D-97).
        const firstStop = items.find((i): i is WStop => i.kind === 'stop'), lastStop = items.filter((i): i is WStop => i.kind === 'stop').at(-1);
        if (heldL && pl && firstStop && !isDriveTrip(items[0]!) && firstStop.start > block.start && haversineMeters(pl, firstStop.position.value) > MOVED_METERS) items = [mk(block.start, firstStop.start, pl, firstStop.position.value), ...items.slice(items.indexOf(firstStop))];
        if (heldR && pr && lastStop && !isDriveTrip(items.at(-1)!) && lastStop.end < block.end && haversineMeters(lastStop.position.value, pr) > MOVED_METERS) items = [...items.slice(0, items.indexOf(lastStop) + 1), mk(lastStop.end, block.end, lastStop.position.value, pr)];
        made = items.some(isDriveTrip);
        if (waits) for (const it of items) if (isDriveTrip(it)) decideMove(ctx, it, stops.length === 0 ? s.meters! : haversineMeters(it.from, it.to));
        // The drive measures the whole move, so a short drive absorbed inside the stretch adds nothing to it (issue #307).
        if (s.meters !== null && s.meters > MOVED_METERS && made) for (const it of items) if (it.kind === 'stop') { it.carryMeters = 0; delete it.pieces; delete it.arrive; delete it.leave; }
      }
      // SRC-07 (issue #322): the settled reading only tells whether SEG-13 d makes its drive. Without that drive the stretch keeps the drives that wait.
      if (block.settled && !made && block.items.some(isDriveTrip)) items = block.items;
      kept = !made && s.meters !== null && s.meters > MOVED_METERS && items.some(isDriveTrip);
    }
    // SEG-13 d (issues #332, #336): the car moved, so the way from where the camera last saw it to the silence's Google drive,
    // and from there to where the camera next saw it, is a drive. A side that is a run has its stop at the run's fix.
    const isCam = (i: WItem | undefined): boolean => i?.kind === 'stop' && i.src === 'dash';
    const base = out.length, before = out[base - 1], leftTime = before?.end ?? block.start;
    items.forEach((it, i) => {
      const last = out[out.length - 1], time = it.start;
      append(out, it, block, ctx);
      if (!seen || i > 0) return;
      const cam = it.kind === 'stop' ? out.length - 1 : out.length - 2;
      if (isCam(out[cam])) driveToCamera(ctx, out, cam, -1, { time, trip: last });
    });
    const cam = before?.kind === 'stop' ? base - 1 : base;
    if (kept && isCam(out[cam])) driveToCamera(ctx, out, cam, 1, { time: leftTime, trip: items[0] });
  });
  const last = out[out.length - 1];
  if (last?.kind === 'trip') out.push(zeroStop(last.end, last.to, last.src === 'dash' ? 'dashcam_arrival' : 'timeline_activity', 'the end of the data', last.src));
  return out;
}

function append(out: WItem[], n: WItem, block: Block, ctx: GoogleCtx): void {
  const last = out[out.length - 1];
  if (!last) {
    if (n.kind === 'trip') out.push(zeroStop(n.start, n.from, n.src === 'dash' ? 'dashcam_fix' : 'timeline_activity', 'the start of the data', n.src));
    out.push(n);
    return;
  }
  if (n.start < last.end) throw new Error(`timeline builder bug: ${n.kind} starts at ${n.start} before the previous item ends at ${last.end}`);
  const hole = n.start > last.end;
  if (last.kind !== n.kind) {
    // A hole goes to the dashcam-side item; when both are dashcam-side, to the trip (SEG-13 c).
    if (hole) {
      const lastDash = last.src === 'dash' && !(last.kind === 'trip' && last.gEnd), nDash = n.src === 'dash';
      const extendLast = lastDash && nDash ? last.kind === 'trip' : lastDash ? true : nDash ? false : last.kind === 'stop';
      if (extendLast) { if (last.kind === 'trip') growTrip(last, last.start, n.start); else last.end = n.start; }
      else if (n.kind === 'trip') growTrip(n, last.end, n.end); else n.start = last.end;
    }
    if (n.kind === 'stop' && last.src === 'google') joinStops(ctx, out, n);
    else out.push(n);
    return;
  }
  if (n.kind === 'stop') {
    const l = last as WStop;
    // SEG-13 c in a stretch; elsewhere a Google stop cut from a visit that overlaps the dashcam stop is the same
    // stay (SEG-14: the dashcam position stays); otherwise SEG-04 and SEG-03.
    const visitOf = (x: WStop) => (x.visit !== null && !x.synthetic ? ctx.facts.visits[x.visit] : undefined);
    const sameStay = (g: WStop, d: WStop) => { const v = visitOf(g); return g.src === 'google' && d.src === 'dash' && v !== undefined && v.start < d.end && v.end > d.start && haversineMeters(g.position.value, d.position.value) <= MOVED_METERS; };
    if (block.kind === 'silence' || block.kind === 'answered' || sameStay(n, l) || sameStay(l, n)) mergeStops(l, n);
    else joinStops(ctx, out, n);
    return;
  }
  // trip after trip
  const l = last as WTrip;
  const googleSide = l.src === 'google' ? l : n.src === 'google' ? n : null;
  // REV-07 (c): a run a SEG-12 answer made taxi or other meets a trip of another mode the same way; only trips of one mode merge.
  if ((googleSide && (googleSide.mode !== 'drive' || googleSide.awaiting !== null)) || l.mode !== n.mode) {
    // SEG-13 d (issue #383): two runs of different modes (REV-07 c) around a hole in the camera's record the car moved across are not one
    // trip, and the move is no stop: it is a drive between the two run fixes, with a zero-length stop at each.
    const moved = hole && !googleSide && !l.gEnd ? haversineMeters(l.to, n.from) : 0;
    if (moved > MOVED_METERS) {
      const why = `the car moved ${distanceText(moved)} from ${fmtPos(l.to)} to ${fmtPos(n.from)} while the camera recorded nothing, between recorded drives your answers gave different modes`;
      const drive = silenceDrive(l.end, n.start, l.to, n.from, why);
      decideMove(ctx, drive, moved);
      out.push(zeroStop(l.end, l.to, 'dashcam_arrival', 'the run before the gap in the record ends here', 'dash'), drive,
        zeroStop(n.start, n.from, 'dashcam_fix', 'the run after the gap in the record starts here', 'dash'), n);
      return;
    }
    // SEG-13 c: a walk, cycle, other, answered or waiting trip meeting a run keeps a zero-length stop at the run's fix.
    const dashFix = l.src === 'dash' ? l.to : n.from;
    const z = zeroStop(l.end, dashFix, l.src === 'dash' ? 'dashcam_arrival' : 'dashcam_fix', 'a Google trip meets a run trip: a zero-length stop at the run fix', 'dash');
    z.end = n.start;
    out.push(z, n);
    return;
  }
  // drive + drive, or run + run: one trip
  // DIST-05 (issue #318): a piece of a split Google drive joins a run: that parent ends, or begins, where they meet, not at the run's far stop.
  if (l.whole && l.end <= l.whole.end) l.whole.tail = { time: l.end, p: n.from };
  if (n.whole && !n.whole.head) n.whole.head = { time: n.start, p: l.to };
  if (hole) l.parts.push({ source: 'timeline', start: l.end, end: n.start });
  l.parts.push(...n.parts);
  l.end = n.end; l.to = n.to;
  l.activities = [...new Set([...l.activities, ...n.activities])];
  l.confidence = Math.min(l.confidence, n.confidence);
  l.evidence.push(...n.evidence);
  // REV-07 (c): one answer's item sits on each run it applies to; the merged trip keeps it once.
  l.reviews.push(...n.reviews.filter((r) => r.rule !== 'REV-07' || !l.reviews.some((x) => x.rule === 'REV-07' && x.key.start === r.key.start && x.key.end === r.key.end && x.about?.kind === r.about?.kind)));
  l.route = l.route ?? n.route;
  l.carryInMeters += n.carryInMeters;
  l.gEnd = n.src === 'google' || (n.src === 'dash' && n.gEnd === true);
  if (n.src === 'dash') l.src = 'dash';
}

/**
 * SEG-05: an absorbed drive's meters, less what the drive into the stop already counts of them (issue #314), go to the
 * next drive trip anywhere after it; none: the stop is reviewed. A drive waiting for an SRC-07 or SEG-12 answer counts nowhere,
 * so it neither takes these meters nor holds any of them (issues #322, #323).
 */
function carryOn(items: readonly WItem[], i: number, stop: WStop, dist: DistCtx): void {
  const into = items[i - 1];
  const counted = stop.arrive && into?.kind === 'trip' && into.awaiting === null ? Math.min(stop.carryMeters, countedBefore(into, items[i - 2] as WStop, stop, stop.arrive, dist)) : 0;
  if (Math.abs(counted) >= 1) {
    stop.carryMeters -= counted;
    stop.evidence.push(evidence('SEG-05', counted > 0
      ? `${distanceText(counted)} of an absorbed drive is already in the distance of the drive before this stop`
      : `the drive before this stop was measured ${distanceText(-counted)} short of where it ended; added to the absorbed drive`));
  }
  if (stop.carryMeters < 1) { stop.carryMeters = 0; return; }
  const next = items.slice(i + 1).find((x): x is WTrip => x.kind === 'trip' && x.mode === 'drive' && x.awaiting === null);
  if (next) { next.carryInMeters += stop.carryMeters; stop.carryMeters = 0; return; }
  stop.confidence = Math.min(stop.confidence, REVIEW_CONFIDENCE);
  stop.reviews.push({ rule: 'SEG-05', question: `An absorbed drive of ${distanceText(stop.carryMeters)} has no later drive trip to carry into.`, key: { start: stop.start, end: stop.end } });
}

// ---- Final pass: carry, types, positions, plain output ----
function finish(items: WItem[], ctx: GoogleCtx, overlaps: readonly TimeRange[], orders: readonly Order[], manual: readonly ManualVenue[], dist: DistCtx, preserved: BuildInput['preserved'] = null): { items: Item[]; registry: Registry } {
  for (const o of overlaps) {
    const at = items.find((i) => i.kind === 'stop' && i.start <= o.end && i.end >= o.end) ?? items.find((i) => i.start <= o.end && i.end >= o.end);
    if (!at) continue;
    at.confidence = Math.min(at.confidence, REVIEW_CONFIDENCE);
    at.reviews.push({ rule: 'SRC-06', question: 'Two settled dashcam clock periods overlap in time here. Which clock is right?', key: { start: o.start, end: o.end } });
  }
  // SRC-07, OUT-01: a pending stretch asks which file is right; its drive trips count in no total until answered.
  for (const st of ctx.facts.stretches) {
    if (st.resolution !== 'pending') continue;
    const over = (i: WItem) => overStretch(i, st);
    const drives = items.filter((i): i is WTrip => i.kind === 'trip' && i.mode === 'drive' && over(i));
    for (const t of drives) {
      t.awaiting = t.awaiting ?? 'SRC-07';
      t.confidence = Math.min(t.confidence, REVIEW_CONFIDENCE);
      t.evidence.push(evidence('SRC-07', 'inside a stretch where the Timeline files disagree and nothing decides which is right'));
    }
    // One question per stretch, on each of its drive trips (one answer settles all); with none, on the first item there.
    const first = items.find(over) ?? items.find((i) => i.start <= st.end && i.end >= st.start);
    const on: WItem[] = drives.length > 0 ? drives : first ? [first] : [];
    for (const at of on) {
      at.confidence = Math.min(at.confidence, REVIEW_CONFIDENCE);
      at.reviews.push({ rule: 'SRC-07', question: 'Two Timeline files show different stops and trips here. Which file is right?', key: { start: st.start, end: st.end }, files: [st.newerFile, ...st.olderFiles] });
    }
  }
  // SEG-09: a trip Google gave no mode, ending at a stop with an order event inside or within 2 min, asks.
  items.forEach((t, i) => {
    const stop = items[i + 1];
    if (t.kind !== 'trip' || !t.noMode || !stop || stop.kind !== 'stop') return;
    if (eventsIn(ctx.events, stop.start - EVENT_NEAR_MS, stop.end + EVENT_NEAR_MS).length === 0) return;
    t.confidence = Math.min(t.confidence, REVIEW_CONFIDENCE);
    t.reviews.push({ rule: 'SEG-09', question: 'Google gave no movement type here. Was this a drive?', key: { start: t.start, end: t.end } });
  });
  const stops = items.filter((i): i is WStop => i.kind === 'stop');
  // SEG-14: the stops of one halt share its position.
  const haltPos = new Map<number, WStop>();
  for (const s of stops) if (s.halt !== null && !haltPos.has(s.halt)) haltPos.set(s.halt, s);
  for (const s of stops) if (s.halt !== null) { const h = haltPos.get(s.halt)!; if (h !== s) s.position = h.position; }
  // SEG-14: the Google visit with the most overlap within 200 m.
  const visitOf = (s: WStop): number | null => {
    let best = -1, bestOverlap = -1;
    ctx.facts.visits.forEach((v, i) => {
      if (v.start > s.end + 1 || v.end < s.start - 1 || haversineMeters(v.position, s.position.value) > VISIT_MATCH_METERS) return;
      const ov = Math.min(v.end, s.end) - Math.max(v.start, s.start) + 1;
      if (ov > bestOverlap) { bestOverlap = ov; best = i; }
    });
    return (s.visit === null || s.src === 'dash') && best >= 0 ? best : s.visit;
  };

  // VEN-01, VEN-02: each pickup on a stop is an observation; the registry never reads split stops (design 0013).
  const storeOf = new Map(orders.map((o) => [o.id, o.store]));
  const obs: PickupObservation[] = [];
  for (const s of stops) {
    const v = visitOf(s);
    const visitHome = v !== null && ctx.facts.visits[v]!.semanticType === 'HOME';
    for (const e of s.events) {
      if (e.kind !== 'pickup') continue;
      obs.push({ store: storeOf.get(e.order) ?? '', order: e.order, attach: e.rule, stop: { start: s.start, end: s.end }, position: s.position.value, source: s.position.source, visitHome });
    }
  }
  // STO-13: one partition: stops starting before the seam come from the preserved pickups, from the seam on from this run.
  const learned = preserved === null ? obs : [...preserved.pickups, ...obs.filter((o) => o.stop.start >= preserved.at)];
  const registry = buildRegistry(learned, manual, ctx.places.filter((p) => p.kind === 'home'), new Set(preserved?.pickups.map((o) => o.order) ?? [])); // VEN-01: any home, during the stop (LOC-01)
  // VEN-03 with EVT-02: an interpolated stop whose pickups name exactly one store with a learned center moves to it.
  for (const s of stops) {
    if (s.position.source !== 'interpolated') continue;
    const centers = new Map<string, NonNullable<ReturnType<typeof learnedCenter>>>();
    const several = new Map<string, number>();
    for (const e of s.events) {
      if (e.kind !== 'pickup') continue;
      const store = storeOf.get(e.order) ?? '';
      const c = store === '' ? null : learnedCenter(registry, store);
      if (c) centers.set(store, c);
      const n = store === '' ? 0 : siteCount(registry, store);
      if (n > 1 && !c) several.set(store, n); // VEN-03: only a store with no center says why it stays interpolated
    }
    // VEN-03 (D-51 amended): a store with several sites offers no single center; say why the stop stays interpolated.
    for (const [store, n] of several) {
      s.position = { ...s.position, evidence: [...s.position.evidence, evidence('VEN-03', `${store} has ${n} sites; no single center, the position stays interpolated`)] };
    }
    if (centers.size !== 1) continue;
    const [[store, c]] = [...centers.entries()] as [[string, NonNullable<ReturnType<typeof learnedCenter>>]];
    s.position = { value: c.value, confidence: c.confidence, evidence: [...c.evidence, evidence('VEN-03', `the learned center of ${store}`)], source: 'interpolated' };
    // The EVT-02 question keeps its place but names the new position.
    for (const r of s.reviews) if (r.rule === 'EVT-02') r.key = { ...r.key, position: c.value };
    // DIST-05 (Q4 a): the parent's trusted total is shared along the path through this position.
    const k = items.indexOf(s);
    const [before, after] = [items[k - 1], items[k + 1]];
    if (before?.kind === 'trip' && after?.kind === 'trip' && before.whole !== undefined && before.whole === after.whole) addVia(before.whole, { time: s.start, p: c.value });
    // VEN-07 (D-77, Q1 a): a store placed by hand answers the EVT-02 question of every stop it moved; a learned center keeps the item.
    if (registry.venues.some((v) => v.store === store && v.source === 'manual')) {
      s.reviews = s.reviews.filter((r) => r.rule !== 'EVT-02');
      for (const e of s.events) {
        if (e.rule !== 'EVT-02') continue;
        e.confidence = INTERPOLATED_CONFIDENCE;
        e.evidence.push(evidence('VEN-07', `${store} placed by hand; the stop is at the pin`));
      }
      s.evidence.push(evidence('VEN-07', 'placed by hand by your answer; the EVT-02 question is answered'));
      if (s.reviews.length === 0) s.confidence = Math.max(s.confidence, INTERPOLATED_CONFIDENCE);
    }
  }
  for (const s of stops) {
    const v = visitOf(s);
    s.visit = v;
    // SEG-10 with EVT-01: the events inside the stop.
    s.type = typeOfStop(ctx, s);
  }
  // DIST-05 (issue #269): a parent path runs from the stop before its first part to the stop after its last part, read once
  // here when every position is final. This sets a value; it repairs nothing in the sequence.
  const anchored = new Set<object>();
  items.forEach((t, i) => {
    if (t.kind !== 'trip' || t.whole === undefined) return;
    if (!anchored.has(t.whole)) {
      anchored.add(t.whole);
      const s = items[i - 1] as WStop;
      // SEG-05: from where an absorbed drive ended, or, when this parent's own first piece was absorbed, from where that piece began (issue #316).
      t.whole.from = t.whole.head && t.whole.head.time < t.start ? t.whole.head.p : s.leave ?? s.position.value;
    }
    const e = items[i + 1] as WStop;
    // SEG-05: likewise to where an absorbed drive began, or to where this parent's own absorbed last piece ended, or to where its last piece joined a run (issue #318). The last part's value stays.
    t.whole.to = t.whole.tail && (t.whole.tail.time > t.end || t.end > t.whole.end) ? t.whole.tail.p : e.arrive ?? e.position.value;
  });
  // DIST-05, SEG-04 a, SEG-05 (issues #318, #321): an absorbed piece of a split drive carries its share of the parent's distance, so the parts add up to it.
  const uncounted = new Map<object, { stop: WStop; meters: number; start: number; end: number }>();
  for (const s of stops) for (const { trip, meters } of s.pieces ?? []) {
    const w = trip.whole!;
    // Every piece was absorbed: the parent runs from where its first piece began to where its last one ended (issue #316).
    if (!anchored.has(w)) { anchored.add(w); w.from = w.head!.p; w.to = w.tail!.p; }
    const share = absorbedShare(trip, dist);
    if (share === null) {
      const u = uncounted.get(w) ?? { stop: s, meters: 0, start: trip.start, end: trip.end };
      uncounted.set(w, { ...u, meters: u.meters + Math.max(0, absorbedGoogle(trip, dist) - meters), start: Math.min(u.start, trip.start), end: Math.max(u.end, trip.end) });
      continue;
    }
    s.carryMeters += share - meters;
    if (Math.abs(share - meters) >= 1) s.evidence.push(evidence('DIST-05', `an absorbed piece of a split drive carries its share of that drive's distance, ${distanceText(share)}`));
  }
  // SEG-05 (issue #324): Google's distance for absorbed pieces with no share is counted nowhere; one question per drive names it when it is not short.
  for (const { stop, meters, start, end } of uncounted.values()) {
    if (meters < SHORT_METERS) continue;
    stop.confidence = Math.min(stop.confidence, REVIEW_CONFIDENCE);
    stop.reviews.push({ rule: 'SEG-05', question: `${distanceText(meters)} of Google's distance for a drive absorbed into the stops here is not counted: the app cannot tell whether the car drove it. Did it?`, key: { start, end } });
  }
  // DIST-10, DIST-01 to DIST-08: the last step, after every split and every stop position is final (design 0014).
  // In time order: SEG-05's carry reads the measured drive before the stop and goes into a drive not measured yet.
  items.forEach((it, i) => {
    if (it.kind === 'stop') { if (it.carryMeters > 0) carryOn(items, i, it, dist); return; }
    measureInto(it, items[i - 1] as WStop, items[i + 1] as WStop, dist);
  });
  const plain = items.map((it): Item => {
    if (it.kind === 'stop') {
      return { kind: 'stop', start: it.start, end: it.end, position: it.position, type: it.type, visit: it.visit, halt: it.halt,
        carryMeters: it.carryMeters, ...(it.leave ? { leave: it.leave } : {}), offer: null, offerPoint: false, personal: null, events: it.events, confidence: it.confidence, evidence: it.evidence, reviews: it.reviews };
    }
    return { kind: 'trip', start: it.start, end: it.end, mode: it.mode, parts: it.parts, activities: it.activities, route: it.route,
      awaiting: it.awaiting, carryInMeters: it.carryInMeters, offerAt: null, distance: it.distance, category: null, chain: null, vehicle: null, confidence: it.confidence, evidence: it.evidence, reviews: it.reviews };
  });
  return { items: plain, registry };
}

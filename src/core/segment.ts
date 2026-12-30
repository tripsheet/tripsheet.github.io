// Timeline builder: stop -> trip -> stop, dashcam first (design 0011; rules SEG-01 to SEG-14).
// Pure: no DOM, network, storage, clock or randomness. Times are epoch ms UTC; ranges are [start, end].
import type { PickedVenue } from './candidates';
import type { ClockPeriod, ClockQuestion } from './dashcam';
import { absorbedGoogle, absorbedShare, countedBefore, measureInto, SILENCE_REASON, unsure, type DistCtx, type MapInput } from './distance';
import { orderEvents, type Order, type OrderEvent } from './doordash';
import { carAt, distanceText, haversineMeters, type LatLng } from './geo';
import type { Category } from './golden';
import { roadReaches, type RoadAnswer } from './road';
import type { DrawnWay } from './roadMap';
import type { Offer } from './sms';
import { attachEvents, checkCloseEvents, INTERPOLATED_CONFIDENCE, type EventCtx } from './segment-events';
import { applies, settle, touching, untypedReview, type DroveAnswer } from './drove';
import { absorbs, answerGaps, SEG12_ANSWERED, addVia, buildGoogleRange, type CameraMove, CAMERA_INIT_MS, clipTrip, driveAnswer, driveQuestion, DWELL_MIN_MS, EVENT_EDGE_MS, eventsIn, driveToCamera, followCar, footTimes, joinStops, KNOWN_DWELL_MIN_MS, knownPlaceAt, inPending, MERGE_DRIVE_METERS, mergeStops, overStretch, parkBeforeGap, seamEvidence, seamTime, splitTrip, stopType, travelMs, typeOfStop, walkToDeparture, WHY_EDGE, WHY_SILENCE, WHY_STANDING, type GoogleCtx, type NoStop, type SeamSide, type SeamTime } from './segment-google';
import { listed, rangeIn, timeIn } from './time';
import type { FileShows, TimelineFacts, TimeRange } from './timeline';
import { googleMeters, MOVING_MPS, NOISE_METERS, pointsIn, SHORT_METERS, STEP_MAX_MS, trackMeters, type TimedPoint } from './track';
import type { IntervalAnswer, IntervalFacts } from './vehicles';
import { buildRegistry, learnedCenter, siteCount, type ManualVenue, type PickupObservation, type Registry } from './venues';

/** SEG-12: the evidence note of a drive the user answered; VEH-04 (a) reads it. */
export { SEG12_ANSWERED } from './segment-google';

export { stopType, splitTrip };

// ---- Numbers (starting values, to check on golden data; design 0011) ----
const SECOND_MS = 1000;
const MINUTE_MS = 60_000;
/** SEG-11: a run covers at least this much track (DIST-07 b); it has no minimum duration (issue #95). */
const RUN_MIN_METERS = 500;
/** SEG-11: the pause that ends a run, and the shorter one at a Timeline stop or order event. */
const PAUSE_MS = 3 * MINUTE_MS;
const PAUSE_AT_STOP_MS = 1 * MINUTE_MS;
/** SEG-11 c: a halt with no visit, event or silence shorter than this stays in the drive trip (traffic). */
const TRAFFIC_HALT_MS = 5 * MINUTE_MS;
/** SEG-11 d (D-124): the car came back to the drive's own start or end when it stood this long, this close to it, after being this far away. */
const BACK_STAND_MS = 30 * SECOND_MS;
const BACK_NEAR_METERS = 50;
const BACK_AWAY_METERS = 500;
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
/** D-107 (3): one of the first answers of a category question. */
export interface LikelyAnswer { label: string; category: Category }
/** key: what an answer is stored against (source facts, never an item index). */
export interface Review {
  rule: string; question: string; key: TimeRange & { position?: LatLng };
  /** SRC-07: the Timeline files (SRC-05 file ids) to choose from, the latest import first. */
  files?: string[];
  /** SRC-07 (issue #435): what each of those files shows there, for information. */
  shows?: FileShows[];
  /** VEH-03 (a), REV-07 (c): the stored vehicle answer this item is about (deleted vehicle, lost, camera). */
  answer?: { start: number; end: number; vehicle: string; keptFacts?: string[] };
  /** REV-07: the fact keys (`order:<SRC-04 id>`, `dashcam:<file id>`) that contradict the answer; Keep adds them to its kept facts. */
  facts?: string[];
  /** REV-07 (a) to (c): the stored category or drive answer this item is about, and the computed value it replaced (null when none). SEG-12: the answer that an overlapping drive's answer disputes (D-90). CLS-13: the answer that matches no drive. SEG-03, SEG-06, SEG-09 (design 0071): the stored answer that does not apply. */
  about?: { kind: 'categories'; value: TimeRange & { category: Category; keptFacts?: string[] } } | { kind: 'drives'; value: DriveAnswer } | { kind: 'kept'; value: DroveAnswer };
  computed?: string | null;
  /** SRC-06 (e): the clock period this item asks about (design 0039). */
  clock?: ClockQuestion;
  /** VEH-09 (design 0040): the answer "Explained" stores, with the interval's numbers; `interval` null for a stored answer no interval matches. */
  odometer?: { answer: IntervalAnswer; interval: IntervalFacts | null };
  /** DIST-09: the stored road answer (its time range, the answer's key) this stale item is about, and its accepted meters. */
  road?: { start: number; end: number; meters: number };
  /** DIST-04 (D-110): the item asks only because the route has too few points; the one answer for all such drives may close it. */
  low?: true;
  /** DIST-08, DIST-12: only the road map makes the drive this slow, so the item never decides whether an offer splits it (EVT-08). */
  mapOnly?: true;
  /** REV-09: which button words the item needs. `move` (SEG-12): it asks who moved the car. `part` (REV-07 c): the answer covers less than half of a recorded drive and is not applied to it. `lost` (design 0071): a denied movement where the results now show a drive. */
  ask?: 'move' | 'part' | 'lost';
  /** SEG-03, SEG-06 (design 0071): the camera shows that the car moved then, so "I did not go anywhere" is no answer. DIST-06 (D-123): nothing recorded how, so the item also offers "towed". */
  moved?: true;
  /** `ask: 'lost'`: the times of the drives the question names; "No" is a vehicle answer for each. */
  named?: { start: number; end: number }[];
  /** D-107 (3): the category answers a category question shows first, in the question's words; the others wait under "Something else". */
  likely?: LikelyAnswer[];
}

/**
 * REV-07 (D-47, design 0019): the item about an answer that clear facts contradict, or null when the answer already
 * keeps every one of them (the same evidence never asks again). Keyed to the answer's time range.
 */
export function contradiction(answer: TimeRange & { keptFacts?: readonly string[] }, facts: readonly string[], question: string, more: Pick<Review, 'answer' | 'about' | 'computed' | 'ask'>): Review | null {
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
  /** SEG-11 (D-42): a move of hops under 500 m each, kept because the standstills on both sides each hold an order event. */
  orderStops: boolean;
  /** SEG-11 d (D-124): the standstill before this run is at the start or the end of the drive that holds both; absent elsewhere. */
  back?: 'start' | 'end';
}
export interface Silence {
  start: number; end: number;
  before: FixRef | null; after: FixRef | null;
  open: [boolean, boolean];
  meters: number | null;
  verdict: 'moved' | 'not_moved' | 'one_sided';
}

/** SEG-18: the missing way of the car. `or`, only with a road map: the other way it could be, the whole one or the movement's own; by road the shorter of the two counts (DIST-12). */
export interface MissingWay { from: LatLng; to: LatLng; or?: { from: LatLng; to: LatLng } }

export type StopKind = 'home' | 'venue' | 'customer' | 'venue+customer' | 'place' | 'stop';
export type PositionSource = 'dashcam_arrival' | 'dashcam_fix' | 'timeline_visit'
  | 'timeline_activity' | 'timeline_point' | 'event_fix' | 'interpolated' | 'fuel_tap';
/** EVT-01: which rule put an event on its stop (design 0013). */
export type AttachRule = 'EVT-01' | 'EVT-02' | 'EVT-03' | 'EVT-07';
export interface AttachedEvent extends OrderEvent { rule: AttachRule; confidence: number; evidence: Evidence[] }
/** CAN-07 (g), design 0070: the rules that ask about a stop CAN-07 (a) does not cover. */
export type AskRule = 'CAN-01' | 'CAN-02' | 'CAN-05';
export interface Stop {
  kind: 'stop'; start: number; end: number;
  position: Inferred<LatLng> & { source: PositionSource };
  type: Inferred<StopKind> & { place: string | null };
  visit: number | null;
  halt: number | null;
  carryMeters: number;
  /** SEG-05: where the car left this stop, when an absorbed drive ended away from `position`; absent means at `position`. The next drive is measured from here (issue #314). */
  leave?: LatLng;
  /** SEG-05 (issue #417), SEG-13 d (issue #342), EVT-02 (issue #461): where the car stands, when the driver walked from there to `position`; absent means at `position`. The drives around the stop are measured to and from here. */
  car?: LatLng;
  /** EVT-08: the paired offer whose effective point T' is the end of this stop (an offer point or the stop holding the offer). */
  offer: Offer | null;
  /** EVT-08 c: a zero-length stop made at an offer; inert for every other rule. */
  offerPoint: boolean;
  /** SEG-11 d (D-124): the car stood here at the place where the recorded drive had started, or where it ended later; the stop is the user's way back, so the IRS log keeps its drives apart. Absent elsewhere. */
  back?: 'start' | 'end';
  /** CAN-07 (e): set by classify from the user's "Personal stop" answer: `short` is passed through (the IRS log joins its trips), `long` splits the dash session; null elsewhere. */
  personal: 'short' | 'long' | null;
  /** CAN-07 (d), REV-09: on an unexplained stop, how many drives a "Personal stop" answer makes personal and their meters (null: a distance is unknown); `business`: every drive around it is business now; `splits`: whether it splits the dash, which the answer stores (CAN-07 h). */
  ifPersonal?: { splits: boolean; drives: number; meters: number | null; business: boolean };
  /** CAN-07 (g): the rule that asks about this stop outside CAN-07 (a), its item open or closed; absent elsewhere. */
  asks?: AskRule;
  /** CAN-07 (g), REV-09: what another answer takes back here: the split of the dash, or a gas station or cancelled order answer the drive in follows; `wait`: nothing, but the drives wait for this answer (h). Absent when nothing. */
  undoes?: 'split' | 'drive' | 'wait';
  /** CAN-07 (d), issue #458: the whole drive "Cancelled order" is about, where a "Personal stop" let an offer point (EVT-08) cut the drive into this stop, which has that answer; absent elsewhere. */
  cancels?: TimeRange;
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
  | 'map'         // DIST-12: the fastest way on the road map
  | 'road';       // DIST-09: the road distance the user accepted
/** `kept`: DIST-09 (design 0072): the user kept this distance after a road check; its value and source stay as computed.
 * `track`: DIST-09, VEH-09: of an accepted road distance, the meters of DIST-07 b track it kept (a partly covered trip).
 * `map`: DIST-12: the distance and source without the road map, where the map measured the drive or changed the meters carried into it (SEG-05);
 * its `way`, where the map measured the drive, is what the day map draws (DIST-07 h): in a run only, the working DB keeps it as the drive's track. */
export type Distance = Inferred<number> & { source: DistanceSource; track?: number; kept?: true; map?: { release: string; meters: number; source: DistanceSource; way?: DrawnWay } };
/** The distance the drive has without the road map (DIST-12): what CAN-04, CAN-07 (b), CLS-03 and EVT-08 decide by. */
export const plainMeters = (d: Distance): number => d.map?.meters ?? d.value;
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
  /** SEG-05, DIST-09 (issue #507): the meters `carryInMeters` leaves out because an accepted road distance on the drive before already holds them (negative: added); absent when none. */
  roadCounted?: number;
  /** EVT-08, CLS-13 (issue #487): the times of the offers inside this drive, where a split can cut it; absent when none. An answer that starts or ends at one is about that part. */
  offerTimes?: number[];
  /** DIST-07 c (D-123): the car's recorded moves inside the stop before, which this drive measures; absent when none. */
  lead?: { period: number; first: number; last: number }[];
  /** SEG-05, DIST-12: what `carryInMeters` is without the road map; absent when the same. */
  plainCarry?: number;
  /** EVT-08 b: T', set on the trip into a session's first pickup that starts at or after it; null otherwise. */
  offerAt: number | null;
  /** SEG-18: the missing way of the car, set by "Yes"; the drive is measured and routed between these places, not its stops. Absent on every other trip. */
  way?: MissingWay;
  /** Issue #461: the times when the driver moved without the car inside this drive of unknown route; the points recorded then are not the car's (`carPoints`). */
  foot?: TimeRange[];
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
  /** The user's time zone, for the times in questions (REV-09). */
  timeZone: string;
  periods: readonly ClockPeriod[];
  facts: TimelineFacts;
  orders: readonly Order[];
  sessions: readonly TimeRange[];
  places: readonly KnownPlace[];
  answers: { drives: readonly DriveAnswer[]; halts: readonly HaltAnswer[]; /** SEG-07, SEG-08: stops answered "No, it was one drive" (designs 0048, 0071) */ noStops: readonly NoStop[]; /** SEG-03, SEG-06, SEG-09 (design 0071) */ drove?: readonly DroveAnswer[]; /** LOC-07: added gas station stops, in any order. */ taps?: readonly { time: number; position: LatLng }[]; /** SEG-05, DIST-09 (issue #507): the road answers, latest last; only what a drive carries reads them here. */ roads?: readonly RoadAnswer[] };
  /** EVT-08: the times of the paired offers, where a drive can be split later. */
  offerTimes?: readonly number[];
  /** DIST-12: the road map; absent: every distance is as without it. */
  map?: MapInput;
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
  /** SEG-18 (issue #487): the missing way this stop lies on holds its absorbed drives up to these meters, shared by the stops on it. */
  inWay?: { by: WTrip; meters: number };
  /** SEG-04 a, SEG-05, DIST-05 (issues #318, #321): the absorbed pieces of split drives, with the meters each put in `carryMeters`; `finish` replaces those by the piece's share. */
  pieces?: { trip: WTrip; meters: number }[];
}
export interface Untyped { start: number; end: number; from: LatLng; to: LatLng; meters: number | null; activities: number[]; /** DIST-05: the record its pieces share once cut out. */ whole?: NonNullable<WTrip['whole']> }
export interface WTrip extends Trip {
  src: Src; from: LatLng; to: LatLng;
  noMode: boolean; lost: boolean; meters: number | null;
  /** SEG-09: the movements without a type inside a trip that also holds one whose type is known; absent when the whole trip has none (`noMode`). */
  untyped?: Untyped[];
  /** SEG-05, SEG-12 c: a drive the user answered about; never absorbed into a stop. */
  kept?: boolean;
  /** SEG-17 (6): an own-car drive that a move that waits cuts at its start or end: it is measured from or to its own point there, not the camera's place, so it holds none of the move. */
  cut?: { start?: true; end?: true };
  /** SEG-06 (design 0071): lost movement the user denied. It stays a drive while the stitch looks for the car's move, joins no other trip, and `answerGaps` makes it `other`. */
  denied?: true;
  /** SEG-03, SEG-06 (design 0071): times without a record of a drive the user confirmed; their distance is asked on its own (DIST-06). */
  guessed?: { start: number; end: number }[];
  /** SEG-09 (design 0071): a piece of an untyped movement whose split stop stands at a guessed place, so its distance is asked (DIST-06). */
  estimated?: true;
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
    if (eventTimes.length > 0) runs.push(...orderStopRuns(fx, pi, groups, sortedStops, eventTimes));
  });
  return splitReturns(runs.sort((a, b) => a.start - b.start), periods, sortedStops, eventTimes);
}

/**
 * SEG-11 d (D-124, issue #558): a drive is split where the car stood, however shortly, at the drive's own start or end while it had been
 * well away from it: it came back to where it set out, or was already where it ended later and left again. Without this one drive holds
 * the same road several times. A drive here is the runs that clause c joins: halts under 5 min with no visit, event or silence.
 */
function splitReturns(runs: readonly Run[], periods: readonly ClockPeriod[], stops: SortedRanges, eventTimes: readonly number[]): Run[] {
  const out: Run[] = [];
  for (let k = 0; k < runs.length;) {
    const fx = periods[runs[k]!.period]!.fixes, time = (i: number) => fx[i]!.time;
    const traffic = (a: Run, b: Run): boolean => {
      if (a.period !== b.period || a.orderStops || b.orderStops || b.start - a.end >= TRAFFIC_HALT_MS || overlapsRange(stops, a.end, b.start)) return false;
      if ((eventTimes[lowerBoundBy(eventTimes, a.end, (x) => x)] ?? Infinity) <= b.start) return false;
      for (let i = a.last; i < b.first; i++) if (time(i + 1) - time(i) > GAP_MS) return false;
      return true;
    };
    let n = k + 1;
    while (n < runs.length && traffic(runs[n - 1]!, runs[n]!)) n++;
    const drive = runs.slice(k, n), first = drive[0]!.first, last = drive.at(-1)!.last;
    k = n;
    const away = (from: number, to: number, p: LatLng): boolean => { for (let i = from; i <= to; i++) if (haversineMeters(fx[i]!, p) >= BACK_AWAY_METERS) return true; return false; };
    // An end of the record in the middle of a drive (the camera's first or last fix, or a silence the car moved across) is no place the car stood at.
    const known = (i: number, beyond: number): boolean => fx[beyond] !== undefined && !(Math.abs(time(beyond) - time(i)) > GAP_MS && haversineMeters(fx[i]!, fx[beyond]!) > MOVED_METERS);
    const startKnown = known(first, first - 1), endKnown = known(last, last + 1);
    /** The end of the drive the car stood at over fixes a to b. */
    const backAt = (a: number, b: number): Run['back'] => {
      if (time(b) - time(a) < BACK_STAND_MS) return undefined;
      const at = (p: LatLng): boolean => haversineMeters(fx[a]!, p) <= BACK_NEAR_METERS && haversineMeters(fx[b]!, p) <= BACK_NEAR_METERS;
      if (startKnown && at(fx[first]!) && away(first, a, fx[first]!)) return 'start';
      return endKnown && at(fx[last]!) && away(b, last, fx[last]!) ? 'end' : undefined;
    };
    drive.forEach((r, ri) => {
      const halt = ri === 0 ? undefined : backAt(drive[ri - 1]!.last, r.first);
      let piece: Run = halt === undefined ? r : { ...r, back: halt };
      let stood = r.first; // the last fix of the latest moving step
      for (let i = r.first + 1; i <= r.last; i++) {
        const dt = time(i) - time(i - 1);
        if (dt <= 0 || dt > STEP_MAX_MS || haversineMeters(fx[i - 1]!, fx[i]!) / (dt / SECOND_MS) <= MOVING_MPS) continue;
        const from = stood, to = i - 1;
        stood = i;
        if (from === r.first) continue;
        const back = backAt(from, to);
        if (back === undefined) continue;
        const before = trackMeters(fx, time(piece.first), time(from)), after = trackMeters(fx, time(to), r.end);
        if (before < RUN_MIN_METERS || after < RUN_MIN_METERS) continue; // a run's own minimum; also a second pause of the same standstill
        out.push({ ...piece, last: from, end: time(from), meters: before });
        piece = { ...r, first: to, start: time(to), meters: after, edge: false, back };
      }
      out.push(piece);
    });
  }
  return out;
}

/**
 * SEG-11 (D-42, issues #114 and #554): a move under 500 m between two standstills that each hold an order event is a run,
 * however short: two pickups at neighboring restaurants are two stops with a drive between. The move is a hop, or hops with
 * pauses between them that are traffic: under 5 min (clause c), with no event and no silence. GPS noise at one place (under
 * 20 m of track and of straight line, SEG-04 a) is no hop. A hop with a silence inside is no such move.
 * A standstill reaches from the move to the next hop or run, the period end or a silence where the car moved (SEG-13 a); a
 * silence where it stood (the engine off at a pickup) stays in it. For this test it holds the events in it, those in
 * the nearer 60 s of the movement on either side (as SEG-05's test; EVT-07 still decides where they are attached), and those in a moved silence at its far end while one Timeline stop covers
 * both the event and the camera's fix next to the silence (the car was still, or already, there).
 */
function orderStopRuns(fx: readonly TimedPoint[], period: number, groups: readonly { first: number; last: number; run: Run | null }[], stops: SortedRanges, eventTimes: readonly number[]): Run[] {
  const out: Run[] = [];
  const time = (i: number) => fx[i]!.time;
  const anyIn = (s: number, e: number) => { const t = eventTimes[lowerBoundBy(eventTimes, s, (x) => x)]; return t !== undefined && t <= e; };
  const silent = (from: number, to: number) => { for (let i = from; i < to; i++) if (time(i + 1) - time(i) > GAP_MS) return true; return false; };
  const moved = (i: number) => time(i + 1) - time(i) > GAP_MS && haversineMeters(fx[i]!, fx[i + 1]!) > MOVED_METERS;
  const moves = groups.filter((g) => g.run !== null || trackMeters(fx, time(g.first), time(g.last)) >= NOISE_METERS || haversineMeters(fx[g.first]!, fx[g.last]!) >= NOISE_METERS);
  // The 60 s edges of a group: up to here its events go to the stop before it, from here on to the one after it (a tie: before).
  const headEnd = (g: { first: number; last: number }) => Math.min(time(g.first) + EVENT_EDGE_MS, (time(g.first) + time(g.last)) / 2);
  const tailStart = (g: { first: number; last: number }) => Math.max(time(g.last) - EVENT_EDGE_MS, (time(g.first) + time(g.last)) / 2 + 1e-3);
  const isHop = (g: { first: number; last: number; run: Run | null }) => g.run === null && !silent(g.first, g.last);
  for (let k = 0; k < moves.length; k++) {
    const g = moves[k]!;
    if (!isHop(g)) continue;
    let n = k;
    for (; n + 1 < moves.length; n++) {
      const a = moves[n]!, b = moves[n + 1]!;
      if (!isHop(b) || time(b.first) - time(a.last) >= TRAFFIC_HALT_MS || silent(a.last, b.first) || anyIn(tailStart(a), headEnd(b))) break;
    }
    const h = moves[n]!, before = moves[k - 1], after = moves[n + 1];
    k = n;
    const lo = before?.last ?? 0, hi = after?.first ?? fx.length - 1;
    let i = g.first; while (i > lo && !moved(i - 1)) i--;
    let j = h.last; while (j < hi && !moved(j)) j++;
    const left = anyIn(i === lo && before ? tailStart(before) : time(i), headEnd(g))
      || (i > lo && eventInStop(stops, eventTimes, time(i - 1), time(i), time(i)));
    const right = anyIn(tailStart(h), j === hi && after ? headEnd(after) : time(j))
      || (j < hi && eventInStop(stops, eventTimes, time(j), time(j + 1), time(j)));
    if (!left || !right) continue;
    const start = time(g.first), end = time(h.last);
    out.push({ start, end, period, first: g.first, last: h.last, meters: trackMeters(fx, start, end), edge: false, orderStops: true });
  }
  return out;
}

/** An order event within [from, to] that one of the stops covers together with the instant `at`. */
function eventInStop(stops: SortedRanges, eventTimes: readonly number[], from: number, to: number, at: number): boolean {
  for (let k = lowerBoundBy(eventTimes, from, (x) => x); k < eventTimes.length && eventTimes[k]! <= to; k++) {
    const t = eventTimes[k]!, n = lowerBoundBy(stops.starts, Math.min(t, at) + 1, (x) => x);
    if (n > 0 && stops.maxEnd[n - 1]! >= Math.max(t, at)) return true;
  }
  return false;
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
/** SRC-06: `paused`: the later recording has fixes in a pause of the first one, and they are not used (issue #449). */
interface Overlap extends TimeRange { paused: boolean }
interface DashRange { start: number; end: number; period: number; first: number; last: number }

/** SEG-12, Q2 (D-37): usable periods from first to last fix, cut where two files are more than 60 s apart. */
function dashRanges(periods: readonly ClockPeriod[]): { ranges: DashRange[]; overlaps: Overlap[] } {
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
  const overlaps: Overlap[] = [];
  for (const r of out) {
    const prev = kept[kept.length - 1];
    if (!prev || r.start >= prev.end) { kept.push(r); continue; }
    const fx = periods[r.period]!.fixes, used = periods[prev.period]!.fixes;
    const paused = used.slice(prev.first, prev.last).some((a, i) => {
      const b = used[prev.first + i + 1]!;
      if (b.time - a.time <= GAP_MS || b.time <= r.start) return false;
      const k = Math.max(r.first, lowerBoundBy(fx, a.time + 1, (f) => f.time));
      return k <= r.last && fx[k]!.time < b.time;
    });
    overlaps.push({ start: r.start, end: Math.min(r.end, prev.end), paused });
    let first = r.first;
    while (first < r.last && fx[first]!.time < prev.end) first++;
    if (first < r.last) kept.push({ ...r, start: fx[first]!.time, first });
  }
  return { ranges: kept, overlaps };
}

/** An answer about a drive in words, as the items quote it. */
const saidOf = (d: DriveAnswer): string => (d.answer === 'own_car' ? 'your own car' : d.answer === 'taxi' ? 'a taxi' : 'another vehicle');
/** REV-09 (e): drives with what the user said about each, "the drive 14:02 - 14:20 was a taxi". */
const drivesSaid = (l: readonly (TimeRange & { said: DriveAnswer })[], timeZone: string, near: number, at = ''): string =>
  listed(l.map((d) => `the drive ${rangeIn(d, timeZone, near)}${at} was ${saidOf(d.said)}`));
const told = (l: readonly DriveAnswer[]): (TimeRange & { said: DriveAnswer })[] => [...new Set(l)].sort((a, b) => a.start - b.start).map((d) => ({ start: d.start, end: d.end, said: d }));

/**
 * SEG-17 (7): why an answer is not applied. `differ`: answers about drives at the same time differ from it (D-90); `moved`: the camera shows the car
 * moved there, so what waits is a recorded drive or a move. `others`: it differs from none, but it waits where others differ. `open`: a drive or a move that still waits for its first answer has its time.
 * `run`: it reaches a recorded drive that other answers made a taxi. `first`: the drives to answer first; `by`: the answers that decide the recorded drive.
 */
type NotApplied = { why: 'differ'; from: readonly DriveAnswer[]; moved: boolean } | { why: 'others'; first: readonly TimeRange[] } | { why: 'open'; first: readonly TimeRange[] } | { why: 'run'; by: readonly DriveAnswer[] };

/** SEG-17 (7), REV-05, REV-09: the one item about an answer that is not applied. It names what stands against the answer and its time. */
function notAppliedReview(given: DriveAnswer, not: NotApplied, timeZone: string): Review {
  const near = given.start;
  const said = `You said the drive ${rangeIn(given, timeZone, near)} was ${saidOf(given)}`;
  const times = (l: readonly TimeRange[]): string => listed([...new Set([...l].sort((a, b) => a.start - b.start).map((r) => rangeIn(r, timeZone, near)))]);
  let question: string;
  if (not.why === 'differ') {
    const one = new Set(not.from).size === 1;
    question = `${said}, and ${drivesSaid(told(not.from), timeZone, near, ' at the same time')}. ${one ? 'Both cannot be right, so for the time they share neither counts yet.' : 'They cannot all be right, so for the time they share none of them counts yet.'}${not.moved ? ' The camera shows your car moved then, and those miles wait too.' : ''} Which one is wrong? ${one ? 'The other drive has its own question' : 'The other drives have their own questions'}, at ${times(not.from)}.`;
  } else if (not.why === 'others') {
    question = `${said}, but your answers about other drives around that time cannot all be right, so this one does not count yet.${not.first.length > 0 ? ` First answer the ${not.first.length === 1 ? 'question' : 'questions'} about ${times(not.first)}.` : ''}`;
  } else if (not.why === 'open') {
    question = `${said}, but ${not.first.length > 1 ? 'other drives at the same time still wait' : 'another drive at the same time still waits'} for your answer, so this one does not count yet.${not.first.length > 0 ? ` First answer the ${not.first.length === 1 ? 'question' : 'questions'} about ${times(not.first)}.` : ''}`;
  } else {
    const by = told(not.by);
    question = `${said}, but the drive the camera recorded then counts as ${by.length > 0 ? `${by.every((d) => d.said.answer === by[0]!.said.answer) ? saidOf(by[0]!.said) : 'a drive that was not in your car'} by your ${by.length === 1 ? 'answer about the drive' : 'answers about the drives'} ${times(by)}` : 'a taxi or another vehicle by another answer of yours'}, so this one does not count.`;
  }
  return { rule: 'SEG-12', question, key: { start: given.start, end: given.end }, about: { kind: 'drives', value: given } };
}

/** SEG-17 (7): an item that is owed: about an answer that is not applied, or a drive with no answer that is not built. */
interface Owed {
  /** The Google drives (by index) it is about, and their time. */
  drives: readonly number[]; time: TimeRange;
  review: Review;
  /** Where the camera's record shows the drive, if it does. */
  at?: number;
}

/**
 * SEG-17 (7), the one place that keeps an answer or a drive from disappearing: each owed item that nothing shows yet goes on the drive's waiting trip, else on
 * the camera's stop there, else on another waiting trip over it, else on the nearest stop; never on a trip that counts. Items a trip got when it was built come first.
 */
function placeOwed(items: readonly WItem[], owed: readonly Owed[]): void {
  const stops = items.filter((i): i is WStop => i.kind === 'stop');
  const waits = items.filter((i): i is WTrip => i.kind === 'trip' && i.awaiting === 'SEG-12');
  for (const { drives, time, review, at } of owed) {
    const same = (r: Review): boolean => r.rule === 'SEG-12' && r.about?.value === review.about?.value && (review.about !== undefined || isAnswerOf(r.key, time));
    if (items.some((i) => i.reviews.some(same))) continue;
    const away = (i: WStop): number => Math.max(0, i.start - time.end, time.start - i.end);
    const on = waits.find((i) => i.activities.some((a) => drives.includes(a)) || (i.activities.length === 0 && saysOn(time, i))) // a move stands for the drives in it
      ?? stops.find((i) => i.src === 'dash' && (at === undefined ? away(i) === 0 : i.start <= at && i.end >= at))
      ?? waits.find((i) => overlapMs(i, time) > 0)
      ?? stops.reduce<WStop | undefined>((best, i) => (best === undefined || away(i) < away(best) ? i : best), undefined);
    if (!on) continue;
    on.confidence = Math.min(on.confidence, REVIEW_CONFIDENCE);
    on.reviews.push(review);
  }
}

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
/** SEG-17 (2): the drive has a say in this place. */
const saysOn = (a: TimeRange, place: TimeRange): boolean => hasSay(overlapMs(a, place), a, place);
/** What is left of a range outside others. */
const outsideOf = (r: TimeRange, others: readonly TimeRange[]): TimeRange[] =>
  others.reduce<TimeRange[]>((rest, o) => rest.flatMap((x) => [{ start: x.start, end: Math.min(x.end, o.start) }, { start: Math.max(x.start, o.end), end: x.end }].filter((y) => y.end > y.start)), [r]);

/** SEG-17 (5): a recorded drive and the answers about it. */
type RunResult =
  /** Two drives that share time reach it, one the user's own car, one not: it counts nothing until these answers agree. */
  | { is: 'waits'; reviews: Review[] }
  /** The taxi and other answers cover half of it or more, together: the latest one gives the mode. `asks`: the answers with an item. */
  | { is: 'taxi'; answer: DriveAnswer; /** every answer that together covers half of it or more */ by: DriveAnswer[]; asks: DriveAnswer[] }
  /** They cover less: it is the car's. Each has an item, unless own-car answers cover more of it (`outweighed`, D-100). */
  | { is: 'car'; answers: DriveAnswer[]; outweighed: boolean };

/** SEG-17 (e): what the answers make of the car's move across a silence, or of one way of it (to the first Google stop, from the last one). */
export type MoveResult =
  /** No taxi, other or disputed answer has a say in it. */
  | { is: 'car' }
  /** An undisputed answer about the move itself. */
  | { is: 'settled'; answer: DriveAnswer }
  /** It counts nothing until the user answers: `taxi`, the undisputed taxi and other answers; `disputed`, the items about the answers that differ. */
  | { is: 'waits'; taxi: DriveAnswer[]; disputed: Review[] };

/** SEG-17: what the answers about Google drives do in each place, before anything is built. */
interface Told { a: TimeRange; answer: DriveAnswer }
interface AnswersByPlace {
  /** (3): the answers of overlapping drives that differ from this one, so it applies nowhere. */
  disputed: Map<DriveAnswer, DriveAnswer[]>;
  /** (5): what the answers make of each recorded drive that some taxi or other answer has a say in; any other is the car's. */
  onRuns: Map<TimeRange, RunResult>;
  /** (7): where a disputed or waiting answer shows in the camera's record: the stop there has its item. */
  where: Map<DriveAnswer, number>;
  /**
   * (e): the silences the car moved across in which a taxi, other or disputed answer has a say. `beside`: the drives with no answer that
   * share time there with such a drive. `waits`: no other Google drive there is the car's, so none is built and `moveOf` decides each way.
   */
  moves: Map<Silence, { waits: boolean; beside: Set<TimeRange>; disputed: Set<TimeRange> }>;
  /** (e): what the answers make of a move over this time. */
  moveOf: (way: TimeRange) => MoveResult;
  /** Q5 (D-103): silences the car did not move across that stay a stop as a whole, because a disputed answer has a say there. */
  held: Set<Silence>;
  /** Q5: own-car answers with a say in such a silence, each with the disputed ones there: inside the camera's record their drives wait for those to agree. */
  waiting: Map<DriveAnswer, Set<DriveAnswer>>;
  /** (7): answers with a say in a recorded drive that waits for others to agree, each with those others. */
  behind: Map<DriveAnswer, Set<DriveAnswer>>;
  /** (2): a drive that starts at most 2 min before an earlier one with a different answer ends has its time from that end on. */
  startsAt: Map<TimeRange, number>;
}

/**
 * SEG-17 (design 0067, D-103), principles 2 to 6. Two drives whose answers differ
 * and that share time settle nothing: neither answer applies. The exception is a recorded drive that only one of them reaches: it
 * follows that one's answer. `drives`: the answered Google drives; `all`: every Google drive; `answers`: in save order.
 */
function answersByPlace(ranges: readonly RangeRuns[], drives: readonly Told[], all: readonly TimeRange[], answers: readonly DriveAnswer[], timeZone: string): AnswersByPlace {
  const out: AnswersByPlace = { disputed: new Map(), onRuns: new Map(), where: new Map(), moves: new Map(), moveOf: () => ({ is: 'car' }), held: new Set(), waiting: new Map(), behind: new Map(), startsAt: new Map() };
  const at = (d: DriveAnswer, t: number): void => { out.where.set(d, Math.min(out.where.get(d) ?? Infinity, t)); };
  const wait = (on: Map<DriveAnswer, Set<DriveAnswer>>, d: DriveAnswer, others: readonly DriveAnswer[]): void => { on.set(d, new Set([...(on.get(d) ?? []), ...others])); };
  const brief: [Told, Told][] = [];
  drives.forEach((x, i) => drives.slice(i + 1).forEach((y) => {
    const ms = overlapMs(x.a, y.a);
    if (ms === 0 || x.answer.answer === y.answer.answer) return;
    if (!hasSay(ms, x.a, y.a)) {
      brief.push(x.a.start <= y.a.start ? [x, y] : [y, x]);
      return;
    }
    const shared: TimeRange = { start: Math.max(x.a.start, y.a.start), end: Math.min(x.a.end, y.a.end) };
    const outside = outsideOf(shared, ranges.map(({ D }) => D));
    // A silence the car moved across is a move (e), unless it cuts one of the drives off.
    const moved = ranges.flatMap(({ sils }) => sils.map(({ s }) => s).filter((s) => carMoved(s) && !cutOff(s, x.a) && !cutOff(s, y.a)));
    const still = outsideOf(shared, [...outside, ...moved, ...ranges.flatMap(({ myRuns }) => myRuns)]);
    for (const [d, other] of [[x, y], [y, x]] as const) {
      if (still.length > 0) at(d.answer, still[0]!.start);
      out.disputed.set(d.answer, [...(out.disputed.get(d.answer) ?? []), other.answer]);
    }
  }));
  for (const [first, second] of brief) if (!out.disputed.has(first.answer)) out.startsAt.set(second.a, Math.max(out.startsAt.get(second.a) ?? 0, first.a.end));
  /** The items about the answers that differ where the car moved. */
  const differing = (l: readonly DriveAnswer[]): Review[] => l.map((d) => notAppliedReview(d, { why: 'differ', from: out.disputed.get(d) ?? [], moved: true }, timeZone));
  for (const { sils } of ranges) for (const { s } of sils) {
    if (carMoved(s)) continue;
    const says = drives.filter(({ a }) => !cutOff(s, a) && hasSay(overlapMs(s, a), s, a));
    if (!says.some(({ answer }) => out.disputed.has(answer))) continue;
    out.held.add(s);
    for (const { a, answer } of says) if (answer.answer === 'own_car' && !out.disputed.has(answer)) {
      wait(out.waiting, answer, says.map((x) => x.answer).filter((d) => out.disputed.has(d)));
      if (opens(s, a)) at(answer, s.start);
    }
  }
  // (5), (e): recorded drives and moves. An answer about no Google drive of now is weighed with its own time.
  const tellers: Told[] = [...drives, ...answers.filter((d) => !all.some((a) => isAnswerOf(a, d))).map((d) => ({ a: d, answer: d }))].sort((x, y) => answers.indexOf(x.answer) - answers.indexOf(y.answer));
  // (e): the moves. `s`: the silence the move is in, if any; a drive it cuts off (SEG-13 b) has no say there.
  const against = (way: TimeRange, s: Silence | undefined): Told[] => tellers.filter(({ a, answer }) => (answer.answer !== 'own_car' || out.disputed.has(answer)) && saysOn(a, way) && !(s && cutOff(s, a)));
  const movedSils = ranges.flatMap(({ sils }) => sils.map(({ s }) => s).filter(carMoved));
  for (const s of movedSils) {
    const them = against(s, s);
    if (them.length === 0) continue;
    const here = all.filter((a) => saysOn(a, s) && !cutOff(s, a));
    const open = here.filter((a) => !drives.some((d) => d.a === a));
    const beside = new Set(open.filter((a) => { const own = { start: Math.max(a.start, s.start), end: Math.min(a.end, s.end) }; return them.some((t) => hasSay(overlapMs(own, t.a), own, t.a)); }));
    const cars = open.some((a) => !beside.has(a)) || drives.some(({ a, answer }) => answer.answer === 'own_car' && !out.disputed.has(answer) && !out.waiting.has(answer) && here.includes(a));
    out.moves.set(s, { waits: !cars, beside, disputed: new Set(them.filter(({ answer }) => out.disputed.has(answer)).map(({ a }) => a)) });
  }
  const settling = answers.filter((d) => !out.disputed.has(d));
  out.moveOf = (way) => {
    const answer = driveAnswer(settling, way);
    if (answer) return { is: 'settled', answer };
    const them = [...new Set(against(way, movedSils.find((s) => overlapMs(s, way) > 0)).map((t) => t.answer))];
    return them.length === 0 ? { is: 'car' } : { is: 'waits', taxi: them.filter((d) => !out.disputed.has(d)), disputed: differing(them.filter((d) => out.disputed.has(d))) };
  };
  for (const { myRuns } of ranges) for (const r of myRuns) {
    const here = tellers.filter(({ a }) => saysOn(a, r));
    const own = here.filter(({ answer }) => answer.answer === 'own_car'), taxi = here.filter(({ answer }) => answer.answer !== 'own_car');
    if (taxi.length === 0) continue;
    const share = (x: Told, y: Told): boolean => hasSay(overlapMs(x.a, y.a), x.a, y.a);
    const clash = [...own.filter((o) => taxi.some((t) => share(o, t))), ...taxi.filter((t) => own.some((o) => share(o, t)))];
    const answersOf = (l: readonly Told[]): DriveAnswer[] => [...new Set(l.map((d) => d.answer))];
    if (clash.length > 0) {
      out.onRuns.set(r, { is: 'waits', reviews: differing(answersOf(clash)) });
      for (const d of answersOf(here)) if (!out.disputed.has(d)) wait(out.behind, d, answersOf(clash));
      continue;
    }
    /** The time of the run these drives cover together, overlapping time once: Google may split a drive. */
    const covered = (l: readonly Told[]): number => r.end - r.start - outsideOf(r, l.map(({ a }) => ({ start: out.startsAt.get(a) ?? a.start, end: a.end }))).reduce((ms, x) => ms + x.end - x.start, 0);
    if (2 * covered(taxi) >= r.end - r.start) {
      const told = taxi.at(-1)!.answer;
      out.onRuns.set(r, { is: 'taxi', answer: told, by: answersOf(taxi), asks: answersOf(taxi).filter((d) => d === told || (d.answer !== told.answer && !out.disputed.has(d))) });
    } else out.onRuns.set(r, { is: 'car', answers: answersOf(taxi), outweighed: covered(own) > covered(taxi) });
  }
  return out;
}

interface Block {
  kind: 'dash' | 'outside' | 'silence' | 'answered'; start: number; end: number; items: WItem[]; silence?: Silence;
  /** SRC-07 (issue #322): a silence's items built as if no file question were open; absent when none reaches it. */ settled?: WItem[];
}

const isDriveTrip = (i: WItem): i is WTrip => i.kind === 'trip' && i.mode === 'drive';

/** SEG-01 to SEG-14: builds the whole timeline from the merged facts. */
export function buildTimeline(input: BuildInput): Timeline {
  const { periods, facts, orders, sessions, places, answers, venues, timeZone } = input;
  const events = orderEvents(orders);
  const eventTimes = events.map((e) => e.time);
  const ctx: GoogleCtx = { timeZone, facts, events, eventTimes, sessions, places, drives: answers.drives, noStops: answers.noStops, drove: answers.drove ?? [], ...(input.map ? { map: input.map } : {}) };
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
  // SEG-17 (5), REV-07 (c): run trips that taxi or other answers decide, or cover less than half of, with the camera files of each run.
  const runAnswers: { trip: WTrip; on: Exclude<RunResult, { is: 'waits' }>; facts: string[] }[] = [];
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
      const { back, ...rest } = r;
      return [{ ...rest, ...(back !== undefined && first === r.first ? { back } : {}), first, last, start, end, meters, edge: false, orderStops: false, extStart: start, extEnd: end }];
    });
    return { D, myRuns, sils: rangeSilences(fx, D, myRuns) };
  });
  // SEG-17: what the answers do in each place.
  const { disputed, onRuns, where, moves, moveOf, held, waiting, behind, startsAt } = answersByPlace(rangeRuns, driveActs.flatMap(({ a }) => { const answer = answerFor(a); return answer ? [{ a, answer }] : []; }), driveActs.map(({ a }) => a), answers.drives, timeZone);
  ctx.moveOf = moveOf;
  const movedSilences = rangeRuns.flatMap(({ sils }) => sils.map(({ s }) => s).filter(carMoved));
  ctx.movedAt = (r) => touching(movedSilences, r);
  /** The user's answer about a drive, unless it is disputed or waits for others to agree (SEG-17, Q5). */
  const settledAnswer = (a: TimeRange): DriveAnswer | undefined => { const d = answerFor(a); return d && !disputed.has(d) && !waiting.has(d) ? d : undefined; };
  const isDisputed = (a: TimeRange): boolean => { const d = answerFor(a); return d !== undefined && disputed.has(d); };
  const owed: Owed[] = []; // SEG-17 (7)
  /** Every answer that can make another drive wait, with its drive's time (its own, when no Google drive of now has it). */
  const against = answers.drives.filter((d) => d.answer !== 'own_car' || disputed.has(d)).map((d) => ({ d, a: driveActs.find(({ a }) => answerFor(a) === d)?.a ?? d }));
  /** REV-09: why a drive with no answer beside such drives is asked about: what the user said about them. */
  const whyBeside = (a: TimeRange): string => {
    const near = against.map((x) => ({ ...x, ms: overlapMs(x.a, a) })).filter((x) => x.ms > 0).sort((x, y) => y.ms - x.ms);
    const say = near.filter((x) => hasSay(x.ms, x.a, a));
    const on = (say.length > 0 ? say : near.slice(0, 1)).sort((x, y) => x.a.start - y.a.start);
    return on.length === 0 ? 'you answered another drive at that time as a taxi or another vehicle'
      : `you said ${drivesSaid(on.map((x) => ({ start: x.a.start, end: x.a.end, said: x.d })), timeZone, a.start, ' at the same time')}`;
  };
  /** A question about a drive with no answer that is not built. */
  const oweDrive = (idx: number, why: string, at?: number): void => {
    const { start, end } = facts.activities[idx]!;
    owed.push({ drives: [idx], time: { start, end }, review: { rule: 'SEG-12', question: driveQuestion({ start, end }, why, timeZone), key: { start, end } }, ...(at === undefined ? {} : { at }) });
  };

  type LiveRun = RangeRuns['myRuns'][number];
  interface Halt { start: number; end: number; prev: LiveRun | null; next: LiveRun | null; ia: number; ib: number }
  // First the edges and halts of every range, then what is outside them, then the ranges themselves: whether an answer applies to a run depends on the trips outside.
  const built: { range: RangeRuns; live: LiveRun[]; halts: Halt[]; haltSils: Sil[][]; allSils: Silence[] }[] = [];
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
    // SEG-17 (7), issue #356: no halt looks at the time an own-car drive takes at an edge, so a drive with no answer there is asked about here, as SEG-12 (a) to (c) would.
    for (const { a: own } of driveActs) {
      if (settledAnswer(own)?.answer !== 'own_car') continue;
      const { left, right } = edgeDrive(range, own);
      const taken = [...(left?.cuts ? [{ start: D.start, end: left.to }] : []), ...(right?.cuts ? [{ start: right.from, end: D.end }] : [])];
      for (const { a, idx } of driveActs) {
        if (answerFor(a) || myRuns.some((r) => overlapMs(r, a) > 0)) continue;
        const under = taken.map((x) => ({ start: Math.max(x.start, a.start), end: Math.min(x.end, a.end) })).filter((x) => x.end > x.start);
        const standing = under.flatMap((x) => outsideOf(x, range.sils.map(({ s }) => s)));
        if ((a.start < D.start || a.end > D.end) && !awaiting.has(idx)) continue;
        if (standing.length > 0) oweDrive(idx, WHY_STANDING);
        else if (under.length > 0 && googleMeters(a, facts.points, a.from, a.to) >= HALF_MILE_METERS) oweDrive(idx, WHY_SILENCE);
      }
    }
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
    built.push({ range, live, halts, haltSils, allSils });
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
  const why = (idx: number): string => (besideTaxi.has(idx) ? whyBeside(facts.activities[idx]!) : skipped.has(idx) ? WHY_STANDING : WHY_EDGE);
  for (const r of rangesOut) {
    const items = buildGoogleRange({ ...r, leftClosed: false, rightClosed: false, awaiting, disputed: disputedDrives, besideTaxi, why }, ctx);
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
  for (const { range: { D }, live, halts, haltSils, allSils } of built) {
    const fx = periods[D.period]!.fixes;
    const idxAtOrAfter = (t: number) => lowerBoundBy(fx, t, (f) => f.time);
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
    const isTaxi = (r: TimeRange): boolean => onRuns.get(r)?.is === 'taxi';
    const isCars = (r: TimeRange): boolean => (onRuns.get(r)?.is ?? 'car') === 'car';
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
        : runsAt(h, s, a).some((r) => s.verdict === 'moved' || isCars(r)) && (waitsOutside.has(a) || sharesTaxi(s, a)));
    const joins = (h: Halt, s: Silence, a: TimeRange, r: LiveRun): boolean => {
      if (held.has(s)) return false; // SEG-17, Q5: the whole silence stays the stop's
      const d = answerFor(a);
      if (!d) return !keptOut(h, s, a);
      if (disputed.has(d) || waiting.has(d)) return false;
      return d.answer === 'own_car' || isTaxi(r);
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
      const on = onRuns.get(r); // SEG-17 (5); the answers' modes and REV-07's items are applied below
      if (on?.is === 'waits') {
        trip.awaiting = 'SEG-12';
        trip.confidence = REVIEW_CONFIDENCE;
        trip.evidence.push(evidence('SEG-17', 'your answers about Google drives that reach this recorded drive differ, so it waits and counts no miles until they agree (D-103)'));
        trip.reviews.push(...on.reviews);
      } else if (on) runAnswers.push({ trip, on, facts: fixFiles(fx, r.first, r.last) });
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
      // D-42: a halt next to a move kept by orderStopRuns counts as holding an order event, also one just outside its range.
      const eventIn = h.prev?.orderStops === true || h.next?.orderStops === true || (eventTimes[lowerBoundBy(eventTimes, hs, (x) => x)] ?? Infinity) <= he;
      const traffic = onlyHalt && !visitOver && !eventIn;
      const arrival = h.prev ? fx[h.prev.last]! : null;
      const haltPos: LatLng = arrival ?? fx[standingFix(fx, Math.max(h.ia, idxAtOrAfter(hs)), Math.max(h.ib, Math.max(h.ia, idxAtOrAfter(hs))))]!;
      const ans = traffic ? answers.halts.find((x) => Math.abs(x.start - hs) <= ANSWER_TOLERANCE_MS && Math.abs(x.end - he) <= ANSWER_TOLERANCE_MS && haversineMeters(x.position, haltPos) <= HALT_ANSWER_METERS) : undefined;
      // SEG-11 c: an answer wins; with none, a halt shorter than N is traffic and a longer one a stop, no review.
      // SEG-11 d: nor is a halt at the drive's own start or end traffic.
      const back = h.prev !== null ? h.next?.back : undefined;
      const shortHalt = traffic && !ans && back === undefined && he - hs < TRAFFIC_HALT_MS;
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
      // SEG-17, Q5: the silences that stay a stop as a whole.
      const heldHere = sils.map(({ s }) => s).filter((s) => held.has(s));
      // SEG-17 (6): where the move waits, an own-car drive has only its time outside it.
      const waitsHere = sils.map(({ s }) => s).filter((s) => moves.get(s)?.waits);
      for (const { a, idx } of driveActs) {
        if (a.end <= h.start || a.start >= h.end) continue;
        const out = sils.map(({ s }) => s).find((s) => keptOut(h, s, a));
        if (out) {
          oweDrive(idx, held.has(out) && !sharesTaxi(out, a) ? 'your answers about the drives next to it cannot all be right' : whyBeside(a), out.start);
        }
        if (a.start < D.start || a.end > D.end) continue; // an edge drive: cut or extended above
        if (overlapsRun(a) || (answerFor(a) && !settledAnswer(a))) continue; // the second applies nowhere in the record (SEG-17)
        const sil = silenceOf(a);
        if (a.end <= hs || a.start >= he) continue; // a drive that joined a run has this time (SEG-13 b)
        const answered = answerFor(a);
        if (sil && answered?.answer !== 'own_car') {
          // (b) the car did not move in this silence: a Google drive of 0.5 mi or more asks, nothing counts, also when an own-car answer about another drive made it a stretch (issue #344).
          if (!carMoved(sil) && !answered && googleMeters(a, facts.points, a.from, a.to) >= HALF_MILE_METERS) {
            oweDrive(idx, WHY_SILENCE, sil.start);
          }
        }
        if (answered) {
          // (c) answered, or (b) answered own car (issue #306): the drive's time becomes a Google stretch with the answered mode.
          // SEG-17: a taxi or other answer has no time in a silence it has a say in, only over the recorded standing around it; nobody's drive has time in a held one.
          const own = answered.answer === 'own_car';
          // SEG-17: an own-car drive and every move it reaches are one trip, also by the minutes it shares with an earlier taxi.
          const begins = Math.max(a.start, hs), after = Math.max(begins, startsAt.get(a) ?? 0);
          const reached = own ? gPieces.filter((g) => g.silences.length > 0 && !g.silences.some((s) => waitsHere.includes(s)) && g.start < after && g.end > begins).map((g) => Math.max(begins, g.start)) : [];
          const whole = { start: Math.min(after, ...reached), end: Math.min(a.end, he) };
          const without = own ? [...heldHere, ...waitsHere] : sil ? sils.map(({ s }) => s) : heldHere;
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
          oweDrive(idx, WHY_STANDING, Math.max(a.start, hs));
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
      let firstPiece = true;
      let haltId = haltCounter++;
      for (const p of piecesOf) {
        if (p.google) {
          const { silences: moved, answered, standing } = p.google;
          const first = moved[0], last = moved.at(-1);
          // SEG-12 b, c (issue #344): where the car stood only an answer makes a drive. One with no answer is built only where it reaches a silence of this stretch across which the car moved (SEG-13 c), or joins a run at its open side (SEG-13 b) with no taxi over that time (D-94). One with a disputed answer is built nowhere where the car stood (D-90).
          // SEG-17 (e): in a silence where the move waits, only taxi and other answers are built (SEG-13 d's drive replaces them); beside a drive of the car, a drive whose answer differs, or with no answer beside a taxi, waits.
          // An answered drive that reaches a run or an edge of dashcam time has no time over the standing past it, so it takes none from the drive answered here (issue #358): it is built only where the car moved, in a silence at whose open side it joins a run (SEG-13 b), or in one its own-car answer opened (b).
          const reaches = (a: TimeRange, given: DriveAnswer | undefined): boolean => moved.some((s) => !(moves.get(s)?.waits && (given === undefined || given.answer === 'own_car')) && (given?.answer === 'own_car' || carMoved(s) || (joinsRun(s, a) && !keptOut(h, s, a))) && a.start < s.end && a.end > s.start && !cutOff(s, a));
          const elsewhere = (a: TimeRange): boolean => a.start < D.start || a.end > D.end || live.some((r) => a.start < r.end && a.end > r.start);
          const leftOut = new Set(driveActs.filter(({ a, idx }) => {
            const given = settledAnswer(a);
            if (given) return elsewhere(a) && !answered.includes(idx) && !reaches(a, given);
            if (moved.some((s) => { const m = moves.get(s); return m !== undefined && !m.waits && m.disputed.has(a); })) return false;
            return answerFor(a) !== undefined || !reaches(a, undefined);
          }).map(({ idx }) => idx));
          const indexesOf = (has: (s: Silence, a: TimeRange) => boolean | undefined): Set<number> => new Set(driveActs.filter(({ a }) => moved.some((s) => has(s, a))).map(({ idx }) => idx));
          const google = (c: GoogleCtx): WItem[] => {
            const items = buildGoogleRange({
              start: p.start, end: p.end, left: 'seam', right: 'seam', leftClosed: first ? !first.open[0] : false, rightClosed: last ? !last.open[1] : false,
              awaiting: new Set<number>(), leftOut,
              // SEG-05: a drive answered taxi or other beside a move of the car keeps its trip too, however short: else its answer would leave no trace (SEG-17 (7)).
              kept: new Set([...answered, ...driveActs.filter(({ a }) => { const d = settledAnswer(a); return d !== undefined && d.answer !== 'own_car' && moved.some(carMoved); }).map(({ idx }) => idx)]),
              disputed: indexesOf((s, a) => moves.get(s)?.disputed.has(a)), besideTaxi: indexesOf((s, a) => moves.get(s)?.beside.has(a)), why: (idx) => whyBeside(facts.activities[idx]!),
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
            if (standing.length > 0) { // SEG-17 (6)
              const trips = items.filter((it) => it.kind === 'trip'), head = trips[0], tail = trips.at(-1);
              if (head && isDriveTrip(head) && head.start === p.start && waitsHere.some((s) => s.end === p.start)) head.cut = { start: true };
              if (tail && isDriveTrip(tail) && tail.end === p.end && waitsHere.some((s) => s.start === p.end)) tail.cut = { ...tail.cut, end: true };
            }
            return items;
          };
          const settled = first && inPending(ctx, p) ? google(settledCtx(ctx)) : null;
          blocks.push({ kind: first ? 'silence' : 'answered', start: p.start, end: p.end, items: google(ctx), ...(first ? { silence: first } : {}), ...(settled ? { settled } : {}) });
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
          evidence: [evidence('SEG-11', 'the car standing, from the dashcam'), ...(back === undefined ? [] : [evidence('SEG-11', back === 'start'
            ? `the car came back to where the drive had started and stood there ${Math.round((he - hs) / SECOND_MS)} s, so the drive is split here (D-124)`
            : `the car stood ${Math.round((he - hs) / SECOND_MS)} s where the drive ended later, and left again in between, so the drive is split here (D-124)`)])], reviews: [],
          ...(back === undefined ? {} : { back }),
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
  const itemsOn = (on: (typeof runAnswers)[number]['on']): DriveAnswer[] => (on.is === 'taxi' ? on.asks : on.outweighed ? [] : on.answers);
  // The queue shows an answer's items once, so one that applies to a run and not to another says both on each (D-95).
  const reviewOf = (answer: DriveAnswer): Review | null => {
    const mine = runAnswers.filter(({ on }) => itemsOn(on).includes(answer));
    const applies = mine.some(({ on }) => on.is === 'taxi'), part = mine.some(({ on }) => on.is === 'car');
    const what = !part ? 'the camera recorded your car driving then. Is your answer still right?'
      : applies ? "the camera recorded your car driving then. One recorded drive follows your answer. Another, which it covers less than half of, stays your car's. Is your answer still right?"
        : "that covers less than half of a drive the camera recorded, so the recorded drive stays your car's and your answer does not apply to it. Is that right?";
    return contradiction(answer, mine.flatMap((x) => x.facts), `You said this was ${saidOf(answer)}, but ${what}`, { about: { kind: 'drives', value: answer }, computed: 'own_car', ...(part && !applies ? { ask: 'part' as const } : {}) });
  };
  // SEG-11 c: a traffic halt next to such a run is part of that drive and gets the same, so the trips stay one.
  const withHalts = (trip: WTrip, set: (t: WTrip) => void): void => { for (const t of trafficTrips) if (t.mode === 'drive' && t.awaiting === null && (t.start === trip.end || t.end === trip.start)) set(t); };
  for (const b of blocks) for (const trip of b.items) if (isDriveTrip(trip) && trip.src === 'dash' && trip.awaiting !== null) withHalts(trip, (t) => { t.awaiting = trip.awaiting; });
  for (const { trip, on } of runAnswers) {
    if (on.is === 'taxi') {
      const mode = on.answer.answer as 'taxi' | 'other';
      trip.mode = mode;
      trip.evidence.push(evidence('SEG-12', `the user answered ${mode === 'taxi' ? 'a taxi or ride-share' : 'another vehicle, or on foot'}`));
      withHalts(trip, (t) => { t.mode = mode; });
    } else for (const d of on.answers) trip.evidence.push(evidence('REV-07', on.outweighed
      ? `your answer "${saidOf(d)}" covers less of this recorded drive than what you answered as your own car, so it is not applied to it (D-100)`
      : `your answer "${saidOf(d)}" covers less than half of this recorded drive, so it is not applied to it (D-95)`));
    const reviews = itemsOn(on).map(reviewOf).filter((r) => r !== null);
    trip.reviews.push(...reviews);
    if (on.is === 'taxi' && reviews.length > 0) trip.evidence.push(evidence('REV-07', 'the camera recorded this drive (D-19)'));
  }
  // Empty gaps between dashcam ranges are blocks too, so the stitch sees every hole.
  const all = [...blocks, ...outside].sort((a, b) => a.start - b.start || a.end - b.end);
  const taps = [...(answers.taps ?? [])].sort((a, b) => a.time - b.time);
  const eventCtx: EventCtx = { ...ctx, periods, taps, storeOf: new Map(orders.map((o) => [o.id, o.store])) };
  const out = stitch(all, eventCtx);
  // SEG-17 (7): what the answers leave out gets its item.
  const oweAnswer = (given: DriveAnswer, not: NotApplied): void => {
    const at = where.get(given);
    owed.push({ drives: driveActs.filter(({ a }) => answerFor(a) === given).map(({ idx }) => idx), time: given, review: notAppliedReview(given, not, timeZone), ...(at === undefined ? {} : { at }) });
  };
  for (const [given, from] of disputed) oweAnswer(given, { why: 'differ', from, moved: false });
  for (const [given, first] of [...waiting, ...behind]) oweAnswer(given, { why: 'others', first: [...first] });
  for (const { beside } of moves.values()) for (const { a, idx } of driveActs) if (beside.has(a)) oweDrive(idx, whyBeside(a));
  // D-96 (issue #376): one under 20 m is noise (SEG-04 a).
  for (const idx of besideTaxi) { const a = facts.activities[idx]!; if (googleMeters(a, facts.points, a.from, a.to) >= MERGE_DRIVE_METERS) oweDrive(idx, whyBeside(a)); }
  // An own-car answer about a drive that counts nowhere: a trip that waits has its time, or it reaches a recorded drive which is a taxi (such a drive has no trip past it, issue #358).
  // A counted trip that it only touches, with no say in it, is not its own.
  /** The drives a waiting trip still asks about. */
  const openIn = (i: WTrip): TimeRange[] => {
    const acts = i.activities.map((x) => facts.activities[x]!).filter((x) => !answerFor(x));
    return acts.length > 0 ? acts : i.reviews.filter((r) => r.about === undefined).map((r) => r.key);
  };
  for (const { a, idx } of driveActs) {
    const given = answerFor(a);
    if (given?.answer !== 'own_car') continue;
    const over = out.filter((i): i is WTrip => i.kind === 'trip' && (i.activities.includes(idx) || overlapMs(i, a) > 0));
    const recorded = (i: WTrip): boolean => i.parts.some((p) => p.source === 'dashcam');
    if (over.some((i) => i.mode === 'drive' && i.awaiting === null && (saysOn(a, i) || (i.activities.includes(idx) && !recorded(i))))) continue;
    const waits = over.filter((i) => i.awaiting === 'SEG-12');
    if (over.some((i) => recorded(i) && i.mode !== 'drive')) oweAnswer(given, { why: 'run', by: over.flatMap((i) => (recorded(i) && i.mode !== 'drive' ? [...onRuns].flatMap(([r, on]) => (on.is === 'taxi' && overlapMs(r, i) > 0 ? on.by : [])) : [])) });
    else if (waits.some((i) => !recorded(i) && (i.activities.some((x) => !answerFor(facts.activities[x]!)) || i.reviews.some((r) => r.about === undefined)))) oweAnswer(given, { why: 'open', first: waits.filter((i) => !recorded(i)).flatMap(openIn) });
    else if (waits.length > 0) oweAnswer(given, { why: 'others', first: waits.flatMap((i) => i.reviews.flatMap((r) => (r.about?.kind === 'drives' && r.about.value !== given ? [r.about.value] : []))) });
  }
  placeOwed(out, owed);
  answerGaps(ctx, out);
  // EVT-01 to EVT-07 inside the build, after the stitch: no later repair pass (design 0013).
  const attached = attachEvents(out, eventCtx);
  const { items, registry } = finish(attached.items, ctx, overlaps, orders, venues, { facts, periods, dashcamTime, silences, ...(input.map ? { map: input.map } : {}) }, { answers: answers.roads ?? [], offerTimes: input.offerTimes ?? [] }, input.preserved ?? null);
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
  const review = contradiction(answer, facts, 'You said this was your own car with the camera off, but the camera recorded your car standing then. Is your answer still right? Until you confirm it, this drive stays out of the IRS log.', { about: { kind: 'drives', value: answer }, computed: null });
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
    reviews: [{ rule: 'DIST-06', question: unsure(SILENCE_REASON, null), key: { start, end }, moved: true }],
    from, to, noMode: false, lost: false, meters: null,
  };
}

/** SEG-17 (e): the user's answer about the car's move across a hole in the camera's record, or the wait for it. */
function decideMove(ctx: GoogleCtx, drive: WTrip, moved: number): void {
  const gap: TimeRange = { start: drive.start, end: drive.end };
  const move = ctx.moveOf!(gap);
  if (move.is === 'settled') {
    const { answer } = move.answer;
    drive.evidence.push(evidence('SEG-12', answer === 'own_car' ? SEG12_ANSWERED : `the user answered ${answer === 'taxi' ? 'a taxi or ride-share' : 'another vehicle, or on foot'}`));
    if (answer !== 'own_car') { drive.mode = answer; drive.route = null; drive.reviews = []; }
  } else if (move.is === 'waits') {
    drive.awaiting = 'SEG-12';
    drive.confidence = REVIEW_CONFIDENCE;
    drive.evidence.push(evidence('SEG-17', move.disputed.length > 0 ? 'your answers about Google drives in this move differ, so it waits and counts no miles until they agree (D-103)'
      : 'you answered a Google drive in this move as a taxi or another vehicle, so it waits and counts no miles until you say whether it was your car (D-103)'));
    drive.reviews = [
      ...(move.taxi.length > 0 ? [{ rule: 'SEG-12', question: `Your car moved ${distanceText(moved)} between ${timeIn(gap.start, ctx.timeZone, gap.start)} and ${timeIn(gap.end, ctx.timeZone, gap.start)} while the camera was off, but you said ${drivesSaid(told(move.taxi), ctx.timeZone, gap.start)}. Who moved the car?`, key: gap, ask: 'move' as const }] : []),
      ...move.disputed,
    ];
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
    return isDriveTrip(t) && a?.kind === 'stop' && b?.kind === 'stop' && haversineMeters(a.leave ?? carAt(a), b.arrive ?? carAt(b)) >= SHORT_METERS;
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
  // SEG-13 d (issue #332): the block before is a silence the car moved across that holds a drive.
  // SEG-13 d (issue #341): which of its ways next to the camera may be drives, the car's move, and where the camera last saw the car.
  let kept: { left: boolean; right: boolean; move: CameraMove; cam: number; time: number; trip: WItem | undefined } | null = null;
  blocks.forEach((block, bi) => {
    const seen = kept;
    kept = null;
    let sides: { left: boolean; right: boolean; move: CameraMove } | null = null;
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
      const stops = items.filter((i): i is WStop => i.kind === 'stop');
      const posOf = (it: WItem | undefined, side: 'prev' | 'next'): LatLng | null =>
        it === undefined ? null : it.kind === 'stop' ? it.position.value : side === 'prev' ? it.to : it.from;
      const pl = posOf(prev, 'prev'), pr = posOf(next, 'next');
      // SEG-17 (e): the way between the camera and the nearest Google stop (the whole silence with no stop) belongs to that trip only where the answers let it: one that waits
      // for a taxi answer is a drive of its own next to the car's run, and one that waits for answers that differ also next to a taxi's.
      const wayL = ctx.moveOf!({ start: block.start, end: stops[0]?.start ?? block.end }), wayR = ctx.moveOf!({ start: stops.at(-1)?.end ?? block.start, end: block.end });
      const takes = (t: WItem | undefined, way: MoveResult): boolean => t?.kind === 'trip' && !t.denied && (way.is === 'car'
        || (way.is === 'settled' ? t.awaiting === null && t.mode === (way.answer.answer === 'own_car' ? 'drive' : way.answer.answer)
          : t.awaiting !== null ? way.taxi.length === 0 : t.mode !== 'drive' && way.disputed.length === 0));
      const openL = takes(prev, wayL), openR = takes(next, wayR);
      let made = false;
      const bare = !items.some(isDriveTrip);
      if (bare) {
        // SEG-13 c, D-43: a side is open when its neighbor is a trip; the movement next to it belongs to that trip
        // (the hole rule below), so SEG-13 d's DIST-06 drive is made only between two stops.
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
      }
      const drew = bare && items.some(isDriveTrip); // also when an answer makes that drive a taxi below
      // SEG-17 (e): beside a Google drive of the car nothing waits; lost movement and gaps show the move, not whose it was.
      if (s.meters !== null && s.meters > MOVED_METERS && !items.some((i) => isDriveTrip(i) && i.activities.length > 0)) {
        // D-102: a way the answers decide and no trip takes, with no drive yet, at the camera side nearer to the stop, gets its own.
        const firstStop = items.find((i): i is WStop => i.kind === 'stop'), lastStop = items.filter((i): i is WStop => i.kind === 'stop').at(-1);
        if (!openL && wayL.is !== 'car' && pl && firstStop && !isDriveTrip(items[0]!) && firstStop.start > block.start && haversineMeters(pl, firstStop.position.value) > MOVED_METERS) items = [mk(block.start, firstStop.start, pl, firstStop.position.value), ...items.slice(items.indexOf(firstStop))];
        if (!openR && wayR.is !== 'car' && pr && lastStop && !isDriveTrip(items.at(-1)!) && lastStop.end < block.end && haversineMeters(lastStop.position.value, pr) > MOVED_METERS) items = [...items.slice(0, items.indexOf(lastStop) + 1), mk(lastStop.end, block.end, lastStop.position.value, pr)];
        // At most 150 m from the stop the car did not move on that way: it is the stop's, not the run's.
        if (!openL && wayL.is !== 'car' && prev?.kind === 'trip' && items[0] === firstStop && firstStop) firstStop.start = block.start;
        if (!openR && wayR.is !== 'car' && next?.kind === 'trip' && items.at(-1) === lastStop && lastStop) lastStop.end = block.end;
        for (const it of items) if (isDriveTrip(it) && it.awaiting === null && !it.denied) decideMove(ctx, it, stops.length === 0 ? s.meters : haversineMeters(it.from, it.to));
      }
      if (bare) {
        made = items.some(isDriveTrip);
        // The drive measures the whole move, so a short drive absorbed inside the stretch adds nothing to it (issue #307).
        if (s.meters !== null && s.meters > MOVED_METERS && made) for (const it of items) if (it.kind === 'stop') { it.carryMeters = 0; delete it.pieces; delete it.arrive; delete it.leave; delete it.car; }
      }
      // SRC-07 (issue #322): the settled reading only tells whether SEG-13 d makes its drive. Without that drive the stretch keeps the drives that wait.
      if (block.settled && !made && block.items.some(isDriveTrip)) items = block.items;
      // Beside the drive made here, a way the answers decide (SEG-17 e) stays as it is.
      if (s.meters !== null && s.meters > MOVED_METERS && pl && pr && (drew || items.some(isDriveTrip))) sides = { left: !drew || wayL.is === 'car', right: !drew || wayR.is === 'car', move: { from: pl, to: pr } };
    }
    // SEG-13 d (issues #332, #336): the car moved, so the way from where the camera last saw it to the silence's Google drive,
    // and from there to where the camera next saw it, is a drive. A side that is a run has its stop at the run's fix.
    const isCam = (i: WItem | undefined): boolean => i?.kind === 'stop' && i.src === 'dash';
    const base = out.length, before = out[base - 1], leftTime = before?.end ?? block.start;
    items.forEach((it, i) => {
      const last = out[out.length - 1], time = it.start;
      append(out, it, block, ctx);
      if (!seen || i > 0) return;
      const edges = { left: seen, right: { time, trip: last } };
      // Both ways are read once the camera's next stop is joined, so each is measured to where the camera saw the car (issue #341).
      if (seen.left && isCam(out[seen.cam])) driveToCamera(ctx, out, seen.cam, 1, edges, seen.move);
      const cam = it.kind === 'stop' ? out.length - 1 : out.length - 2;
      if (seen.right && isCam(out[cam])) { driveToCamera(ctx, out, cam, -1, edges, seen.move); parkBeforeGap(out, cam); }
    });
    if (sides) kept = { ...sides, cam: before?.kind === 'stop' ? base - 1 : base, time: leftTime, trip: items[0] };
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
  if ((googleSide && (googleSide.mode !== 'drive' || googleSide.awaiting !== null)) || l.mode !== n.mode || l.awaiting !== n.awaiting || l.denied || n.denied) {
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
  l.reviews.push(...n.reviews.filter((r) => r.about?.kind !== 'drives' || !l.reviews.some((x) => x.rule === r.rule && x.key.start === r.key.start && x.key.end === r.key.end && x.about?.kind === r.about?.kind)));
  if (n.closed) l.closed = [...(l.closed ?? []), ...n.closed];
  if (n.guessed) l.guessed = [...(l.guessed ?? []), ...n.guessed];
  l.route = l.route ?? n.route;
  l.carryInMeters += n.carryInMeters;
  l.gEnd = n.src === 'google' || (n.src === 'dash' && n.gEnd === true);
  if (n.src === 'dash') l.src = 'dash';
}

/** SEG-05, DIST-09 (issue #507): what tells whether an accepted road distance reaches a stop. */
interface RoadInto { answers: readonly RoadAnswer[]; offerTimes: readonly number[] }

/**
 * SEG-05: an absorbed drive's meters, less what the drive into the stop already counts of them (issue #314), go to the
 * next drive trip anywhere after it; none: the stop is reviewed. A drive waiting for an SRC-07 or SEG-12 answer counts nowhere,
 * so it neither takes these meters nor holds any of them (issues #322, #323).
 */
function carryOn(items: readonly WItem[], i: number, stop: WStop, dist: DistCtx, road: RoadInto): void {
  const into = items[i - 1];
  const held = (byRoad: boolean, map: boolean): number => {
    if (!stop.arrive || into?.kind !== 'trip' || into.awaiting !== null) return 0;
    const m = Math.min(stop.carryMeters, countedBefore(into, items[i - 2] as WStop, stop, stop.arrive, dist, byRoad, map));
    return Math.abs(m) >= 1 ? m : 0;
  };
  // DIST-09 (issue #507): an accepted road distance runs to the stop's position, whatever measured the drive without it.
  // DIST-12: the map runs there too, so with a map both hold the same; the carry without the map goes on beside it.
  const byRoad = into?.kind === 'trip' && roadReaches(road.answers, road.offerTimes, into, items[i - 2] as WStop, stop);
  const measured = held(false, false), counted = held(byRoad, true);
  const plain = dist.map === undefined ? counted : held(byRoad, false);
  const plainCarry = stop.carryMeters - plain < 1 ? 0 : stop.carryMeters - plain;
  if (counted !== 0) {
    stop.carryMeters -= counted;
    stop.evidence.push(evidence('SEG-05', counted > 0
      ? `${distanceText(counted)} of an absorbed drive is already in the distance of the drive before this stop`
      : `the drive before this stop was measured ${distanceText(-counted)} short of where it ended; added to the absorbed drive`));
  }
  const next = items.slice(i + 1).find((x): x is WTrip => x.kind === 'trip' && x.mode === 'drive' && x.awaiting === null);
  // Kept at 0 too where the road distance holds more than the drive does without it, but the map holds as little: `plainCarry` alone would tell another amount.
  if (next && byRoad && (Math.abs(counted - measured) >= 1 || Math.abs(counted - plain) >= 1)) next.roadCounted = (next.roadCounted ?? 0) + counted - measured;
  if (stop.carryMeters < 1) stop.carryMeters = 0;
  if (next && Math.abs(plainCarry - stop.carryMeters) >= 1) next.plainCarry = (next.plainCarry ?? next.carryInMeters) + plainCarry;
  else if (next?.plainCarry !== undefined) next.plainCarry += plainCarry;
  if (stop.carryMeters === 0) return;
  if (next) { next.carryInMeters += stop.carryMeters; stop.carryMeters = 0; return; }
  stop.confidence = Math.min(stop.confidence, REVIEW_CONFIDENCE);
  // The position tells this item from the other SEG-05 item of a stop, which has none, so one "OK" never closes both (REV-08).
  stop.reviews.push({ rule: 'SEG-05', question: `A short movement of ${distanceText(stop.carryMeters)} at this stop is not in any drive, so its miles are not counted.`, key: { start: stop.start, end: stop.end, position: stop.position.value } });
}

/** SEG-09 (design 0071): "Yes" about the untyped part of a longer movement: that time becomes a drive of its own; what lies before and after it stays as it was. */
function cutUntyped(items: WItem[], u: Untyped, r: Review, a: DroveAnswer): void {
  const { start, end } = r.key;
  const t = items.find((i): i is WTrip => i.kind === 'trip' && i.start <= start && i.end >= end)!;
  const rest = t.activities.filter((i) => !u.activities.includes(i));
  const known = (s: number, e: number, from: LatLng, to: LatLng): WTrip => ({ ...clipTrip(t, s, e), from, to, activities: rest.filter((i) => i < u.activities[0]! === (e <= start)) });
  const drive: WTrip = { ...clipTrip(t, start, end), mode: 'drive', from: u.from, to: u.to, meters: u.meters, activities: [...u.activities], evidence: t.evidence.filter((e) => e.rule === 'SEG-02').slice(0, 1) };
  delete drive.untyped; delete drive.whole;
  // DIST-05: a part of the untyped movement gets its share of that movement's distance, never of the joined one's.
  // The order stop that split it was placed along the joined movement, so where the car was then is a guess: the distance is asked.
  if (start > u.start || end < u.end) {
    u.whole ??= { start: u.start, end: u.end, from: u.from, to: u.to, standing: t.whole?.standing ?? [] };
    drive.whole = u.whole;
    drive.estimated = true;
  }
  settle(drive, r, a);
  const out: WItem[] = [drive];
  if (t.start < start) out.unshift(known(t.start, start, t.from, u.from), zeroStop(start, u.from, 'timeline_activity', 'the start of the activity', 'google'));
  if (t.end > end) out.push(zeroStop(end, u.to, 'timeline_activity', 'the end of the activity', 'google'), known(end, t.end, u.to, t.to));
  items.splice(items.indexOf(t), 1, ...out);
}

// ---- Final pass: carry, types, positions, plain output ----
function finish(items: WItem[], ctx: GoogleCtx, overlaps: readonly Overlap[], orders: readonly Order[], manual: readonly ManualVenue[], dist: DistCtx, road: RoadInto, preserved: BuildInput['preserved'] = null): { items: Item[]; registry: Registry } {
  for (const o of overlaps) {
    const at = items.find((i) => i.kind === 'stop' && i.start <= o.end && i.end >= o.end) ?? items.find((i) => i.start <= o.end && i.end >= o.end);
    if (!at) continue;
    at.confidence = Math.min(at.confidence, REVIEW_CONFIDENCE);
    at.reviews.push({ rule: 'SRC-06', question: o.paused ? `Two dashcam recordings overlap at ${rangeIn(o, ctx.timeZone, o.start)}. The app uses only the one that started first. That one has a pause then, and what the other one recorded in the pause is not used.`
      : `More than one dashcam recording covers ${rangeIn(o, ctx.timeZone, o.start)}. Where they overlap, the app uses the one that started first.`, key: { start: o.start, end: o.end } });
  }
  // SEG-09: a trip Google gave no mode, ending at a stop with an order event inside or within 2 min, asks; an answer about it applies
  // also when no event is near now. Before SRC-07, so a drive the user confirms waits for a file question like any other.
  const untyped = items.flatMap((t, i) => {
    const before = items[i - 1], stop = items[i + 1];
    if (t.kind !== 'trip' || !t.noMode || t.mode !== 'other' || before?.kind !== 'stop' || stop?.kind !== 'stop') return [];
    const whole = { start: t.start, end: t.end, from: t.from, to: t.to, meters: t.meters, activities: t.activities };
    return (t.untyped ?? [whole]).filter((u) => u.start < t.end && u.end > t.start).map((u) => ({ t, stop, u,
      r: untypedReview({ start: Math.max(u.start, t.start), end: Math.min(u.end, t.end), position: u.from }, u.meters ?? (t.untyped ? haversineMeters(u.from, u.to) : haversineMeters(before.position.value, stop.position.value)), ctx.timeZone) }));
  });
  const cuts: { u: Untyped; r: Review; a: DroveAnswer }[] = [];
  untyped.forEach(({ t, stop, u, r }) => {
    const a = applies(ctx.drove, r, untyped.map((x) => x.r));
    if (a?.drove === 'car' && t.untyped) { cuts.push({ u, r, a }); return; }
    if (a) { settle(t, r, a); if (a.drove === 'car') t.mode = 'drive'; return; }
    if (eventsIn(ctx.events, stop.start - EVENT_NEAR_MS, stop.end + EVENT_NEAR_MS).length === 0) return;
    t.confidence = Math.min(t.confidence, REVIEW_CONFIDENCE);
    t.reviews.push(r);
  });
  // Last first, so each cut leaves the time before it as it was.
  for (const c of cuts.reverse()) cutUntyped(items, c.u, c.r, c.a);
  const stops = items.filter((i): i is WStop => i.kind === 'stop');
  // SEG-14: the stops of one halt share its position.
  const haltPos = new Map<number, WStop>();
  for (const s of stops) if (s.halt !== null && !haltPos.has(s.halt)) haltPos.set(s.halt, s);
  for (const s of stops) if (s.halt !== null) { const h = haltPos.get(s.halt)!; if (h !== s) s.position = h.position; }
  followCar(ctx, items, dist.dashcamTime);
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
      at.reviews.push({ rule: 'SRC-07', question: `${st.olderFiles.length === 1 ? 'Two' : 'Several'} Timeline files disagree about ${rangeIn(st, ctx.timeZone, st.start)}. No drive in it counts until you choose.${st.shows?.some((x) => (x.drives?.count ?? 0) > 0) ? " The miles shown are each file's own, and the app may count them differently." : ''} Which file is right?`, key: { start: st.start, end: st.end }, files: [st.newerFile, ...st.olderFiles], shows: st.shows });
    }
  }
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
    delete s.car; // issue #461: the car went to the store, not along its straight line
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
  checkCloseEvents(items, ctx.timeZone); // EVT-06: every stop position is final here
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
      t.whole.from = t.whole.head && t.whole.head.time < t.start ? t.whole.head.p : s.leave ?? carAt(s);
    }
    const e = items[i + 1] as WStop;
    // SEG-05: likewise to where an absorbed drive began, or to where this parent's own absorbed last piece ended, or to where its last piece joined a run (issue #318). The last part's value stays.
    t.whole.to = t.whole.tail && (t.whole.tail.time > t.end || t.end > t.whole.end) ? t.whole.tail.p : e.arrive ?? carAt(e);
  });
  // DIST-05, SEG-04 a, SEG-05 (issues #318, #321): an absorbed piece of a split drive carries its share of the parent's distance, so the parts add up to it.
  const uncounted = new Map<object, { stop: WStop; several: boolean; meters: number; start: number; end: number }>();
  for (const s of stops) for (const { trip, meters } of s.pieces ?? []) {
    const w = trip.whole!;
    // Every piece was absorbed: the parent runs from where its first piece began to where its last one ended (issue #316).
    if (!anchored.has(w)) { anchored.add(w); w.from = w.head!.p; w.to = w.tail!.p; }
    const share = absorbedShare(trip, dist);
    if (share === null) {
      const u = uncounted.get(w) ?? { stop: s, several: false, meters: 0, start: trip.start, end: trip.end };
      uncounted.set(w, { ...u, several: u.several || u.stop !== s, meters: u.meters + Math.max(0, absorbedGoogle(trip, dist) - meters), start: Math.min(u.start, trip.start), end: Math.max(u.end, trip.end) });
      continue;
    }
    s.carryMeters += share - meters;
    if (Math.abs(share - meters) >= 1) s.evidence.push(evidence('DIST-05', `an absorbed piece of a split drive carries its share of that drive's distance, ${distanceText(share)}`));
  }
  // SEG-05 (issue #324): Google's distance for absorbed pieces with no share is counted nowhere; one item per drive names it when it is not short.
  for (const { stop, several, meters, start, end } of uncounted.values()) {
    if (meters < SHORT_METERS) continue;
    stop.confidence = Math.min(stop.confidence, REVIEW_CONFIDENCE);
    stop.reviews.push({ rule: 'SEG-05', question: `${distanceText(meters)} of Google's distance around ${several ? `the stops of ${rangeIn({ start, end }, ctx.timeZone, start)}` : 'this stop'} is not counted, because the app cannot tell whether your car drove it.`, key: { start, end } });
  }
  // DIST-10, DIST-01 to DIST-08: the last step, after every split and every stop position is final (design 0014).
  // In time order: SEG-05's carry reads the measured drive before the stop and goes into a drive not measured yet.
  items.forEach((it, i) => {
    if (it.kind === 'stop') {
      // SEG-18: never more than the way itself, and not while it waits for SRC-07 and counts nowhere, so "Yes" never lowers the miles.
      if (it.inWay && it.inWay.by.awaiting === null && it.carryMeters > 0) {
        const held = Math.min(it.carryMeters, it.inWay.meters);
        it.inWay.meters -= held; it.carryMeters -= held;
        it.evidence.push(evidence('SEG-05', `${distanceText(held)} of an absorbed drive is part of the missing way you confirmed (SEG-18), so the next drive does not count it too`));
      }
      if (it.carryMeters > 0) carryOn(items, i, it, dist, road);
      return;
    }
    const foot = footTimes(ctx.facts, it);
    if (foot.length > 0) it.foot = foot;
    measureInto(it, items[i - 1] as WStop, items[i + 1] as WStop, dist);
  });
  const plain = items.map((it): Item => {
    if (it.kind === 'stop') {
      return { kind: 'stop', start: it.start, end: it.end, position: it.position, type: it.type, visit: it.visit, halt: it.halt,
        carryMeters: it.carryMeters, ...(it.leave ? { leave: it.leave } : {}), ...(it.car ? { car: it.car } : {}), ...(it.back ? { back: it.back } : {}), offer: null, offerPoint: false, personal: null, events: it.events, confidence: it.confidence, evidence: it.evidence, reviews: it.reviews };
    }
    return { kind: 'trip', start: it.start, end: it.end, mode: it.mode, parts: it.parts, activities: it.activities, route: it.route,
      awaiting: it.awaiting, carryInMeters: it.carryInMeters, offerAt: null, distance: it.distance, category: null, chain: null, vehicle: null, confidence: it.confidence, evidence: it.evidence, reviews: it.reviews, ...(it.foot ? { foot: it.foot } : {}), ...(it.way ? { way: it.way } : {}), ...(it.lead ? { lead: it.lead } : {}), ...(it.closed ? { closed: it.closed } : {}), ...(it.roadCounted !== undefined ? { roadCounted: it.roadCounted } : {}), ...(it.plainCarry !== undefined ? { plainCarry: it.plainCarry } : {}) };
  });
  return { items: plain, registry };
}

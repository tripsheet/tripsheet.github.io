// What the timeline build works with and gives out: stops, trips, their questions, and the answers to them (design 0011, section 4).
// Below every step of the build, so the steps never import each other for a type or a small helper. Pure.
import type { ClockQuestion } from './dashcam';
import type { OrderEvent } from './doordash';
import { haversineMeters, type LatLng } from './geo';
import type { Category } from './golden';
import type { DrawnWay } from './roadMap';
import type { FileShows, TimeRange } from './timeline';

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
  odometer?: { answer: IntervalAnswer; interval: IntervalFacts | null; /** Design 0087: absent when none fits. */ round?: RoundTrips };
  /** DIST-09: the stored road answer (its time range, the answer's key) this stale item is about, and its accepted meters. */
  road?: { start: number; end: number; meters: number };
  /** DIST-04 (D-110): the item asks only because the route has too few points; the one answer for all such drives may close it. */
  low?: true;
  /** DIST-08, DIST-12: only the road map raises the question (the drive is this slow by it, or its way is a long detour), so the item never decides whether an offer splits it (EVT-08). */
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
export interface MissingWay { from: LatLng; to: LatLng; /** Inside a dash session (D-137): counted without a question, so its length is not asked either. */ dash?: true; or?: { from: LatLng; to: LatLng } }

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
  /** SEG-18: the missing way of the car, set by "Yes", or without a question inside a dash session; the drive is measured and routed between these places, not its stops. Absent on every other trip. */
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

/** Working items: the output types plus what the build needs and then drops. */
export type Src = 'dash' | 'google';
export interface WStop extends Stop {
  src: Src; synthetic: boolean;
  /** EVT-02, EVT-07: a zero-length stop made by splitting a trip at an order event. */
  split: boolean;
  /** VEN-03: the stop was moved to its store's center, so its place is no guess (DIST-12, issue #565). */
  atStore?: true;
  /** DIST-12 (issue #565): a guessed stop next to a detour of the road map: the drives around it keep the distance without the map. */
  offRoad?: true;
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
  /** SEG-19, SEG-20: a drive that only recorded points show, out of a Google visit (`from` is the visit's place) or inside a Google walk. */
  left?: 'visit' | 'walk';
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

/** SEG-17 (e): what the answers make of the car's move across a silence, or of one way of it (to the first Google stop, from the last one). */
export type MoveResult =
  /** No taxi, other or disputed answer has a say in it. */
  | { is: 'car' }
  /** An undisputed answer about the move itself. */
  | { is: 'settled'; answer: DriveAnswer }
  /** It counts nothing until the user answers: `taxi`, the undisputed taxi and other answers; `disputed`, the items about the answers that differ. */
  | { is: 'waits'; taxi: DriveAnswer[]; disputed: Review[] };

// ---- What the user's answers and the other sources add to items ----
/** REV-08: an answer's (or an item's) time range and position. */
export interface KeptKey { start: number; end: number; position?: LatLng }
/** SEG-07 (design 0048), SEG-08 (design 0071): a rejected stop; the answer always has a position. */
export interface NoStop { rule: 'SEG-07' | 'SEG-08'; start: number; end: number; position: LatLng }
const KEPT_TOLERANCE_MS = 2 * 60_000;
const KEPT_RADIUS_METERS = 200;
/** REV-08: an answer matches an item by start and end within 2 min and position within 200 m; one matcher for REV-08, SEG-07 and SEG-08. */
export const keptKeyMatches = (a: KeptKey, b: KeptKey): boolean =>
  Math.abs(a.start - b.start) <= KEPT_TOLERANCE_MS && Math.abs(a.end - b.end) <= KEPT_TOLERANCE_MS
  && (a.position === undefined ? b.position === undefined
    : b.position !== undefined && haversineMeters(a.position, b.position) <= KEPT_RADIUS_METERS);
/** SEG-12: the evidence note of a drive the user answered "my own car, camera off"; VEH-04 reads it. */
export const SEG12_ANSWERED = 'the user answered the question about this drive';
/** VEH-03 (a): how the evidence note of a drive's vehicle answer begins. */
export const YOUR_ANSWER = 'your answer: ';
/** The rules that ask whether the user drove. */
export const DROVE_RULES = ['SEG-03', 'SEG-06', 'SEG-09'] as const;
export type DroveRule = (typeof DROVE_RULES)[number];
/** `car`: the user's own car; `other`: a taxi, another vehicle or on foot; `none`: the user went nowhere (never on SEG-09). */
export type Drove = 'car' | 'other' | 'none';
/** REV-08: a `kept` answer with `drove`; it always has a position, where the movement starts. */
export interface DroveAnswer extends KeptKey { rule: DroveRule; drove: Drove }
/** DIST-04, DIST-12 (design 0079, 5): the questions a distance kept without a road check can close on a drive the road map measures (`KeptAnswer.closes`). */
export const KEPT_CLOSES = ['DIST-04', 'DIST-06', 'DIST-08', 'DIST-12', 'SEG-13'] as const;
export type KeptCloses = (typeof KEPT_CLOSES)[number];
/** REV-08: the rules whose review item "Leave as computed", or "OK" on a statement (D-107 (4)), closes (FLX-02: "No, not a Flex block"; CAN-07: "Personal stop", design 0050; LOC-04: "Not a gas station", design 0062, and LOC-07: "No" to a gas station stop, design 0065, which only the queue reads; SEG-03, SEG-06, SEG-09: "did you drive?", design 0071, which only the timeline build reads; DIST-04: the app's distance kept without a road check, designs 0073 and 0079). */
export const KEPT_RULES = [...DROVE_RULES, 'EVT-02', 'EVT-06', 'EVT-07', 'CAN-01', 'CAN-02', 'CAN-05', 'VEN-04', 'SEG-05', 'SEG-07', 'SEG-08', 'SEG-19', 'SRC-06', 'FLX-02', 'CAN-07', 'LOC-04', 'LOC-07', 'LOC-08', 'DIST-04'] as const;
/** `noStop` (design 0048), `waiting` (design 0050): "No, it was one drive", only with rule SEG-07 or SEG-08 (design 0071) and a position; that rule does not make the stop. */
export interface KeptAnswer extends TimeRange { rule: (typeof KEPT_RULES)[number]; position?: LatLng; /** The kept distance (design 0073): always on DIST-04, and only there. */ meters?: number; /** The distance questions open when a distance from the road map was kept (DIST-12, design 0079): only on DIST-04. With DIST-12 among them the distance is the one without the map (issue #565); absent when it was not the map's and the map raised no question. */ closes?: KeptCloses[]; /** SEG-19 (design 0085): "Yes, a drive is missing", only on SEG-19. */ missing?: true; /** "I don't know", only on LOC-08 (design 0075). */ unsure?: true; noStop?: true; /** "Did you drive?" (design 0071): always on SEG-03, SEG-06 and SEG-09, with a position, and only there. */ drove?: Drove; /** CAN-07 (design 0050 Q2 b): "Waiting for the next order", a CAN-07 answer with a position; it replaces "Personal stop" of the same key. */ waiting?: true; /** CAN-07 (h), design 0082: only on "Personal stop": whether it split the dash when it was given; absent on older answers. */ split?: boolean; /** CAN-07 (g): "Cancelled order" at a stop no drive leads into; as `waiting`, and never with it. */ cancelled?: true; /** CAN-07 (d), VEN-06 (design 0063): only with rule CAN-07. */ venue?: PickedVenue }

/** CAN-07 (d): the place the user marked, saved with the answer. `id`: the OpenStreetMap element (`node/1`); null for a registry store. */
export interface PickedVenue { name: string; id: string | null }

export type TextKind = 'offer' | 'cancel' | 'removed';
export interface DoorDashText {
  kind: TextKind;
  /** Epoch ms UTC. */
  time: number;
  /** offer, cancel: untrusted text (CLAUDE.md rule 7); null for `removed`. */
  store: string | null;
  /** offer: n of "and n other store(s)"; 0 = unstacked. */
  others: number;
  /** SRC-05: the index is the message's place in the stored `listSms`. */
  origin: { fileId: string; index: number };
}
export interface Offer { order: string; text: DoorDashText; confidence: number; evidence: Evidence[] }

export const ODOMETER_SOURCES = ['photo', 'service_record', 'manual'] as const;
/** VEH-05: `at` is epoch ms UTC. */
export interface OdometerReading { id: string; vehicle: string; at: number; miles: number; source: (typeof ODOMETER_SOURCES)[number]; note: string }
/** VEH-09 (D-63): an answer about one interval, keyed to the vehicle and both reading times (design 0040); `computed` = "not explained, keep the computed factor". */
export interface IntervalAnswer { vehicle: string; from: number; to: number; answer: 'explained' | 'computed' }
/** VEH-09 (design 0087): a round trip whose miles come to about the extra miles of an interval; `start` and `end` are the range of its VEH-03 (a) answer, `seq` its first drive. */
export interface RoundTrip extends TimeRange { seq: number; drives: number; miles: number }
/** VEH-09 (design 0087): the round trips, the closest first; `usual` is the median ratio of `from` other intervals, `excess` the extra miles against it. */
export interface RoundTrips { usual: number; from: number; excess: number; found: RoundTrip[] }
/** VEH-09 (design 0040): an interval without its figures, small enough for the queue. */
export interface IntervalFacts {
  vehicle: string; from: OdometerReading; to: OdometerReading;
  odometer: number; measured: number; trips: number; dashcam: number;
  ratio: number | null; factor: number | null;
}

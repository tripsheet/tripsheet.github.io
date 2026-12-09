# 0011 — Timeline builder: stop → trip → stop, dashcam first

Issue #69. Decisions D-19, D-35. Rules: SEG-01 to SEG-14 (implemented); clarifying sentences
in SEG-02, SEG-05, SEG-11, SEG-13 c, SEG-14 (e). Two questions answered by Kirill (section 8,
D-37): Q1 in SEG-02, Q2 in SEG-12.

## 1. Context

The three importers are merged: `mergeTimelines` (design 0008), `mergeDoorDash` (0009) and
`mergeDashcam` (0010). This issue turns their facts into the one alternating sequence of
stops and trips (CLAUDE.md rule 4). Design 0007 settled the dashcam rules (SEG-11 to SEG-14);
this note says how all SEG rules compose into one build, what the builder reads from later
issues, and how it is tested.

What v1 did. v1 could not be re-read in this session (no access); references come from
docs/spec/V1_TRACE.md:32-45 and docs/spec/LEGACY_MAP.md:14-40, as in 0007 and 0008.

- v1 built stops from visits and legs from activities (Stages 2, 4, 5), then ran fourteen
  repair stages to restore alternation: merges (5.3, 5.64), absorbing walks (5.5, 5.6, 5.61),
  lost movement (5.2), zero-gap repair (5.69), collision and overlap repair (5.685, 5.695,
  6.35), round-trip and dwell splits (6.1, 6.4). Its invariant lived in an audit
  (classifier/continuity_audit.py:127; tests `test_alternation_invariant::test_example_a_full_import_no_orphan_leg`,
  `test_continuity_audit::test_detects_two_stops_claiming_the_same_time`).
- Rule-level v1 code is listed per ID in V1_TRACE (SEG-03 graph_repair.py:2122, SEG-05
  activity.py:528-640, SEG-06 gps_cleanup.py:24-215, SEG-07 final_polish.py:383-740, SEG-08
  location_models.py:99-330, SEG-10 stops.py:343-360). Their tests are the edge cases of
  section 6. v1 had no dashcam: SEG-11 to SEG-14 are new.

Tripsheet keeps v1's order of decisions (lost movement, then merges and absorption, then
splits) but makes each one a step of the build, never a repair of a broken sequence.

## 2. Goal and non-goals

Goal: one pure function builds the timeline from the merged facts, plus plain inputs that later
issues will compute. Every stop and trip carries confidence, evidence (rule IDs) and its
review items. An exported checker tests the invariant; an exported split keeps it.

Boundary with the sibling issues (they plug in; the builder does not change):

- #70 (LOC, VEN) computes home, labeled places and registry venues; the builder reads them as
  `places`. VEN-01 later reads each stop's position and Google visit from the output.
- #71 (EVT, SES) attaches events and splits trips at them (EVT-02, EVT-07) with this note's
  `splitTrip`, sets SEG-14 (d) positions, and re-types stops with `stopType` after attaching.
  Until #71, the builder types stops by EVT-01 alone (events inside the stop). #71 also gives
  SES-01's spans, read here as `sessions` (SEG-05).
- #72 (DIST) measures every trip from its parts, adds SEG-05's carried meters, routes trips
  flagged `route: 'DIST-06'`, and raises the distance reviews: DIST-07 d, and SEG-13 d's
  "over 2 mi" (it gates a review on the trip's own DIST-07 g distance, which #72 computes).
- #73 (CLS) classifies. VEH (later) narrows SEG-12 questions once a vehicle exists.
- The review screen (phase 3) asks SEG-12 questions of one local day in one block, and stores
  answers; here answers come in as plain arrays, like `StretchAnswer` and `ClockAnswer`.

Non-goals: events on stops (EVT), distances (DIST), categories, the worker glue, SEG-10's user
answer (no store for it until phase 3).

Money impact: this is the first code that makes trips, so every later total rests on it. It
adds no behavior beyond the rules; the clarifications of section 3 settle cases the rules left
unsaid, each rare. Q1 and Q2 (D-37) decide whether some miles are counted or in review.

## 3. Rules

Exact statements are in docs/spec/RULES.md. Implemented: SEG-01 to SEG-14. Clarifications
(no behavior a rule stated changes):

- SEG-02: overlapping Google segments resolve by drive, then visit, then other movement (the
  order SRC-07 already uses). An activity with no visit at an end gets a zero-length stop at
  that end's point, because a trip needs both stops (SEG-01). Q1 (D-37): same-mode activities
  back to back are one trip.
- SEG-05: "inside a session" uses SES-01's span from order events; SES-02 and SES-04 need stops,
  so they cannot feed the rule that builds them. The difference is fast non-drive movement at
  home or in a Flex block, which walking cannot reach (500 m in 5 min).
- SEG-11: the runs SRC-07 scores with are found before the Timeline files merge, so their
  1 min pause test reads order events only. Both files are judged against the same runs.
- SEG-12: Q2 (D-37): the time between two dashcam files is outside dashcam time.
- SEG-13 c: a trip meets a trip as one trip only when the Google one is a drive; a walk meeting
  a run keeps a zero-length stop between them (walks never count, D-35 (3); one mode per trip,
  SEG-09).
- SEG-14 (e): stops no case places (an activity's end, SEG-07, SEG-08) take the position their
  rule gives, confidence 0.7 like (c).

Readings, design only: SEG-06's "a trip covers that time" means a Google activity overlaps it
(v1 `test_lost_movement_gap_already_covered_by_existing_leg_not_double_flagged`); SEG-12's
answers match a Google activity when both times are within 2 min (as DIST-09 and LOC-04).

## 4. Data

All in core. Times are epoch ms UTC; ranges `[start, end]`, zero length allowed.

```ts
// src/core/doordash.ts (added; #71 reuses it)
interface OrderEvent { time: number; kind: 'pickup' | 'delivery'; order: string }  // order = Order.id
function orderEvents(orders: readonly Order[]): OrderEvent[];                      // time order

// src/core/segment.ts
interface Evidence { rule: string; note: string }            // note: plain English, never HTML
interface Inferred<T> { value: T; confidence: number; evidence: Evidence[] }
interface Review { rule: string; question: string; key: TimeRange & { position?: LatLng } }
  // key: what an answer is stored against (source facts, never an item index)

interface KnownPlace {                     // from #70
  kind: 'home' | 'place' | 'venue'; id: string; label: string;
  center: LatLng; reach: number;           // meters within which a position is at it:
}                                          // home 150, labels 150 or LOC-04's, venues store match distance
interface DriveAnswer extends TimeRange { answer: 'own_car' | 'taxi' | 'other' }   // SEG-12, keyed to the activity
interface HaltAnswer extends TimeRange { position: LatLng; answer: 'traffic' | 'stop' }  // SEG-11 c

interface FixRef { period: number; index: number }           // into periods[period].fixes
interface Run { start: number; end: number; period: number; first: number; last: number; meters: number }
interface Silence {
  start: number; end: number;
  before: FixRef | null; after: FixRef | null;               // null: edge of dashcam time
  open: [boolean, boolean];                                  // SEG-13 sides
  meters: number | null;                                     // displacement, two sides only
  verdict: 'moved' | 'not_moved' | 'one_sided';
}

type StopKind = 'home' | 'venue' | 'customer' | 'venue+customer' | 'place' | 'stop';  // as golden.ts
type PositionSource = 'dashcam_arrival' | 'dashcam_fix' | 'timeline_visit'
  | 'timeline_activity' | 'timeline_point' | 'event_fix' | 'interpolated';           // last two: #71
interface Stop {
  kind: 'stop'; start: number; end: number;
  position: Inferred<LatLng> & { source: PositionSource };   // SEG-14
  type: Inferred<StopKind> & { place: string | null };       // SEG-10
  visit: number | null;                    // SEG-14's Google visit, index into facts.visits
  halt: number | null;                     // stops of one halt piece share it (SEG-11 b)
  carryMeters: number;                     // SEG-05 absorbed drive, until a drive takes it
  confidence: number; evidence: Evidence[]; reviews: Review[];
}
type TripPart =
  | { source: 'dashcam'; start: number; end: number; period: number; first: number; last: number }
  | { source: 'timeline'; start: number; end: number };      // no fixes: Google points, else a line
interface Trip {
  kind: 'trip'; start: number; end: number;
  mode: 'drive' | 'walk' | 'cycle' | 'other' | 'taxi';       // taxi only from a SEG-12 answer here
  parts: TripPart[];                       // tile [start, end] in order
  activities: number[];                    // Google activities inside it (whole or cut), index into facts.activities
  route: 'DIST-06' | null;                 // route unknown: SEG-03, SEG-06, SEG-13 d
  awaiting: 'SEG-12' | null;               // counts in no total until answered (OUT-01)
  carryInMeters: number;                   // SEG-05, added by #72
  confidence: number; evidence: Evidence[]; reviews: Review[];
}
type Item = Stop | Trip;
interface Timeline { items: Item[]; runs: Run[]; silences: Silence[]; dashcamTime: TimeRange[] }

interface BuildInput {
  periods: readonly ClockPeriod[];         // mergeDashcam; only usable periods are read
  facts: TimelineFacts;                    // mergeTimelines
  orders: readonly Order[];                // mergeDoorDash
  sessions: readonly TimeRange[];          // SES-01 spans (#71); [] until then
  places: readonly KnownPlace[];           // #70; [] until then
  answers: { drives: readonly DriveAnswer[]; halts: readonly HaltAnswer[] };
}
function buildTimeline(input: BuildInput): Timeline;
function findRuns(periods: readonly ClockPeriod[], stops: readonly TimeRange[],
                  eventTimes: readonly number[]): Run[];                       // SEG-11
function splitTrip(items: readonly Item[], trip: number, stop: Stop): Item[];  // SEG-07, SEG-08; EVT-02, EVT-07
function stopType(stop: Pick<Stop, 'start' | 'end' | 'position'>, attached: readonly OrderEvent[],
                  eventTimes: readonly number[], places: readonly KnownPlace[]): Stop['type'];  // SEG-10
function checkTimeline(items: readonly Item[]): string[];                     // SEG-01; [] when valid
```

Measuring helpers go to src/core/track.ts, next to DIST-10, because SEG rules test distances
and #72 needs the same ones: `pathMeters(points)`, `trackMeters(fixes, from, to)` (DIST-07 b,
for the 500 m of a run), and `googleMeters(activity, points, from, to)` (DIST-01 to DIST-03 for
one whole activity between two given ends; SEG-04 a, SEG-08's DIST-02 test, SEG-12 b's 0.5 mi).

Module layout: `src/core/segment.ts` (types, runs, halts, silences, the appender, joins,
SEG-10, SEG-14, split, checker) and `src/core/segment-google.ts` (SEG-02 to SEG-09 over one
Google range). Nothing else is new.

Storage: working DB holds the timeline; the vault (phase 3) holds `DriveAnswer` and
`HaltAnswer`. Confidence numbers not stated by a rule: Google facts used as they are 0.8 (as
SEG-13 d), an item a rule sends to review 0.5 (below REV-01's 0.65, so the two agree).

## 5. Algorithm

### Pipeline order (and the CrossCheck runs)

1. Parse all files; `mergeDashcam(files, all Timeline points, clockAnswers)` gives periods.
2. `findRuns(periods, [], eventTimes)`: runs whose pause test reads order events only. Their
   ranges are `CrossCheck.dashcamRuns` for `mergeTimelines`. They do not depend on either file.
3. `mergeTimelines(files, { orderEventTimes, dashcamRuns }, stretchAnswers)` gives facts.
4. #70 places (home from visits, labels from the vault), #71 SES-01 spans from orders.
5. `buildTimeline(...)`. It calls `findRuns` again with the merged visits: the real runs.

### Runs, halts, silences (SEG-11, SEG-13)

Fixes of usable periods only, each period on its own, in time order.

1. A moving step joins two fixes at most 5 s apart at over 2 m/s. Moving steps group into one
   candidate run while the pause to the next one is under 3 min, or under 1 min when that
   pause overlaps a visit or holds an order event. A run has at least 500 m of track
   (`trackMeters`), whatever its duration (issue #95); shorter groups are hops and stay in the
   halt. A run spans the first fix of its first moving step to the last fix of its last.
2. Dashcam time (SEG-12): each usable period from its first to its last fix, cut where two
   consecutive fixes come from different files more than 60 s apart (Q2, D-37): that time is
   outside dashcam time, a Google range like the days before the first file.
3. A halt is the time between two runs, or between a run and the edge of dashcam time.
4. A silence is a fix gap over 60 s inside a halt. Each side is open when the fix there belongs
   to a run's moving step, else closed. Two sides: displacement between the two fixes,
   `moved` above 150 m, else `not_moved`. Time outside dashcam time next to a halt or run is
   a one-sided silence (`one_sided`).

### Fate of each Google drive inside or straddling dashcam time

First the closed-side cut (SEG-13 b): a drive's part that reaches at most 3 min into a
silence from a closed side is cut off; its time belongs to the stop. Then the first that
applies, so each drive has exactly one fate:

1. It overlaps a run: it belongs to that run's trip (D-35 (3)). At an open side its part in
   the silence joins the trip (SEG-13 b). At a closed side, a part still in the silence after
   the cut is a drive in the silence (step 2).
2. It overlaps a silence: `moved` builds it in the stretch; `not_moved` makes no trip, and at
   0.5 mi or more (`googleMeters`) adds SEG-12 b's question to the stop; `one_sided`: a drive
   trip awaiting SEG-12 a.
3. Otherwise it lies over recorded standing: no trip, SEG-12 c's question on the halt's stop.

Answers: SEG-12 b "own car" turns the silence into a stretch; SEG-12 c turns the drive's time
into a stretch whose drive gets the answered mode; SEG-12 a sets the trip's mode (own car:
drive, taxi: `taxi`, other: `other`) and clears `awaiting`. Other answers leave the stop.

### Google ranges (SEG-02 to SEG-10, one function)

A Google range is time outside dashcam time, a moved silence, or an answered drive's time.
Same steps everywhere, over facts clipped to the range:

1. SEG-06: consecutive points at least 10 min and over 1 mile apart, with no activity
   overlapping the time between them and no visit holding both, add a lost-movement drive
   between the two points (route `DIST-06`, review).
2. Candidates: at each instant a drive wins, then a visit, then other movement (SEG-02).
3. End stops: an activity with no visit at an end gets a zero-length stop at its end point,
   except at the range's edge next to the dashcam (the seam joins it). So candidates alternate.
4. Sweep left to right, keeping the output's last stop open for merging:
   - stop after stop: SEG-04 b or c merges them (earlier arrival kept); else SEG-03 puts a gap
     trip between (raw points first, boundaries moved when 60 s or more; else DIST-06 drive
     over 800 m, else `other`; the home exception).
   - stop, trip, stop: SEG-04 a or SEG-05 makes them one stop (drive meters carried);
     otherwise both stay.
   - Types for these tests come from `stopType` with events inside the candidate (EVT-01).
5. Each Google drive trip: SEG-08, then SEG-07 (v1's 6.1 before 6.4), each via `splitTrip`.
6. SEG-09 modes and the no-mode review; SEG-10 types; SEG-14 positions.

Q1 (D-37): in step 3, two activities of the same mode back to back (the next starts no later
than the previous ends, after step 2) with no visit between are one trip candidate holding
both activities; no stop is made between them. A change of mode keeps the zero-length stop.
With a time gap between them step 3 and step 4 apply as written.

### One sweep with an appender

The build walks time once: Google range, dashcam region (run, halt, run, ... with stretches
inside halts), Google range, and so on. Every item goes through one appender:

- `push`: the item starts where the last ended, and its kind differs. Anything else throws (a
  bug, not data).
- `join`, at a seam between the dashcam and a Google range: same kinds become one item
  (SEG-13 c: stop + stop, drive + drive); a hole goes to the dashcam-side item (the run trip
  reaches the Google stop's arrival, or the standing stop reaches the Google departure); a
  non-drive Google trip meeting a run trip gets a zero-length stop at the run's fix.
- A sequence that would start or end with a trip gets a zero-length stop at its end point.

Dashcam items:

- A run is a drive trip, confidence 0.95; its parts are dashcam spans split at fix gaps over
  60 s, with `timeline` parts between (DIST-07 a, d), plus any joined Google part.
- A halt piece (a halt between stretches) is a stop at one position, confidence 0.95.
  Non-drive Google activities in it are walk trips between stops of the same piece (SEG-11 b),
  short ones absorbed by SEG-05. A not-moved silence stays in the stop (evidence SEG-13, 0.9).
- A moved silence is a Google range joined at both seams. When the result has no drive trip
  and no run was extended across it, SEG-13 d adds one drive from the end of its first stop to
  the start of its last (route `DIST-06`, review); any walk there is replaced by that drive.
  When first and last stop are one stop, there is no trip: the next trip's start join carries
  the meters (DIST-07 c).
- SEG-11 c: a halt between two runs that overlaps no visit, no event and no silence. With a `HaltAnswer`
  (2 min, 200 m): `traffic` makes it part of one trip with both runs; `stop` leaves it, no
  review. Without: a stop, confidence 0.5, review "traffic or a real stop?".

SEG-05 carry: the next drive trip anywhere after it takes `carryInMeters`; if none follows
before the end, the stop holding it gets the review.

Positions (SEG-14), first that applies: the run's last moving fix, when the trip into the
stop ends there (`dashcam_arrival`); the
first fix in the stop (`dashcam_fix`); its Google visit (`timeline_visit`); (e). All stops of
a halt piece share it. The stop's Google visit: most overlap among visits within 200 m.

Why SEG-01 holds by construction: `push` accepts only an alternating, contiguous item; `join`
only coalesces equal kinds or extends across a hole; splits replace one trip by trip, stop,
trip over the same range. Nothing reorders or repairs later. `checkTimeline` is the test.

`checkTimeline` reports: first or last item not a stop; two neighbors of one kind; a gap or
overlap between neighbors; an end before a start; trip parts that do not tile the trip;
a confidence outside 0 to 1; empty evidence. Empty
input gives an empty timeline, which is valid.

Cost: O(fixes + segments + points), events by binary search. A million fixes is one pass.

Additions after review (issue #69):

- A hole between a visit and an activity gets a zero-length stop at the activity's end point, then SEG-04 b
  or a reviewed SEG-03 gap trip: the activity's meters are never absorbed by a stop.
- Edge drives at the two open sides of a not-moved silence that meet or cross make both runs and the silence
  one trip (no zero-length stop). A halt that collapses that way is one trip.
- At an edge of dashcam time the overhang is measured from the edge to the first run (or the other edge); a drive
  that reaches a run joins its trip without awaiting; a part beyond the 3 min cut stays its own awaiting trip
  behind a zero-length stop at the run's first fix. A run trip never inherits `awaiting`.
- A moved silence: with no Google drive and one Google stop, a DIST-06 drive joins that stop to the dashcam
  side farther from it; with none, one drive crosses the silence; an empty silence next to one open side extends
  that run's trip. Both dashcam sides are never merged into one stop across a moved silence.
- SEG-07 runs on every drive piece, also after a SEG-08 split and on Q1-merged trips. SEG-09's no-mode review
  runs after the stitch. Overlapping settled ranges: the later is trimmed and reviewed. A Google stop cut from a
  visit that overlaps the dashcam stop is the same stay (the dashcam position stays). A drive over a whole standing
  range keeps its awaiting trip and records the skipped range as evidence.

- Same stay at a seam only when the visit is within 150 m of the dashcam stop; a farther one gets SEG-04 b or the
  reviewed SEG-03 gap trip. A hole under 60 s between an activity and a visit counts as touching. A run that
  straddles the trim point of an overlapping range is clipped to the range, starting at its fix.

## 6. Edge cases

From v1 tests (V1_TRACE), Google ranges:

- Zero-gap venue and customer stops 2 km apart, points show the move: a drive between the two
  points' times, both stops trimmed (`test_zero_gap_breadcrumb_reconstruction_sets_leg_window_and_trims_both_stops`).
  No points: DIST-06 drive (`..._no_coverage_falls_back_to_straight_line`); 300 m apart: `other`
  (`..._walking_distance_stays_bare_placeholder`).
- A 10 m drive between two stops: one stop (`test_near_zero_distance_merge_two_stops`). Two
  zero-gap visits of one store: one stop (`test_zero_gap_same_type_restaurant_pair_merges`).
  Home and home 25 h apart: not merged (`test_merge_same_location_skips_gap_beyond_max_hours`).
- Short walk in a session: absorbed (`test_suppress_short_walk_during_dash`). Long walk from
  home to home: absorbed (`test_suppress_same_location_home_walk_no_duration_gate`). A 2 min
  hop from a store to a customer: kept (`test_restaurant_customer_micro_leg_not_absorbed`).
  Absorbed drive with no later drive: review (`test_pending_absorbed_distance_flagged_when_no_next_leg_ever_appears`).
- Points 3 mi apart inside one long visit: noise (`test_lost_movement_nested_entirely_inside_existing_stop_not_flagged`).
- Sparse dwell with a 424 m step: still a dwell (`test_find_dwell_run_detects_sparse_real_dwell_despite_424m_gap`);
  a traffic light: no split (`test_brief_traffic_light_stop_does_not_split_leg`).
- Round trip past home with the DIST-02 bug: split (`test_round_trip_home_detour_splits_into_two_legs`);
  past nothing known: one trip (`test_round_trip_no_landmark_no_split`).
- No-mode trip into a stop with an order event: review; without one: none
  (`test_unknown_activity_leg_flagged_when_touching_dd_linked_stop`, `..._not_flagged_without_dd_context`).
- Delivery during a short home stay: customer stop; during a long one: home
  (`test_delivery_to_home_address_classified_as_delivery`, `test_delivery_to_long_home_stay_keeps_home_type_and_delivery_leg`).

Dashcam (0007 section 6, restated where this note decides something):

- Data starts with a drive (Google or a run): a zero-length stop at its start point.
- A nested visit inside a visit: pieces, then merged by SEG-04 b into one stop.
- Walk, then the camera starts with the car moving (open side): walk, zero-length stop at the
  run's first fix, run trip.
- A Google drive 15 min long over recorded standing, ending 1 min into a closed silence: the
  minute is cut, the rest lies over recorded standing and asks SEG-12 c.
- A halt at the edge of dashcam time (a run on one side only) is never a traffic halt:
  SEG-11 c joins two runs.
- Car moved 2 km in a silence, Google shows only a walk: one DIST-06 drive replaces it.
- Two usable periods with a gap between: outside dashcam time as written. Two files of one
  period more than 60 s apart: the time between is outside dashcam time too (Q2, D-37); a
  Google drive straddling either edge asks SEG-12 a as at any edge.
- An event before any data: no stop holds it; #71 decides.

## 7. Test plan

A helper, `tests/helpers/dayScenario.ts`, expands a tiny scenario into `periods` (settled,
fixes once a second), `facts` (visits, activities, points every 30 s) and `orders`. The car
moves on a local plane with invented coordinates; Google segments default to the car's
position. Fixtures say minutes, not timestamps:

```json
{ "car": [{ "stand": 10 }, { "drive": 6, "east": 3000 }, { "off": 30, "east": 200 }],
  "google": [{ "visit": [0, 11] }, { "drive": [10, 17] }],
  "orders": [{ "pickup": 5, "delivery": 20 }],
  "expect": "S T S", "reviews": ["SEG-11"] }
```

`dashcamScenario.ts` stays for importer tests; its constants are reused. Fixtures in
tests/fixtures/synthetic/, each named after its rule:

| Fixture | Asserts |
| --- | --- |
| `SEG-01-starts-with-drive` | zero-length stops at both data ends |
| `SEG-02-google-day` | visit, drive, visit, walk, visit: S T S T S, positions from visits |
| `SEG-02-overlaps` | nested visit; drive 30 s into a visit; drive wins |
| `SEG-02-back-to-back` | Q1 (D-37): drive, drive: one trip, no stop, no review; walk, drive: zero-length stop, no review |
| `SEG-03-gap-points` | drive between point times, boundaries moved, review |
| `SEG-03-gap-no-points` | 2 km: DIST-06 drive; 600 m after 15 min: `other`; home exception |
| `SEG-04-merges` | (a) 15 m drive; (b) 5 min, 300 m; venue + customer kept; two places known apart (two pickups 300 m apart, raw points) kept, two pickups 100 m apart and an unclear stop 300 m away merged (D-43); (c) 20 h home, event in gap kept, 25 h kept |
| `SEG-05-short-movement` | walk absorbed; venue → customer kept; drive carried; no later drive: review |
| `SEG-05-session-and-loops` | 4 min 700 m cycle: absorbed in a session only; home loop walk absorbed, not with an event |
| `SEG-06-lost-movement` | drive added with review; inside one visit: none; activity overlaps: none |
| `SEG-07-dwell` | T S T with review; light: none; run trip with a standstill: SEG-11, not SEG-07 |
| `SEG-08-loop` | DIST-02 loop past home: zero-length stop, review; past nothing: one trip |
| `SEG-09-modes` | mode map; no-mode review; Google walk over a run: drive |
| `SEG-10-types` | home, short home with delivery, venue, customer, both, place, label never over events |
| `SEG-11-visit-split` | main path: a run inside one visit makes two stops at the car's fixes |
| `SEG-11-runs` | 2.5 min pause: one run; 1.5 min pause at a visit: two; 90 s hop of 1 km: a trip; 400 m hop: one stop |
| `SEG-11-halt-walk` | stop, walk, stop at one position; 2 min walk absorbed |
| `SEG-11-traffic-halt` | 6 min: stop + review; with a visit: none; answers `traffic` and `stop` |
| `SEG-11-cross-check` | `findRuns` without visits does not split at a 1.5 min visit pause |
| `SEG-12-edge-drive` | (a) straddling drive: trip awaiting, review; each answer; 2 min overhang cut; outside: plain |
| `SEG-12-not-moved-drive` | critical failure path: 40 m, Google 14 mi: one stop, no trip, review; 0.4 mi: nothing; own car: stretch |
| `SEG-12-standing-drive` | (c) any length: stop, review; answered: stretch with that mode |
| `SEG-12-file-gap` | Q2 (D-37): one clock period over two files 2 h apart, positions 5 km apart: the gap is a Google range, its 3 mi drive a plain trip with no review |
| `SEG-13-moved-150` | 151 m: stretch; 150 m: stop |
| `SEG-13-moved-drive` | 1.5 mi Google drive: trip, 0.8, evidence SEG-13 with both fixes |
| `SEG-13-moved-no-drive` | DIST-06 drive with review; walk only: replaced by the drive |
| `SEG-13-open-late-start` | trip starts at Google's departure, 90 s before the first moving fix |
| `SEG-13-closed-late-arrival` | 1 min overhang cut; 4 min: in the silence |
| `SEG-13-joins` | stop + stop; garage with two gates (run ends at the visit); tunnel (one trip); open, empty, closed |
| `SEG-13-not-moved-open` | open sides, 80 m: one stop, edge drives joined |
| `SEG-14-positions` | (a), (b), (c), (e); halt parts share one; Google visit within 200 m, not at 300 m |

Unit tests, inline: `checkTimeline` names each violation on hand-made broken lists; `splitTrip`
keeps the invariant and cuts parts at the stop; `orderEvents` order.

Property test (SEG-01): every fixture above is built and checked: `checkTimeline` empty, the
span is first data to last data, every item has confidence and evidence. Then a seeded
generator (in the test, not in core) composes 200 random days from the same blocks (drive,
stand, silence with a move, visit, walk, Google drive, event) and checks the same.

Golden: the comparison job (design 0002) does not exist yet, so nothing runs now. When it
does, expect D-35 differences against the drafts (stop positions about 65 m, visits split by
runs, traffic halts as stops in review) and count Q1 and Q2 cases (D-37).

## 8. Questions answered

Both answered by Kirill on 2026-12-08 in issue #69 (D-37), each with the recommended option.

Q1. Two Google movements back to back with no visit between (SEG-02). Google sometimes
reports a drive followed directly by another drive, with no place between. Options: (a) a
zero-length stop between them; (b) one trip, since a stop needs evidence (a visit, an order
event, the camera standing), an order event inside still splitting it (EVT-02). Answer: (b).
A stop there would break a straight commute (D-34 (3)) and a straight drive between gigs
(D-23). A change of mode (a walk, then a drive) keeps the zero-length stop: the car was parked
there. Only outside dashcam time and in Google stretches.

Q2. Gaps between dashcam files (SEG-12). The camera keeps only its two newest files; a file
not copied leaves a gap of days or weeks, and one clock period can span both files when both
have enough clock votes. Options: (a) as first written, such a gap is a silence (Google drives
count, over 2 mi reviewed); (b) the time between two files (more than 60 s from the last fix
of one to the first fix of the next) is outside dashcam time, like the days before the first
file. Answer: (b): what the camera did not record should not depend on clock votes. Google
drives there count as on Timeline-only days, with no review; SRC-08 lists those days.

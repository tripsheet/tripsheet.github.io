# 0013 — Order events on stops, and dash sessions

Issue #71. Decisions D-35, D-36, D-37. Rules: EVT-01 to EVT-07, SES-01 to SES-04
(implemented; EVT-04 and EVT-05 need nothing here); clarifying sentences in EVT-01, EVT-02,
EVT-03, EVT-07, SES-01, SES-02, SES-04, VEN-01. One question for Kirill (section 8).

## 1. Context

The builder (design 0011) makes the stop → trip → stop sequence and types stops by the events
inside them. The registry (design 0012) learns store centers from pickups at real stops. This
issue attaches every DoorDash event to one stop, splits trips at events Google or the camera
did not see as stops, feeds the registry, and groups orders into dash sessions.

What v1 did. v1 could not be re-read in this session (no access to the repository); references
come from docs/spec/V1_TRACE.md:51-66 and LEGACY_MAP.md:25-26, as in designs 0007, 0011, 0012.

- Events to stops by time, strict windows (EVT-01; app.py:358-414; T6.91, T6.17).
- Stage 5.62 moved a boundary onto an event stranded within 60 s of a stop (EVT-03;
  classifier/graph_repair.py:902-1006; `test_post_processing::test_nudge_near_end_extends_to_stop_arrival`,
  `::test_nudge_skips_event_beyond_threshold`).
- Stage 5.63 / splitter: an event inside a leg splits it, interpolated or at the learned store
  center (EVT-02; classifier/splitter.py:139-293; `test_splitter::test_split_gps_gap_flags_review`,
  `::test_split_degenerate_waypoints_falls_back_to_time_fraction`,
  `test_post_processing::test_orphan_pickup_at_known_store_uses_learned_location`).
- Sessions: classifier/sessions.py:19-131 (`test_sessions::test_compute_sessions_splits_on_large_gap`),
  the home window :88-104 (`::test_home_window_splits_session_even_on_short_gap`,
  `::test_home_window_does_not_split_when_dd_event_fires_during_stop`), context :233-294
  (`::test_ambiguous_zone_exact_tie_prefers_upcoming_session`, T6.57).

v1 ran these as separate repair stages after the legs existed. Here they are one step of the
build, using `splitTrip`, which keeps SEG-01 by construction.

## 2. Goal and non-goals

Goal: after `buildTimeline`, every order event inside the data's span sits on exactly one stop,
with the rule that put it there, a confidence and evidence. Trips are split where an event has
no stop. The registry is built inside the same call. A separate pure function builds sessions.

Non-goals: distances (DIST-*; #72 measures every piece, DIST-05), categories (CLS-*, #73,
including EVT-04's orders in hand and the consumers of SES-03), Flex marks (FLX-01, phase 3:
blocks come in as plain ranges, `[]` until then), vault observations of old orders (phase 3),
UI.

Money impact: no miles change here (a split divides a trip, #72 measures the parts). Categories
change later through stop types and sessions: a late pickup tap keeps `to_pickup`, a home
visit ends a session (commute versus business).

## 3. Rules

Exact statements in docs/spec/RULES.md; "design 0013" readings added there:

- EVT-01: ends included; an event on the shared instant of a zero-length trip goes to the
  earlier stop. Each attached event records the rule that put it there (EVT-01, EVT-02,
  EVT-03, EVT-07). An event outside the data's span is on no stop (Q1).
- EVT-02: the split stop is zero-length at the event time; events at the same instant share
  it. For a run trip with no fix within 60 s, the waypoints are its fixes plus the Timeline
  points of its Timeline parts. The learned center is applied after the registry is built
  (it never reads split stops, VEN-02); a stop with pickups of two stores that both have a
  center stays interpolated.
- EVT-03: an event within 60 s of both ends goes to the nearer, a tie to the start. Several
  events at one end: the boundary moves to the farthest of them. SEG-05 tests a split piece
  by its waypoint path (start, waypoints inside, end). An event that reached a stop by a split
  and a SEG-05 join is attached by EVT-02 (VEN-01 does not learn from it; VEN-04 checks it).
- EVT-07: "the stop before the trip" is the stop before the trip as built; once an event has
  split the trip, later pickups split too. The split stop is zero-length at the event time.
  "Moving" is the step from the nearest fix to the one before it (or after it, for the first
  fix of a part) over 2 m/s.
- SES-01: orders by pickup; an order joins the session when its pickup is at most 180 min after
  the latest delivery so far, so an order in hand never ends a session.
- SES-02: a visit home is any stop whose position lies within LOC-01's 150 m (as VEN-01 reads
  home). It breaks the orders by pickup at the stop's arrival.
- SES-04: a block breaks the orders by pickup at its start, always. Pickups during the block
  start a later session. An order in hand at the block's start stays in the earlier session
  (CLS-12 reviews dashing during a block), so only then do two sessions overlap in time.
- VEN-01: "not by EVT-02, EVT-03 or EVT-07".

## 4. Data

All in core, pure. Times epoch ms UTC.

```ts
// src/core/segment.ts (changed)
export type AttachRule = 'EVT-01' | 'EVT-02' | 'EVT-03' | 'EVT-07';
export interface AttachedEvent extends OrderEvent {            // OrderEvent: time, kind, order
  rule: AttachRule; confidence: number; evidence: Evidence[];
}
interface Stop { ...; events: AttachedEvent[] }                // new; time order; [] for most stops
interface BuildInput { ...; venues: readonly ManualVenue[] }   // new; VEN-07, vault; [] until phase 3
  // BuildInput.sessions stays: SES-01 spans for SEG-05, from buildSessions(orders, [], [], [])
interface Timeline { ...; registry: Registry; unattached: OrderEvent[] }  // new fields

// src/core/venues.ts (changed): PickupObservation.attach: AttachRule

// src/core/segment-events.ts (new): EVT-01 to EVT-07 over the stitched working items
export interface EventCtx extends GoogleCtx { periods: readonly ClockPeriod[] }
export function attachEvents(items: WItem[], ctx: EventCtx): { items: WItem[]; unattached: OrderEvent[] };

// src/core/sessions.ts (new): SES-01 to SES-04
export interface Session {
  start: number; end: number;            // first pickup .. latest delivery
  orders: string[];                      // Order.id, by pickup
  endedBy: 'gap' | 'home' | 'flex' | 'last';
  confidence: number; evidence: Evidence[];
}
export function buildSessions(orders: readonly Order[], items: readonly Item[],
                              places: readonly KnownPlace[], flex: readonly TimeRange[]): Session[];
export function sessionContext(sessions: readonly Session[], at: number):
  { session: number; evidence: Evidence } | null;                // SES-03, for #73
```

`WStop` carries `events` like `Stop`. `mergeStops` concatenates them (time order). `typeOfStop`
types from the union of the events inside the stop's range and `events` (one definition: before
attachment `events` is empty, after it the union adds EVT-07's outside ones).

`splitTrip`'s piece logic becomes `clipTrip(t, start, end)` in segment-google.ts, used by
`splitTrip` and by EVT-03's boundary move (two uses).

Numbers (named constants, starting values to check on golden data):

| Constant | Value | Rule |
| --- | --- | --- |
| `EDGE_MS` | 60 s | EVT-03 |
| `LATE_PICKUP_MS` | 5 min | EVT-07 |
| `EVENT_FIX_MS` | 60 s | EVT-07, SEG-14 a |
| `MOVING_MPS` | 2 m/s | EVT-07 (as SEG-11) |
| `WAYPOINT_GAP_MS` | 5 min | EVT-02 |
| `CLOSE_EVENTS_MS` | 3 min | EVT-06 |
| `SESSION_GAP_MS` | 180 min | SES-01, SES-03 |

Confidence of an attachment: EVT-01 1 (by time); EVT-03 0.9; EVT-07 attached 0.8 (the rule);
a split stop's events take the stop's confidence. Split stops: EVT-07 at a fix 0.95, 0.5 when
moving; EVT-02 0.7, 0.5 when reviewed; a learned center gives `learnedCenter`'s confidence to
the position. Sessions: 1 for `gap`, `flex`, `last`; 0.9 for `home` (home is inferred).

Storage: working DB holds stops with their events, the registry, `unattached` and sessions.
Nothing new in the vault (manual venues and Flex marks come from phase 3).

## 5. Algorithm

### Pipeline order

1. Import and merge as design 0011 (1 to 3).
2. `findHome`, `knownPlaces` (0012). `spans = buildSessions(orders, [], places, []).map(range)`:
   SES-01 alone, for SEG-05.
3. `buildTimeline({ ..., sessions: spans, venues })`. Inside, after `stitch`:
   `attachEvents`, then `finish` extended as below.
4. `buildSessions(orders, timeline.items, places, flexBlocks)`.
5. `findRegularPlaces`, `learnStations` (0012).

No step feeds an earlier one: no fixpoint, no repair pass.

### attachEvents (inside the build)

1. EVT-01. Walk stops and events together in time order; each event in `[start, end]` of a
   stop attaches with rule EVT-01 (the earlier stop on a tie). Events before the first item or
   after the last go to `unattached` (Q1). Every other event lies strictly inside one trip.
2. Each trip of the stitched list, left to right, once (pieces it creates are not revisited).
   Its events (strictly inside), in time order:
   - **Run trip** (has a `dashcam` part; EVT-07). While no event has split this trip: a pickup
     at most `LATE_PICKUP_MS` after `trip.start`, the stop before not within home's reach,
     attaches to that stop (EVT-07, 0.8, evidence: the stop's range and the minutes). No
     boundary moves. Every other event: find the trip's fix nearest the event time
     (binary search in its period's fixes, within the trip's `dashcam` parts). Within
     `EVENT_FIX_MS`: a zero-length stop at the event time, position at that fix (source
     `event_fix`, SEG-14 a); review when moving. No fix that close: EVT-02 as below, with the
     run trip's waypoints. No SEG-05 join for run trips.
   - **Any other trip** (Google, gap, lost movement, a walk in a halt). First EVT-03: events
     within `EDGE_MS` of the start (nearer the start, ties included) attach to the stop before;
     its `end` and the trip's `start` move to the latest of them (`clipTrip`; `activities`,
     `meters`, `from` unchanged). Likewise at the end. Then EVT-02 for each remaining instant:
     a zero-length stop, `synthetic: true`, `src` of the trip, source `interpolated`, built
     with `splitTrip`.
   - **EVT-02 position.** Waypoints: Timeline points inside the trip (`pointsIn`), or for a run
     trip its fixes plus the Timeline points of its Timeline parts. Take the last waypoint at or
     before the event and the first at or after it; position by time between them. Review
     when they are more than `WAYPOINT_GAP_MS` apart. Before the first or after the last:
     between the trip's end point and that waypoint, review. Fewer than 2 waypoints: by time
     fraction between `from` and `to`, review.
   - **SEG-05 join** (non-run trips only). Each piece gets `meters` = path from its start
     point through its waypoints to its end point. Then the pieces go through the same
     appender as the Google sweep: start from the stop before, push piece, `joinStops(stop)`,
     …, ending with the stop after. `absorbs` decides; a merged split stop keeps the real
     stop's position; its events keep rule EVT-02, with evidence SEG-05. A drive piece
     absorbed carries its `meters` (SEG-05 carry, as today).
3. EVT-06. Over all events in time order: two consecutive events of the same kind less than
   `CLOSE_EVENTS_MS` apart on different stops: review on the later stop; that event's
   confidence 0.5.
   Changed by issue #229: the review is raised only when the move between the two stops is not plausible; see RULES.md EVT-06.

Cost: O(items + events · log fixes + points). Events are thousands; fine.

### finish (extended)

Order: overlaps, SEG-05 carry, SEG-09 review, SEG-14 halt positions (as today); then:

1. Observations: each pickup on a stop gives a `PickupObservation` (store from the order,
   `attach` = its rule, the stop's range, position, source, and `visitHome` from the stop's
   Google visit by the same SEG-14 helper). `registry = buildRegistry(obs, venues, home)`, home
   being the `home` place's center or null.
2. VEN-03: each stop of source `interpolated` holding pickups where exactly one store has a
   `learnedCenter`: position := that center, evidence VEN-03 (observations, store). Its
   confidence is the center's.
3. SEG-14 Google visit for every stop (after 2, so moved stops get theirs); SEG-10 types from
   the stop's events; plain output, with `events`.

### buildSessions

1. Breaks. For each stop within home's reach (LOC-01): no order in hand at its arrival
   (`pickup < start < delivery`) and no event on the stop → a break at `start`, cause `home`.
   Each Flex block → a break at its start, cause `flex`. Sort.
2. Orders by pickup, then id. The first opens a session. Each next order `o` joins the current
   session unless a break lies in `(last pickup of the session, o.pickup]` (that break's cause
   ends it) or `o.pickup - latest delivery > SESSION_GAP_MS` (`gap`). The last session ends
   with `last`. Evidence names the rule, the gap in minutes, the home stop's range or the
   block.

With no stops and no blocks this is SES-01 alone (the spans of step 2 of the pipeline).

`sessionContext(sessions, at)`: the last session ending at or before `at` and the first
starting after it, each only within `SESSION_GAP_MS`; the nearer boundary wins, a tie goes to
the next session (SES-03, T6.57).

## 6. Edge cases

From v1 tests (V1_TRACE) and the backlog:

- Event 30 s after the trip's start: attached, boundary moved
  (`test_nudge_near_end_extends_to_stop_arrival`); 90 s: not by EVT-03
  (`test_nudge_skips_event_beyond_threshold`), so a split, then SEG-05 may join it.
- Waypoints 6 min apart around the event: review (`test_split_gps_gap_flags_review`). One
  waypoint: time fraction, review (`test_split_degenerate_waypoints_falls_back_to_time_fraction`).
- Pickup inside a trip at a store with 3 observations: its center
  (`test_orphan_pickup_at_known_store_uses_learned_location`); with 2: interpolated.
- Two stores at one stop: both events, type venue (T6.17); two stacked pickups, one store: two
  events, one observation (T6.75, 0012).
- A late pickup tap after leaving (T6.6): run trip, EVT-07; Google trip, EVT-03 within 60 s,
  else split and SEG-05 join when venue to venue under 5 min and 500 m.
- Short home visit between orders: ends the session (`test_home_window_splits_session_even_on_short_gap`);
  an event during it: does not (`..._does_not_split_when_dd_event_fires_during_stop`).
- Tie between two sessions for context: the next one (`test_ambiguous_zone_exact_tie_prefers_upcoming_session`).

New:

- A delivery tapped while driving away from the customer: split at the fix, review; never
  attached backward (EVT-07 attaches pickups only).
- A pickup after leaving home: split, never attached to home.
- Delivery 40 s after a run trip starts: EVT-07 split, not EVT-03 (run trips move no boundary).
- Pickup and delivery at the same instant inside a trip: one split stop, venue+customer.
- A walk in a halt with an event inside: EVT-03, or a split that SEG-05 joins (in a session).
- A zero-length home stop (activity ends at home, SEG-08 split near home) still ends a session
  ("however short"); the SEG-08 review lets the user remove it.
- An order whose pickup and delivery lie on both sides of a Flex block's start: sessions overlap
  (SES-04 reading); CLS-12 reviews it.

## 7. Test plan

Tests in tests/core/events.test.ts and tests/core/sessions.test.ts read fixtures from
tests/fixtures/synthetic/ through `dayScenario.ts`, which gains `flex?: [number, number][]` and
`venues?: { store: string; at: XY }[]`. Each case asserts the item string, reviews, each event's
stop and rule, and `checkTimeline` empty.

| Fixture | Asserts (Done-when item) |
| --- | --- |
| `EVT-01-many-orders` | one visit, 3 pickups of 2 stores and a delivery: one stop, 4 events EVT-01, type venue+customer; event at the stop's end: attached; event before the data: `unattached` (several orders at one stop) |
| `EVT-02-split` | 20 min Google drive, delivery at 10: S T S T S, zero-length stop near the track, no review; points 6 min apart: review; no points: time fraction, review; before the first point: review (an event splitting a Google trip) |
| `EVT-02-venue-center` | 3 earlier visits with pickups of one store: mid-drive pickup moves to their mean, evidence VEN-03; 2 visits: interpolated; never an observation |
| `EVT-03-edges` | 40 s after start: previous stop ends at the event, trip starts there, `activities` and `meters` kept; 40 s before end: next stop starts there; 90 s, pickup to pickup 300 m: split then joined, rule EVT-02 with SEG-05; 90 s, pickup then delivery: kept as S T S T S (an event at a trip edge moving the boundary) |
| `EVT-07-late-pickup` | run trip, pickup at 4 min and at exactly 5: attached to the store stop, 0.8, no split, no review; at 6 min: split at the fix; from home: split (a pickup tapped within 5 min after leaving) |
| `EVT-07-moving` | critical failure path: delivery at 3 min while driving: zero-length stop at the nearest fix, `event_fix`, review; delivery during a 40 s curb pause: split, no review; event in a tunnel silence (no fix within 60 s): EVT-02 over fixes and points (a delivery while moving, split and reviewed) |
| `EVT-06-close-events` | pickups 2 min apart at two stops: review; same stop: none; 3 min apart: none |
| `SES-01-gap` | gaps of 181 min: two sessions `gap`; 180 min: one; an order in hand over a long gap: one |
| `SES-02-home` | 30 min home stop between orders: two sessions `home`; order in hand on arrival: one; event during the visit: one (a session ended by a visit home) |
| `SES-04-flex` | a block between orders: two sessions `flex`; a pickup during the block starts the later one |

Inline: `sessionContext` (nearer, tie to next, 181 min: none); `mergeStops` keeps events in
time order; `typeOfStop` sees EVT-07 events outside the range.

Property test (SEG-01): the existing random-day generator also places events inside drives and
walks; every built day passes `checkTimeline`, and every event in the span is on exactly one
stop.

Golden: no comparison job yet. When it runs, expect differences against the drafts only at late
taps, splits and session ends, each with the rule in its evidence.

## 8. Open questions

Q1. Order events outside the location data (asked in issue #71, labeled `needs-decision`). DoorDash
orders on a day with no Timeline and no dashcam data are on no stop, so no trip carries their
miles. Options: (a) list them as information, like SRC-08's days without dashcam files, no
review; (b) one review item per work day "DoorDash orders here have no location data; import
the missing Timeline?". Recommendation: (a): the user cannot answer anything from the app, the
fix is importing data, and a list keeps the review queue for questions. Until answered, core
returns them in `Timeline.unattached` with no review; both options read that list, so the code
stays correct either way. Affects EVT-01, SRC-08, REV-02.

Answered 2026-12-09 (issue #71): (a). Recorded as D-39.

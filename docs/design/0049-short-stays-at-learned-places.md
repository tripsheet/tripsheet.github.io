# 0049. Short stays at venues and other learned places inside a drive

Issue #238 (feature). Follow-up of #228 Q3 (D-68 (4); design 0046). Builds on designs 0013
(events), 0046 (stays at known places) and 0048 (No stop here). Rules: SEG-07, EVT-02, VEN-03,
LOC-02.

**Status: not adopted** (Kirill's answer of 2026-12-17, D-71). Short stays are found only at
known places (homes and labeled places, D-68); a stay at a venue, a customer or an unlabeled
regular place stays inside the drive. Venue and customer stops already come from DoorDash
events (EVT-02), their length matters little and a missed one barely moves miles, while a
missed home stay can change a trip's category. No rule changes. The analysis below is kept
as the record of why.

## 1. Context

Today a short stay inside a Google drive is a stop only at a home or a labeled place (SEG-07 a,
SEG-15, SEG-13 e). Kirill proposed: detect stationary periods first, whatever the place, then
localize a short one (3 to 20 min). Near a venue, home or other known place, it becomes a stop
there. Near nothing, it stays inside the trip. He asked why two build passes would be needed.

**Why two passes.** Venues are not an input. VEN-01 learns them at the end of each build from
the pickups on its stops (`finish`, src/core/segment.ts:1094-1107). SEG-07 runs much earlier,
inside each Google range (`buildGoogleRange`, src/core/segment-google.ts:598-605). So when SEG-07
decides, this build's venue list does not exist yet. There are three ways out:

- use the previous build's list: the result would depend on an earlier result, not on sources
  and vault alone (D-12, STO-03);
- decide late, after the registry: by then events are attached (EVT-01 to EVT-07), and a pickup
  inside the stay has already split the drive with a zero-length EVT-02 stop. Splitting again
  means redoing that work: a repair pass (CLAUDE.md rule 4);
- build twice: the first build gives the venues, the second uses them.

Building twice is sound here. SEG-07 stops are never registry observations (their position is a
Timeline point, not SEG-14 a to c; VEN-02, `REAL_SOURCES` in src/core/venues.ts:25). So the
second build learns the same venues as the first. On the private export all 1,245 venues came
out identical. The cost is the timeline step twice: in Node on the whole export, about 3.5 s
became 7 to 10 s.

**What the data say** (private export, counts only; scripts outside both repositories). With
venues as known places (150 m, 3 min, as SEG-07 a), in a Timeline-only build of the whole
export:

- about 330 venue stays of 3 min or more; about 85% of them hold an order event (a pickup of
  that store or a neighbour's, or a delivery near a venue). Today each of those is already a
  stop: EVT-02's zero-length split at the order time, usually with an EVT-02 review ("the
  waypoints around the event are more than 5 minutes apart");
- about 50 hold no order event. These would be the only new stops. Only 3 fall in the
  dashcam period, so the dashcam cannot check them;
- against the dashcam ("stood" = the car stayed within 40 m for at least 3 min or half the
  stay): 3 to 5 min: stood 26, stood 1 to 3 min 6, silent 1, moving 0; 5 to 20 min: stood 15,
  stood 1 to 3 min 4, moving 0. (The issue's 24/10/1 came from a stricter test that counted
  any movement inside the stretched window.)

So the venue is mostly a stand-in for the order event. The order event says the same thing
better, and needs no registry. Looking at the order events directly (every EVT-02 stop inside
a Google drive with 5 min or more between the waypoints around it):

- about 1,280 such stops in a Timeline-only build of the export (914 in the real build, where
  the dashcam covers its months), venues and customers alike;
- 231 in the dashcam period with a standstill of 2 min or more: the car stood at the **last
  waypoint before the gap** (within 150 m) in 208, only at the one after in 1, elsewhere in 22;
  the order event lay inside the dashcam's standstill in 218;
- the stay from that waypoint to the next waypoint less the straight line at 25 mph (SEG-07 a's
  formula) was within -1 to +4 min of the dashcam's standstill in 219 of 231.

Regular places (LOC-02) unlabeled: the dashcam showed 18 of 18 such stays were drive-pasts
(issue text). Labeled ones are already known places.

**What v1 did.** v1's EVT-02 split a leg at an order event with a zero-length stop and flagged a
GPS gap for review (classifier/splitter.py:139-293 `split_leg_at_events`; tests
`test_splitter::test_split_gps_gap_flags_review`,
`::test_split_degenerate_waypoints_falls_back_to_time_fraction`; docs/spec/V1_TRACE.md:54). Its
dwell split (Stage 6.4) used no venues (V1_TRACE.md:38). v1 also had a bug naming a stop after a
store by proximity alone, with no order (T6.41, docs/spec/LEGACY_MAP.md:140). v1's source was
not reachable from this session; V1_TRACE.md is the reference.

## 2. Goal and non-goals

Goal: a short stay inside a Google drive becomes a stop with its real times when there is
evidence of a stop there, built once in one pass, SEG-01 by construction.

Non-goals: stays near nothing with no order event (they stay inside the trip, as Kirill said);
dashcam trips (SEG-11 already finds halts); raw positions as evidence (D-54, #236); manual
venues (VEN-07) and learned gas stations (LOC-04 a) as known places (no case on record).

## 3. Rules

RULES.md now marks SEG-07 and EVT-02 *Open* on Q1 to Q3; behavior is unchanged until Kirill
answers. The statements below are what goes into RULES.md with the code.

**If Q1 is (b), recommended.**

- **EVT-02** (clause added). A stay in a gap: when the bracketing waypoints of a split stop's
  events are 5 min or more apart, no other split stop's events lie between them, and the stop
  is not EVT-03's, the car stood at the last waypoint before the gap. The stop runs from that
  waypoint's time to the next waypoint's time less the straight line between them at 25 mph
  (SEG-07 a's formula), never before that waypoint, and always holding its events. It sits at
  that waypoint. It must lie inside the trip; otherwise the split stays zero-length as today.
  No "place is a guess" review for it (Q2); confidence 0.7; evidence names the gap, the
  waypoint and the stay. Only on trips not built from a dashcam run. Distances by DIST-05;
  the stay carries no distance under a DIST-01 total (issue #126).
- **VEN-03** (reading added). A stay in a gap is not interpolated: VEN-03 does not move it.
  It is no registry observation (VEN-02), as before.

**If Q1 is (a) or (c).**

- **SEG-07** (changed). A known place for (a) also includes a registry venue (VEN-01), within
  150 m of its center, from 5 min (Q1). The registry comes from a first build of the same
  input with this clause off; SEG-07 stops never feed it (VEN-02), so a second build learns
  the same venues. Its stop is typed by SEG-10 and goes to review as any SEG-07 stop.

**Q3 (recommended: no).** **LOC-02** gains: "Unlabeled regular places are not known places
for SEG-07, SEG-13 e or SEG-15; a label makes them one."

## 4. Data

No new types, no vault or working DB change. `PIPELINE_VERSION` goes up by one.

- (b): src/core/segment-events.ts, inside `otherTrip`'s EVT-02 step: the stay is set on the
  split stop before `splitTrip` (which already takes a stop with duration, as SEG-07's).
- (a): src/core/pipeline.ts runs `buildTimeline` twice; `BuildInput` gains the venue circles;
  `splitDwell` reads them after `knownPlaceAt`. SEG-08 and SEG-15 do not read them.

## 5. Algorithm

(b), per EVT-02 group (events sharing a split stop) in a Google trip:

1. Find the last waypoint before the group's first event and the first after its last.
2. If they are 5 min or more apart, and no other group lies between them: stay = from the
   first waypoint's time to max(that time, next time less the straight line at 25 mph, last
   event time).
3. If the stay lies strictly inside the trip, the split stop takes it and the waypoint's
   position; otherwise it stays zero-length (today's behavior, with its review).

One binary search per event group: no measurable cost.

## 6. Edge cases

- **Two stops in one gap** (about 100 over the export): both stay zero-length, as today. One
  waypoint cannot place two stops.
- **Event right at a waypoint, or a gap under 5 min**: no stay, as today.
- **Event before the first or after the last waypoint**: as today (review).
- **Double tap of one store** (issue #134): the stay covers both taps.
- **The car stood at the waypoint after the gap** (1 in 231): the stay is placed at the
  waypoint before; times are off by the travel, under 5 min.
- **Last waypoint 150 m or more from the real spot** (22 in 231): same stop, position off;
  it feeds no venue (VEN-02) and no mile total.
- **A stay found by SEG-07 first** (home or label): the event attaches to it by EVT-01, as today.
- **Trips leaving review**: DIST-04's point density no longer counts the gap as driving time
  with no points, so many split pieces pass it. Their miles were there before; now they count
  as confident.

## 7. Test plan

Synthetic fixture `tests/fixtures/synthetic/EVT-02-gap-stay.json`, every case through
`assertValid` (SEG-01):

- main path: one waypoint at a store, a 12 min gap, a pickup 3 min into it: stop from the
  waypoint to the next waypoint less the travel, at the waypoint, no EVT-02 review;
- failure paths: a 4 min gap keeps a zero-length stop; two deliveries in one gap keep two
  zero-length stops with their reviews; an event after the last waypoint is unchanged;
- miles regression: a drive with a trusted Google total split by a stay: the pieces add up to
  the total, the stay carries none (DIST-05).

Golden (prototype in a scratch copy, whole export as golden runs it):

- (b): gates pass on p01 and p02; p01 unchanged; p02 unchanged except report-only rows: trip
  miles 109 → 107 rows, day miles 5 → 6 rows (one day crosses the 2% line because trips left
  review; business miles that week +0.6 mi). Whole export: 914 stops gain a stay; review items
  2,765 → 2,269 (EVT-02 563 → 187, DIST-04 1,197 → 1,085); drive miles +14 of 54,814; business
  miles move between to_pickup and delivery (about 60 mi); commute moves by 5 mi, personal by 0.
- (a) at 3 or 5 min: gates and every count unchanged on p01 and p02 (8 venue stays in p02's
  week, all with an order event, all within the 5 min time tolerance).

## 8. Open questions

Answered 2026-12-17 (D-71): none of (a), (b) or (c) in Q1, so Q2 does not arise; Q3 (a).

**Q1. What localizes a short stay inside a Google drive, beyond homes and labeled places?**

- (a) A registry venue (Kirill's proposal): two builds, about 2x the timeline step. In the real
  build it adds about 55 stops with no order at 3 min (about 20 at 5 min; the dashcam can
  check none), and turns about 260 EVT-02 zero-length stops (about 100 at 5 min) into SEG-07
  stops with times, each with a SEG-07 review. Sub-question: 3 or 5 min (5, as homes).
- (b) The order event: an EVT-02 stop in a gap of 5 min or more gets the stay's times, at the
  last waypoint before the gap. One pass, no registry; works for customers too (about 1,200
  stops). Stays with no order stay inside the trip.
- (c) Both.

Recommendation: (b). The dashcam confirms it (car at that waypoint 208 of 231), it needs no
second build, and the stops (a) would add have no evidence besides a GPS gap.

**Q2 (only with b). The EVT-02 review on such a stop** ("its place is a guess").

- (a) Drop it when the stay is found: about 380 fewer review items.
- (b) Keep it.

Recommendation: (a). The gap that caused it is now explained by the stay.

**Q3. Unlabeled regular places (LOC-02) as known places?** (a) No: a label makes them one.
(b) Yes. Recommendation: (a): 18 of 18 dashcam-checked stays there were drive-pasts.

**Safe now, whatever the answers:** nothing that changes output. RULES.md marks the open
points. With (b) the change is one clause in EVT-02 plus tests, about a day.

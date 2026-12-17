# 0046 — Stays at home inside and at the edge of a drive

Issue #228 (bug, P1). Kirill's answer of 2026-12-17 sets the direction (recorded as D-68).
Builds on designs 0007 (dashcam first), 0011 (builder), 0014 (distances) and 0017 (GPS
acquiring at silence edges). Rules changed: SEG-07, SEG-08, SEG-13, SEG-15. Three questions
for Kirill (section 8); everything else holds whichever way he answers.

## 1. Context

The issue lists three cases where time the car stood at home ends up inside a drive trip.
They were found again in the private raw export with a script outside both repositories
(counts only below; no dates or places). Root causes per case:

**Case 1: a Google drive of about an hour with a stay at home near its end.** Google missed
the home visit. The phone logs one path point at home, then nothing until a point at the
destination a mile on, 15 to 50 min later. SEG-07 cannot see this stay:

- its period is measured between waypoints only (src/core/segment-google.ts:687-712), so a
  stay shown by one point followed by a gap has zero length; SEG-15 got a gap clause for
  this (issue #135, segment-google.ts:640, :653), SEG-07 did not;
- when the gap is long enough, the next point is already near the end stop and fails the
  "more than 200 m from both end stops" test (segment-google.ts:694);
- the per-step 3 mph test (segment-google.ts:605) fails when the next point is a mile on and
  under about 20 min later;
- many of these stays are under 20 min (`DWELL_MIN_MS`, segment-google.ts:40).

Where SEG-07 does fire on such a pattern, its period includes the first point after the gap
(the car already gone), so the mean position lands hundreds of meters from home and the stop
is typed `stop`, not `home`. Golden p02 note K1 lists six rows with home stops missing this
way; Kirill confirmed them (2026-12-09).

**Case 2: a 16-17 min drive through home, flagged as a large detour (CAN-04).** Same pattern,
one point at home and a gap of about 11 min. SEG-07 never looks: the trip is under 20 min
(segment-google.ts:688). With the stay inside, the trip looks like a detour.

**Case 3: a trip that starts at home with about an hour of no dashcam fixes.** The camera saw
the car park at home and went silent (engine off). Google often has no home visit there: its
drive activity starts at the arrival and runs until the car really leaves. Three variants, all
in the dashcam period of the export (33 trips, all at home):

- the car did not move across the silence (SEG-13 a, 15 trips): SEG-13 (b) joins Google's drive
  to the run after it, so the run's trip starts at Google's departure, which is the silence's
  start (src/core/segment.ts:550);
- the car moved more than 150 m (the camera gets its first fix a little way down the street):
  the silence becomes a Google stretch (segment.ts:624) whose Google drive covers all of it,
  or which is empty, and D-43 gives the empty time to the next trip;
- the same with the camera seeing the car standing after the silence (a closed right side):
  the stretch's drive is a Google-only trip of an hour that moved a mile (this is also case 1
  as Kirill saw it in the day view).

SEG-15 cannot help: inside a stretch the dashcam stop is not an item of the Google range, and
its gap clause needs a point at the stop after the trip's start (segment-google.ts:640). The
result is a DIST-07 d review ("dashcam missing for part of this trip") on 29 of the 33 trips,
a DIST-08 review on 13, and a trip start an hour too early. Golden p01 notes K1 and K5 are
two of them.

**What v1 did.** v1 had no dashcam (SEG-13 and SEG-15 have no v1 code, docs/spec/V1_TRACE.md:44,
:46). SEG-07 is v1's Stage 6.4: classifier/final_polish.py:383-740 with the 20 min dwell, 20 min
leg and 200 m from classifier/config.py:226, :237; its tests
`test_dwell_split::test_find_dwell_run_detects_sparse_real_dwell_despite_424m_gap` and
`::test_brief_traffic_light_stop_does_not_split_leg` (V1_TRACE.md:38). These references come
from V1_TRACE.md; v1's source was not reachable from this session. Kirill: the numbers were
carried over and never checked on golden data.

## 2. Goal and non-goals

Goal: time the car stood at home (or at another known place) is part of that stop, and the
trip starts when the car left. Built once in the builder, no repair pass; SEG-01 holds by
construction.

Non-goals:

- dashcam halts (SEG-11 c): a halt of 5 min or more is already a stop everywhere;
- raw positions as evidence of standing (Q2) and unlabeled regular places (Q3);
- the camera's power-on time from video file names (SRC-06 reads them for the clock only);
- any change to SEG-07's 20 min elsewhere, which Kirill keeps until golden data say otherwise.

## 3. Rules

Applied to docs/spec/RULES.md in this change.

**Known place** (one meaning for SEG-07, SEG-13 e and SEG-15): a home (LOC-01, inside its
validity window) or a labeled place (LOC-03, LOC-05), as `places` in the build already holds
(src/core/places.ts:168). SEG-07 already types its stops by them, and SEG-10 reads them.

**Standing minimum**: 5 min at a known place, 20 min elsewhere. 5 min is SEG-11 c's N, already
checked on golden p01: a car stands at a light for a few minutes, not 20 (Kirill). Both are
starting values to check on golden data.

- **SEG-07** (changed). Two kinds of period. (a) At a known place: the consecutive waypoints
  inside the place's radius, one is enough, stretched into the gaps on both sides as SEG-15's
  gap clause does (the neighbouring waypoint's time, less or plus the straight line at 25 mph,
  never past the period's own first or last waypoint), but only into a gap of 5 min or more
  with no waypoint; it counts from 5 min, whatever the trip's length. (b) Elsewhere: unchanged (3 mph steps, 20 min, in a trip of 20 min or more).
  Every waypoint of a period lies more than 200 m from both end stops; a period that reaches
  the trip's start or end is SEG-15's. A (b) period that overlaps an (a) period is dropped.
  The stop sits at the mean of the period's waypoints, so it lands at home. Review as before.
  SEG-07 now runs before SEG-08.
- **SEG-08** (changed order only): runs on a drive SEG-07 left whole. A loop with a stay at
  home gets SEG-07's stop with real times instead of a zero-length one (p02 K1 has one).
- **SEG-15** (changed threshold): 5 min at a known place, both for standing at the end stop
  and for the gap clause; 20 min elsewhere, as before.
- **SEG-13 (e)** (new). At a closed left side the camera last saw the car standing, so it stood
  there until it left. The departure comes from SEG-15's walk: from the last fix before the
  silence, through the Timeline points inside it, to the first fix after it. While each vertex
  is within 200 m of that last fix and each step is at most 3 mph, the car stood. If the walk
  reaches a Timeline point away from the stop, the departure is that point less the straight
  line from the last vertex at the stop at 25 mph. If it reaches the first fix after the
  silence and the car did not move, that fix is the departure. If the car moved and Google has
  no point away, the car started about 1.5 min before the first fix (the camera needs a minute
  or two for GPS; Kirill's answer): the departure is the first fix less the longer of 90 s and
  the straight line at 25 mph. A Google stop within 200 m of the last fix that ends inside the
  silence saw the car leave, so the departure is never later than its end (D-43). Never
  before the last vertex at the stop, never after the first fix. No moving test: the camera
  was off, so the car was parked. If the standing part reaches the standing minimum (5 min at
  a known place, 20 min elsewhere; Q1 answered (a)), it belongs to the stop. The part from the
  departure to the first fix is a DIST-07 d join through Google's points in it, or a straight
  dashed line. The Google stretch then starts at the departure, and edge drives (b), joins (c)
  and D-43's empty stretch never start the trip earlier. Shorter: nothing changes (D-43 reads
  a short gap as driven by the next trip). No review.

## 4. Data

No new types, no vault or working DB change. Core only:

- segment-google.ts: one constant for the 5 min known-place minimum next to `DWELL_MIN_MS`;
  one exported helper for the walk to a departure, used by SEG-15's start side and by SEG-13 (e)
  (two real uses; the end side stays a mirror inside `trimEdges`);
- segment.ts: the departure per silence with a closed left side, read where edge drives join
  (line 550), where moved silences become Google pieces (line 624) and in SEG-13 d's DIST-06
  drive in `stitch`, which must start at its block's start, not at `s.start`.

Evidence: the stop gets `SEG-13` with the last fix, the vertex that placed the departure and
the minutes; its confidence is at most 0.9 (as SEG-13 a). A SEG-07 (a) stop names the known
place and how its ends were placed. Answers are unchanged: SEG-07 items keep "Leave as
computed" (REV-08); SEG-15 and SEG-13 (e) ask nothing.

## 5. Algorithm

SEG-07 (a), per drive piece of a Google range, before SEG-08:

1. Walk the waypoints; collect each run of consecutive waypoints inside one known place
   that are all more than 200 m from both end stops.
2. Arrival: when the gap before the first waypoint is 5 min or more, the previous vertex's
   time plus the straight line to the first waypoint at 25 mph, at most that waypoint's time;
   otherwise the first waypoint's time. Departure: the same on the other side, with the next
   vertex (the end stop when none) less the travel, at least the last waypoint's time.
3. Keep runs of 5 min or more that end before the trip's end and start after its start. Take
   the longest of these and of the (b) periods that overlap none of them; split as today.

SEG-13 (e), per silence with a closed left side: the walk above, then the minimum, then the
departure moves the start of the silence's Google piece, or caps the edge join. One pass over
the points of each silence: linear in points and fixes, as today.

## 6. Edge cases

- **Morning departures.** Google's home visit ends at the departure and the camera gets a fix
  1 to 4 min later. The standing part is under 5 min (largest seen: 3.8 min), so D-43 still
  gives that time to the trip.
- **Driving past home.** Points 1 to 2 min apart are no gap: the period is the one waypoint,
  0 min. Most of the drives through home in the export are like this.
- **Slow traffic with sparse points.** Points 3 to 4 min apart on both sides of one waypoint
  at home, with the car crawling, would leave 5 min or more after a 25 mph allowance on each
  side. Only a gap of 5 min or more is stretched into, so this is no stay. The 25 mph
  straight-line allowance is what separates standing from slow driving: in a shorter gap a
  crawling car leaves no time over. The stop's edges can reach about 1 to 2 min into the
  drive. 5 min and 25 mph are starting values to check on golden data.
- **Short trips that only look like a pass.** A period that reaches the trip's start or end is
  left to SEG-15 (a Google visit pinned 200 m from home is SEG-15's, not SEG-07's).
- **A Google stop on the far side of a moved silence.** One that starts inside the silence, at
  the first fix's place, says the car was already there: the departure is at most its start less
  the straight line at 25 mph, never before the last vertex at the stop. With no standing time
  left, D-43 stands and the trip starts with the silence; no zero-length drive carries the miles.
- **Moved 150 to 200 m.** For a moved silence the first fix after it never counts as a standing
  vertex: the car left at least 90 s before it, so the join is short and never zero-length.
- **Morning departures where Google saw the car leave.** Without the cap in (5), a moved
  silence that Google closes with a visit ending inside it would start the trip later than
  Google's departure. On the export, 71 such trips started 1 s to 5 min later on the first
  implementation; the cap keeps Google's departure (D-43).
- **Away from known places.** Long silences at work places are almost always covered by a
  Google visit already; at home Google often keeps one drive across the whole stay. On the
  export, 5 silences away from known places were swallowed by a trip; 4 of them were real
  drives with the camera off and stay as they are; 1 (the phone was elsewhere) becomes a stop.
- **Camera came up standing at a stop sign** (p01 K5). The departure is that fix less about
  half a minute; the short move stays a trip, the standstill stays SEG-11's halt.
- **The car really drove with the camera off.** Google's points leave the stop early; the
  standing part is short and nothing changes (SEG-13 d as today).
- **Old home** (LOC-01 window, issue #85): an old address is not a known place after the move.
- **Provisional night home** (D-38 (2)): used as a home, as everywhere else.

## 7. Test plan

Synthetic fixtures (tests/fixtures/synthetic), each case also through `assertValid` (SEG-01):

- `SEG-07-dwell.json`, new cases: "one point at home, then a gap: a home stop near the end
  (issue #228, case 1)" (main path); "a 16 min drive with an 11 min stay at home (case 2)";
  "a stay away from known places under 20 min stays in the drive"; "driving past home with
  points 1 min apart: no stop" and "4 min at home stays in the drive" (failure paths);
  "a loop through home with a stay: one SEG-07 stop with times, no SEG-08 stop".
- `SEG-15-edge-dwell.json`: "8 min standing at home at the start of a drive is trimmed";
  existing "standing 15 min at the start stays in the drive" (no known place) unchanged.
- `SEG-13-silence-at-stop.json` (new): not-moved silence at home with an edge drive, the trip
  starts at the first fix (case 3, main path); moved silence at home with a Google drive across
  it; moved silence with both sides closed; a 3 min silence keeps D-43 (failure path); a 30 min
  silence at an unlabeled stop becomes part of the stop, a 15 min one does not (20 min rule);
  moved silence with no Google points: the trip starts 90 s before the first fix, and earlier
  when the straight line needs longer at 25 mph; a Google visit within 200 m that ends inside
  a moved silence keeps its end as the departure.

Regression tests (miles and classification): the parts of a split drive still add up to a
trusted Google total (DIST-05, as issues #124, #126); a case 3 trip whose departure is the first
fix is DIST-07 c covered with no DIST-07 d or DIST-08 item; case 2 loses its CAN-04 item; the
trip out of the new home stop takes CLS-01's commute when an order follows.

Golden (`npm run golden`; detail locally only). Expected, from the simulation:

- p01: two more `time` differences on rows where the trip now starts when the car left: K5's row
  (its `trips` field already explains it; its text should cite issue #228) and one row with the
  same pattern that has no note yet. That row needs a new "agreed change" note citing Kirill's
  answer on issue #228, or the gate fails on "unexplained". K1's rows stay explained.
- p02: two more extra trips and two more time differences on K1's rows (the home stops Kirill
  confirmed), fewer items sent to review (CLS-09, CAN-04 on those rows).
- Miles: within report-only noise; dashcam trips lose a little Timeline jitter at home.
- Whole export: about 33 dashcam trips start later (5 of them need the 5 min minimum), about
  60 Google drives gain a home stop (about 40 of them under 20 min), about 20 Google drives
  get a SEG-15 trim at home between 5 and 20 min.

### Golden check after implementation

The first golden run on the implementation left 7 rows unexplained. None is a false stay;
all follow from rules Kirill already agreed, and the private notes must say so:

- p01, case 3 row (one `time` row): the camera saw the car at home on both sides of a 46 min
  silence; the trip now starts at the first fix. Right; new agreed-change note (#228, D-68).
- p01 K5 row (`category`): golden to_pickup, v2 commute_to_dash by CLS-01, with no offer text
  for that order. v2 gave the same category before; the trip was in review (DIST-07 d), which
  hid it. Same reading as K10 (D-34, D-45); the note gains `category`.
- p01 K1 row (`category`): golden personal, v2 commute_to_dash. The trip now starts when the
  car left home, inside CLS-01's 180 min window before the first pickup, with a long personal
  stop on the way (D-34's home → errand → first pickup chain). Both are non-deductible in
  every setting (D-34 (3)), so no mile changes; the note gains `category` citing D-34.
- p02 K1's four rows (`stop kind`): the end stops of the four golden trips that Kirill said
  hide a home stop. v2 now pairs each golden trip with its first piece, which ends at the
  home stop he confirmed; one of them was found before but typed `stop`. Right; K1 gains the
  four stop rows.

Count of SEG-07 home stops in the whole export: 25 before, 242 after; the 5 min gap minimum
removes 1 of them on real data. The synthetic fixtures that needed extra waypoints to avoid a
split (SEG-08 loop, a CAN-04 case, an EVT-08 case) can drop them once the gap minimum is in.

## 8. Open questions

Q1 (SEG-13 e away from known places) and Q5 (category changes) were answered (a) on
2026-12-17.

**Q2. Raw positions as evidence of standing.** The issue mentions dwell in Timeline raw
positions. D-54 says positions measure and never build a stop. (a) Keep D-54. (b) Let positions
inside a known place count as waypoints of a SEG-07 (a) period or of the SEG-13 (e) walk.
Recommendation: (a); path points and the camera explain every case found. Affects: SEG-07 (a),
SEG-13 (e), D-54.

**Q3. Which places count as known.** Kirill said "home and other learned places". (a) Homes and
labeled places (one label turns a regular place into a known one). (b) Also unlabeled regular
places (LOC-02). (c) Also stores of the venue registry. Recommendation: (a). (b) and (c) are
computed from the stops being built, so they need a second build pass. Affects: SEG-07,
SEG-13 (e), SEG-15.

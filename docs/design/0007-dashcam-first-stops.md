# 0007 — Dashcam-first stops and Google movement in dashcam silences

Issues #47 and #48. Decision D-35. Rules: SEG-13, SEG-14, EVT-07 (new); SEG-01, SEG-02,
SEG-07, SEG-11, SEG-12, EVT-02, EVT-03, DIST-01, DIST-05, DIST-06, DIST-07, DIST-09, VEN-01,
VEN-02, VEN-04, VEH-04 and a "stop position" convention (changed).

## 1. Context

- #47 (Kirill, 2026-12-07): dashcam first. On golden p01, stops built from Google visits lie a
  median of about 65 m from the car (one in three over 100 m, the farthest about 550 m), and
  two stores far apart were merged into one stop. Cause: a visit's `placeLocation` is the place
  Google picked (often a plaza center), not the car. Stops built from dashcam standstills or
  order events lie within 25 m.
- #48 (Kirill, 2026-12-07, option 1 plus refinements in the comment of 06:28): when Google
  shows a drive while the dashcam is silent, the car's own positions before and after the
  silence decide whether it was this car.
- Data from the issues (about 41 days): 284 silences over 1 min; Google drive in 125 of them:
  84 only at the edges (31 mi), 24 where the car moved (48 mi), 17 where it did not (21 mi).
  652 pickups: 535 within 2 min of a car standstill, 112 in a silence, 5 with the car moving
  for the whole 4 min around the event. Google still "driving" after the camera stopped: 13
  cases (median about 1 min); camera starting late: 75 cases (median about 1.5 min).

What v1 did: v1 had no dashcam, so SEG-11 to SEG-14 have no v1 code (docs/spec/V1_TRACE.md).
v1 could not be re-read in this session; references come from V1_TRACE and LEGACY_MAP:

- Stage 5.62 moved a boundary onto an order event just outside a stop, 60 s (EVT-03;
  classifier/graph_repair.py:902-1006; tests `test_post_processing::test_nudge_near_end_extends_to_stop_arrival`,
  `::test_nudge_skips_event_beyond_threshold`). T6.6 was "a stacked pickup logged just after
  leaving was missing from the stop": the late tap after driving away is a known pattern.
- Stage 5.63 created a stop for an order event with no stop, interpolated or at the venue's
  learned center (EVT-02; classifier/splitter.py:139-293; `test_splitter::test_split_gps_gap_flags_review`,
  `test_post_processing::test_orphan_pickup_at_known_store_uses_learned_location`).

## 2. Goal and non-goals

Goal: inside dashcam time the timeline is the car's: runs are trips, the car's standstills are
stops, and every stop with a dashcam fix sits where the car was. Google fills only silences,
and counts there only on the car's own evidence. One construction, no repair pass (SEG-01).

Non-goals: home detection (LOC-01 keeps Google's `HOME` place as the center); stop positions
from Timeline raw points; re-drafting golden p01 (Kirill's answers are bound to its draft);
the drafting tool (`tools/golden.py`, private repository) may adopt SEG-14 for the next
period, in a separate task.

Money impact:

- About 48 mi per 41 days of real drives the camera missed become trips (today SEG-12
  review). Over 2 mi they still go to review.
- Car standing while Google drives: no trip, as D-19 already implies; under 0.5 mi no review
  any more (today every such drive is SEG-12 review).
- Miles of trips with dashcam fixes do not change, except the warm-up join at a trip's start
  now runs through Google's points instead of a straight line (a few meters to tens of
  meters).
- Stop positions move up to hundreds of meters, so venue circles (VEN-01), store matches and
  customer names (LOC-06) change slightly. Vault answers keyed to old positions may stop
  matching (D-15: not a goal before phase 5).

## 3. Rules

The exact statements are in docs/spec/RULES.md.

- SEG-11 (rewritten): within dashcam time, runs are drive trips and the time between two runs
  (a halt) is one stop, whatever Google shows. A Google visit a run crosses becomes two stops
  (#47.2). Timeline rules build only Google stretches (SEG-13). The 200 m position clause goes
  to SEG-14.
- SEG-13 (new): silences. Open and closed sides; the displacement test (150 m); Google stretch;
  reviews at 2 mi and 0.5 mi (#48).
- SEG-14 (new): stop position, first available: the car's arrival fix, the car's first fix in
  the stop, the Google visit, the event fix or interpolation.
- SEG-12: becomes the question asked by SEG-13 where the car's movement cannot be measured,
  or where Google moved and the car did not.
- EVT-07 (new): an order event inside a run trip attaches to the stop after it (2 min before
  arrival) or before it (5 min after departure); otherwise a stop at the car's fix.
- EVT-02, EVT-03: only for trips not built from a run.
- DIST-01, DIST-05, DIST-07: parts without dense fixes are measured over the points (stop or
  fix, Google points, fix or stop); Google's activity distance is used only for a whole Google
  activity between two Google-positioned stops, never as a share.
- VEN-01, VEN-02, VEN-04: observations are real stop positions (SEG-14), not visit places.
- DIST-06: also serves a car that moved in a silence with no Google drive. DIST-09: its
  button and resolution cover the SEG-13 review over 2 mi (a distance doubt, as D-32 lists).
- SEG-01, SEG-02, SEG-07, VEH-04, Conventions: scope sentences.

## 4. Data

- Core: a stop gets `position`, `positionSource` (`dashcam_arrival`, `dashcam_fix`,
  `timeline_visit`, `event_fix`, `interpolated`) and its confidence. A silence: the fixes on
  both sides, each side `open` or `closed`, displacement in meters, verdict (`moved`,
  `not_moved`, `unmeasured`). A trip gets its parts for distance and drawing
  (`dashcam`, `timeline`, `line`), as design 0003's track already has.
- Working DB: those fields plus evidence (rule IDs, the silence, the minutes for EVT-07).
- Vault: SEG-12 answers, keyed to the Google activity's start and end times (source facts),
  as today. No new settings.

## 5. Algorithm

One sweep over fixes and Google segments in time order: O(fixes + segments), events by
binary search. About a million fixes per six weeks is fine in the worker.

1. Runs (SEG-11, unchanged definition). Each run is a drive trip from its first to its last
   moving fix. The time between two runs is a halt.
2. Each halt is one stop, unless one of its silences (no usable fix for more than 60 s, the
   DIST-07 a gap) is handed to Google. For each silence:
   - A side is open when the camera's record on that side ends or starts with the car moving
     (the step next to the silence is a moving step of a run); otherwise closed (the camera saw
     the car standing).
   - Both sides closed: compare the last fix before with the first fix after. Over 150 m: the
     car moved; the silence is a Google stretch. Up to 150 m: the silence stays part of the stop.
   - Any side open: the silence is a Google stretch (a parking garage, the camera late or early).
3. A Google stretch is built by the Timeline rules (SEG-02 to SEG-10) over the silence only.
   At each end it meets the dashcam side: a stop meets a stop as one stop, a trip meets a trip
   as one trip. At a closed side a Google drive reaching at most 3 min into the silence is cut
   off (phone lag); its time stays with the stop. So a Google departure just before the first
   moving fix at an open side starts the run's trip early (Kirill's refinement), and a late
   Google arrival at a closed side does nothing.
4. Reviews: a moved silence with a drive trip over 2 mi; a moved silence with no Google drive
   gets a DIST-06 drive across it (review). A drive in a stretch that does not join a run,
   when a side is open, gets the SEG-12 question. A Google drive of 0.5 mi or more that did not
   become a trip (car did not move, or the camera recorded it standing) gets "moved in another
   vehicle?".
5. Positions by SEG-14. Events by EVT-01, then EVT-07 for run trips, EVT-02/03 for others.
6. Distances by DIST-07; the map draws every part as it is measured: dashcam steps solid,
   everything else dashed through the same points.

Why this keeps SEG-01: runs and halts alternate by definition; a Google stretch is an
alternating sequence over its own range, and the same-kind join at both ends is part of
building it, not a later repair.

Why 5 min after departure (EVT-07): 535 of 652 pickups sit within 2 min of a standstill, so 2
min covers the normal case on either side, including clock correction residue (SRC-06). Only
the late tap after driving away needs more: CLS-02 allows confirmation during the stay, the
app needs the pickup confirmed before it shows the customer, so a forgotten tap comes within
the first minutes; at city speed 5 min is 1 to 3 mi, still the same leg. Later than that is not
a late tap, so it becomes a stop at the car's fix and, if the car was moving, a review. Inside
the window no miles change: the trip is deductible either way inside a session.

## 6. Edge cases

- Google visit with the car driving through it (no 1-min pause, no event): not a stop.
- Two stores far apart under one Google visit: the run between them splits it (#47.2).
- Walk between two neighboring stores, car parked: one stop with both pickups (EVT-01).
- Short hop under 2 min or 500 m (not a run) between a store and a customer: one stop; the hop
  counts as the straight join of the next trip (DIST-07 c).
- Parking garage pickup: GPS lost on entry and exit, both sides open: the Google visit is the
  stop (its position, confidence 0.7), the Google drive edges join the two runs.
- Camera starts 1.5 min after departure (open side): trip starts at Google's departure, still
  covered (DIST-07 a); 20 min late: partly covered, review (DIST-07 d, gaps over 5 min).
- Google still driving 1 min after the camera saw the car stop: cut; the stop starts at the
  car's last moving fix.
- Car parked 8 h, 0.3 mi Google drive inside: no trip, no review. 14 mi in 21 min: no trip,
  review "moved in another vehicle?"; answer "my car" turns the silence into a stretch.
- Car moved 2 km during a silence, Google shows only a walk: DIST-06 drive, review.
- Slow parking (car moving 30 m in the last 30 s, under 2 m/s): closed side; the stop sits at
  the run's last moving fix (SEG-14 a). Checked on golden data (section 7).
- Pickup confirmed 3 min after driving away: attaches to the store's stop (EVT-07).
  Delivery handed at the curb with a 40 s pause, 3 min after the last stop: also attaches to
  that stop (a known limit; no miles change); 8 min after: a stop at the car's fix, no review
  (the car stood).
- Event 3 min after leaving home: not attached to home; split at the car's fix, review if moving.
- Dashcam time edge or an unsettled clock period: a silence with one side; Timeline beyond.

## 7. Test plan

- Main path: `dashcam-first-visit-split`: one Google visit, the car drives 1 km inside it: two
  stops at the car's fixes, one run trip between, invariant holds.
- Critical failure path: `silence-car-not-moved-long-google-drive`: closed-closed silence,
  fixes 40 m apart, Google drive 14 mi: one stop, no trip, review "moved in another vehicle?",
  drive total unchanged.
- #48 thresholds: `silence-moved-150` (151 m: trip; 150 m: stop), `silence-moved-short`
  (1.5 mi trip, no review; miles over the fix, Google points, fix, not `distanceMeters`),
  `silence-moved-long` (2.5 mi: review), `silence-moved-no-google-drive` (DIST-06, review),
  `silence-not-moved-small-drive` (0.4 mi: no review), `silence-walk-only` (no miles).
- Edges: `silence-open-late-start` (Google departure 90 s before the first moving fix: trip
  starts there, covered, distance through Google points), `silence-closed-late-arrival`
  (Google drive 1 min past the camera's stop: cut), `silence-open-unjoined-drive` (SEG-12
  question), `parking-garage-open-open`.
- EVT-07: `event-after-departure-5min` (attached), `-6min` (stop at the fix, review when
  moving), `event-before-arrival-2min`, `event-after-home-departure`.
- Positions: `stop-position-arrival-fix`, `stop-position-first-fix-after-silence`,
  `stop-position-google-only`; VEN-01 learns from car positions.
- DIST-05: split of a run trip measures each part on the track; no rule prorates Google's
  activity distance for a trip with a dashcam stop or fix (assert on every fixture).
- Invariant test (SEG-01) on every fixture.
- Golden (phase 2): p01 stays as is. Expected: stop positions differ from the draft where the
  draft used Google places (median about 65 m), stop counts change where runs split visits;
  differences are tagged D-35, not bugs. Done for #47 when every stop with dashcam fixes lies
  within 25 m of a fix of its own standstill.
- Golden checks before trusting either source at arrival (Kirill's data note): on p01, look at
  the 13 late-arrival overlaps, a sample of the 75 late starts and the 21 slow-parking
  silences; for each, compare the run's last moving fix, the last fix before the silence and
  Google's arrival against the stop Kirill confirmed. Also measure how far after departure the
  5 moving-pickup events were confirmed. Adjust the 3 min cut, the arrival fix and the 5 min
  window if they disagree.

## 8. Open questions

None. #47 and #48 are settled; the thresholds this note adds (60 s silence, 3 min cut, 2 and 5
min for EVT-07) are starting values for the golden checks above.

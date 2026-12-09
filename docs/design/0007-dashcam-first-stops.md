# 0007 — Dashcam-first stops and Google movement in dashcam silences

Issues #47 and #48. Decision D-35. Rules: SEG-13, SEG-14, EVT-07 (new); SEG-01, SEG-02,
SEG-07, SEG-11, SEG-12, EVT-02, EVT-03, DIST-01, DIST-05, DIST-06, DIST-07, DIST-09, VEN-01,
VEN-02, VEN-04, LOC-04, VEH-04, OUT-01 and a "stop position" convention (changed). One open
question (section 8).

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
period, in a separate task. What the user sees of walks does not change: a Google walk
during a car stop stays a walk trip.

Money impact:

- About 48 mi per 41 days of real drives the camera missed become trips (today SEG-12
  review). Over 2 mi they still go to review.
- Car did not move during a silence while Google drove: no trip; under 0.5 mi no review any
  more (today every such drive is SEG-12 review). Camera recorded the car standing: SEG-12 as
  today. A drive waiting for a SEG-12 answer counts in no total.
- Miles of trips with dashcam fixes do not change, except the warm-up join at a trip's start
  now runs through Google's points instead of a straight line (meters to tens of meters).
- Events while moving (EVT-07): a pickup tapped within 5 min after leaving goes to the store's
  stop, so the trips keep `to_pickup` and `delivery`. A delivery tapped after driving away,
  or a pickup tapped before reaching the store, gets a zero-length stop on the road. Miles do
  not change, but categories and reviews can: the real customer or store stop has no event, so
  CAN-01 may ask "possible cancelled order"; the trip into the road stop is `delivery` (order
  in hand) or `to_pickup`; the log names the road stop's area (LOC-06); a moving fix adds the
  review "order event while the car was moving". Golden data shows how often (section 7).
- Traffic halts (section 8, option (b)): until golden data sets N, every halt of 3 min or more with no
  Google visit, event or silence is a stop and a review item. A stop splits a trip, so a
  straight commute becomes a chain with a stop and no longer counts as business with the home
  office setting on (D-34 (3), OUT-12 b); a straight drive between gigs loses `between_gigs`
  and goes to FLX-03 review (D-23); a 3 to 15 min halt near a fuel station gets a "Gas
  station?" suggestion (LOC-04), though it never becomes `refuel` without the user's answer
  (D-33). Inside a session both halves keep the same category; no miles change.
- Stop positions move up to hundreds of meters, so venue circles (VEN-01), store matches and
  customer names (LOC-06) change slightly. Vault answers keyed to old positions may stop
  matching (D-15: not a goal before phase 5).

## 3. Rules

The exact statements are in docs/spec/RULES.md.

- SEG-11 (rewritten): within dashcam time, runs are drive trips and the time between two runs
  (a halt) is one stop, whatever Google visits it overlaps. A Google visit a run crosses
  becomes two stops (#47.2). Google walks inside a halt stay walk trips. A halt with no Google
  visit, event or silence is *open* (section 8). The 200 m position clause goes to SEG-14.
- SEG-13 (new): silences. The 150 m displacement test on every silence with two sides; open
  or closed sides only decide how Google drive edges join a run; the joins of a Google
  stretch; reviews at 2 mi and 0.5 mi (#48).
- SEG-14 (new): stop position, first that applies: the fix where the dashcam trip into the
  stop ends, the first fix in the stop, the stop's Google visit, interpolation. It also defines
  a stop's Google visit (most overlap, within 200 m), read by VEN-01 and LOC-04.
- SEG-12: the questions left: a one-sided silence at the edge of dashcam time, "moved in
  another vehicle?" in a silence where the car did not move, and D-19's question where the
  camera recorded the car standing (unchanged). Unanswered drives count in no total (OUT-01).
- EVT-07 (new): a pickup inside a run trip within 5 min after leaving a stop that is not home
  attaches to that stop; every other event gets a zero-length stop at the car's fix.
- EVT-02, EVT-03: only for trips not built from a run.
- DIST-01, DIST-05, DIST-07: parts without dense fixes are measured over the points (stop or
  fix, Google points inside the trip's time range, fix or stop); inside dashcam time Google's
  activity distance is used only for a whole Google activity between two Google-positioned
  stops, never as a share.
- VEN-01, VEN-02, VEN-04: observations are real stop positions (SEG-14), not visit places.
- DIST-06: also serves a car that moved in a silence with no Google drive. DIST-09: its
  button and resolution cover the SEG-13 review over 2 mi (a distance doubt, as D-32 lists).
- SEG-01, SEG-02, SEG-07, VEH-04, LOC-04, Conventions: scope sentences.

## 4. Data

- Core: a stop gets `position`, `positionSource` (`dashcam_arrival`, `dashcam_fix`,
  `timeline_visit`, `event_fix`, `interpolated`), its confidence and its Google visit (or
  none). A silence: the fixes on both sides, each side `open` or `closed`, displacement in
  meters, verdict (`moved`, `not_moved`, `one_sided`). A trip gets its parts for distance and
  drawing (`dashcam`, `timeline`, `line`), as design 0003's track already has.
- Working DB: those fields plus evidence (rule IDs, the silence, the minutes for EVT-07).
- Vault: SEG-12 answers, keyed to the Google activity's start and end times (source facts),
  as today; answers to "traffic or a real stop?", keyed to the halt's start and end (each
  within 2 min) and position (within 200 m). No new settings.

## 5. Algorithm

One sweep over fixes and Google segments in time order: O(fixes + segments), events by
binary search. About a million fixes per six weeks is fine in the worker.

1. Runs (SEG-11, unchanged definition). Each run is a drive trip from its first to its last
   moving fix. The time between two runs is a halt: one stop, split only around Google walks
   (walk trips, both stops at the halt's position) and around silences handed to Google.
2. For each silence (no usable fix for more than 60 s, the DIST-07 a gap):
   - Sides: open when the camera's record there ends or starts with the car moving (the step
     next to the silence is a moving step of a run), else closed.
   - Edges first: at an open side, a Google drive that continues into the run joins the run's
     trip (Google's departure starts it, Kirill's refinement). At a closed side, a Google drive
     reaching at most 3 min into the silence is cut off (phone lag).
   - Displacement, on every silence with two sides: last fix before vs first fix after. Over
     150 m: the car moved; the silence is a Google stretch. Up to 150 m: it stays in the stop;
     a remaining Google drive of 0.5 mi or more asks "moved in another vehicle?".
   - One side (edge of dashcam time): Timeline beyond; a drive there asks SEG-12 (a).
3. A Google stretch is built by the Timeline rules over the silence only, and joined while it
   is built: stop + stop = one stop; trip + trip = one trip; a run trip meeting a Google stop
   ends at its arrival (or starts at its departure); no Google stop between two open sides =
   both runs and the silence are one trip (DIST-07 d); an empty stretch next to one open side
   extends that run's trip to the stop on the other side.
4. Reviews: a stretch drive over 2 mi; a stretch with no Google drive and no join gets one
   DIST-06 drive (between its first and last stops, or across the silence); SEG-12 (a), (b),
   (c); "traffic or a real stop?" (SEG-11 c).
5. Positions by SEG-14. Events by EVT-01, then EVT-07 for run trips, EVT-02/03 for others.
6. Distances by DIST-07; the map draws every part as it is measured: dashcam steps solid,
   everything else dashed through the same points.

Why this keeps SEG-01: runs and halts alternate by definition; a walk inside a halt is
stop → walk → stop; a Google stretch is an alternating sequence over its own range, and each
join in step 3 pairs two ends so the result still alternates. The joins are part of the build,
not a later repair; each has an invariant fixture (section 7).

Why 5 min after departure (EVT-07): 535 of 652 pickups sit within 2 min of a standstill, so
the window only adds the late tap after driving away, which CLS-02 already treats as part of
the stay (v1 T6.6). The app wants the pickup confirmed before it shows the customer, so a
forgotten tap comes within the first minutes; at city speed 5 min is 1 to 3 mi. Kirill
proposed only this backward case, so deliveries and forward cases are not attached: they get
a stop at the car's fix, where the evidence is.

## 6. Edge cases

- Google visit with the car driving through it (no 1-min pause, no event): not a stop.
- Two stores far apart under one Google visit: the run between them splits it (#47.2).
- Walk between two neighboring stores, car parked: one stop with both pickups (EVT-01) when
  SEG-05 absorbs the walk; a longer walk is a walk trip between two stops at the car.
- Short hop with under 500 m of track (not a run) between a store and a customer: one stop; the
  hop counts as the straight join of the next trip (DIST-07 c). A brief drive with 500 m or
  more of track is a run however short in time (issue #95: the checked golden keeps 1-2 min moves as trips).
- Parking garage pickup, GPS lost on entry and exit (both sides open). Entry and exit fixes
  within 150 m: the silence stays in the stop, positioned at the entry fix (SEG-14 a). More
  than 150 m (different gates): a Google stretch; the runs end and start at the Google
  visit (SEG-13 c), positioned at that visit (SEG-14 c, confidence 0.7).
- Camera starts 1.5 min after departure (open side): trip starts at Google's departure, still
  covered (DIST-07 a); 20 min late: partly covered, review (DIST-07 d, gaps over 5 min).
- Google still driving 1 min after the camera saw the car stop: cut; the stop starts at the
  car's last moving fix.
- Car parked 8 h, 0.3 mi Google drive inside: no trip, no review. 14 mi in 21 min: no trip,
  review "moved in another vehicle?"; answer "my car" turns the silence into a stretch.
- Camera on, car standing, Google shows a drive: D-19's question as today; nothing counts
  until answered.
- Car moved 2 km during a silence, Google shows only a walk: DIST-06 drive, review.
- Tunnel or GPS loss over 3 min while driving, no Google visit: both runs and the gap are one
  trip (DIST-07 d).
- 6 min standstill in a jam, no Google visit: inside the trip when N exceeds 6 min, else a stop;
  until N is set, a stop with "traffic or a real stop?".
- Slow parking (car moving 30 m in the last 30 s, under 2 m/s): closed side; the stop sits at
  the run's last moving fix (SEG-14 a). Checked on golden data (section 7).
- Pickup tapped 3 min after driving away from the store: attaches to the store's stop.
  6 min after: a stop at the car's fix, review if moving; the store stop may get CAN-01.
- Delivery tapped 2 min after driving away: a stop at the car's fix (review if moving); the
  customer stop has no event and may get CAN-01; the trip into the road stop is `delivery`.
- Pickup tapped 1 min before reaching the store: a stop at the car's fix; the trip into it is
  `to_pickup`, the rest to the store `delivery`; the store stop has no event.
- Pickup 3 min after leaving home: not attached to home; a stop at the car's fix.
- Dashcam time edge or an unsettled clock period: a silence with one side; Timeline beyond;
  a drive there asks SEG-12 (a) and counts in no total until answered.

## 7. Test plan

- Main path: `dashcam-first-visit-split`: one Google visit, the car drives 1 km inside it: two
  stops at the car's fixes, one run trip between, invariant holds.
- Critical failure path: `silence-car-not-moved-long-google-drive`: closed-closed silence,
  fixes 40 m apart, Google drive 14 mi: one stop, no trip, review "moved in another vehicle?",
  drive total unchanged.
- #48 thresholds: `silence-moved-150` (151 m: stretch; 150 m: stop), `silence-moved-short`
  (1.5 mi trip, no review; miles over the fix, Google points, fix, not `distanceMeters`),
  `silence-moved-long` (2.5 mi: review), `silence-moved-no-google-drive` (DIST-06, review),
  `silence-not-moved-small-drive` (0.4 mi: no review), `silence-walk-only` (no miles),
  `silence-open-not-moved` (open sides, fixes 80 m apart: stop, edges joined),
  `silence-open-moved-noise-drive` (open end, 300 m apart: stretch, its drive a trip).
- Joins, each with the SEG-01 invariant asserted: `join-stop-stop` (Google visit at a closed
  side), `join-trip-trip` (`silence-open-late-start`: Google departure 90 s before the first
  moving fix, trip starts there, covered, distance through Google points),
  `join-run-google-stop` (open start, Google visit: the run ends at its arrival),
  `join-open-open-no-stop` (tunnel: one trip, DIST-07 d), `join-open-empty` (open start,
  empty stretch, closed end: the run's trip reaches the stop), `silence-closed-late-arrival`
  (Google drive 1 min past the camera's stop: cut), `halt-with-walk` (stop, walk, stop, all
  at the car's position).
- SEG-12: `silence-one-sided-edge-drive` (question; excluded from OUT-01 until answered),
  `standing-google-drive` (camera recorded standing: D-19 question, any length).
- SEG-11 (c): `traffic-halt-6min` (stop plus review "traffic or a real stop?"),
  `halt-with-visit-6min` (stop, no review).
- EVT-07: `pickup-after-departure-5min` (attached), `pickup-after-departure-6min` (stop at
  the fix, review when moving), `delivery-tapped-after-driving-away` (stop at the fix, trip
  into it `delivery`, not attached backward), `pickup-tapped-before-next-stop` (stop at the
  fix, not attached forward), `pickup-after-home-departure`, `event-in-joined-google-part`
  (no fix within 60 s: EVT-02).
- Positions: `stop-position-arrival-fix`, `stop-position-first-fix-after-silence`,
  `stop-position-google-only`, `stop-position-split-no-fix-60s` (falls to SEG-14 d);
  `stop-google-visit-200m` (the stop's Google visit: most overlap within 200 m; a visit 300 m
  away is not it); VEN-01 learns from car positions.
- DIST-05: split of a run trip measures each part on the track; no rule prorates Google's
  activity distance inside dashcam time (assert on every fixture).
- Invariant test (SEG-01) on every fixture.
- Golden (phase 2): p01 stays as is. Expected: stop positions differ from the draft where the
  draft used Google places (median about 65 m), stop counts change where runs split visits
  and at traffic halts; differences are tagged D-35, not bugs. Done for #47 when every stop
  with dashcam fixes lies within 25 m of a fix of its own standstill.
- Golden checks before trusting either source at arrival (Kirill's data note): on p01, look at
  the 13 late-arrival overlaps, a sample of the 75 late starts and the 21 slow-parking
  silences; for each, compare the run's last moving fix, the last fix before the silence and
  Google's arrival against the stop Kirill confirmed. Also measure how late the 5
  moving-pickup events and any moving deliveries were tapped, and the length of halts with no
  Google visit, event or silence against Kirill's stop answers (input for N in question 1).

## 8. Open questions

Q1, traffic halts (SEG-11 c; answered, see below). The car stands still for 3 minutes or
more with the camera recording, but there is no Google visit, no DoorDash event and no camera
gap: a traffic jam, a long light, a drive-through, or a stop Google missed. Is that a stop?

- (a) Always a stop: the literal reading of #47, every standstill is a stop.
- (b) It stays inside the trip when shorter than N minutes, N set from golden data; longer
  ones are stops.
- (c) A stop, and each one goes to review.

Answer (Kirill, 2026-12-08, issue #47): (b). A jam is not a destination; a stop there breaks a straight commute
(D-34 (3)) and a straight drive between gigs (D-23) and adds gas station suggestions, while
golden data can show where real stops Google missed begin. N is measured on golden data
(section 7); until it is set, such a halt is a stop and goes to review as "traffic or a real
stop?" (no guessed number).

Settled: #47 and #48. The other thresholds this note adds (60 s silence, 3 min cut, 5 min for
EVT-07, 60 s fix for a split, 200 m for a stop's Google visit) are starting values for the
golden checks above.

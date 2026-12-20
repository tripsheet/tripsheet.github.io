# 0056. DIST-02 paths anchored at the stops

Issue #269 (bug, P1). Rules: DIST-02, DIST-05, DIST-06 (its mixed walk), DIST-01 and DIST-04
evidence wording, DIST-09 panel wording. Builds on designs 0014 (distances) and 0004 (road check).

**Status: proposed.** Sections 3 to 5 fix the miles and need no decision. Q1 in section 8
(which points DIST-04 counts) waits for Kirill.

## 1. Context

A drive split by a SEG-07 dwell got a 0.0% share of its parent under DIST-05. DIST-03 then
measured that part on its own, while the sibling part kept a share that held the same distance.
The issue guessed at `standing` ranges. They are fine.

The cause, checked on the private full dataset (aggregates only):

- Under Google's round-trip bug (DIST-02) the activity's own start and end points are
  displaced. Over 327 DIST-02 drives, Google's start point lies 560/1528/1625 m (quartiles)
  from the first waypoint; the previous visit lies 54/150/692 m from it. At the end: 1546/1838/
  7171 m for Google's point, 57/147/327 m for the next visit. In 164 of 327 the two points
  coincide.
- DIST-02's path runs from Google's start point through the waypoints to Google's end point
  (`activityMeters`, src/core/track.ts:153). DIST-05's parent path does the same:
  `whole.from`/`to` are the trip's `from`/`to` when it is first split or trimmed
  (src/core/segment-google.ts:193 and :756), and those are the activity's points
  (`tripOf`, :551). For an unsplit trip the fallback at src/core/distance.ts:256 does the same.
- In the reported case Google's start point equals the first waypoint, inside the dwell, about
  1 mi from the real start stop. So the path's first leg is 0 m, and `pathFraction`
  (distance.ts:77) gives the first part 0%. The path ends with a phantom leg of about 1 mi,
  from the last waypoint back to Google's end point, which the second part takes. About 1 mi
  is counted twice.
- 289 of 324 DIST-02 drives have a Google-anchored path more than 300 m longer than the same
  waypoints anchored at the neighbouring visits. 25 parts get a 0.0% share.

v1 met the same problem: LEGACY_MAP rows T6.9 ("round-trip distance check left out the
stop-to-first-point segments") and T6.79 ("round-trip check and trip splitting used different
anchor points") show v1 anchored the round-trip path at the stops, and used one set of anchors
for the check and the split. (v1's repository was not reachable from this session, so the
v1 code is not cited by line.)

## 2. Goal and non-goals

Goal: a DIST-02 total, and every DIST-05 parent path, start and end at the trip's stops. Then
a moving part's share covers the road between its own stops, the shares sum to 1, and no
stretch sits both in a sibling's share and in a DIST-03 substitute.

Also: name a DIST-02 path as a path in the evidence, and make the DIST-04 and DIST-09 texts
say which points they count.

Non-goals:
- DIST-02's detection (`dist02Applies`) does not change (section 5, step 4).
- `googleMeters` keeps its uses (SEG-04/SEG-05 thresholds through `meters`, the SEG-12
  0.5 mi test, DIST-07 and DIST-11 "for reference only" lines). They feed no total.
  A follow-up may anchor them too.
- No change to `standing`, `via`, EVT-08 b's `total`, or the trusted-total test.

## 3. Rules

**DIST-02 (changed).** The test stays: at least 2 waypoints, the path through Google's own start
point, the waypoints and Google's own end point is over 500 m, and `distanceMeters` is under
10% of it. When it applies, the activity's distance is the path through its waypoints, joined
at each end to where the drive is known to be, never to Google's start or end point, which this
bug displaces (issue #269). Before the activity: the trip's start stop when it is the trip's first
activity, else the end of the activity before (Google's end point, or the last waypoint of a
DIST-02 activity). After it: the trip's end stop when it is the last activity, else the next
activity's Google start point (a line to a DIST-02 activity belongs to that one). The trip's
stops are SEG-14 positions; a split or trimmed trip uses its parent's (DIST-05). The test
keeps Google's points: it compares Google's distance with Google's own geometry, and SEG-08
reads it. The path is not floored at Google's distance; DIST-03 floors it at the straight line.

**DIST-05 (changed sentence).** "a part's path fraction is the length along the parent's path
(its start point, the waypoints inside it, its end point, ...)" becomes "(the position of the
stop before its first part, the waypoints inside it, the position of the stop after its last
part, ...)". Those positions are the final SEG-14 positions, read when every split is done
and before any trip is measured (issue #269). EVT-08 b's parent already uses its stops.

**DIST-06 (added reading).** In the piece-by-piece walk, a DIST-02 activity's ends are its
first and last waypoints: stretches join to them, and its share runs along its waypoints only.

**DIST-01 / DIST-02 evidence (wording).** With a DIST-02 activity, the total's line no longer
says "Google's distance X". It names the path, and the DIST-02 line gives Google's own figure.

**DIST-09 (wording).** "N of M points ignored" counts recorded points only: M leaves out the
stops sent as anchors.

**DIST-04:** see Q1.

## 4. Data

No new types. `WTrip.whole.from` / `whole.to` (src/core/segment.ts:224) change meaning: the
outer stops' positions, not the activity's points. They are set once, after all splits
(section 5, step 1). The working DB and the vault are untouched; recomputation fills them.

## 5. Algorithm

1. **Anchors (src/core/segment.ts, just before the measuring loop at :1171).** Walk the items
   once. The first trip met with a given `whole` sets `whole.from` to the stop before it; every
   trip with that `whole` sets `whole.to` to the stop after it, so the last one wins. Stop
   positions are final here (design 0014). This sets a value; it repairs nothing in the
   sequence. `splitTrip` and `trimEdges` keep their current starting values.
2. **Total (src/core/distance.ts, `fromActivities`).** The fallback at :256 uses `A`/`B`
   (the trip's stops) instead of `t.from`/`t.to`. When there is no `w.total`, the total is one
   walk over the legs in time order. `at` starts at `w.from`, and `open` starts false.
   - A DIST-02 leg adds `pathMeters([at, ...its waypoints])`. It sets `at` to its last
     waypoint, and `open` to true.
   - Any other leg adds `line(at, a.from)` if `open`, then its `distanceMeters`. It sets `at`
     to `a.to`, and `open` to false.
   - At the end: if `open`, add `line(at, w.to)`.
   A trip with no DIST-02 leg gets the same total as today. The trusted test and
   `activityMeters` stay as they are (it still flags `dist02`; its meters are not summed).
3. **Mixed walk (`mixed`, distance.ts:333).** For a DIST-02 activity: its start end is its first
   waypoint and its end end is its last waypoint (used at :347, :349, :352 when the activity
   starts or ends inside the trip). Its meters are `pathMeters(its waypoints)`.
4. **Detection stays.** Testing on stop anchors would shorten the path. Some bugged activities
   would then fail the 10% test and fall back to Google's tiny figure (for a round trip the
   straight line is about 0, so DIST-03 would not catch it). That undercounts, and it would also
   change which loops SEG-08 splits. The bug is a fact of Google's record, so it is tested on
   that record.
5. **Evidence text (distance.ts:291-297).**
   - Total line, with a DIST-02 leg: "DIST-01: distance X, the waypoint path between the stops
     (DIST-02)" (with legs of both kinds: "Google's distance and the waypoint path (DIST-02)
     together X"), plus the share.
   - DIST-02 line: "Google's distance Y is far under the path through its recorded points
     (round-trip displacement bug); that path, joined to the stops instead of Google's
     displaced end points, is used".
   - EVT-08 b's line: "this drive's share of its distance before the offer split it".
   - DIST-03's `whose`: "This part's share of the path through the recorded points" for a part.
6. **DIST-09 text (src/app/roadText.ts:14).** M = `plan.coordinates` less the distinct anchor
   indices of `plan.pieces`. With M = 0 the clause becomes "matched on the stops alone".

Cost: one extra pass over the items, and per trip one pass over its waypoints, as today.

**Why shares now behave.** The parent path starts at the start stop, so a part that leaves it
runs along the leg from that stop to the first waypoint: its share is that leg's length, not 0.
The path ends at the end stop, so there is no phantom leg for the last part to absorb. The
shares are lengths along one path, so they sum to 1. A share can still be 0 only if the
waypoints over the part's time do not move. Then DIST-03 measures the part, and the siblings
hold no length for that stretch, so it is not counted twice.

## 6. Edge cases

- **Google's start and end coincide** (164 of 327): handled. They are no longer used.
- **A trip at a seam with no stop yet** (the range meets the dashcam): DIST-07 measures it
  (D-35), so no DIST-02 total is built there.
- **An outer stop moved after the split** (a seam merge, a halt's shared position, SEG-14):
  step 1 reads it after all moves, so DIST-03's padded path and the share agree.
- **A first or last part absorbed by SEG-05:** the merged stop is the anchor. That is the
  same as today's handling of the absorbed time.
- **The stop-anchored path is shorter than Google's figure** (waypoints close to the stops):
  the path is used. Under this bug Google's figure is the gap between its own displaced points,
  not a route.
- **Two DIST-02 activities back to back:** the line between them is counted once, by the
  later one, from the earlier one's last waypoint.
- **An unsplit DIST-02 trip:** total = stop → waypoints → stop. That is the padded path over
  the activity's points, so DIST-03 cannot raise it.
- **DIST-02 fixture loops whose Google points equal the visits** (DIST-02-round-trip-bug.json):
  their values do not change.

## 7. Test plan

New synthetic fixture **tests/fixtures/synthetic/DIST-05-dist02-split.json** (rule DIST-05):
- Start stop A at (0, 0), visit [-10, 0]. One drive [0, 40] with `meters: 50`, and both `from`
  and `to` at (1600, 0): displaced and coinciding, at a known place "depot" (1600, 0).
- Waypoints [4, 1600, 0] and [11, 1600, 0] (a SEG-07 a stay; the gap before is under 5 min,
  so the stay starts at the 4 min point). Then [20, 2500, 0], [28, 1200, 50], [35, 100, 100].
  End stop B at (0, 100), visit [40, 60].
- Expected pattern: S T S T S. Part 1 = [0, 4] has a single waypoint, on its edge.

Assertions (tests/core/distance.test.ts, DIST-05 block):
- Main path: both parts have share > 0. Part 1 ≈ 1600 m with no DIST-03 line. The parts sum to
  `pathMeters([A, ...waypoints, B])` within 1 m, and the sum is the parent total.
- Critical failure path: no part's evidence holds "share 0.0%". Before the fix this fixture
  gives 0.0% and a DIST-03 line.
- Unsplit: a case in DIST-02-round-trip-bug.json. Stops at (0, 0) and (3000, 0), Google's
  `from`/`to` both at (1500, 0), dense waypoints. The value is `pathMeters([A, ...wps, B])`.
  The DIST-02 line names Google's figure, and the DIST-01 line does not say "Google's distance".
- DIST-09 text: one roadText case where M excludes the anchors.

Existing tests:
- Expected to keep their values: DIST-02-round-trip-bug cases (Google points = visits), the
  "standing that partly overlaps a DIST-02 activity" test (whole given by hand; the walk gives
  the same sum), track.test's `googleMeters` test (unchanged function).
- May move: SEG-08-loop "Google's endpoints 450 m apart" (its total now ends at the stop, not
  450 m away; only reviews are asserted today), the DIST-05-split-per-part and SEG-07 / SEG-15
  fixtures if any of their activity points differ from their visits (shares only; totals stay).
- The issue #230 test (DIST-04 wording) keeps passing: its points are not on a trip's edge. It
  needs a look only if Q1 goes (a).

Golden impact (private, D-11): DIST-02 drives get shorter by their phantom legs (289 of 324
by more than 300 m). The 25 zero-share parts get shares, and their DIST-03 and DIST-04 items
mostly go. Non-DIST-02 split trips may shift a little between parts, with the same totals.
Review the golden diff for these three classes only.

## 8. Open questions

**Q1. Which points do DIST-04 and DIST-09 count?** (user-visible: may change which trips go to
review)

*Answered 2026-12-20: (a), D-80. A point at a stop's own time merges with the stop.*

DIST-04 counts the recorded points from the trip's start to its end, both ends included
(distance.ts:136, `inside`). It uses that count both in its text and in its support test
(at least 3 points, 0.5 per minute). DIST-09 sends only points strictly between its anchors,
to the second (src/core/road.ts:129). This is so that an anchor is never moved by a point at
its own time (design 0004). Its "No recorded points in this trip" line counts those points
(roadText.ts:17).

In the reported case the one point most likely sits at the part's end time: the dwell's first
waypoint, where SEG-07 starts the stop. The implementer checks this on the data. The "of 2" in
DIST-09 was the two stops, which step 6 fixes.

- (a) DIST-04 counts only points strictly inside the trip's time, as DIST-09 does, for both
  its text and its support test. A point at a stop's own time shows where the stop is, not the
  route. A few more trips may go to review. Distances do not change.
- (b) Keep DIST-04's count. Make both texts name their set: DIST-04 says "N recorded points,
  including any at the stops' own times", and DIST-09 says "No recorded points between the
  stops' times".

Recommendation: (a). One meaning of "recorded points between the stops" everywhere, and the
support test stops counting a point that says nothing about the route. Sections 3 to 5 do not
depend on the answer. Until Kirill answers, the PR leaves DIST-04 as it is, uses `Refs #269`,
and keeps `needs-decision`.

# 0047 — Drives with distance but no duration

Issue #235 (bug, P2), and its comment from PR #234's review. Builds on designs 0011 (builder),
0017 (GPS acquiring at silence edges) and 0046 (standing before a silence). Rules: SEG-01 and
SEG-03 changed, SEG-13 (d) and (e) amended, SEG-16 added. No question for Kirill (section 8).

## 1. Context

Some drive trips carry miles but start and end at the same instant. Every such drive sits
between two stops that touch: the earlier stop ends exactly when the later one starts, and
the rule that made the drive takes its time from that gap, which is empty.

Three families, by the code path that makes the drive:

**A. Two touching Google visits (SEG-03).** Google sometimes records visit A ending at the
very instant visit B starts, with no activity between. SEG-04 keeps them apart (more than
800 m, or known apart, D-44), and SEG-03 joins them with a gap trip from A's end to B's start
(src/core/segment-google.ts:313). Raw points may show the move, but "a point inside a stay
never shortens it" (:317-319, PR #109), so the trip stays at zero length. RULES.md says so
explicitly ("the gap trip between touching stays has zero length and carries the distance").
Synthetic: SEG-03-gap-no-points "2 km: drive", SEG-04-merges "touching visits 300 m apart...".

**B. A dashcam stop meets a far Google visit (SEG-03).** The camera's record ends with the car
standing; a Google visit more than 150 m away overlaps that stop or starts at its end. It is
not the same stay (SEG-14), so it is cut at the end of the camera's time and SEG-03 joins the
two at that instant (segment.ts:966-968, then the same gap trip). Synthetic: SEG-14-positions
"far visit is not the same stay"; seeds 183 and 196 of the seeded-days test.

**C. A moved silence filled by one Google stop (SEG-13 d).** The car moved more than 150 m
while the camera was silent; the Google stretch has one stop and no drive. SEG-13 (d) puts
the drive between that stop and the farther camera side, from the stretch edge to the
stop's edge (segment.ts:920-925). When the Google stop reaches that edge, nothing is left:

- "stop and stop" (SEG-13-joins): SEG-13 (e) places the departure 90 s before the first fix
  (D-68 (3)); the stretch then holds only those 90 s, and the Google visit fills them;
- "visit over the whole 400 m silence" (SEG-13-moved-single-stop): the visit at the far place
  starts with the silence; SEG-13 (e) (6) drops the departure ("D-43 stands, never a
  zero-length drive"), but (d) still ends the drive at the visit's start;
- the 150 to 200 m case of the issue comment (SEG-13-silence-at-stop): a visit about midway
  fills the silence up to the first fix; the drive starts and ends at that fix.

**What v1 did.** v1's zero-gap repair (`fix_zero_gap_stop_pairs`, classifier/graph_repair.py:2122,
with `refine_transit_window` :95-200) rebuilt the leg from raw points and trimmed both stops
(`test_post_processing::test_zero_gap_breadcrumb_reconstruction_sets_leg_window_and_trims_both_stops`;
docs/spec/V1_TRACE.md:34, design 0011 section 6). So v1 gave the drive time; v2 lost that when
the repair pass was dropped. v1 had no dashcam (families B and C are new). References come from
V1_TRACE.md; v1's source was not reachable from this session.

**Golden data** (the whole Timeline history of each period, counts only):

| | p01 | p02 |
| --- | --- | --- |
| Zero-duration drives / all drives | 27 / 13725 | 29 / 13692 |
| Their distance | 48.6 km | 49.0 km |
| Family A / B / C | 26 / 0 / 1 | 29 / 0 / 0 |
| On a golden day | 0 | 1 (no golden trip within 5 min) |
| Allowance (below) 90 s / up to 10 min / over 10 min | 18 / 7 / 2 | 20 / 7 / 2 |
| An order event on the earlier / later stop within the allowance | 5 / 9 | 6 / 9 |
| Raw points around the seam: car already at B by the seam / still at A at the seam / unclear / none | 7 / 2 / 2 / 16 | 8 / 2 / 2 / 17 |

Almost all are DoorDash venue and customer stops a few hundred meters to a few kilometers
apart. Every one of them is in review today (SEG-03 always reviews; (d) by DIST-06), so none
is in the IRS log (OUT-05) until answered.

## 2. Goal and non-goals

Goal: every drive with distance has a positive duration, placed by one rule from the stops
around it, built once where the drive is made; `checkTimeline` asserts it.

Non-goals:

- zero-length trips with no miles: D-46's `other` gap trip at a seam near home, SEG-03's
  `other` gap trip under 800 m, zero-length stops (SEG-01, SEG-08) all stay as they are;
- distances: the drive's miles come from the same rules as before (DIST-06's line, or
  SEG-03's points path);
- changing when SEG-03 or SEG-13 (d) make a drive at all;
- moving the drive to match raw points that lie far from the seam (PR #109 stands: a point
  inside a stay never shortens it by itself).

## 3. Rules

Applied to docs/spec/RULES.md in this change.

**SEG-16 (new). Time for a drive between touching stops.** When SEG-03's gap trip or SEG-13
(d)'s drive is a drive with distance and its two stops touch (the earlier ends when the later
starts, at the seam), the drive takes the move allowance from the stops: the longer of 90 s
and the straight line between the two stops' positions (SEG-14) at 25 mph, the numbers of
SEG-13 (e) (4) (D-68 (3)). A dashcam stop's edge is fixed, and gives nothing (the stop's position is the camera's, SEG-14 a, b), and so is the
edge SEG-13 (e) placed (the departure). A free edge gives time: the earlier stop first, then the later stop for
the rest. A stop gives no time across one of its order events (an event at the seam instant
is the earlier stop's, EVT-01) and never more than it has; when SEG-03's raw points show the
move, the drive stays between those two points while that leaves it time (a point at a fixed
edge's instant leaves none: the fixed edge wins and the points bound nothing). A Google stop of a
stretch that gives all its time is dropped, and the drive runs to the camera side (SEG-13 d), or
to the dropped stop's end when that stop ended before the stretch's edge. The drive keeps its review
(SEG-03 or DIST-06) and its distance rule; the drive and each stop that gave time get the
evidence line "SEG-16: N s taken from the end of / start of the stop: the straight line X m
at 25 mph, at least 90 s". Why the earlier stop first: Google detects departures late (SEG-13
b), and where raw points show the move on golden data, they mostly put the car at the later
stop by the seam. 90 s and 25 mph are starting values to check on golden data.

What it gives in each family:

- A: the earlier visit ends sooner; the drive ends at the seam (later, when the earlier visit
  ends at an order event or the points require it);
- B: the camera saw the car standing to the seam, so the Google visit starts later;
- C: the Google stop gives at the edge where SEG-13 (d) puts the drive: before the first fix
  (D-43, as D-68 (3) says) or, when it starts with the silence at the far place, right after
  the silence's start (as SEG-13 e (6) says).

**SEG-01 (changed).** Adds: "A drive with distance has a positive duration (SEG-16)." The
checker tests it.

**SEG-03 (changed).** "a point inside a stay never shortens it, so the gap trip between
touching stays has zero length and carries the distance" becomes "a point inside a stay never
shortens it; a gap trip between touching stays gets its time from SEG-16".

**SEG-13 (amended).** (d): "one drive trip runs from the end of the stretch's first stop to the
start of its last stop" gains "its time comes from SEG-16 when the Google stop reaches the
stretch's edge". (e) (6): "never a zero-length drive" points to SEG-16.

## 4. Data

No new types or stored fields. The drive's `start` and `end`, the giving stop's `start` or
`end`, and evidence lines change. No working DB or vault change; answers are keyed to source
facts and matched within 2 min (CLS-13, SEG-12, REV-08), so an answer stored on one of these
drives still matches when the allowance is 90 s; a longer shift goes CLS-13's "no matching
trip" way (the old answer is shown, never lost).

## 5. Algorithm

One pure helper in core, used by the two places that make these drives (two real uses):

1. Input: the earlier stop, the later stop, whether each edge is fixed, the order events
   (`ctx.events`) and, for SEG-03, its two points `p` and `q` when they exist.
2. Allowance = max(90 s, `travelMs` between the two positions). Seam = earlier stop's end.
3. Earliest start = the latest of: seam if the earlier edge is fixed; the earlier stop's start;
   its last order event at or before the seam; `p`. Start = max(earliest start, seam − allowance).
4. Latest end = the earliest of: seam if the later edge is fixed; the later stop's end; its
   first order event after the seam; `q`. End = min(latest end, seam + allowance − (seam − start)).
5. Set the drive to [start, end], the earlier stop's end to start, the later stop's start to end.

Where it is called:

- `gapTrip` (segment-google.ts:308), when start equals end after the points clause. An edge is
  fixed when the stop is the camera's (`src === 'dash'`).
- `stitch`, SEG-13 (d) with one Google stop (segment.ts:920-925) or several (:926-929), when the
  drive would have zero length. The camera side is always fixed (a fix, or SEG-13 e's
  departure); the Google stop gives. If it gives all its time it is left out of `items`.

Constant time per drive. It runs before SEG-07, SEG-15 and the events (EVT-01 to EVT-07), which
never make a positive drive zero again: SEG-15 never cuts a trip whose points do not leave its
stops, and EVT-03 moves a boundary only to an event strictly inside the trip.

Why positive by construction: some edge is always free. Both edges fixed would need the camera
at two places at one instant. A Google stop reaching a camera fix from more than 150 m away is
already cut 3 min before it (SEG-13 b), so the gap is not empty; within 150 m it is the same
stay. Points: `q` is later than `p` (SEG-03's scan), but with one edge fixed `q` can sit at the
seam itself (seeded day 192); the points bound is then dropped and the free edge gives.

## 6. Edge cases

- Order events near the seam (5 to 9 per period): the giving stop keeps them; the rest comes
  from the other stop. On golden data the events alone never cut a drive below its allowance
  (the later stop gives part of it on 5 to 6 drives per period).
- A short earlier visit (one per period) gives what it has after its last event; the later stop
  gives the rest. A stop may be left with zero length only if it holds no event and is shorter
  than the allowance; it keeps its place in the sequence.
- Raw points close to the seam (3 to 4 per period): the drive fits between them and is shorter
  than the allowance, still positive.
- Long jumps (2 per period, over 10 min of allowance at 25 mph): mostly taken from a long
  stop such as home; still reviewed.
- A drive moved earlier across local midnight changes its date (OUT-08). It is in review, so it
  is not in the IRS log until answered.
- D-46: the zero-length `other` gap trip near home has no miles; untouched.
- A Google stop midway between the two fixes (the 150 to 200 m case): SEG-13 (d)'s "farther
  side" decides the edge as today; either way the drive is positive.

## 7. Test plan

Main path (tests/core/segment.test.ts):

- `checkTimeline` gains: a drive trip with a distance over 0 and `end <= start` is a problem
  ("drive N covers M m in no time"). Every fixture case, the 200 seeded days (seeds 183, 196),
  and the worker, history and events tests then check it.
- Remove the `ZERO_TIME` exception list of "SEG-13 e: no drive of the silence cases carries
  miles in zero time" (it then covers every case).
- New expectations: "2 km: drive" runs from 30 min less 179 s to 30 min; "touching visits 300 m
  apart" runs from the point at minute 5 to 6.5 min (points bound, then the later visit gives
  30 s), the second stop keeps its pickup; "far visit is not the same stay" runs from 10 min to
  10 min plus 447 s; "stop and stop" from 38.5 min to 40 min (the Google stop is gone);
  "visit over the whole 400 m silence" from 10 to 11.5 min; the 150 to 200 m case from 63.5 to
  65 min. Each trip and giving stop names SEG-16 in its evidence.

Critical failure path:

- A new case in SEG-03-gap-no-points.json, "touching visits 2 km apart, a pickup 30 s before
  the seam and a delivery 60 s after": the delivery bounds the later stop, so the
  drive gets only the 90 s its stops can give, short of the 179 s allowance: 30 s from the earlier stop (to the pickup) and
  60 s from the later (to the delivery), 29.5 to 31 min; both events stay on their stops,
  distance 2000 m.

Synthetic fixtures: the existing ones above, plus that one case. Expected `pattern` strings and
review lists do not change.

Golden: the gate stays green (one drive on a golden day, no golden trip within 5 min of it). A
count over `runPipeline` items gives 0 zero-duration drives with distance in p01 and p02, and
a changed total distance: SEG-03 points drives whose window was zero now take in the points between p and
q (SEG-03: the distance is their path), which measured about 6 drives per period gaining distance, about +1.4 km
in total per period. Other drives keep their distance. Report counts only.

Stitch (d) when a Google stop gives all its time at the stretch edge and the side away from the
drive is open: the stretch is empty next to an open run, so SEG-13 (c) extends the run and no
DIST-06 drive is made. Raw points that leave no room against a camera edge (point near the later stop at the seam
while the camera still saw the car at the earlier one) are ignored; the camera wins.

Acceptance criteria: `checkTimeline` rejects a drive with distance and no duration; `npm run
check` passes with no exceptions in tests; golden gate green and the count above is 0; RULES.md
matches the code (SEG-01, SEG-03, SEG-13, SEG-16 named in comments).

## 8. Open questions

None for Kirill. The change contradicts no decision: it keeps D-43 (the move just before the
camera's first fix), D-44 (the two stops stay apart, with the trip), D-46 (no-miles trip
untouched), D-19 (camera-seen time never gives) and reuses D-68 (3)'s 90 s and 25 mph. Users
see trip and stop times of drives that are all in review shift by 1.5 min in most cases; miles,
categories and totals do not change.

## 9. Two more cases (issues #309, #313)

Both were seen only on invented days; the full real dataset holds no drive with distance and no time.

- **#309, SEG-07 (b).** A stay whose waypoints reach the drive's start or end, far from the stop there, left the way
  between them no time. It does not need a dashcam. The stay now gives that time at the edge it reaches: the straight line
  at 25 mph, as SEG-07 (a) does. No waypoint shows that way, so its route is unknown and DIST-06 asks. Rejected: not counting
  such a stay at all, which on random days often dropped the question about the stop with nothing left to review.
  The stay keeps at least 5 min and its order events, so the question always stays. When Google's drive itself begins or ends
  at the stay, its distance belongs whole to the piece on the other side, not to the way no point shows.
- **#313, SEG-03.** Two touching visits at one spot, known apart by their orders, gave a drive of 0 m, and SEG-16 skipped it.
  When the first visit then joined the camera's stop, the drive got the meters to that place. SEG-16 now gives
  the drive its time whatever the distance is when it is made.

Known limits, not from these cases (37 of 20,000 random days together, none in the real data): a short Google stop between
two gap drives can give all its time to one of them, and the other then has none; and SEG-08 can split a drive at a
waypoint recorded at the drive's own start or end. A stay whose first waypoint comes seconds after the drive starts still
leaves a way of a few seconds: positive, but far too fast; DIST-04 asks about it.

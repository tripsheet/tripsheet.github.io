# 0017 — The camera acquiring GPS at silence edges

Issue #96 (bug, P1), found by the golden comparison (#74, design 0016). Decision D-43 (Kirill,
issue #74 Q3). Builds on designs 0007 (dashcam first), 0011 (builder) and 0014 (distances).
Rules changed: SEG-11, SEG-13, SEG-14, DIST-06, DIST-07. No question for Kirill (section 8).

## 1. Context

The camera's GPS needs 1 to 3.5 min to get a fix after the camera starts. The first fixes
after a silence (SEG-13), or at the start of a dashcam file, are often taken with the car
already moving. Today they go wrong in three ways (p01, 5 count differences):

- **Home arrival.** GPS comes up a few hundred meters from home; the car drives that last bit
  (under 500 m, so not a run, SEG-11) and parks. The bit stays in the halt, and SEG-14 (b)
  puts the stop at the halt's first fix, which is still moving
  (src/core/segment.ts:517, `fixAt = fx[idxAtOrAfter(p.start)]`). The stop lands far from
  home and is typed `stop`.
- **Stop sign.** GPS comes up while the car stands at a stop sign; the run starts seconds
  later. The fix after the silence is then not the run's first fix, so SEG-13 reads the side
  as closed (segment.ts:386, `k + 1 === h.next.first`). The closed side cuts off the Google
  drive that continues into the run (segment-google.ts:350-351), SEG-13 d makes a DIST-06
  trip (segment.ts:627-655), and the few seconds of standstill become a 1-second stop
  (segment.ts:492) before the run.
- **Zero-length trips.** A Google visit that lags through the whole silence leaves SEG-13 d's
  drive no time: `mk(only.end, s.end)` with `only.end === s.end` (segment.ts:650).

The same edges exist where a new dashcam file starts (`dashRanges`, segment.ts:257-287): the
range starts at the first fix, which can be moving; `leftOpen` (segment.ts:334) only sees a
run that starts at that very fix.

Kirill's answer (D-43): trips must still end correctly. A short gap between two trips was most
likely driven as part of the second trip while the camera acquired GPS. Fill it from Google's
points where there are any; otherwise join the end of the previous track and the point where
GPS came up with a dashed straight line, which the user can replace with a road route by a
button (#19, D-22, D-40).

What v1 did: nothing. v1 had no dashcam; SEG-11 to SEG-14 have no v1 code
(docs/spec/V1_TRACE.md:42-45; design 0007, section 1). LEGACY_MAP.md is unchanged.

## 2. Goal and non-goals

Goal: at a silence edge, moving fixes belong to the trip, never to the stop; the stop sits
where the car stood; the silence's movement joins the trip after it, measured through
Google's points or a straight line, with the DIST-09 button. Built once, no repair pass.

Non-goals: reading the camera's start time from no-fix lines (SRC-06 skips them); the moment
the GPS is lost while moving (before a silence the camera saw the car stop, so nothing
changes there); DIST-09 itself (#19); any threshold set from golden data here.

## 3. Rules

Applied to docs/spec/RULES.md in this change.

- **SEG-11** (added): at a silence edge, a run whose first moving step comes less than 60 s
  after the first fix following a silence (or the first fix of a clock period) starts at that
  fix: a standstill under 60 s, the shortest pause that ends a run, is not a stop. A group of
  moving steps under 500 m that starts this way after a silence is still a run (an *edge
  run*) when the two fixes around the silence are more than 150 m apart and the edge run's
  first and last fixes are more than 150 m apart, and the edge run ends more than 150 m from
  the last fix before the silence (a bad first fix and a move back to the parking place is no
  drive). Only after a silence.
- **SEG-13**: a side is open when the fix next to the silence is the last fix of a run before
  it or the first fix of a run after it (edge runs and SEG-11's 60 s start included).
  (b) adds the mirror of the closed-side cut, at the right side only (where the camera
  starts up: the right side of a silence, the start of a dashcam range): a Google stop that
  reaches that side of a silence where the car moved, or the start of dashcam time, while more
  than 150 m from that side's fix, ends 3 min before it; dropped when nothing is left. There
  is no cut at a left side: the car parked there, and a Google stop that continues past the
  parking place is where the car stands (a pickup at the parked car stays in its stop). (c) adds D-43: next to an open side, a stretch with no Google drive gives its time
  after the last Google stop (or all of it) to the run's trip; that part is a DIST-07 d join
  with the DIST-09 button and no DIST-06 item. (d)'s DIST-06 drive is made only between two
  stops.
- **SEG-14**: (a) counts an edge run's last moving fix. (b) is the first *standing* fix: where
  the car comes to rest after the moving steps that start the stop, each less than 60 s after
  the previous; the first fix when the stop starts standing.
- **DIST-06**: SEG-13's use is limited to a drive between two stops.
- **DIST-07**: (a) and (d) use 60 s, not 3 min, at a trip's start and end: the time the camera
  needed to get a fix is a gap like any other. So a D-43 join over 60 s makes the trip partly
  covered (`track_gaps`, 0.9; review only over 5 min), which is what offers DIST-09 (D-22: a
  trip not fully covered by the dashcam offers the button).

New decision D-43 in docs/DECISIONS.md.

## 4. Data

- Core: `Run` gets `edge: boolean`: true when SEG-11's silence-edge clause shaped the run
  (moved its start to the fix after the silence, or kept it under 500 m). Used for evidence.
- `RangeSpec` (segment-google.ts:55) gets `rightFix?: LatLng`: the dashcam
  fix at the right side, where SEG-13 b's Google-stop cut applies.
- No new `TripPart`, `DistanceSource`, review rule or vault field. The joined part is the
  existing `{ source: 'timeline' }` part; the button reads `distance.source !== 'track'`.

## 5. Algorithm

All in the existing build, in this order.

1. **findRuns (SEG-11).** After grouping moving steps as today, for each group find the lead
   fix `j`: walk back from `group.first` while steps are at most 60 s apart and the fix is less than
   60 s before `group.first` (time-bounded only, so the fix rate does not matter). If `j` is the period's first fix or the step `j-1 → j` is over 60 s, and
   `fx[group.first].time - fx[j].time < 60 s`, the group starts at `j`. It is kept when its
   track is at least 500 m, or when `j > 0`, `haversine(fx[j-1], fx[j]) > 150 m` and
   `haversine(fx[j], fx[group.last]) > 150 m` and `haversine(fx[j-1], fx[group.last]) > 150 m`
   (edge run). Set `edge` only when a silence came before (`j > 0`) and either applied.
   O(n) overall.
2. **Open sides.** Nothing changes in code: with the run starting at `j`, `open[1]`
   (segment.ts:386) and `leftOpen` (segment.ts:334) now hold.
3. **pushRun.** Evidence for an edge run: "starts at the first fix after the dashcam silence
   (GPS acquiring)"; under 500 m also "kept though under 500 m: the car moved N m across
   the silence". Confidence stays 0.95.
4. **SEG-14 b (pushHalt).** One helper replaces `fx[idxAtOrAfter(t)]` in `fixAt` and
   `haltPos` (segment.ts:436, 517): from that index, follow moving steps while each starts
   less than 60 s after the last one; return the fix where they end. The walk stops at the
   stop piece's last fix, never inside the run that follows it.
5. **Google-stop cut (buildGoogleRange).** When clipping a visit (segment-google.ts:357),
   if it reaches `re` and `rightFix` is set and the visit is more than 150 m from it, end it
   at `re - 3 min`. Skip it when empty. Callers: pushHalt passes the fix after a moved
   silence; the outside ranges pass the first fix of the dashcam range that follows them
   (store it with `effective`). No left-side cut exists.
6. **stitch (SEG-13 c, d).** In the silence branch (segment.ts:623-656), a side is open when
   its neighbor (`prev` in `out`, or `next`) is a trip. Make `mk` only where the drive would
   meet a stop on both ends. With one open side: no stops means `items = []`; one stop whose
   far side is open keeps `[only]`. Then `append`'s hole rule (segment.ts:674-681) grows the
   run trip back over the hole with a `timeline` part, as it already does for an empty
   stretch.
7. **Distance.** `END_GAP_MS` (distance.ts:14) becomes 60 s. `measureTrip` is unchanged: a
   leading `timeline` part is a join from the start stop through Timeline points to the
   first fix (straight line without points), drawn dashed (DIST-07 h).

Which trip, where the stop ends: the silence's movement joins the run's trip after it. The
stop before ends at Google's departure when a Google drive or stop says so (cut 3 min before
the open side when Google lags past the car), else at the last fix before the silence.

## 6. Edge cases

- Silence where the car did not move, then a short move: not an edge run (150 m test across
  the silence); stays in the stop as any in-halt hop. SEG-14 b puts the stop where it ends.
- GPS jitter right after a silence: under 150 m from first to last fix, so not a run.
- GPS comes up while standing at a light for 60 s or more: the side stays closed; the stop
  takes the first standing fix (the light). Golden data checks the 60 s.
- Long silence with no Google data (GPS out while parked, then driving): the trip takes the
  whole silence; DIST-07 d's 5 min rule reviews it ("dashcam missing for N min").
- First fix of a clock period: no fix before, so only the 60 s start applies, no edge run.
- New dashcam file after a gap (outside dashcam time, D-37): the same rules at the range
  start; the Google drive in the gap joins the run (SEG-13 b), and with no Google stop or
  drive the hole rule gives the gap to the trip (existing behavior).
- Silence under 3 min with a lagging visit: the cut leaves nothing, so the whole silence goes
  to the trip.
- Both sides open: unchanged (SEG-13 c, one trip).
- SRC-07 reads `findRuns` too (pipeline.ts:47): edge runs add a few short runs to its
  scores; accepted.
- DIST-08: trips with a join over 60 s are no longer densely tracked; a slow one now gets a
  DIST-08 item. Rare (a run under 2 mph average).

## 7. Test plan

Synthetic fixtures with tests/helpers/dayScenario.ts (`stand`, `drive`, `off`; one fix a
second). New file tests/fixtures/synthetic/SEG-13-gps-acquiring.json, cases asserted in
tests/core/segment.test.ts; every case also passes the SEG-01 invariant.

- **Home arrival** (bullet 1), `home arrival after a silence`: stand 5 at A; `off` 3 min,
  2 km; `drive` 0.5 min north 300 m; stand 20. Google drive A to home over the silence;
  home place at the end. Expect `S T S`; last stop typed `home`, position `dashcam_arrival`
  at the hop's last fix; trip parts `timeline, dashcam`; reviews `[]`. Variant
  `home arrival in a new file`: the same with `off ... file: true`.
- **Stop sign** (bullet 2), `pulling away from a stop sign`: stand 5 at A; `off` 3 min, 2 km;
  `stand` 0.25; `drive` 5 min, 4 km; stand 5. Google drive from 5.5 into the run. Expect
  `S T S` (one trip, no 1-second stop), trip starts at Google departure, `route` null, no
  DIST-06 item.
- **D-43 straight line**, `no Google drive: straight join`: as above with no Google movement.
  Trip starts at the last fix before the silence; first part `timeline`; distance
  `track_gaps`, 0.9, about straight line + track; no review.
- **D-43 Google points**, `no Google drive: join through points`: as above with two Timeline
  points in the silence off the straight line; the distance follows them.
- **Zero-length** (bullet 3), `visit lags through the silence`: 4 min silence; Google visit at A
  until 15 s after the silence. Expect no trip with `end === start`; trip starts 3 min
  before the silence end; no DIST-06. Variant `closed both sides`: the camera resumes
  standing at B; expect a DIST-06 trip of 3 min, not zero.
- **Critical failure path**, `short move after a quiet silence` and `120 m after a moved
  silence`: no edge run. The first has pattern `S`; the second keeps `S T S` (the car did move
  2 km across the silence, so the DIST-06 drive stays) and its second stop sits at the move's end.
- **findRuns** unit: lead start, edge run kept, period's first fix gives no edge run.
- **DIST-07**: `SEG-13-open-late-start` (90 s join) now measures `track_gaps`, 0.9, no review.

Existing tests to re-check, not loosen: SEG-13 b/c/d cases, SEG-12 edge-run, DIST-07 covered
and partly covered. Expected golden impact (private repo, not available in this session; CI
runs it): the 5 p01 differences of #96 go away; total miles move by the join lengths only;
some trips change from `track` to `track_gaps` (confidence 0.95 to 0.9).

## 8. Open questions

None. D-43 settles the product behavior. The 60 s and 150 m values are starting values for
golden data; 3 min mirrors SEG-13 b's existing closed-side cut.

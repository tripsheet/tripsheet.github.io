# 0014 — Trip distances

Issue #72. Decisions D-19, D-22, D-35. Rules: DIST-01 to DIST-08 and DIST-10's trip evidence
(implemented here); DIST-09 is out of scope (it needs the trip view and the shared client,
#19). Clarifying readings added to DIST-04, DIST-05, DIST-06, DIST-07 and DIST-10. One
question for Kirill (section 8).

## 1. Context

The builder (design 0011) makes stop → trip → stop; events split trips (design 0013). Every
drive trip still has no distance. Design 0011 left this to #72: measure every trip from its
parts, add SEG-05's carried meters, measure trips flagged `route: 'DIST-06'`, and raise the
distance reviews (DIST-07 d, SEG-13 d's "over 2 mi").

What exists. `src/core/track.ts` has `pathMeters`, `pointsIn`, `trackMeters` (DIST-07 b),
`dist02Applies` and `googleMeters` (DIST-01 to DIST-03 for one whole activity). DIST-10 drops
outliers at import; the dropped points are already reachable from the build input:
`facts.droppedPoints` (Timeline, after SRC-07) and `periods[k].droppedFixes` (dashcam, time
order). Nothing new is needed to get them there.

What v1 did. v1 could not be re-read in this session (no GitHub access to
`kshilimanov-design/gtldd-parse`); references come from docs/spec/V1_TRACE.md:109-121 and
LEGACY_MAP.md, as in designs 0011 and 0013.

- Google's distance per activity (classifier/activity.py:149; splitter.py:206).
- Round-trip displacement bug (DIST-02; activity.py:404-460; T6.9, T6.74, T6.79;
  `test_classifier::test_bad_google_distance_corrected_to_haversine`,
  `::test_bad_google_distance_padding_excluded_regression`).
- Straight-line floor (DIST-03; activity.py:729-770; T6.88;
  `test_haversine_confidence::test_direct_distance_sanity`).
- When a substitution needs review (DIST-04; activity.py:79-113, :787-807; T6.23, T6.99;
  `test_haversine_confidence::test_boundary_both_conditions_exactly_at_threshold_are_confident`).
- Split by path fraction (DIST-05; splitter.py:39-118; T3.1, T6.22;
  `test_splitter::test_split_path_fraction_favors_high_speed_portion`).
- Lost movement routed or straight (DIST-06; gps_cleanup.py:160-180).
- Slow average (DIST-08; activity.py:832-877; T6.74;
  `test_min_drive_speed::test_sparse_waypoint_round_trip_flags_low_implied_speed`).

v1 had no dashcam, so DIST-07 is new. v1 stored a distance on each leg and patched it in
later stages. Here one function measures each finished trip once.

## 2. Goal and non-goals

Goal: after `buildTimeline`, every drive trip has `distance`: meters, a confidence, evidence
(the rules that fired, with numbers), and the source that measured it. The distance reviews
are on the trip. Every trip whose time held a dropped outlier names DIST-10 and the count.

Non-goals:
- DIST-09 (road route on request) and any network call. DIST-06's routing service needs the
  shared client (phase 4); until then core uses the straight line and always reviews.
- Drawing (DIST-07 h). The map can rebuild solid and dashed pieces from `parts`; no geometry
  is stored.
- Distances of walk, cycle, other and taxi trips (`distance: null`). CLS-11's taxi reference
  distance can reuse the same function later, without reviews.
- VEH-09 and OUT totals (they read `distance.value` and `distance.source` later).

Money impact: this is where miles appear. Every number below is a starting value, checked on
golden data.

## 3. Rules

Exact statements in docs/spec/RULES.md; readings added there, tagged "design 0014":

- DIST-04: a Google activity with no `distanceMeters` counts as a substitution (its trip takes
  the padded waypoint path), so DIST-04 decides its review.
- DIST-05: the trusted total is the sum of DIST-01/02 over the trip's Google activities. The
  parent is the trip as built before its first split. A piece's path fraction is the length
  along the parent's path between the piece's start and end times, over the whole path.
  "Fewer than 2 waypoints inside the trip" means inside the parent. DIST-03 then checks each
  piece against its own stops.
- DIST-06: in core, the straight line until the shared client exists. A trip with route
  unknown carries one review item, never two: the SEG-03 or SEG-06 item that made it (its question
  already doubts the trip; DIST-06 adds evidence naming the straight line), otherwise a DIST-06
  item (the SEG-13 d drive already has one).
- DIST-07: (c) and (d) are one formula. The trip's dashcam parts give the track (b), each over
  its own time range. Everything else (before the first fix, between parts, after the last
  fix) is a join through the Timeline points inside it. (g) applies to a drive trip with no
  dashcam part that overlaps dashcam time (SEG-12). SEG-13 d's 2 mi review applies to such a
  trip lying in a silence whose two fixes are more than 150 m apart (a stretch from SEG-13 a,
  not one the user opened by answering SEG-12 b).
- DIST-10: the count is the Timeline points plus the fixes of usable clock periods that
  DIST-10 dropped inside the trip's range, ends included.

DIST-01, DIST-02, DIST-03 and DIST-08 are implemented as written.

## 4. Data

All in core, pure. Meters; times epoch ms UTC.

```ts
// src/core/segment.ts (changed)
export type DistanceSource =
  | 'track'       // DIST-07 c: covered by the dashcam
  | 'track_gaps'  // DIST-07 d: dashcam with gaps joined through Timeline points
  | 'activity'    // DIST-01/02: Google's activity distance, or its DIST-05 share
  | 'points'      // a path through Timeline points between the stops: DIST-07 g, SEG-03, DIST-03
  | 'line';       // DIST-06: straight line, route unknown
export type Distance = Inferred<number> & { source: DistanceSource };
interface Trip { ...; distance: Distance | null }   // null for non-drive trips
interface WTrip {
  ...;
  /** DIST-05: the trip as built before its first split; set by splitTrip, shared by its pieces. */
  whole?: { start: number; end: number; from: LatLng; to: LatLng };
}

// src/core/distance.ts (new)
export interface DistCtx {
  facts: TimelineFacts; periods: readonly ClockPeriod[];
  dashcamTime: readonly TimeRange[]; silences: readonly Silence[];
}
/** DIST-01 to DIST-08 for one finished drive trip between its two stops. */
export function measureTrip(t: WTrip, from: Stop, to: Stop, ctx: DistCtx):
  { distance: Distance; reviews: Review[] };
/** DIST-10: outliers dropped inside [start, end]. */
export function droppedIn(ctx: DistCtx, start: number, end: number): number;

// src/core/track.ts (changed): googleMeters is split in two; callers unchanged
export function activityMeters(leg: GoogleLeg, points: readonly TimedPoint[]):
  { meters: number | null; dist02: boolean };          // DIST-01, DIST-02 on the whole activity
export function googleMeters(...)                       // = activityMeters + DIST-03, as today
```

`splitTrip` sets `whole` on both pieces: the trip's own `whole` if it has one, otherwise its
start, end, `from` and `to`. EVT-03's `clipTrip` alone sets nothing, so an edge move keeps
the whole distance (as EVT-03 says).

Mapping to the golden `miles_source`: `track` → `dashcam`, `track_gaps` →
`dashcam+timeline`, the rest → `timeline`.

Numbers (named constants in distance.ts):

| Constant | Value | Rule |
| --- | --- | --- |
| `FIX_GAP_MS` | 60 s | DIST-07 a, d |
| `END_GAP_MS` | 3 min | DIST-07 a, d |
| `GAPS_REVIEW_MS` | 5 min | DIST-07 d |
| `TWO_MILES_M` | 3218.688 | SEG-13 d |
| `SLOW_MPS` | 0.89408 (2 mph) | DIST-08 |
| `SUPPORT_POINTS_PER_MIN`, `SUPPORT_POINTS`, `SUPPORT_RATIO` | 0.5, 3, 1.8 | DIST-04 |
| `DIST03_MIN_LINE_M` | 100 | DIST-03 (shared with track.ts) |
| `EDGE_MS` | 60 s | whole-activity test (EVT-03's edge) |

Confidence of a distance: `track` 0.95; `track_gaps` 0.9, 0.5 when reviewed; `points` 0.8;
`activity` 0.8; a substitution (DIST-02, DIST-03, no Google distance) 0.7 when DIST-04 finds
it well supported, else 0.5; `line` 0.5. DIST-08 caps it at 0.5. Every distance review also
caps the trip's confidence at 0.5, as other reviews do.

Storage: the working DB holds `distance` with the trip. Nothing in the vault.

## 5. Algorithm

### Placement

Inside `finish`, as its last step before the plain output: after SEG-05's carry, SEG-14 halt
positions and VEN-03 (so stop positions are final) and after every split (so DIST-05 holds).
`buildTimeline` passes `{ facts, periods, dashcamTime, silences }`. For each trip `i`, the
stops are `items[i-1]` and `items[i+1]` (SEG-01). No later step changes a trip, so nothing is
measured twice and nothing is repaired.

For every trip: `n = droppedIn(range)`; when `n > 0`, add evidence DIST-10 "n outlier points
dropped". For every drive trip: `measureTrip`, then append its reviews.

### measureTrip

`A`, `B` are the two stops' positions; `line = haversine(A, B)`. The first case that applies:

1. **Has a dashcam part** (DIST-07 c, d). Walk the parts in order with a cursor at `A` and a
   list of pending points.
   - Timeline part: add `pointsIn(facts.points, part)` to the pending list.
   - Dashcam part: its fixes are `pointsIn(period.fixes, part.start, part.end)` (by time,
     never by the stored indices, which a split leaves stale). If there are none, treat the
     part like a Timeline part. Else: `joins += pathMeters([cursor, ...pending, firstFix])`;
     `track += trackMeters(fixes, part.start, part.end)`; cursor = last fix; pending = [].
   - At the end: `joins += pathMeters([cursor, ...pending, B])`.
   - Value: `max(track + joins, line)`.
   - Coverage (a) on all those fixes in order: gaps are each step over 60 s, plus the time
     from the trip's start to the first fix when over 3 min, and from the last fix to the
     end when over 3 min. No gaps: `track`. Otherwise `track_gaps`; when the gaps add up to
     more than 5 min, review DIST-07 d "dashcam missing for N min of this trip".
   - Evidence: DIST-07 with track, joins, gap minutes; the floor when it applied; for
     reference, Google's DIST-01–03 distance of each activity lying whole inside the trip.
2. **Route unknown** (`route === 'DIST-06'`). Value `line`, source `line`. Review DIST-06 only if
   the trip has no SEG-03, SEG-06 or DIST-06 item ("The route of this drive is unknown; its distance is the straight
   line").
3. **Overlaps dashcam time, no dashcam part** (DIST-07 g). If the trip was never split, holds
   exactly one activity lying whole inside it (within 60 s at each end), and both stops have
   source `timeline_visit` (SEG-14 c): step 4 measures it. Otherwise
   `max(pathMeters([A, ...pointsIn(trip), B]), line)`, source `points`, 0.8. Then, when the
   trip overlaps a silence whose `meters > 150` and the value is over 2 mi: review SEG-13
   "dashcam off for this drive".
4. **Has Google activities** (DIST-01 to DIST-05). Let `w = t.whole ?? the trip itself`.
   - Trusted total `T`: the sum of `activityMeters` over the trip's activities. No total when
     any activity has no distance or reaches outside `w` by more than 60 s.
   - No total: `max(pathMeters([A, ...pointsIn(trip), B]), line)`, source `points`,
     substituted.
   - Otherwise the share `f`. Never split: 1. Split: the parent path is `w.from`, the
     Timeline points inside `w`, `w.to`, each vertex at its time (`w.start`, point times,
     `w.end`). `cum(t)` is its length up to time `t`, interpolated by time inside a step.
     `f = (cum(t.end) - cum(t.start)) / cum(w.end)`. With fewer than 2 points inside `w`, or
     a path under 1 m: `f = duration / w's duration`.
   - Value `T × f`, source `activity`; substituted when any activity used DIST-02.
   - DIST-03: when the value is below `line`, `line ≥ 100 m` and the trip has waypoints,
     the value becomes `pathMeters([A, ...pointsIn(trip), B])`, source `points`, substituted.
   - DIST-04 on a substitution: well supported when the trip has at least 3 waypoints, at
     least 0.5 per minute, and value / line ≤ 1.8 (line 0 is not supported). Otherwise
     review DIST-04. The note names this trip's own numbers, never the parent's (T6.22).
5. **Anything else** (a SEG-03 gap drive shown by raw points): `max(pathMeters([A,
   ...pointsIn(trip), B]), line)`, source `points`, 0.8.

Then, for every case:
- SEG-05: add `t.carryInMeters`, evidence SEG-05 with the meters.
- DIST-08: when the duration is over 0 and value / duration < 2 mph: review DIST-08 ("This
  drive averages under 2 mph; its distance is probably understated"), confidence 0.5.

Review keys are the trip's `{ start, end }`.

Mixed trips (found in review): D-37 Q1 can join a Google drive and a SEG-06 lost movement into one
trip, so case 2 splits in two. A route-unknown trip with no activity is the straight line; one that
also holds activities (`route === 'DIST-06'`, or a SEG-06 item, since the merge keeps `route` only when
the lost part comes first) is measured piece by piece: each activity by DIST-01/02 (DIST-05 share when
split), each uncovered stretch through the Timeline points joined to its neighbouring ends or the straight
line, floored at the line between the stops; source `points`, confidence 0.5, one review item. DIST-08
adds no item to a route-unknown trip.

Cost: per trip, binary searches plus the points and fixes inside it; a split parent's points
are walked once per piece. O(items · log n + points + fixes). Fine for a year.

## 6. Edge cases

From v1 tests (V1_TRACE, LEGACY_MAP):
- DIST-02 needs 2 or more waypoints (T6.74): one waypoint keeps Google's tiny distance, and
  DIST-08 then reviews it (`test_sparse_waypoint_round_trip_flags_low_implied_speed`).
- DIST-02's path starts and ends at the activity's own points, not the stops (T6.9, T6.79);
  DIST-03's padded path uses the stops.
- DIST-04 at exactly 3 points, 0.5 per minute and ratio 1.8: supported
  (`test_boundary_both_conditions_exactly_at_threshold_are_confident`).
- Split by path fraction: the faster half of a drive gets the larger share
  (`test_split_path_fraction_favors_high_speed_portion`); the split note quotes the piece
  (T6.22).
- Straight line 90 m: no DIST-03 check. Google 300 m, stops 1 km apart, no waypoints: kept
  (DIST-03 needs waypoints, as written).

New:
- A run trip split by EVT-07: the pieces' tracks add up to the unsplit track within one
  fix step; the joins at the split fix are a few meters.
- A covered trip that Google measured shorter or longer: the track wins, no review (D-19).
- A partly covered trip: a 2 min gap is `track_gaps` without review; a 6 min gap reviews.
- A covered trip that reaches its first fix 4 min after its start (SEG-13 b, Google's
  departure while the camera acquires GPS): `track_gaps`; the 4 min count toward the 5 min.
- A stretch drive split by an event: each piece is measured and tested for 2 mi alone.
- SEG-13 d's route-unknown drive is measured by the straight line even when Timeline points
  lie in the silence (DIST-06 as written; rare, since Google makes drives from such points).
- An EVT-02 piece absorbed by SEG-05 carries its own waypoint path (design 0013); the other
  pieces keep their share of the parent, so the day's sum may differ from Google's total by
  that path's error. A SEG-07 dwell's share of Google's total is dropped (the car stood).
- An awaiting SEG-12 drive is measured by (g) like any stretch drive; OUT-01 leaves it out
  until answered.
- A zero-duration trip: no DIST-08.

## 7. Test plan

New tests/core/distance.test.ts reads fixtures through `dayScenario.ts`, which gains
`dropped?: [minute, x, y][]` (Timeline points the importer dropped). Each case asserts the
item string, each drive trip's `distance` (value within 1 m, source, confidence), its review
rules, and `checkTimeline` empty.

| Fixture | Asserts (Done-when item) |
| --- | --- |
| `DIST-01-google-distance` | a Google drive outside dashcam time: Google's meters, `activity`, 0.8, no review; two drives back to back (D-37 Q1): the sum (Google distance) |
| `DIST-02-round-trip-bug` | `distanceMeters` 50 over a 3 km waypoint path: the path, evidence DIST-02; dense points: no review; 2 points over 10 min: DIST-04 review; 1 waypoint: Google's 50 m kept (the round-trip displacement bug) |
| `DIST-03-straight-line-floor` | Google 300 m, stops 1 km apart, waypoints: padded path, DIST-03 evidence; line 90 m: no check; no waypoints: kept (the straight-line floor) |
| `DIST-05-split-per-part` | a 20 min Google drive split by an EVT-02 delivery: pieces by path fraction, summing to the total; sparse points: time fraction; a run trip split by EVT-07: tracks by time range, summing to the unsplit track within one fix step (a split trip measured per part) |
| `DIST-06-straight-line` | SEG-03 gap 2 km, no points: line, `line`, only SEG-03's item (no second); SEG-06 lost movement: same; SEG-13 d route-unknown drive: one DIST-06 item, not two |
| `DIST-07-covered` | run of 5 km, Google says 4 km: track plus joins, `track`, 0.95, no review, Google's 4 km in evidence (a covered dashcam trip) |
| `DIST-07-partly-covered` | a run with a 2 min camera gap with Timeline points: `track_gaps`, 0.9, no review; 6 min gap: DIST-07 d review, 0.5 (a partly covered trip with its gap review) |
| `DIST-07-google-stretch` | a moved silence with a 4 km Google drive between visits off the stops: `points`, 0.8, SEG-13 review; 2 km: no review; the same drive between two Google visits as the stops: Google's distance (a Google stretch trip) |
| `DIST-08-slow-trip` | a 30 min drive of 600 m: DIST-08 review, 0.5; 2.5 mph: none (a slow trip sent to review) |
| `DIST-10-trip-evidence` | a dropped Timeline point and a dropped fix inside a drive: evidence DIST-10 "2"; confidence unchanged; none outside: no DIST-10 |

Inline: SEG-05 carry adds to the next drive's distance with SEG-05 evidence; `activityMeters`
plus DIST-03 equals today's `googleMeters` on the existing track tests; non-drive trips get
`distance: null`.

Property test: the random-day generator's every drive trip has a finite distance at least
the straight line between its stops when its source is `track`, `track_gaps` or `points`;
pieces of one split Google drive sum to at most its total.

Critical failure path: `DIST-07-partly-covered`'s 6 min gap and `DIST-08-slow-trip` (a
distance that may be understated must reach review).

Golden: no comparison job yet. When it runs, compare miles per trip and per day; expect
dashcam trips within a few percent of the odometer (about 0.97) and Timeline-only days lower
(about 0.85). The private fixtures need no change (`miles_source` maps as in section 4).

## 8. Open questions

Q1. DIST-08 on dashcam-covered trips. DIST-08 reviews every drive averaging under 2 mph as
"distance probably understated". On a trip the dashcam covers (DIST-07 c) the track measured
the distance, so a slow average there means a real traffic jam, not a missing distance, and
DIST-09's routing button, which resolves DIST-08 items, is not offered on such trips (D-19).
Options: (a) keep DIST-08 for every drive trip, as written; (b) skip DIST-08 on DIST-07 c
trips. Recommendation: (b). Rare either way, since a dashcam run moves at over 2 m/s; (a)
adds review items the user can only dismiss. Until answered, core applies DIST-08 as written
and its note names the question; the code is one condition either way. Affects DIST-08,
DIST-09, REV-02.

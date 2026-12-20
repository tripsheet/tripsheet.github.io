# 0057. DIST-04 support thresholds checked against the dashcam

Issue #272 (spec). Rules: DIST-04 (and DIST-02, DIST-03 as the substitutions it checks).
Related: D-40 (issue #72), design 0014 (where the constants come from), design 0056 Q1 (issue #269).

**Status: accepted, option (b)** (Kirill, 2026-12-20, D-79). He asked that the rule count the
route's points including both stops, so option (b) reads "at least 6 route points, counting both
stops": the 2 stops plus at least 4 recorded points. A point at a stop's own time merges with the
stop (D-80, section 4). The tables below count recorded points only, both ends included.

## 1. Question

DIST-04 lets a substituted distance (DIST-02 path, DIST-03 padded path, or a Google activity with
no distance) stand without review when it is "well supported": at least 3 recorded points
(`SUPPORT_POINTS`) and at least 0.5 points per minute (`SUPPORT_POINTS_PER_MIN`), plus a ratio
test for DIST-03 and missing distances. The numbers came from v1 (T6.23, T6.99) and were never
measured. Does the path through Google's points get close enough to the real distance at these
thresholds, and does it matter whether a point at a stop's own time counts?

## 2. Method

All numbers come from the private full dataset (D-11) and are aggregates only.

- The pipeline ran on the whole dataset twice, with no answers: as configured, and again without
  the dashcam files.
- **Truth** is DIST-07 c on a drive the dashcam covers whole (DIST-07 a): the track plus the joins
  to the stops. Recomputed by the script, it equals the pipeline's DIST-07 c value on all 2,400
  covered drives.
- **Sample 1**: 2,398 covered drives from the run with the dashcam (two with SEG-05 carry left
  out). Estimate: the waypoint path padded with the stops, as DIST-03 and a missing distance
  substitute it. This approximates DIST-02 too, which takes the waypoints of each activity's own
  time joined at the stops (0056) and keeps Google's distance for the other activities; sample 2
  gives the app's actual values.
- **Sample 2**: 372 drives that the run without the dashcam actually substituted (88 DIST-02,
  284 DIST-03; no missing-distance case fell in dashcam time) and that the dashcam covers
  whole. Estimate: the distance the app gave them.
- **Baseline**: 1,114 covered drives that the run without the dashcam measured by Google's own
  distance (DIST-01) and accepted without review. This is the accuracy the app already accepts
  silently.
- Error = (estimate − truth) / truth. Reported: median, 10th percentile (the low tail: nearly all
  errors are understatements), share within ±20%, and share over +5%.
- "Points" are counted as DIST-04 counted them at the time of measurement: from the trip's start to its end, both ends
  included. Section 4 compares the strict count.

## 3. Results

### 3.1 Baseline

Google's own distance, accepted without review: median −12.1%, 10th percentile −40.0%, within
±20%: 70%.

### 3.2 Error by number of points (sample 1)

| Points | Drives | Median | 10th pct | Within ±20% |
| --- | ---: | ---: | ---: | ---: |
| 0 | 92 | −28.9% | −73.2% | 26% |
| 1 | 181 | −22.7% | −45.7% | 40% |
| 2 | 288 | −18.4% | −32.7% | 57% |
| 3 | 318 | −12.7% | −24.6% | 80% |
| 4–5 | 551 | −10.3% | −19.1% | 91% |
| 6–9 | 660 | −7.9% | −14.6% | 98% |
| 10+ | 308 | −5.5% | −9.8% | 99% |

The path cuts corners between points, so it understates: 0.5% of drives come out more than 5%
over the truth. The error shrinks steadily with the number of points. The step from 2 to 3
points is the largest gain in the within-±20% share.

### 3.3 Error by points per minute (sample 1)

| Points per minute | Drives | Median | 10th pct | Within ±20% |
| --- | ---: | ---: | ---: | ---: |
| under 0.25 (not 0) | 23 | −19.0% | −38.2% | 57% |
| 0.25–0.5 | 317 | −10.8% | −35.8% | 75% |
| 0.5–0.75 | 917 | −8.8% | −22.6% | 87% |
| 0.75–1 | 720 | −9.9% | −22.2% | 87% |
| 1–1.5 | 310 | −11.4% | −23.6% | 84% |
| 1.5+ | 19 | −9.5% | −22.4% | 68% |

Among drives with at least 3 points, the ones under 0.5 per minute are *more* accurate (150
drives: median −5.6%, 10th percentile −13.2%, 97% within ±20%) than those at or above it (1,687
drives: −9.0%, −18.1%, 93%). A sparse rate with enough points means a long drive, and long
drives come out better. The rate test adds nothing once the count is there.

### 3.4 Sample 2: the substitutions the app really made

| Points | Drives | Median | 10th pct | Within ±20% |
| --- | ---: | ---: | ---: | ---: |
| 0–1 | 58 | −32.7% | −65.6% | 36% |
| 2 | 59 | −21.1% | −44.8% | 44% |
| 3 | 63 | −18.4% | −35.1% | 57% |
| 4–5 | 87 | −13.0% | −28.3% | 77% |
| 6+ | 105 | −10.1% | −17.1% | 95% |

None of the 372 came out more than 5% over the truth. These drives are harder than sample 1:
DIST-03 fires when Google's figure is under the straight line, which happens on short and
messy drives.

How each candidate rule would split sample 2 (silent | review):

| Rule | Silent: drives, median, 10th pct, ±20% | Review: drives, median, 10th pct, ±20% |
| --- | --- | --- |
| now: 3 points and 0.5/min | 212, −11.7%, −25.6%, 83% | 160, −21.0%, −51.8%, 46% |
| 3 points | 249, −11.8%, −27.8%, 80% | 123, −23.4%, −55.8%, 41% |
| 4 points | 187, −10.3%, −24.1%, 87% | 185, −20.6%, −50.6%, 47% |
| 4 points and 0.5/min | 164, −10.4%, −22.9%, 88% | 208, −19.5%, −49.7%, 50% |

The ratio test (DIST-03, missing distance) is kept in every row.

### 3.5 Review load on the full dataset

The run as configured has 2,555 substituted drives (595 DIST-02, 1,960 DIST-03) and 1,184
DIST-04 items. Recomputing the support test from the data reproduces all 1,184.

| Rule | DIST-04 items | Leave review | Join review |
| --- | ---: | ---: | ---: |
| now: 3 points and 0.5/min | 1,184 | — | — |
| 3 points | 792 | 392 | 0 |
| 4 points | 1,159 | 246 | 221 |
| 4 points and 0.5/min | 1,405 | 0 | 221 |

Of the 1,184 items now, 392 fail only the per-minute test and 56 only the ratio test.

## 4. Which points count

Only 44 of the 2,398 drives in sample 1 have a point at a stop's own time, and their error at a
given count is no worse than the rest. Counting only points strictly inside the trip changes no
row of the tables above by more than one point of a percent. In sample 2, 13 drives have 3 points
only when the boundary points count; 12 of them are within ±20% (median −17.6%). On the full
dataset, counting strictly would add 48 items under "3 points" (64 under the current rule) and gain no accuracy.

So for the support test the choice makes no measurable difference. Design 0056 Q1 (issue #269)
can be settled on the wording of the texts alone; the data gives no reason to change the count
the test uses.

## 5. Options for Kirill

- **(a) At least 3 points, no per-minute test.** The silent set is as good as what the app
  already accepts from Google without asking (median −11.8% against −12.1%; within ±20%: 80%
  against 70%; 10th percentile −27.8% against −40.0%). 392 drives leave review, none join it.
- **(b) At least 4 points, no per-minute test.** A stricter silent set (87% within ±20%), about
  the same number of items as now (1,159), but 221 drives that pass today would start asking.
- **(c) Keep 3 points and 0.5 per minute.**

**Recommendation: (a).** The per-minute test sends accurate long drives to review and keeps none
of the bad ones out. With 3 points the substituted distance is no worse than Google's own
distance, which the app accepts silently, and it understates rather than overstates, so a silent
substitution never inflates a deduction. Drives with 0–2 points stay in review: in sample 2 (117 drives) they understate
by 23% at the median, and 27% (2 points) to 50% (0–1 points) of them by a third or more.

The ratio test (1.8 × the straight line) was not the question here. At 3 points or more the 153
drives over 1.8 in sample 1 were still within ±20% in 82% of cases, so it could go too; that would
be a separate question.

## 6. If (a) is accepted

*Not taken: Kirill chose (b) (D-79). The code dropped the per-minute test and counts route points,
and the review text now says "its route has only N points counting both stops (6 route points
needed)". The plan below is kept as written.*

`SUPPORT_POINTS_PER_MIN` and its half of the test go from src/core/distance.ts; DIST-04 and D-40
drop "at least 0.5 points per minute"; the review text keeps "only N recorded points in M min";
one test for a drive with 3 sparse points that is now silent. A separate PR with `Refs #272`
once Kirill answers.

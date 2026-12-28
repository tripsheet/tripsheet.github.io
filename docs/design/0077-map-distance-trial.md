# 0077. Trial: road distances from a downloaded map

Issue #495 (Q1 of #488). Builds on designs 0004, 0057, 0076. Decisions it would touch: D-22, D-32, D-79, D-81, D-107 (7), D-110.

**Status: decided.** On 2026-12-28 Kirill chose option (a) with R = 200 m (D-113). The app changes with #503.

## 1. Context

Drives without full camera coverage keep Google's distance or a path through a few Timeline points. Both run short. The routing service cannot be asked in bulk (D-22, D-81). A road map in the browser needs no request per drive. v1 routed only lost movement through OSRM, never whole drives (design 0004).

## 2. Goal and non-goals

- Goal: are map distances good enough to replace the per-drive road check, and what would change?
- Not here: code in src, rule changes, the order of the Review page, a request queue.

## 3. Answer in short

- **In total, yes.** Against the odometer, drives without the camera are about 10% short today and about 3% short with the map.
- **For a single drive, better but not exact.** The typical error falls from about 7% short to 0 to 2% short, but more drives come out too long: 14 to 16% of them by over 5%, against 3 to 10% today. With no recorded point between the stops the map is no better.
- **No test found picks out the trustworthy drives among those that ask.** Drives with many points can be trusted, but drives ask because they have few.
- The map is small: 4.4 MB compressed.
- After Kirill's comments a second method was measured: the fastest route, within 200 m of the points. It is about 2% under the odometer and is the one recommended (end of section 7). The points above are from the first method.

## 4. Method

**Map.** overpass-api.de closed every connection from the session, so the roads came from Overture Maps (release 2026-12-16), whose road layer is built from OpenStreetMap. The requests asked only for the parts of the public files that touch the rounded area. No point of a drive left the session. **The Overpass download itself, its size and its time are not measured.**

The graph has about half a million road pieces, service roads and driveways included. One-way roads are respected. Turn restrictions are not.

**Matching.** A hidden Markov model, the usual method, as in OSRM. For each point, the nearest 6 roads; between points, the fastest way by road class or speed limit. It picks the chain with the smallest sum of:

- (distance from the road)² / (2 × 40²), in meters,
- route length / 200 m,
- 3 for each skipped point, at most 2 in a row.

A camera fix at the end of a gap counts as exact to 8 m, not 40. Points with no road within reach are dropped at no price. Points closer than 200 m to the one before are left out. Stops are never skipped. Roads are sought within 200 m of a stop and 120 m of a point. As in DIST-09, the result is at least the straight line between the stops, and a partly covered drive (DIST-07 d) routes only its gaps.

**Check.** The pipeline ran on the full private dataset with and without the dashcam. Each 2026 drive the camera covers whole was paired with the same drive built without it. Error = (distance - camera) / camera. The settings were chosen on half of the strict pairs (271 drives); "not used for tuning" leaves those out.

**Control.** The camera's own track, matched to the map with settings for dense, exact points, gives a median error of +0.3% (393 drives; 10th to 90th percentile -3.1 to +1.7%). So the map is right, and the errors below come from sparse points and uncertain stops.

## 5. Accuracy

Drives not used for tuning:

| Pairs | Distance | Drives | 10th | Median | 90th | Over +5% | Over +20% | All miles together |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Within 30 s | app now | 270 | -18.4% | -7.2% | -1.8% | 2.6% | 1.1% | -6.4% |
| | map | 270 | -8.9% | +0.1% | +7.4% | 14.1% | 3.3% | -0.8% |
| Within 3 min | app now | 2,015 | -26.4% | -7.1% | +4.7% | 9.8% | 3.6% | -6.9% |
| | map | 2,005 | -23.2% | -1.8% | +8.1% | 14.6% | 3.9% | -2.2% |

The 3 min pairs include drives whose ends really differ, which widens both rows. No route was found for 10 of 2,015.

By route points, counting both stops (3 min pairs not used for tuning; the 30 s pairs are too few in the small groups):

| Points | Drives | Median, app | Median, map | Over +5%, app | Over +5%, map | Over +20%, app | Over +20%, map |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 49 | -10.3% | -22.1% | 32.7% | 28.6% | 30.6% | 16.3% |
| 3 | 139 | -20.9% | -19.2% | 24.5% | 17.3% | 12.2% | 5.8% |
| 4 to 5 | 555 | -9.6% | -4.2% | 18.2% | 18.1% | 6.3% | 7.9% |
| 6 to 9 | 846 | -7.2% | -1.7% | 5.3% | 15.8% | 0.7% | 2.2% |
| 10 or more | 426 | -5.3% | -0.5% | 0.2% | 5.0% | 0.0% | 0.0% |

Drives that would ask about their distance without the camera (168, within 3 min): median -17.5% now, -2.4% with the map; over +5%: 5.4% now, 22.6% with the map; over +20%: 3.0% now, 6.5% with the map.

**Odometer.** A second check that does not use the camera. In the 34 intervals between odometer readings where the camera has under 10% of the miles, the median of measured over odometer miles is 0.90 now and 0.97 with the map. Of all 45 intervals over 50 miles, 12 are within 5% of the odometer now and 36 with the map. Intervals more than 2% over the odometer: 1 now, 2 with the map. The settings were not tuned on this.

**Why a drive comes out too long.** A Timeline point is usually 20 to 40 m off the road, sometimes hundreds. One bad point adds a loop. Skipping points removes most loops; skipping more makes real detours too short.

## 6. When can a map distance be trusted?

On the 3 min pairs not used for tuning:

| Test | Drives that pass | Over +5% | Over +20% |
| --- | ---: | ---: | ---: |
| none | 100% | 14.6% | 3.9% |
| 6 or more points | 63% | 12.3% | 1.5% |
| 10 or more points | 21% | 5.0% | 0.0% |
| 6 or more points, and at most 15% longer than the app's distance | 51% | 7.4% | 0.3% |

The last one is the best that still keeps half of the drives. It was picked by looking at these same drives, so expect it to do slightly worse on new ones. It hardly helps the questions: of the 945 drives that ask about their distance, 81 have 6 or more points and 55 pass the whole test. The gap between the best route and the next best, the largest detour and the number of skipped points separate good from bad worse than this.

## 7. Effect on 2026

7,514 drives without full camera coverage; 19 get no route, 17 of them because they leave the area of the map.

- Distance questions: 961 on 945 drives. If every map distance stood without a question, 959 would close, and 934 drives would have no question left. But the "Keep the app's distance" button (D-110) already closes 808 of the 961 at once, so the gain over today is about 150 questions. The case for the map is accuracy, not the number of questions.
- With the trust test, 55 drives would be settled.
- 1,017 drives become shorter, the rest longer or the same. All together the miles of these drives rise by about 7%, business drives alike.
- The total depends on the settings: on every tenth drive the rise was 6.4% with the chosen ones and 4.5 to 8.9% with three other reasonable choices of the weights.
- Size: 6.1 MB as compact binary, 4.4 MB with gzip.
- Time: 0.3 s to load, about 60 ms a drive, so about 8 minutes for the year on one server core. Memory about 350 MB, the drives included. **Not measured on a phone**, which will be slower. Each drive is computed once, as long as its points and the map stay the same.

### Second method: the fastest route, within a radius of the points

After the first results Kirill asked to judge by the odometer over whole periods, to ignore detours caused by inexact Google points, and to prefer the fastest route over the shortest, because that is how he drives. So:

1. Take the fastest route between the two stops.
2. If a Timeline point lies farther than R from it, the route must pass near the farthest such point. Repeat until every point is within R. R decides which points count; a point that counts is followed closely, on the nearest suitable road.

One interval between readings is left out: two cars were in use on its first days, so drives of one car were counted for both. Without the shared days it is about 3% over with R = 200 m. With it kept, the total for R = 200 m would read -0.9%. It also stood in the odometer figures of section 5, as one of the intervals over the odometer both now and with the map.

33 intervals over 50 miles where the camera has under 10% of the miles (all miles together: 34 intervals); single drives against the camera, 540 pairs within 30 s:

| Distance | All miles against the odometer | Intervals within 3% | Within 5% | Drives over +5% | Drives over +20% | Fastest route needs no change (2026) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| app now | -9.7% | 1 | 2 | 2.8% | 0.9% | - |
| first method (section 4) | -3.2% | 11 | 25 | 15.7% | 3.7% | - |
| R = 100 m | -0.5% | 30 | 31 | 24.1% | 6.3% | 39% |
| **R = 200 m** | -1.9% | 22 | 31 | 19.6% | 4.3% | 54% |
| R = 300 m | -2.5% | 17 | 30 | 17.2% | 3.3% | 62% |
| R = 500 m | -3.2% | 10 | 27 | 16.1% | 3.1% | 70% |
| points ignored | -2.2% | 18 | 23 | 27.6% | 9.8% | 100% |

- Kirill hoped for a radius where at least 90% of drives keep the plain fastest route. None up to 500 m does. Real detours and stops the app did not see are among the rest; how many is not measured.
- 100 m is closest to the odometer; 200 m stays about 2% under it and makes fewer single drives too long. **Recommended: 200 m**, because a tax figure should err low.
- That holds against the odometer. Against the camera, which itself reads 1 to 3% under the odometer, the summed miles of the 540 pairs are over at every radius: +2.0% at 100 m, +0.9% at 200 m, +0.4% at 300 m, +0.2% at 500 m; the first method gives -0.3%.
- The radius was compared on the same odometer readings it is judged by. Only five values were tried, and all of them beat today's distances on the odometer total. For single drives every radius puts more of them over +5% and +20% than today.
- Time: about 75 ms a drive on one server core with four runs at once.

Settings, for whoever builds it: the nearest 6 roads, within 200 m of a stop and 120 m (or R, if larger) of a point; a road d meters away costs 17 s × d² / 3200; 3 s for each junction, 30 s for turning back at once. Speed is 90% of the speed limit where known, otherwise in km/h: motorway 105, trunk 80, primary 62, secondary 55, tertiary 48, unclassified 42, residential 36, unknown 30, service 20 (driveways and parking aisles 12), living street 15; links always 70% of their class, even where a limit is known. Roads closed to cars are left out. A point with no road in reach is ignored; a stop with none means no route.

### Partly covered drives

Tested after Kirill's answer: 12 of every 47 minutes were cut out of the camera's record, and the drives compared with the full record (start and end within 30 s, 254 drives with a route). Only the gaps are routed, with R = 200 m.

| Distance | 10th | Median | 90th | Over +5% | Over +20% | All miles together |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| app now | -6.0% | -1.9% | +2.5% | 5.9% | 2.0% | -1.3% |
| map in the gaps | -2.2% | +0.2% | +7.5% | 15.4% | 4.7% | +1.8% |

The 498 drives within 3 min say the same. Gaps much longer than 12 minutes were not tested; most real ones are shorter. Today's distances are already good here, and the map makes more drives too long. **Recommended: partly covered drives stay as now.** This narrows what Kirill approved, so he is asked (#503); it is still one rule, by what the camera recorded and not by miles.

## 8. Options for Kirill

"Map distance" in (a) and (b) is the fastest route with R = 200 m. Option (c), its test and the figures for drives that ask come from the first method and were not measured again.

One rule must cover every drive without full camera coverage; using the map only where a drive asks, or only where it adds miles, would tilt the total (D-32).

- **(a) Map distance on all of them; the questions stay, and one answer closes them. Recommended.** The same accuracy as (b), and the drives that ask keep their question (hard rule 5). The one answer is D-110's button, now about the map distance.
- (b) Map distance on all of them, with no question. Closes 959 questions without a tap. It reverses D-110, where accepting such distances with no question was not chosen, although section 6 finds no test that says which of them are good.
- (c) Map distance only where the test of section 6 passes. Safer for each drive, but it settles only 55 of the 945 drives that ask.
- (d) Nothing changes. The miles of these drives stay about 10% short in the primary figure; the odometer-adjusted figure (D-22) already shows the difference. Q1 of design 0076, still open, would then close 106 of the 153 distance questions D-110's button leaves.

What (a) and (b) cost: the primary miles, and with them the deduction, rise by about 9% on these drives. In total they stay under the odometer, but a single drive can be too long: by over 20% in about 1 drive in 20 to 25, and in about 1 in 15 of those that ask (first method). D-110's argument, that a kept distance is very unlikely to raise the deduction, no longer holds. The user's own road check still wins, and drives with no route stay as now.

If (a), (b) or (c): partly covered drives (DIST-07 d) are tested first (done, end of section 7). Then a design note comes first, for the rule, the download and the decisions that change. It has to settle where the browser gets the map (Overpass has to be tried from a browser), that the map's version is kept with the log so that a distance can be explained later, and the time on Kirill's phone. If the phone is too slow or the download does not work, the answer goes back to Kirill.

## 9. Limits

- The camera drives are from the last months of the dataset only, one car, mostly one area.
- 166 of the 168 tested drives that ask do so under DIST-04. Partly covered drives (161 in 2026; tested later, end of section 7), DIST-06, DIST-07 and SEG-13 questions were not tested, and a doubtful DIST-04 ratio was not looked at separately.
- The camera track itself reads 1% (this trial) to 3% (DIST-07) under the odometer, so against real miles both distances are a little shorter than the table says.
- The dataset has no saved answers, so Kirill's real list of questions is shorter.

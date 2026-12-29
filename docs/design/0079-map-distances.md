# 0079. Map distances for drives without the camera

Issue #503, step 3. Decisions: D-114, D-115, D-116. Builds on designs 0004, 0057, 0072, 0073, 0077, 0078.

**Status: decided.** On 2026-12-29 Kirill chose one map for everything (D-116): it measures drives of all years, and a newer map measures them all again.
Nothing is open (section 8).

## 1. Context

Drives the camera did not record at all take the fastest way on the Overture map, within 200 m of the Timeline points (D-114). The test on Kirill's phone
passed: about 15 s to download, about 80 s to route some 11,000 drives. v1 has nothing to port: it routed only lost movement, through a routing service (design 0004).

**Measured** with a prototype of these rules on the full private dataset (no saved answers, the full area of design 0077, so slightly larger than the
real one):

| | Drives with a map distance | Stay as now | Their miles | Miles of all drives | Business miles |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2025 | 3,866 | 20 | +9.5% | +9.2% | +9.3% |
| 2026 | 7,350 | 3 | +8.8% | +6.5% | +6.8% |

- Categories and offer points do not change. DIST-08 asks 69 times instead of 45; no other rule asks more or less often.
- No distance measured by the camera changes.
- A run on a server takes 13 s without the map, about 80 s the first time with it, 17 s when the routes are kept.

## 2. Goal and non-goals

- Goal: the rule, where the map lives, how a distance can be explained years later, and a way back.
- Not here: partly covered drives (they stay as now), a new trust test, a start date for the map, several maps, a frozen log for filed years.

## 3. Rules

### DIST-12 (new): distance from the road map

> A drive with no dashcam part takes the length of the fastest way on the stored road map from its start to its end, the same two places DIST-03 uses.
> The way must pass within 200 m of every `timelinePath` point inside the drive's time; a point no road can reach is ignored. It is at least the
> straight line between the two places. It replaces the distance of DIST-01 to DIST-06, DIST-07 (g), DIST-11 or SEG-03, longer or shorter. With no
> map, a stop or point outside the map's area, or no way, the drive keeps that distance.

"Without the map" below means the distance those rules give, exactly as today. It is always computed too, and kept with the drive.

| Rule | Effect |
| --- | --- |
| DIST-01 to 05, DIST-11, SEG-03 | Decide the questions and the confidence, give the fallback, stay in the evidence. |
| DIST-05 | Each part of a split drive is routed between its own stops (not EVT-08's, below). |
| DIST-06 | An unknown route is routed too; its question stays. No request is sent, so this is not D-81's bulk routing. |
| DIST-07 | (c), (d) unchanged; (g) replaced. |
| SEG-13 (d) | Its 2 mile test reads the distance without the map, so it asks as today. |
| DIST-08 | Asks when the drive is under 2 mph by the map **or** without it. A question of today never goes away. The exemption for a dense track holds only for the distance without the map: that track did not measure the way. |
| DIST-09 | A road check still wins (section 5). |
| SEG-05 | See below. |
| SEG-18 | Routed between the missing way's own places, without points. Its question asks the same function, so "Yes" adds what it says: "2.4 mi by road". The rule's limit becomes "never more than the way by road between the places". |
| EVT-08 | Decided without the map: the parts' sum, and the questions that stop a split. A DIST-08 question the map alone raises does not stop it and goes to both parts, shown once. The parts share the map distance in proportion to their distances without it. |
| CAN-04, CAN-07 (b), CLS-03 | Test the distance without the map. Otherwise 15 more stops would ask, and an old "Personal stop" could start to change miles. |
| VEH-07, VEH-09, LOC-08 | Read the distance the drive has, like the totals. On the dataset VEH-09 asks about 2 of 46 intervals instead of 1 (both over 1.03). LOC-08 finds 9 long stretches instead of 11, and 6 short ones as before, with a learned limit; a limit typed by hand would be passed more often. |

**CAN-04's words.** Its question for a large detour names miles. With a map distance: "is 5.3 mi by the road map and 4.8 mi without it, and the straight line
is 1.9 mi". CAN-07's evidence says "without the road map" next to its path.

Also changed: DIST-04, REV-05, REV-06, REV-08 (one answer), STO-01, 02, 03, 07, 11, 16, NET-06, DIST-07 (h) (the drawn way), the report and log (the credit),
AI-01 (goes on hiding the miles of a drive that is a straight line without the map).

### SEG-05: absorbed meters count once

Every drive into a stop is measured to the stop's **position**, as today, also by the map and by a road check. What is carried on is the
absorbed drive less what the drive in already holds past the place where the absorbed drive began.

| Drive into the stop | What it already holds |
| --- | --- |
| map | the way to the position less the way to that place (negative when the position lies back along the way) |
| map, but no way to that place | both distances taken without the map |
| camera, or stays as now | as today |
| road distance accepted, before or after the map | as the map; the road check runs to the same position, so nothing counts twice |
| "Keep D" (section 5) | as the map. Known limit: D may hold a little more or less of that short way than the map does |

The next drive, **also one the camera measured**, gets that carry. The stop hands on a second carry, computed without the map, for the next drive's distance without
the map; one number would be wrong for 9 drives. On the dataset 24 stops are affected and no camera-measured drive changes. A road distance already accepted on the
next drive keeps the carry it was accepted with, less what a road distance accepted on the drive in holds (issue #507).

One flaw existed before the map: after a drive in by Google's distance the whole absorbed drive was carried, and a road check accepted on that
drive counted part of it again. Fixed in issue #507: the next drive's carry is less what the accepted road distance holds.

### Evidence and confidence

- First evidence line: "DIST-12: fastest way on the road map (Overture Maps 2026-12-16.0), 5.3 mi; 7 recorded points, led past 2, 0 ignored; without the map 4.8 mi
  (DIST-01)". The older rule's lines follow. A drive that stays as now says why.
- **Confidence does not rise:** 0.8, 0.7, or 0.5 with a question, as the older rule gave. Design 0077 found no test that picks out good routes.
- 45 drives over a mile get more than twice their distance and ask nothing. D-114 accepted that. Of 10 such drives the camera also saw, the map was closer on 6.

## 4. Data

**Core.** `Distance` gets the source `map` and `map: { release, meters, source }`, the distance without the map. `PipelineInput` gets an optional
`map: { release, route }`. `route` is a function handed in, so src/core stays pure and golden runs have none.

**Vault: table `road_map`** (migration 8), one row: `sha256` of `bytes`; `release`; `made_at`; `area` (its 0.1 degree tiles); `bytes` (the built map, packed,
8.3 MB measured, not the 6 MB of design 0077); `routes` (kept routes, or null).
It is in the vault so that a restore replaces files, answers and map in one step. The vault export does not
hold it.

**Kept routes.** Key: SHA-256 of start, end and points. Value: meters, points led past and ignored, and the way as a line simplified to 20 m; or "no way".
A list made by another `ROUTE_VERSION` is dropped. A run saves only the routes it used, and **only when the row's `sha256` is still the one it read**.

**`kept` answer** (STO-02): a new optional field `closes`, the distance rules that were open when the user answered. Rows without it stay valid (STO-04).

## 5. How it works

### Download, also of a newer map

1. The Road map page says first: the size; that the miles of drives without the dashcam change, **in earlier years too**, so a year already filed may
   show other miles than its saved log; and offers "Download full backup". The same before a newer map; that backup keeps the old one.
2. It downloads and builds the map, and the storage worker saves it in one step, replacing the old row and its routes. A download cut off changes nothing.
3. A background run follows (STO-16): "Measuring your drives on the map, about 2 minutes the first time. Keep this page open."

**Area:** as on the phone, the tiles that 10 or more drives touch, plus a margin. In 2026 this leaves out 45 of 7,353 drives, about 1% of the business miles
without the camera, for half the download. A drive is inside only when both stops and all its points are in the tiles, without the margin.

### Runs

- Routes are found inside the pipeline run, so questions and carries follow by themselves. The map is unpacked only at the first route that is not kept.
- Every run gets the same function: batched answers, import, history removal, cleanup. Only a run that writes the working DB saves routes, after that.
- The map's `sha256`, release and area count among the inputs a run read, so a new, restored or removed map makes the results out of date by itself. `routes` does not
  count. The notice then says "your latest changes", not "answers".

### The way back

**"Remove the road map"** on that page deletes the row. The next run gives every distance as without the map.

A run with the map may run out of memory on a phone, and again at each try, since routes are saved only at the end. After a failed or cut-off run the app keeps the old results and
starts nothing on its own (STO-11, STO-16). Its notice then also offers "Remove the road map", which needs no run first. Saved answers stay and apply in the next run.

### No map, new files

- No map: all as today, with D-110's button. The report says that these drives read about 10% short and links to the page.
- New drives inside the area are routed after the import. The page counts those outside.

### Backup, restore, cleanup

| Case | What happens |
| --- | --- |
| Full backup | Holds the map, without the routes. |
| Restore with a map | Replaces the map here in the same step; same miles, routes found again. |
| Restore of a backup without a map, or vault import | The map here stays; it can be removed. |
| Vault import on a new device | No map. A release is online for 60 days at most, so only a full backup gives the same miles later. The page says so. |
| Removing history or files, "Clear saved map answers" | The map stays. Miles kept for removed years do not change. |

A map from a backup is untrusted: size limit, SHA-256, and a full unpack with every index and coordinate checked before anything is written.

### Questions and the one answer

**Texts.** DIST-04: "[why Google's distance was rejected], and its route has only 3 points counting both stops. The app uses the fastest way on the road map: 5.3 mi."
The ratio reason names the path through the points. DIST-06 and SEG-13 (d) say "the fastest way on the road map". DIST-08, when only the distance without the map
is slow: "without the road map it averages under 2 mph, so its times or its way may be wrong".

**One button** in place of D-110's: "Keep the app's distance for these N drives (X mi)". It covers the drives shown that have a map distance and any open
distance question (DIST-04, 06, 08, SEG-13 d), 1,314 on the dataset, and those without a map distance that D-110 covers. Never a drive whose old road answer no
longer fits. "Did you drive?" stays open.

Before saving: "These distances are estimates. Those from the road map are the fastest way near your recorded points. A single one can be too long: about
1 in 10 by more than 20%. A drive measured on the road map can be checked by road only while it asks about its distance, so check it before you keep it. You can undo this." (D-117)

The 1 in 10 is measured for this method: 186 drives that ask and that the camera also saw, times within 3 min; 18 are over by more than 20%, all their miles
together 0.9% under (16% under without the map). Nearly all of them ask under DIST-04; for the other rules there are too few to say.

The answer is a `kept` DIST-04 answer with the meters and `closes`. It closes the drive's distance questions only while the distance reads the same and every open
one is in `closes`. A question the user never saw stays open.

### Answers saved before the map

- *D-110's button* (no `closes`): works as today on a drive without a map distance. On a drive with one the question comes back and names the old distance.
  One press closes them all again.
- *Accepted road distance:* stays.
- *"Keep D" after a road check:* a road check by hand wins. The answer already stores the rules of D. With DIST-12 among them, D was a map distance and is
  compared with the map distance now. Without it, D is compared with the distance without the map; when it reads the same, the drive keeps D and not the map's. The
  two are never compared across. No match: DIST-09 asks again, as today.

### Credit

"Distances of drives without the dashcam: road data © OpenStreetMap contributors, Overture Maps Foundation, release ..." on the Road map page, and on the report, the day
map (under it and the rows) and the log, printed too, when a drive there has a map distance. The CSV holds only rows and gets none, as with place names today.

### Open points of design 0078, section 7

- **Turning back at the next junction** now costs 30 s too. Of 3,720 routes 137 change by over 50 m, their miles together by 0.01%.
- **Limits or openings for some vehicles or one direction:** 14 and 1 of 351,879 roads. Left as is.
- **Shorter than the straight line:** 102 routes, typically by 17 m. Raised to the line.
- **No network in built workers:** `npm run build` fails when the built map or pipeline worker names a network call. Both are clean today. The storage worker cannot be
  tested so (SQLite's loader names `fetch`); the test on `src` covers it.

## 6. Edge cases

- A loop with no far point: the way is almost 0 m, and DIST-08 asks. None on the dataset fell from over a mile to under a tenth.
- A point outside the area: the whole drive stays as now, else a long trip would be cut short.
- A drive waiting for an answer is routed and still counts nowhere.
- The map knows no buildings, so a way can end on the road behind a store while the car stood in front. The last straight piece to the stop is drawn but not
  counted. In the one real case looked at, ways through the parking lot in front were within 0.05 mi of the one drawn. Left as is.
  On the full dataset the straight pieces at both ends together are 55 m a drive (median), 90% under 90 m; all of them are 0.9% of the miles on the map.
- To compare by eye, a drive's row shows Google's route and its recorded points over the way (DIST-07 h, issue #518).
- The map is replaced or removed during a run: its routes are not saved, and another run follows.

## 7. Tests and PRs

Small invented maps (`DIST-12-town.json`, `DIST-12-drives.json`):

- Main path: a drive takes the way, its question stays, one answer closes it, the printed log has the credit.
- Critical failure: no map, a point outside, no way, map removed: everything exactly as before.
- One test for each row of the SEG-05 table, one for a camera-measured next drive, one for the second carry.
- One for each other row of section 3: DIST-08 slow only by the map, only without it, and dense; what SEG-18's "Yes" adds; EVT-08 with a question from the map alone.
- Answers: old D-110, `closes` with a new question, "Keep D" from before and after the map, an accepted distance.
- Runs: kept routes give the same working DB; another `ROUTE_VERSION`; a map replaced during a run; a failed run, then removal, then the answers apply.
- Backup and restore; a damaged map changes nothing; migration 8.

Golden runs do not change: they have no map. `npm run compare` gets an option for a map file outside the repository.

**PRs, in order.** None waits for an answer. Distances change only with number 6.

1. The packed map, the line, the price for turning back, the check of the built workers. **Done**; measured on the real area (33 tiles, 454,490 road
   pieces): 8.3 MB packed, unpacked in 0.4 s on a server; 4.6% of 11,179 routes change by over 50 m with the price, their miles together by 0.01%.
2. DIST-12 in the core with every row of section 3, texts, saved answers, `compare` with a map. **Done**; measured on the full dataset with a map (33 tiles): 11,177 drives
   take the map's distance and 61 stay as now (57 outside the area, 4 without a way); drive miles +7.3%; 23 new questions, all DIST-08; no category, no camera-measured
   drive and no distance without the map changed. Without a map no row changes. CLS-03's test of a detour home reads the distance without the map too, for the same
   reason as CAN-04. A road check now also records the meters its carry leaves out because the map holds them. `closes` comes with number 4.
3. Migration 8, the map and routes in every run, removal, backup and restore. The trial page gets "Full test run": it downloads the map and runs the whole pipeline
   as a batched run does, then as an import does, and throws the result away. **Done**; measured on the full dataset on a server: the map 8.3 MB, 11,145 kept
   routes 2.9 MB, both within the limits below; the first run with the map 70 s (18 s without), 13 s with kept routes and the same working DB, byte for byte.
   The whole "Full test run" in Chromium on a server took 150 s, 63 s and 76 s of it for its two runs. The kept routes are JSON text, their ways as differences of whole 1e-5 degrees. The table has a removal and the check for a downloaded map, but no
   message to the storage worker for either: these come with the page (number 6), and so do the texts "your latest changes".
4. The one button and the credits. **Done**; measured on the full dataset with the map: the button covers 1,313 drives, 15 of them with two distance questions. After it no
   drive the map measures asks about its distance, and no miles or category changed. With the map removed every one of these questions comes back. Without a map no row
   changes. Readings: `closes` is stored only with a distance from the map, so its absence says that the distance was without it, and the two are never compared across. A list
   without such a drive keeps D-110's text. The report and the log show the credit by the drives of the year's drive total, since both show that total.
5. The day map draws the way, dashed (DIST-07 h). For SEG-18 it draws the one of the two ways that `missingWay` chose. **Done**; measured on the full dataset with the
   map: 11,177 drives are drawn along their way, and the drawn lines together are 0.3% longer than the distances; no item and no other drive's line
   changed, and the tracks in the working DB grow from 11.4 to 14.4 MB. Readings: the line starts and ends at the places the drive was measured
   between, which is the stops but for a drive SEG-17 (6) cut or one after an absorbed drive (SEG-05); the parts of a drive split by EVT-08 are cut at their share of the way, not at the offer's place, which can
   lie off it. The way is kept once, as the drive's track: a run holds the kept routes' own packed lines, and the item in the working DB has none.
6. The Road map page with the first and any newer download, and the notice after a failed run. The trial page goes. This turns map distances on. **Done.** Readings: the
   notices always say "your latest changes", since an answer is one too, instead of telling the two apart. Storing or removing the map is the user's own press, so its run
   starts even after a cut-off run's mark (STO-16 b). The size is known only after the files' indexes are read, so the page has two presses: the first looks up the size, the
   second, under the notes and the backup button, downloads. Counts of drives on the page leave out drives that wait for an answer.

**Before number 6 merges: a full test run on Kirill's phone, with his own data, passes.** If it runs out of memory, back to this note.

Limits for number 3, else back to this note: packed map at most 10 MB, kept routes at most 5 MB.

## 8. Open questions

None. D-116 answers the only one: all years, and one map for everything.

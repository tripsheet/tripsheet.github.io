# 0079. Map distances for drives without the camera

Issue #503, step 3. Decisions: D-114, D-115. Builds on designs 0004, 0057, 0073, 0077, 0078.

**Status: draft.** One question for Kirill (section 8). It blocks only the last PR.

## 1. Context

Drives the camera did not record at all take the fastest way on the Overture map, within 200 m of the Timeline points. Kirill decided this
(D-114), and the test on his phone passed: about 15 s to download, about 80 s to route some 11,000 drives.

v1 has nothing to port: it routed only lost movement, through a routing service (design 0004).

**Measured for this note** with a trial version of the rule on the full private dataset (all years, no saved answers, the full area of design 0077):

- 11,216 drives get a map distance, and their miles rise by 9.1%. 22 keep today's: 18 leave the map, 4 have no route.
- Distance questions stay almost the same. DIST-08 (under 2 mph) goes from 45 to 49: 24 new, 20 gone. The other distance rules ask as often as before.
- A run takes 13 s without the map, 69 s the first time with it, 14 s when the routes are kept.

## 2. Goal and non-goals

- Goal: the rule, where the map lives, and how a distance can be explained years later.
- Not here: partly covered drives (they stay as now), a new trust test, removing the map, a map for each year, a frozen log for filed years.

## 3. Rules

### DIST-12 (new): distance from the road map

> A drive with no dashcam part takes the length of the fastest way on the stored road map from its start to its end. The way must pass within
> 200 m of every `timelinePath` point inside the drive's time; a point no road can reach is ignored. It is at least the straight line between
> the same two places. This replaces the distance of DIST-01 to DIST-06, DIST-07 (g), DIST-11 or SEG-03, whichever measured the drive, whether
> it gets longer or shorter. With no map, a stop or point outside the map's area, or no way, the drive keeps that distance.

What it does to the other rules:

| Rule | Effect |
| --- | --- |
| DIST-01 to DIST-05, DIST-11, SEG-03 | Still computed first. They decide the questions and the confidence, give the fallback, and stay in the evidence. |
| Split drives (DIST-05) | Each part is routed between its own stops. Exception: EVT-08, below. |
| DIST-06 | An unknown route is routed too; its question stays. D-81 changes: no request is sent, the map is on the device. |
| DIST-07 | (c) and (d) do not change. (g) is replaced. |
| DIST-08 | Unchanged words, tested on the distance the drive now has. It also catches a way that is far too short. |
| DIST-09 | A road check still wins (section 5). |
| SEG-05 | The way into a stop that absorbed a short drive ends where that short drive began. The next one starts where it ended, and all its meters are carried. Nothing counts twice, and no difference of two routes is needed. |
| SEG-18 | Routed between the missing way's own places, without points: those belong to the walk. |
| EVT-08 | Whether an offer splits a drive is decided on the distance without the map, as now. Its two parts then share the map distance in the same proportion, so they add up. |
| CAN-04, CAN-07 (b) | The detour tests keep reading the distance without the map. Otherwise 15 more stops would ask, and a "Personal stop" answered long ago could start to change miles. |

Also changed: DIST-04, REV-05, REV-06, REV-08 (one answer), STO-01, STO-03, STO-07, STO-11, STO-16 (the map in runs and backups), NET-06 (used by the
real page), DIST-07 (h) (the drawn way), OUT rules of the report and log (the credit), AI-01 (it goes on hiding the miles of a drive whose
distance without the map is a straight line).

### Evidence and confidence

- The first evidence line names the rule, the map's release, what the way was led by, and the old distance. For example: "DIST-12: fastest way
  on the road map (Overture Maps 2026-12-16.0), 5.3 mi; 7 recorded points, led past 2, 0 ignored; without the map 4.8 mi (DIST-01)".
- The lines of the rule that measured it before follow, so an open question can still be understood.
- A drive that stays as now says why: outside the map, or no way found.
- **Confidence does not rise.** It stays what the older rule gave: 0.8, 0.7, or 0.5 with a question. Design 0077 found no test that picks out the
  good routes.

45 drives over a mile get more than twice today's distance and ask nothing. D-114 accepted that such drives change without a question. Against the camera,
10 drives of this kind were on average closer with the map (median 10% long, today 51% short), so no new question is proposed.

## 4. Data

**Core.** `Distance` gets the source `map`, and with it `map: { release, meters, source }`: the release, and the distance without the map.
`PipelineInput` gets an optional `map: { release, route }`. `route` is a function handed in from outside, so src/core stays pure and golden runs have none.

**Vault: one new table** (migration 8), one row for the map:

| Column | Holds |
| --- | --- |
| `sha256` | of `bytes`; says which map it is |
| `release`, `made_at` | Overture's release, and when it was downloaded |
| `area` | the 0.1 degree tiles it was made for |
| `bytes` | the built map, packed, about 6 MB (design 0077; to measure again) |
| `routes` | the routes already found, as JSON, or null |

Why the vault: a restore must replace files, answers and map in one step. The table is not in the vault export and does not set its reminder.

**Kept routes.** Key: SHA-256 of start, end and points. Value: meters, points led past, points ignored, and the way as a line simplified to 20 m;
or "no way". The list carries `ROUTE_VERSION`, which goes up with every change that can change a route; a list of another version is dropped.
Each saved list holds only the routes its run used, so it cannot grow without end.

## 5. How it works

### Download

1. A "Road map" page replaces the trial page. It shows the size first, then downloads and builds the map as the trial does.
2. The storage worker saves the finished map in one step. A download cut off saves nothing and is started again.
3. The app starts a normal run in the background (STO-16) and says: "Measuring your drives on the map, about 2 minutes the first time. Keep this page open."

**Area:** as tested on the phone, the tiles that 10 or more drives touch, with a margin. In 2026 this leaves out 45 of 7,353 drives, about 1% of the business
miles without the camera. The map would change those drives by under 3%, so half the download loses almost nothing. They stay as now. A drive counts as
inside only when both stops and all its points are in the tiles, without the margin.

### Runs

- Routes are found **inside the pipeline run**, where a drive is measured. A separate pass would have to repeat DIST-08, SEG-05 and the question texts.
- The run gets the map's bytes and the kept routes. It unpacks the map only at the first route it does not have, so most runs never do.
- Every run uses the same function: batched answers, import, history removal and cleanup. Only a run that writes the working DB saves its routes, after
  that. If the save is lost, the next run finds them again.
- The map's `sha256` counts among the vault inputs a run read. A new or restored map therefore makes the results out of date by itself, also when the
  page was closed too early. `routes` does not count. The notice about answers not applied yet has to say "changes" instead.
- A run cut off in the middle follows STO-11: it does not start again on its own.

### Before the map, new imports, a newer map

- **No map:** every distance is as today, and D-110's button too. The report says that these drives read about 10% short and links to the page.
- **New files:** new drives inside the area are routed in the run after the import. Drives outside stay as now; the page counts them.
- **A newer or larger map** is the same act. A release stays online 60 days at most, so a new area usually comes with a newer map. What it does to old
  distances is question 1.

### Backup, restore, another device, cleanup

| Case | What happens |
| --- | --- |
| Full backup | Holds the map as one more entry, without the routes. |
| Restore with a map | Replaces the map here, in the same step. Routes are found again (about 80 s) and the miles are the same. |
| Restore of an older backup without a map | The map here stays. |
| Vault import | The map here stays; the file has none. On a new device distances are as now until a map is downloaded, perhaps a newer one. The page says that only a full backup keeps the map. |
| Removing history or files (STO-13, STO-15) | The map stays. Miles kept for removed years do not change; those drives are gone and cannot be routed. |
| "Clear saved map answers" (D-78) | Leaves the map. |

A map from a backup is untrusted: size limit, SHA-256, and a full unpack with every index and coordinate checked before anything is written. No existing row or
answer changes its form (STO-04).

### Questions, the one answer, saved answers

**Question texts** must be true again. DIST-04 today says "the app used the path through the recorded points instead". It becomes: "[why Google's distance was
rejected], and its route has only 3 points counting both stops. The app uses the fastest way on the road map: 5.3 mi." The ratio reason names the path
through the points. DIST-06 and SEG-13 (d) say "the fastest way on the road map" where they now name a straight line or points.

**One button** in place of D-110's covers the drives shown that:

- have a map distance and one or more open distance questions (DIST-04 with any reason, DIST-06, DIST-08, SEG-13 d); or
- have no map distance and D-110 already covers them.

It never covers a drive with an old road answer that no longer fits (DIST-09). A "did you drive?" question stays open beside it. On the dataset it covers 1,300 drives with a map distance.

Text: "Keep the app's distance for these N drives (X mi)". Before saving: "These distances are estimates. Those from the road map are the fastest way near your
recorded points. Over long periods they come out about 2% under the odometer, but a single drive can be too long: about 1 in 15 of these by more than 20%. You
can undo this, and you can still check a drive by road." (1 in 15 is design 0077's figure for drives that ask, from its first method.)

Stored as now: one `kept` answer with rule DIST-04 and the meters for each drive. It now closes every distance question of that drive, while
the distance reads the same.

**Answers saved before the map:**

- *D-110's button:* the distance changed, so the question comes back and names the old one, as DIST-04 already says. One press closes them all again.
- *A road distance the user accepted:* stays, nothing changes.
- *"Keep D" after a road check:* the drive keeps D while its distance without the map still reads D. The user chose D with the road distance in view, and a
  road check by hand wins.

### Credit

"Distances of drives without the dashcam: road data © OpenStreetMap contributors, Overture Maps Foundation, release ..." stands on the Road map page, and on the
report and the log, printed too, when one of their drives has a map distance. The release makes a printed log explainable. The CSV holds only
rows and gets no note, as with place names today.

### Open points of design 0078, section 7

- **Turning back at the next junction:** now costs the same 30 s as turning at the point. Tried on 3,720 routes: 137 change by over 50 m, all miles together by 0.01%.
- **Limits and openings for some vehicles or one direction:** 14 of 351,879 roads have such a limit, 1 such an opening. Left as it is.
- **Shorter than the straight line:** 102 routes, typically by 17 m, because a stop is not on the road. Raised to the line, as in every DIST rule.
- **No network in the built worker:** `npm run build` fails when the built map worker or pipeline worker names a network call. Both are clean today. The storage
  worker cannot be tested this way, because SQLite's own loader names `fetch`; the test on `src` still covers it.

## 6. Edge cases

- A loop back to its start with no far point: the way is almost 0 m. No drive of over a mile fell under a tenth of a mile; DIST-08 asks when it is that slow.
- A drive with no points: the plain fastest way.
- A point inside the area but far from any road: ignored and counted in the evidence. A point outside the area: the whole drive stays as now, else a long trip would be cut short.
- A drive waiting for an answer (SEG-12, SRC-07) is routed like any other and still counts nowhere.
- The worker runs out of memory: the previous results stay (STO-11, STO-16 d).

## 7. Tests and PRs

**Tests**, on small invented maps:

- Main path: a drive without the camera takes the way, its question stays with the new distance, one answer closes it, and the log shows it with the credit.
- Critical failure: map missing, point outside, no way: miles, questions and confidence exactly as before.
- Each row of the table in section 3; both kinds of saved answers; a covered and a partly covered drive unchanged.
- A run with kept routes writes the same working DB as one without; another `ROUTE_VERSION` drops the list.
- Backup and restore give the same miles; a damaged map changes nothing; an older backup leaves the map alone; migration 8 keeps every row.

Fixtures: `DIST-12-town.json` (a few invented roads), `DIST-12-drives.json`. **Golden runs do not change**, since they have no map. `npm run compare` gets an
option to read a map file from outside the repository; it shows about +9% on these drives.

**PRs, in order.** The app shows no change until number 5.

1. The map's packed form, the drawn line, the price for turning back, the check of the built workers.
2. DIST-12 in the core, the question texts, saved answers in the core, `compare` with a map. RULES.md, and a decision that records what changes in D-22, D-32, D-81, D-107 (7) and D-110.
3. Migration 8, the map and kept routes in every run, backup and restore.
4. The one button, its texts, and the credit on the report and the log.
5. The Road map page and the first download; the trial page and its code go. This turns map distances on. Kirill checks a few days he knows.
6. The day map draws the way, dashed, instead of a line through the points (DIST-07 h: a trip is drawn as it is measured).
7. A newer or larger map, after question 1.

Limits for PR 3, else back to this note: packed map at most 10 MB, kept routes at most 5 MB, a run with kept routes at most 20% slower than today.

## 8. Open questions

**Question 1. When you download a newer map, should the miles of earlier drives change too?**

You would need a newer map when you drive in a new area, or when roads have changed. The new map may give an old drive slightly different miles. How much is not
measured, since only one version has been tried.

- **(a) One map for everything. Recommended.** All drives without the camera are measured again, earlier years too. The page says so before the
  download and offers a full backup, which keeps the old map. Simple, and the whole log comes from one map. But if you filed a year already, the app may later show
  slightly different miles for it than the log you saved. Updates of the app can do that today as well.
- (b) Earlier years keep their map. The new map measures drives from January 1 of the year you download it, and older drives the old map did not
  hold. Filed years stay the same. The app then keeps several maps, about 6 MB each, and one log can rest on two of them.
- (c) The new map only adds new areas. No old distance ever changes, but new roads in the area you already have never appear.

Nothing before PR 7 depends on the answer.

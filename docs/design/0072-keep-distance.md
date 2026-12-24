# 0072. "Keep D" after a road check

Issue #433. Rules: DIST-04, DIST-06, DIST-07, DIST-08, DIST-09, SEG-13, REV-05, REV-06, STO-02, STO-16. Decision: D-107 (7), which
changes D-52 (1) and D-67 (1). Builds on designs 0004, 0060, 0068 (5.7), 0071.

**Status: accepted** with design 0068 (Q7 a).

## 1. Context

- Five kinds of item doubt a drive's distance (`ROAD_RESOLVES`, src/core/road.ts). Only an accepted road distance closes them.
  "Keep the current distance" just closes the panel (src/app/RoadDistance.tsx:64), so the drive never enters the IRS log (`clearDrive`, src/core/report.ts:17).
- A road answer waiting to be applied shows nowhere: `answered` (src/worker/queue.ts) looks only at offers, and `roadRows`
  (src/worker/days.ts:440) only at trips whose distance is already a road one.
- v1 routed lost movement by itself or sent it to review (docs/spec/V1_TRACE.md:120). The trace names no "keep" answer; v1's code was not reachable now.

## 2. Goal and non-goals

- Goal: after a road check that gave a distance, "Keep D" closes the distance items. It changes no miles; it only moves the drive out of review.
- Not here: Keep without a road check, new thresholds, when the app asks, listing road answers under "Your answers" on the Review page.

## 3. Rules: proposed wording

- **DIST-09, add:** "Keep (D-107 (7), design 0072): when the trip has an open distance item (DIST-04, DIST-06, DIST-07 d, DIST-08, SEG-13 d, or a
  stale road answer's), the result offers 'Use the road distance (R)' and 'Keep D'. Keep is a stored answer of the same kind and key, made from the
  same saved service answer, so it cannot exist without a road result. The trip's distance, source and VEH-09 dashcam share stay as computed, with
  confidence 1 and evidence naming both distances, and the same items are resolved. It matches a trip as an accepted road distance does, and only while
  the computed distance reads the same as the one kept; otherwise nothing is applied and a DIST-09 item names the old and the new distance.
  With no road result the items stay open and say so. Undo reopens them."
- **DIST-09, change** the sentences on matching, one answer per trip, the dashcam and Undo to cover both answers. "The day map draws the matched route" stays for the road distance only.
- **DIST-04, DIST-06, DIST-07, DIST-08, SEG-13 (d), add:** "The question is DIST-09's text with this rule's reason (design 0072, section 6)." In DIST-04 this
  replaces the sentence on what the question says; it still names the rejected distance, the replacement and why it is uncertain.
- **DIST-06, replace** the last sentence: "The review stays when raw positions cover the whole stretch (D-57). Whether the drive happened is asked by SEG-03 or SEG-06; DIST-06 asks only how long it was."
- **REV-05, replace** both statements that SEG-13 d and DIST-* have no answer: "The distance items are answered with DIST-09's two answers after a road check; with
  no road check possible they say that the question stays open and the drive stays out of the IRS log."
- **REV-06:** name the distance items among those with no default. **STO-02, add:** "`keep` on a `roads` answer is part of the answer, not of the key."
- **STO-16 (e), add:** "and, for DIST-09's two answers, on every distance item of the trip with the answer's start and end, or on its row when it has none."
- OUT-05 does not change: a kept drive has no open distance item.

## 4. Data

- `RoadAnswer` gains `keep?: true`. `meters` stays the road result R; `replaced.meters` is the kept D. `SHAPES.roads`: `hasOnly` with optional `keep`, only `true`.
  No migration; an older app refuses a newer file, as with every new answer.
- `Distance` gains `kept?: true`. `roadEligible` is false for it, so a kept trip has no plan and no button, like an accepted one.
- `asksDistance(r: Review)` in src/core/road.ts: the rule is in `ROAD_RESOLVES`, or `r.road` is set. Used by the queue and by `acceptRoad`.
- The `acceptRoad` request gains `keep: boolean`. `PIPELINE_VERSION` 61 to 62.

## 5. Algorithm

1. **Save** (`acceptRoad`, src/worker/road.ts). Everything is computed from the cached service answer as today. With `keep`, refuse unless an item of the trip in the current
   results passes `asksDistance`: "This drive has no open question about its distance now. Reload the day." Any other value of `keep` than a boolean is refused.
2. **Apply** (`applyRoadAnswers`). Matching, order and the dashcam's precedence are unchanged. For a fitting `keep` answer:
   - `distanceText(now) === distanceText(replaced.meters)`: distance `{ ...computed, kept: true, confidence: 1, evidence: computed + 2 lines }`; the items leave, with today's "resolved by" lines.
   - else: the trip is taken (no older answer may apply) and gets the stale item. The distance items stay. The text comparison needs no new threshold.
3. **Stale** is raised also when no distance item is open now: the user said D, the app says something else, and D-47 wants that shown.
4. **Row** (`roadRows`). The answer shown is the applied one (source `road` or `kept`), else the unapplied one whose start and end are the trip's (a plan's range is the
   trip's own). It needs the applied set, so that a stale answer with the same key is not shown as in force. A waiting answer keeps the plan, so the user can switch.
   `roadParts` returns a route only for source `road`.
5. **Item** (`buildQueue`). For a trip item with `asksDistance`, `answered` is the waiting `roads` answer under the trip's own start and end.

Miles, sessions and categories do not change. EVT-08 never splits a trip in review, so closing the item by Keep changes no split; like a road answer, a stored Keep also
stops a later split of the whole trip.

## 6. Texts

**Question**, one function in distance.ts: "The app is not sure how long this drive was: REASON. It uses D. Until this is settled the drive stays out of the IRS log."
D is the final distance, so the text is made at the end of `measureTrip`. Today DIST-04, DIST-06 and SEG-13 print D before SEG-05's carried meters are added.

| Item | Where | REASON |
| --- | --- | --- |
| DIST-04 | distance.ts:434 | "REJECTED, so the app used HOW instead, but NOTE". REJECTED, HOW and NOTE are today's strings; the first letter of REJECTED is lower case unless it is "Google" |
| DIST-06, no activity | distance.ts:124 (from :137, :265) | "its route is unknown, so the distance is a straight line between the stops" |
| DIST-06, with activities, or raw points measured it | same | "part of its route is unknown, and that part is measured through Timeline points or along straight lines" |
| DIST-06, part of an untyped movement | same | "the app does not know exactly when or where it began or ended, so the distance is a share of Google's distance for a longer movement" |
| DIST-06, silence | segment.ts:1399 | "the dashcam recorded nothing while the car moved, so the route is unknown" |
| DIST-07 | distance.ts:250 | "the dashcam is missing for N min of it, and that part is measured through Timeline points or along straight lines" |
| DIST-08 | distance.ts:293 | "it averages under 2 mph, so the distance is probably too short" |
| SEG-13 d | distance.ts:272 | "the dashcam recorded nothing during it, so the distance comes from Timeline points" |

The silence item is made before the drive is measured. `measureInto` rewords any DIST-06 item already on the trip with the final D. It is still made at the source: a merge with a recorded
run keeps the item, but DIST-07 then measures the trip and would add none, so dropping it could take a drive out of review. sms.ts makes no item of its own; it calls `measureInto`.

**Other texts.** R and D by `distanceText`, also in the panel's lines (today one decimal), so the buttons and the question show the same number.

| Where | Text |
| --- | --- |
| Button | "Check by road" (was "Road distance"); "Check by road again" on a stale item |
| Result, trip with a distance item | "Use the road distance (R)", "Keep D" |
| Result, no distance item | "Use the road distance (R)", "Close, change nothing" (stores nothing) |
| Check failed, on an item | the reason, then (unless an answer waits, or the data changed) "This question stays open, and the drive stays out of the IRS log." |
| No check possible | "The app cannot check this drive by road, so this question stays open and the drive stays out of the IRS log." |
| Waiting | "Your answer: Keep D (not applied yet)" or "Your answer: Use the road distance (R) (not applied yet)", Undo |
| Applied, on the row | "Keep D (the road check gave R): times" or "Use the road distance (R): times", Undo |
| Evidence (DIST-09) | "kept by you after a road check: D by RULES; the road distance was R (+x%)", then today's OSRM line |
| Stale | "This drive changed, so the distance you kept (D) no longer fits. The app uses D2 now."; same D, other times or stops: "The times or stops of this drive changed after you kept its distance (D), so the app asks again."; no drive: "No drive of your car is at this time now, so the distance you kept (D) is not used." Button: "Remove the old answer" |
| Dashcam now covers it | "the distance you kept earlier is not used: the dashcam covers this trip" |

The two button texts live in core/answer-words.ts; `waitingText` uses them alone, `describe` adds the times. The row hides its line when an item shows the answer (`onItem`). After a save the panel goes back to its button; today the success path leaves "Saving..." in place.

## 7. Edge cases

- **Two distance items (DIST-04 and DIST-08):** one answer closes both; both show it while it waits. On the row only the first has the button; the other says "The answer above settles this too."
- **SEG-03 or SEG-06 open:** not about the distance. The row offers the road check, Keep is refused. After "Yes" the DIST-06 item offers it. Undo of that "Yes" later leaves SEG-03 open whatever was kept.
- **Waiting for SEG-12:** Keep settles only the distance; the drive still waits.
- **DIST-08 on a drive the dashcam covers whole:** no plan, so it stays open and says so. The same when a trip has too many gaps for one request.
- **Partly covered trip kept:** source stays `track_gaps`, so all its miles stay dashcam miles in VEH-09. As a road distance only the track would count.
- **Dashcam covers the trip later:** not used, no item, deleted as obsolete (D-19). **History removal and cleanup** leave the answer alone.
- **Another answer or import changes D, times or stops before the run:** stale item, never a silent new number.
- **Keep, then Road (or back):** the same key, replaced in one transaction. Once applied: Undo first, as for a road distance.
- **"Clear saved map answers":** a stored Keep holds R itself and still applies. **Part of an EVT-08 split:** the key is the part's range, as for a road answer.

## 8. Test plan

- **tests/core/road.test.ts:** Keep closes the five rules only, SEG-12 and SEG-03 stay; value, source and `track_gaps` unchanged, confidence 1, both distances in the evidence. D changed: value is the new one, items open plus DIST-09
  naming both, also with no distance item. An older fitting answer does not apply instead. D moved below the shown digits: still applies. Covered: obsolete. No drive: day-level item.
- **tests/worker/road.test.ts, main path:** a drive with a DIST item is not in the log; Keep, run: in the log with the same miles, drive total unchanged; Undo, run: out again.
- **Critical failure path:** Keep with no cached answer, an unreadable one, an old `computedAt`, or no distance item: refused, nothing stored. `applyAnswer` still refuses to store `roads`.
- **Waiting:** both answers on every distance item and on a row with no item, in the button's words; not counted as open; Undo; a stale answer with the same key is not shown as waiting.
- **Shapes and texts:** only `keep: true` is accepted, an old answer loads; every reason, with D after a SEG-05 carry; a silence drive's item names the final D. Panel lines and buttons (tests/app/roadText.test.ts).
- **Update:** distance.test.ts:79, :80, :175-177; roadText.test.ts; queue.test.ts:178. road.test.ts:195 and :208 stay as they are. No src code matches on the old texts.
- **Fixtures:** `DIST-03-straight-line-floor`, `SRC-01-valid-day` and the inline trips of road.test.ts. **Golden:** no change; it compares rules, miles and review state, and holds no answers.

## 9. Open questions

None.

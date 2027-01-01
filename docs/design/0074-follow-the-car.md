# 0074. Follow the car: the next drive starts where the last one ended

Issue #471. Rules: SEG-18 (new), SEG-03, SEG-09, SEG-13 (d). Decision: D-111 (extends D-108). Builds on design 0071.

**Status: accepted** (Kirill's answer of 2026-12-24, option a: add the check, it only asks). Since D-137 (issue #590) the missing way counts without the question inside a dash session.

## 1. Context

Google says where the phone is; miles need to know where the car is. When a drive ends in one place and the next begins in another, somebody
moved the car, or the record is wrong. Today only one layout of this asks: two Google drives with a walk between them in a dashcam silence
(`askBetweenDrives`, D-108). Every other layout is silent.

Full private dataset, no saved answers: 13,799 pairs of drives; 15 have the car over 150 m apart with a movement between. One already has a
question about that way (a gap trip). **14 have none:** 12 across walks, 2 across a movement Google calls a bus; none in a dashcam silence.
In 11 of them one movement lies between; the others have 3, 11 and 17 walks back and forth.

v1 had no such check in our maps of it (LEGACY_MAP, V1_TRACE: continuity of times only). Its repository was not reachable for this note.

## 2. Goal and non-goals

- Goal: one question per pair of drives. No miles until the answer, and "Yes" adds the missing way, no more.
- Not here: the miles bugs #342, #417 and #461; camera places as car places (5.4); a road check by itself.

## 3. Rules

- **SEG-18 (new):** the check, its question and what "Yes" adds. The item is a SEG-03 item, so buttons, storage and Undo of design 0071 stay as they are.
- **SEG-13 (d):** its clause about two drives of a silence goes; SEG-18 covers it.
- **SEG-09:** no longer asks because of a hidden move, and does not ask on a movement that carries SEG-18's question.
- **SEG-03:** says that SEG-18 uses its item and answers. SEG-05 and REV-05 do not change.

## 4. Data

- `Trip.way?: { from, to }`: the missing way, set only by "Yes". Distance, road check and day map use it in place of the two stops. The points recorded
  in that time are the walk's, so the road check sends none of them and the map draws a straight line.
- Out: `askBetweenDrives`, `WTrip.hidesMove`. In: one function, `followCar`, of about the same length. The gain is one mechanism instead of a clause per layout.
- No new answer kind, no migration. `PIPELINE_VERSION` 66.

## 5. Algorithm

### 5.1 Where it runs

Once, in `finish` (src/core/segment.ts), after SEG-09's answers and SEG-14's shared halt positions, and before the SRC-07 loop. Not next to `answerGaps`, for three reasons:

- order events have already split trips and moved stop edges (EVT-01 to EVT-07, SEG-05 on the pieces), so the check sees the final stops;
- SEG-03, SEG-06 and SEG-09 answers are already applied;
- a drive made by "Yes" still waits for an open file question (SRC-07), and is measured with all others.

Later steps cannot make a new hole: VEN-03 moves only stops made inside a trip, and an offer (EVT-08) never splits a drive with an open question.

### 5.2 The check

1. Take each two consecutive drives of the car: mode `drive`, not waiting for an answer. Gap drives and lost movement count.
2. The car's place after the first is the stop there, or where an absorbed drive left it (`leave`). Before the second it is the stop there, or
   where an absorbed drive began (`arrive`). SEG-05 already counts absorbed drives, so they never ask.
3. No movement between, or at most 150 m apart: nothing.
4. **Free movements** are those Google shows as no drive (walk, cycle, bus, no type) with no open or answered SEG-03 question and no SEG-09 answer.
   All others (gaps, taxis, drives that wait, denied movements) ask or were answered about their own part. Take their straight lines off the distance,
   and the meters of short drives SEG-05 absorbed on the way: the next drive counts those.
   At most 150 m left, or no free movement: nothing.
5. One question goes on the free movement that joins the two places best: the smallest sum of (first place to its start) and (its end to second place); the first on a tie.
   An open SEG-09 item on it is replaced.

Linear in the number of items.

### 5.3 The answers

- **"Yes, in my car":** that movement becomes a drive, as `confirmGap` does today, with `way` = the two places. Its distance is their straight line (DIST-06), which asks for a road check.
  The walk's own length never counts, so a detour adds only what is missing, and nothing is left to ask about this pair.
- **When something between was asked or answered on its own** (step 4), `way` is only the carrying movement, from stop to stop, when that is shorter than the missing way, so "Yes" never adds more than is missing. The question names that distance.
- **"Taxi, another vehicle or on foot" or "I did not go anywhere":** no miles; the pair is settled. The check runs once, so it does not try another movement.

**How an answer keeps its item.** The key is the carrying movement's start, end and start position, read before "Yes" changes it: the same key D-108 used. The match is
REV-08's (2 min, 200 m), and SEG-18's items compete with all SEG-03 items, open and closed, so one answer never settles two.
The choice in step 5 does not look at the pair's own answer, so it is the same on every run.
Saved D-108 answers: on a single walk they apply as before; on one of several walks they apply when that walk carries the question, else the pair asks again; SEG-09 answers apply before the check.

### 5.4 Not chosen

- **"Yes" counts the walk from stop to stop, then the pair is checked again.** On a detour it counts too much (#465) and asks again and again.
- **A stop the camera saw is a car place too.** Tried on a copy: no new question on the real dataset, and 17 more synthetic tests changed, because it asks where SEG-13 (d) decided not to. So #463 stayed open (D-109).
  Since then the camera's stops at the two sides of a time between two files count (#463, RULES.md SEG-18): SEG-13 (d) decides nothing there.
- **Comparing also the drives' own Google ends**, as D-108's code did. The drives are measured to the stops, so the stops decide.

## 6. Text

"Your drive that ended at 12:20 left the car 0.62 mi from where your next drive starts at 13:00, and the app knows no drive of your car in between. Did you drive it there? "Yes" adds 0.62 mi, the other answers add nothing."

- At home or a labeled place: "ended at home at 12:20", "starts at Gym at 13:00". Times carry a date when it differs (`timeIn`).
- The two distances differ only in the taxi case of 5.3.
- Where the camera shows that the car moved (`movedAt`), the question names that silence and "I did not go anywhere" is withheld, as today.

## 7. Edge cases

| Case | Result |
| --- | --- |
| Taxi between and no other movement | no question |
| Walk 600 m, answered taxi 1.4 km, then a drive | asks; "Yes" adds 600 m |
| Two walks beside a taxi | one question; "Yes" adds the walk that asks, and the other stays uncounted (too low, never too high) |
| A detour on foot with a short drive absorbed in the middle | "Yes" makes the missing way a drive; that drive's meters (under 500 m) are in it, so the next drive no longer counts them (design 0081). Not seen in real data |
| A gap between that asks about the whole way | no second question |
| A walk that already asks (`driveToCamera`, home up to 800 m, D-89) | keeps its question, no second one |
| Movement with no type | SEG-18's question instead of SEG-09's; "Yes" adds the straight line, not Google's distance |
| An order event split the walk | one question, on the piece that fits best; the way is still the whole one |
| A "Yes" to a gap makes a new pair | that pair may ask: the new drive starts elsewhere |
| A file question (SRC-07) over it | asks; after "Yes" the drive waits for the file answer |
| A drive answered as another car (VEH-03) | may still ask: vehicles are set later |
| First and last drive of the data | no pair, no question |
| History removal between the two drives | the pair is gone; if a result in a kept year would change, the existing check refuses the removal |

**The bugs** (examples in the issues, run on a copy of the code with this design):

| Issue | Now | With SEG-18 | After "Yes" |
| --- | --- | --- | --- |
| #340 | asks | asks | +500 m |
| #465 | "Yes" adds 2000 m | asks about 200 m | +200 m: **settled** |
| #466 | asks about the last 100 m | one question about 1000 m | +1000 m: **settled** |
| #467 | silent | the walk asks about 874 m, the gap drive keeps its own question | +874 m: **settled** |
| #462 | already a reviewed drive of 900 m | the same | can be closed after a check on main |
| #463 | silent | silent: there is no drive | stays open, P3 (settled later, see 5.4) |

## 8. Test plan

- **Main path**, no camera (tests/core/follow-car.test.ts): "a walk of 1 km between two drives" asks once with no miles; "Yes" adds 1000 m and one DIST-06 item; the two denials add 0 and close it.
- **Critical failure path:** "a detour of 2 km, 200 m missing": "Yes" adds 200 m, also in the road plan and after an accepted road distance.
- **One each:** walks back and forth (one question, on the first that fits); two walks in a row (one question, the whole way); a taxi between (with and without a walk); an absorbed drive (no question); 140 m (none);
  an order event inside the walk; the typed and untyped movement of #466; the gap drive of #467; an open file question. `checkTimeline` is empty in all.
- **Saved D-108 answer** on the walk of #340: still applied, +500 m.
- **Tests that change:**
  - segment.test.ts, issue #340 block (~1805) and its fixtures' `reviews`: "two walks" has one SEG-03 item, not two; "a movement without a type" has SEG-03, not SEG-09.
  - drove.test.ts: the question pattern in "covers all three rules"; the count after "Yes" allows a new SEG-18 item (two gap cases). The test at :69 stays as it is.
  - can07.test.ts (~:322 and ~:405): the walk from the parked car to S now asks too; read the stop's items there.
- **Full dataset:** 14 more questions (2,486 to 2,500 items), no change in miles. With "Yes" to all 14: +15.32 mi, exactly the sum of the missing ways. With "other": no change.
- **Golden:** only added SEG-03 items, where a golden period holds one of the 14.

## 9. Steps by file

1. src/core/segment-google.ts: `followCar` and its text in place of `askBetweenDrives`; `applies` (src/core/drove.ts) takes closed items for the competition.
2. src/core/segment.ts: call it in `finish`; remove the call in `stitch` and `hidesMove`; `Trip.way`, copied to the output.
3. src/core/distance.ts `measureTrip`: `way` is the two ends, and SEG-05's raise to the stop line is skipped with it.
4. src/core/road.ts: the same two ends in `routePieces`, `roadPlan` and `fits`, by one small helper, with no waypoints; src/worker/days.ts `buildTracks`: the line.
5. src/core/pipeline.ts: version 66. Then tests and fixtures. The queue and the app need no change.

## 10. Open questions

None.

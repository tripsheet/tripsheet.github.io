# 0071. "Was there a drive?" and "No" for SEG-08

Issue #432. Rules: SEG-03, SEG-06, SEG-08, SEG-09, SEG-13 (words only), DIST-06, DIST-09, VEH-04, REV-05, REV-06, REV-08, STO-02.
Decision: D-107 (6), which changes D-52 (1) and D-67 (1). Builds on designs 0014, 0048, 0068 (5.6), 0070.

**Status: accepted** with design 0068 (Q6 a). This note settles how the answers are stored and applied.

## 1. Context

- SEG-03 asks about a gap between two stops: `gapTrip` (src/core/segment-google.ts:434) and, where the camera shows that the car moved,
  `driveToCamera` (:495). The trip is a drive or, when short or next to home, `other` with no miles.
- SEG-06 asks about lost movement (:733). D-37 (1) can join it to Google drives next to it (:737), so one trip can hold two SEG-06 items.
- SEG-09 asks about a movement Google gave no type (src/core/segment.ts:1713). It is `other` until answered.
- None has an answer (`noAnswerText`, src/worker/queue.ts:271), and an accepted road distance leaves SEG-03 and SEG-06 open (`ROAD_RESOLVES`,
  src/core/road.ts:23). So such a drive never enters the IRS log (`clearDrive`, src/core/report.ts:14).
- SEG-08 (`splitLoop`, segment-google.ts:821) offers only "Leave as computed".
- v1: V1_TRACE.md:34 and :37 (`fix_zero_gap_stop_pairs`, `detect_lost_movement`). It had no such answers. v1 was not reachable now.

## 2. Goal and non-goals

- Goal: each answer does what its button says, and changes only the movement it is about. Without answers no mile changes.
- Not here: "Keep D" (#433), other distance texts, when the app asks, SEG-12 answers.

## 3. Rules: proposed wording

- **SEG-03, SEG-06, SEG-09, add:** "The item asks whether the user drove (REV-08, design 0071). Own car: the movement is a drive of the car and
  the item closes. Not my car, or did not go anywhere: it stays a movement of mode `other`, no miles, and the item closes."
- **SEG-03, SEG-06, add:** "After 'Yes' the distance is asked on its own (DIST-06). 'Did not go anywhere' is not offered, saved or applied when
  the time of the item touches a silence the car moved across (SEG-13 a)."
- **SEG-06, add:** "A denied piece never joins the movement next to it."
- **SEG-08, add:** "When a 'No, it was one drive' answer matches the place where the loop would be split (REV-08's match), the loop stays one trip."
- **DIST-06, change** the one-item sentence: "... a SEG-03 or SEG-06 item when it has one that is open, otherwise one DIST-06 item, also after
  'Yes' and where raw points measured the gap; none when another DIST item or SEG-13 (d) already asks about the distance."
- **DIST-09, replace "Open: ...":** "A SEG-03 or SEG-06 item is not about the distance, so a road distance leaves it open; after 'Yes' and an
  accepted road distance the trip has neither item and can enter the IRS log."
- **VEH-04, add:** "'Yes, in my car' counts as SEG-12's own-car answer: the drive is never silently a taxi."
- **REV-05:** remove SEG-03, SEG-06 and SEG-09 from the two lists of rules with no answer; add their answers and the texts of section 6.
- **REV-06, add** SEG-03, SEG-06 and SEG-09 to the items without a default. SEG-08 keeps "Yes, keep the stop" as its suggested answer.
- **REV-08, add:** "`drove` (only on SEG-03, SEG-06 and SEG-09, always there, with a position) holds the answer to 'did you drive?'. It is read
  by the timeline build, never by the last step." `noStop` is allowed on SEG-08 too. Then the lost answer of 5.4.
- **STO-02, add:** "`drove` is part of the answer, not of the key. Saving one deletes older ones about the same time that apply to nothing now."

## 4. Data

`KeptAnswer` (src/core/pipeline.ts:42) gains `drove?: 'car' | 'other' | 'none'`; `KEPT_RULES` gains the three rules.

| Button | Stored `kept` answer |
| --- | --- |
| "Yes, in my car" | rule, start, end, position, `drove: 'car'` |
| "Taxi, another vehicle or on foot (no miles)" | the same, `drove: 'other'` |
| "No, I did not go anywhere (no miles)" | the same, `drove: 'none'` (not on SEG-09) |
| SEG-08 "Yes, keep the stop" / "No, it was one drive" | as today / `noStop: true` |

- **Key:** the item's own rule, start, end and, new on these items, `key.position`: where the movement starts. The match is `keptKeyMatches`
  (2 min, 200 m; segment-google.ts:89); an answer is about its closest item only (`itemOf`); of several about one item the closest in time, then the latest. The position tells apart two gaps of no length around a short stop.
- **Shape** (src/storage/vaultFile.ts:104): `drove` is required on the three rules and refused elsewhere; `none` is refused on SEG-09. So no
  plain `kept` answer can close such an item. No migration; older vault files stay valid. An older app refuses a newer file, as with every new answer.
- `Review` gains `moved?: true` (5.3), `ask: 'lost'` and `about.kind: 'kept'` (5.4). `WTrip` gains `denied?: true` and `guessed?` (time ranges), dropped at the end. `NoStop` carries its rule (SEG-07 or SEG-08).
- `PIPELINE_VERSION` goes up. History removal and cleanup leave these answers alone, as every answer.

Why not the `drives` kind: its answers match any Google drive within 2 min, so a gap of no length could make a short drive next to it a taxi.
Why not vehicle answers: they apply to drives only, and a short gap is none.

## 5. Algorithm

`runPipeline` splits off the `drove` answers, as `noStops` (pipeline.ts:109), and passes them to `buildTimeline`. Each rule reads its answer
at one step. An applied answer closes the item, leaves the evidence "SEG-03: your answer: ..." and records rule and key in `closed`, so the
row shows it with Undo (`undoRows`, src/worker/days.ts:342). `finish` must now copy `closed` (segment.ts:1842).

### 5.1 Where each answer applies

1. **SEG-06: where the piece becomes a trip** (segment-google.ts:732), before D-37 (1) joins it.
   - `car`: it joins as today. Its SEG-06 item closes and its time is recorded in `guessed`, which joins and splits carry the same way and
     `routeUnknownOf` (distance.ts) reads like the item. The miles are those from before the answer.
   - `other`, `none`: mode `other`, route null, `denied`. A denied piece joins nothing, so a zero-length stop lies between it and a drive (SEG-02).
     Google drives around it keep their own distances; only the piece's estimate goes.
   - In a silence the car moved across, a denied piece still stands for that move, else SEG-13 (d) would build the denied drive again. So the piece
     stays a drive marked `denied` until step 2, which gives it mode `other`; the SEG-13 (d) code needs no special case.
2. **SEG-03: one step after `stitch` and `placeOwed`**, before the order events (segment.ts:1351). A gap trip always lies between two stops, so a new
   mode touches no other trip, and neither the joins nor SEG-13 (d) change.
   - `car` on a drive: mode, times and distance stay; the item closes and `guessed` holds the trip's time.
   - `car` on `other`: mode `drive`. Raw points that show the move measure it, else route `DIST-06` (straight line). With no time between the stops it
     takes time by SEG-16, with the code of `gapTrip` (:462), moved into one function.
   - `car` on a walk with this question (`driveToCamera`): it becomes a drive as the function's other walks do (:554), keeping its times.
   - `other`, `none`: mode `other` (a walk stays a walk), route null, no distance.
3. **SEG-09: in `finish`, moved before the SRC-07 loop** (segment.ts:1695), so a file question still makes the drive wait. `car`: mode `drive`, measured as any
   Google drive (DIST-01 to DIST-08), whose own items ask when in doubt. The answer is read also when no order event is near any more.
   It is not joined to a drive next to it: the stop at its end holds an order event. Joined to a known movement of mode `other` (D-37), the trip records the untyped
   time (`WTrip.untyped`); the question is about it alone, and only "Yes" cuts it out (`cutUntyped`), so nothing changes without an answer.
   Where an order event had split that time, the stop's place is a guess, so each piece asks about its distance (`WTrip.estimated`).
4. **SEG-08: in `splitLoop`**, after the nearest point is chosen: a matching `noStop` returns no split. The next nearest point is not tried, since the
   user said it was one drive. Another place chosen after an import is a new question.

After this the usual steps run once: events (EVT-02 splits a confirmed gap as any drive), SEG-05 carry (to the next drive that counts), distances,
vehicles, sessions, offers, road distances, categories. So a confirmed drive gets a category, vehicle and purpose as any other; a denied one gets none.
Stops are the same, so sessions are, except where SEG-16 moves a stop's edge.

### 5.2 The distance after "Yes"

`measureInto` (distance.ts) asks for each trip with `guessed` time: if the trip still has an open SEG-03 or SEG-06 item, that one stays alone; else if a DIST rule or SEG-13 (d)
raised one, that one stays; else one DIST-06 item with the trip's own range and today's text ("... its distance is estimated at D ... Is it right?").
It carries "Check by road". #433 adds "Keep D" there.

### 5.3 When "No, I did not go anywhere" is withheld

When the item's time, ends included, touches a silence whose fixes are over 150 m apart (`carMoved`, segment.ts:452), whatever a SEG-12 answer made of it. The build
sets `moved` and the camera text. Three places read this one fact: the queue leaves the button out; `applyAnswer` (src/worker/queue.ts:479) refuses `none`;
the build does not apply a stored `none` (from an import, or from before the camera files came). The question is then asked again (section 6).

`applyAnswer` also refuses any `drove` answer with no open item of the same rule and key in the current results.

### 5.4 Answers that no longer match

- **`car`, `other` or `none`, and the gap changed by over 2 min or 200 m:** the app asks again. The old answer stays under "Your answers" with Undo.
- **`car`, and the camera now shows the car standing:** the camera wins (D-19), no miles. An accepted road distance raises DIST-09's item.
- **`other` or `none`, and there is a drive now** (new Google or camera data): never counted silently. At the end of `runPipeline`, on the final drives and vehicles (`lostDenials`), a denial that closed nothing
  goes to review on each drive that shares over 2 min, or over half of the shorter one, with it; a denial of no length when it lies in the drive.
  Drives that wait (SEG-12, SRC-07) or have an open SEG-03 or SEG-06 item are left out: they count nothing yet; so are drives with an own-car or VEH-03 answer. This follows CLS-13's lost answer and needs no separate REV-07 check.
  One item per denial, shown once. "Yes" replaces the denial with `car` under the same key. "No" stores a VEH-03 answer `other` for the named drives (`Review.named`: one per run of them with no other drive between);
  the denial stays, and no longer asks about them. For a recorded drive REV-07 (c) then asks once more, as today.
- **A category, vehicle or road answer on a drive that is denied later** matches no drive: their own items say so (CLS-13, VEH-03, DIST-09).

One answer per movement: the three share a key, so a new one replaces the old. Saving also deletes older stored answers about
the same item (its closest match, open or `closed`), and no other: one about no item of now may be about a drive that waits. A waiting answer to a lost denial can be
changed or undone whole (`Offer.also`, `StoredAnswer.undo`). Undo deletes the row; the next run asks again.

## 6. Texts

RANGE is `rangeIn`; D is the straight line of the movement; the item starts with its date and time.

| Case | Question |
| --- | --- |
| SEG-03, SEG-06 | "Your timeline has no record RANGE, but you moved D. Did you drive?" |
| SEG-03, no time between the stops | "Your timeline jumps D from one place to another at TIME. Did you drive?" |
| SEG-06, visits cover all of it | "Your timeline shows you at a stop RANGE, but its points then are D apart. Did you drive?" |
| Camera (`moved`), also on a walk | "Your car moved D between TIME and TIME while the camera was off, and Google shows no drive RANGE. Did you drive then?" D and the times are the silence's, so this is true beside other drives too |
| Camera, with a stored `none` | the same, then "You said that you did not go anywhere." |
| `car`, and SEG-16 finds no time | "You said that you drove here, but the stops on both sides leave no time for a drive, so its D is not counted." |
| SEG-09 | "Google shows a movement RANGE (D) but not how you moved. Did you drive?" D is Google's distance, else the straight line |
| SEG-08 | "This round trip passed PLACE at TIME. Did you stop there?" PLACE is "your home" or the label |
| Lost denial | "You said that you did not drive your car (did not go anywhere) RANGE, but the app now shows your car driving RANGES. Was it your car?" |

| Case | Buttons, in this order |
| --- | --- |
| SEG-03, SEG-06 | "Yes, in my car"; "Taxi, another vehicle or on foot (no miles)"; "No, I did not go anywhere (no miles)" unless `moved` |
| SEG-09 | "Yes, in my car (miles can count)"; "Taxi, another vehicle or on foot (no miles)" |
| SEG-08 | "Yes, keep the stop" (suggested); "No, it was one drive" |
| Lost denial | "Yes, it was my car (replaces my old answer)"; "No, a taxi, another vehicle or on foot (no miles)" |
| Stored `none` with `moved`; `car` with no time | the other answers, and "Remove my answer" |

- **Waiting:** "Your answer: BUTTON (not applied yet)" with Undo, by `buttonWords` (src/app/rowAnswers.ts:29): `CHOICE` gains `drove`.
- **Saved** (row and "Your answers", `describe` in src/app/ItemAnswers.tsx): "BUTTON: times". SEG-08 uses SEG-07's words, also for an old "Leave as computed".
- **Bulk:** no `approve` on the three rules or the lost denial. SEG-08 approves only the stop as computed.

## 7. Edge cases

- **Two SEG-06 items on one trip:** each is answered alone. One "Yes" and one open: the open item stays, and the DIST-06 item comes after the second answer.
- **Lost movement joined to a recorded drive** (open silence). Denied: run, zero-length stop, movement, zero-length stop, run; the runs keep their track. "Yes": one trip,
  DIST-07 (d), and its own item if it raises one.
- **A gap of no length and "Yes":** SEG-16 gives it at least 90 s. The answer matches the times from before that, so it matches on every run. The road answer is keyed to the new times.
- **An event inside a gap:** both parts carry the question while it is open. Confirmed, both are drives; each part of unknown route has one DIST-06 item (as today, distance.test.ts:352).
- **Road distance accepted before "Yes":** the next run raises the DIST-06 item and the road answer resolves it.
- **Undo of "Yes" after a road distance:** a gap that is a drive keeps it, with SEG-03 open; an `other` one gives DIST-09's "No drive of your car" item.
- **A rejected SEG-07 stay on a loop:** as design 0048; SEG-08 may still ask about another place.

## 8. Test plan

tests/core/drove.test.ts (also every item of every synthetic day with every answer) and tests/worker/queue-drove.test.ts. `checkTimeline` is empty in every case.

- **Miles:** (1) "Yes" on a SEG-03 drive and on SEG-06, alone and joined to a Google drive: same miles, only the item changes. (2) Google drive, denied piece, Google drive:
  miles are the two Google distances. (3) 600 m gap and the home exception with "Yes": the straight line, in a drive with time. (4) SEG-09 "Yes": Google's distance.
  (5) SEG-08 "No": the whole DIST-02 distance, equal to the sum of the two parts. (6) A carry before a denied drive goes to the next drive.
- **Main path to the log:** "Yes", then a road answer: no open item, in the IRS log. "Yes" alone: not in it. Road alone: not in it.
- **Critical failure path:** a denial, then new Google data, then a camera run over it: item, not in the log; both buttons. The same with a denial of no length.
- **Neighbors:** every SEG-13-moved-* case with one item answered: all other trips and items are unchanged, except zero-length stops at a denied piece and edges SEG-16 moves.
- **`none`:** no button, refused by the save, not applied by the build when `moved`. Offered after a silence with fixes 150 m apart or less.
- **No misapplying:** a zero-length gap next to a drive under 2 min; two gaps around a 1 min stop.
- **Worker and vault:** offers and texts per case; no approve; one key; older answers deleted; Undo; shapes; old vault file loads. `car` with no vehicle in use: VEH-04 asks.
- **App:** waiting and saved words. Update queue.test.ts:112, :160 and :188, which expect no answer.
- **Golden:** no change in miles or rules, only texts and `key.position` (golden runs carry no answers).

## 9. Steps by file

1. src/core/pipeline.ts, src/storage/vaultFile.ts: `drove`, rules, shapes, input, version.
2. src/core/segment-google.ts: item texts and keys, SEG-06, SEG-08, the shared SEG-16 function, `driveToCamera`.
3. src/core/segment.ts: `ctx` test for `moved` (from `rangeRuns`), the SEG-03 step, `stitch` guards, SEG-09, lost denials, `closed`. src/core/distance.ts: 5.2.
4. src/core/vehicles.ts:408 and :432: read the own-car evidence of these rules too.
5. src/core/answer-words.ts, src/worker/queue.ts (offers before the REV-08 branch at :212, `applyAnswer` checks and deletes, `ONE_PER_KEY`), src/app/ItemAnswers.tsx, rowAnswers.ts, itemText.ts.
6. docs/spec/RULES.md with section 3; LEGACY_MAP.md needs nothing.

## 10. Questions for Kirill

None. Readings of D-107 to check in review: after "Yes" the distance is asked also where raw points measured the gap (5.2); "No, it was one drive" keeps the
whole loop, not only that place (5.1); a denial that meets a new drive asks again, as CLS-13 does (5.4).

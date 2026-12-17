# 0048. "No stop here" on a SEG-07 stay

Issue #237 (feature). Follow-up of #228 Q4; Kirill decided on 2026-12-17 to add the answer
(D-68 (6)). Builds on designs 0020 (answer keys), 0027 (`kept` answers, REV-08), 0045 (answers
in the day view) and 0046 (stays at known places). Rules: SEG-07, SEG-08, REV-05, REV-06,
REV-08, STO-02.

## 1. Context

Since design 0046, SEG-07 finds many more stays inside Google drives (about 0.5 per drive day).
Each becomes trip → stop → trip with a SEG-07 review item. The only answer is "Leave as computed"
(REV-08, `KEPT_RULES` in src/core/pipeline.ts:31; the offer in src/worker/queue.ts:142-147).
A wrong stop splits a drive and can change its category, and the user cannot undo the split.

Where it happens today:

- `splitDwell` (src/core/segment-google.ts:760-811) collects (a) and (b) periods, keeps the
  longest, and splits the drive through `splitTrip` (:166). The item key is the stop's start,
  end and mean position (:809).
- `buildGoogleRange` (:584-590) runs `splitDwell`, else `splitLoop` (SEG-08), on each drive, then
  SEG-15 on every piece (:592-596).
- `kept` answers match an item by rule, start and end within 2 min, position within 200 m
  (`keptMatches`, pipeline.ts:66-69), and are applied as the pipeline's last step (:122-129).
- The vault key of a `kept` answer is rule/start/end/lat/lng (src/storage/vault.ts:225); the
  shape check is src/storage/vaultFile.ts:96.

What v1 did. SEG-07 is v1's Stage 6.4 (classifier/final_polish.py:383-740; tests
`test_dwell_split::test_find_dwell_run_detects_sparse_real_dwell_despite_424m_gap` and
`::test_brief_traffic_light_stop_does_not_split_leg`, per docs/spec/V1_TRACE.md:38). v1 had no
answer for a wrong dwell split; its corrections were `user_override` flags on rows, which
STO-02 replaced. v1 was not readable from this session; V1_TRACE.md is the reference.

## 2. Goal and non-goals

Goal: a SEG-07 item offers "No stop here". The answer is stored in the vault and, on every
recompute, SEG-07 does not make that stop, so the drive stays one trip and is measured as one
(its original distance).

Non-goals: the same answer on SEG-08 items (section 8); any change to SEG-07's thresholds;
answers for other stop items.

## 3. Rules

- **SEG-07 (clause added).** A period that matches a "No stop here" answer (REV-08's match:
  start and end each within 2 min of the answer's, mean position within 200 m) does not count.
  The longest of the other periods counts, as before. A (b) period that overlaps a rejected (a)
  period still does not count. A drive left whole because of a rejection gains the evidence
  line "SEG-07: no stop for the stay of N min from START to END, by your answer (No stop here)" (UTC, ISO; it names the stay, since a later rule may split the whole drive).
- **SEG-08 (clause added).** Waypoints inside a stay SEG-07 rejected are not candidates; the window is the union of the rejected period and its answer's start to end, so SEG-08 never puts back the stop the user rejected. An answer that matches no period blocks nothing: `splitDwell` hands `splitLoop` only the periods it actually rejected.
- **REV-08 (changed).** SEG-07 stays in the list: "Leave as computed" still changes no miles.
  A SEG-07 item also offers "No stop here", stored as a `kept` answer with `noStop: true`.
  The last-step REV-08 match reads only answers without `noStop`.
- **REV-05 (reading added).** SEG-07 items offer "Leave as computed" and "No stop here".
- **REV-06 (reading added).** Bulk approve on a SEG-07 item stores "Leave as computed", never
  "No stop here".
- **STO-02 (reading added).** `noStop` is part of the answer, not of the key. "No stop here" and
  "Leave as computed" for one item share a key, so saving one replaces the other.

No new rule ID: the behavior is SEG-07's own clause, and the answer is a REV-08 answer.

## 4. Data

- Core: `KeptAnswer` (src/core/pipeline.ts) gains `noStop?: true`, allowed only with rule
  `SEG-07` and a position.
- Pipeline input: `buildTimeline`'s `answers` gains `noStops` (the `kept` answers with
  `noStop`), passed to `GoogleCtx` beside `drives`.
- Vault: same kind (`kept`) and same key (rule/start/end/lat/lng). The shape check accepts the
  optional `noStop: true` only with rule `SEG-07` and a position. No migration; older vault files
  stay valid.
- Working DB: no new table. `PIPELINE_VERSION` 17 → 18 (new input changes the output).

## 5. Algorithm

1. The queue (`offersOf`, src/worker/queue.ts) gives a SEG-07 item two offers: "Leave as
   computed" (`approve`, unchanged) and "No stop here" (the same value plus `noStop: true`).
2. The pipeline splits `answers.kept` into REV-08 answers (no `noStop`) and rejections, and passes
   the rejections to `buildTimeline`.
3. In `splitDwell`, after collecting periods and dropping (b) periods that overlap any (a)
   period, drop every period whose start, end and mean position match a rejection. The longest
   left becomes the stop. If none is left and a rejection matched, the drive is returned whole
   with the evidence line (so the reason is on the trip).
4. In `splitLoop`, skip waypoints whose time lies inside a rejection's start to end.
5. SEG-15 then runs on the whole drive as on any drive. DIST-05 and DIST-11 see no split: the
   drive is measured as if SEG-07 had found nothing.
6. One matcher: the REV-08 match (2 min, 200 m) becomes one exported function used by SEG-07,
   SEG-08 and the REV-08 step.

Cost: periods per drive × rejections; both are small.

Why here and not later: SEG-07 never builds the stop, so the stop → trip → stop sequence is
right by construction and no pass joins trips afterwards (CLAUDE.md rule 4).

Confidence: the drive keeps the confidence it had before SEG-07 (Google's 0.8). Evidence: the
SEG-07 line above; it names the answer.

## 6. Edge cases

- **The stay changes after a later import or a threshold change.** If its start or end moves
  more than 2 min, or its mean moves more than 200 m, the rejection no longer matches: SEG-07
  makes the stop again with a new item. A longer stay that overlaps the rejected one is a new
  fact and asks again (as REV-08 and D-47 (3) do). The old answer stays.
- **An answer that matches nothing** (the drive now comes from the dashcam, SEG-11; history was
  removed; the stay moved) does nothing, makes no item, stays in the vault and is listed with
  Undo on the Review page (STO-02, REV-08).
- **Two stays in one drive.** Only the longest counts. After the user rejects it, the next
  longest becomes a stop with its own item. Each is answered on its own.
- **(a) rejected, overlapping (b).** The (b) period stays excluded by the (a) overlap clause, so
  the same stay never comes back under the other kind.
- **SEG-08 on the whole drive.** An answer that matched no stay blocks no waypoint. It may still split a loop at another known place on the path,
  outside the rejected stay; that is a new item.
- **Other rules on the whole drive.** EVT-02 and EVT-07 still split at an order event inside the
  stay; CAN-04 may now see a detour; classification runs on the whole drive. These are computed
  with their own items; the answer suppresses only SEG-07's (and SEG-08's) stop there.
- **Undo.** Deletes the row; the next recompute splits the drive again and the item returns.
- **Changing the answer.** The stop is gone, so the item is gone; to change, Undo first.
  "Leave as computed" → Undo → "No stop here" works the same way. Same key, so a stored one is
  replaced, never duplicated.

## 7. Test plan

Fixtures: new cases in tests/fixtures/synthetic/SEG-07-known-place.json and a new
tests/fixtures/synthetic/SEG-07-no-stop.json (loop through home with a stay; two stays in one
drive). The day scenario helper (tests/helpers/dayScenario.ts) gains `noStops` (minutes and a
position).

- **Main path** (segment.test.ts): case 1 of SEG-07-known-place with a rejection at the item's
  key: pattern S T S, one trip from at(0) to at(60), no SEG-07 item, the evidence line present,
  SEG-01 invariant holds.
- **Failure path**: the same rejection with start moved 3 min: the stop and its item come back;
  in pipeline.test.ts the answer stays in the input untouched and resolves nothing.
- **Miles regression**: (1) "a stay at home with Google's distance trusted": the joined trip
  is 6000 m, equal to the two split pieces' sum; (2) case 1: the joined trip's distance equals
  the measure of the same drive when SEG-07 finds nothing (a fixture variant with the stay's
  points, but no period: for example the drive's points unchanged and the home label moved
  away, checked to leave no (b) period). The trip has no `whole` record and no standing time.
- **SEG-08**: a loop through home with a rejected stay: no SEG-08 stop at home.
- **Two stays**: the longer rejected; the shorter becomes the stop.
- **Queue** (tests/worker/queue.test.ts): a SEG-07 item offers ["Leave as computed",
  "No stop here"]; approve is "Leave as computed".
- **Vault** (tests/storage/vaultFile.test.ts): `noStop` accepted on SEG-07 with a position,
  refused on other rules; the key equals the "Leave as computed" key.

Golden impact: none. Golden runs have no answers.

Code the implementer touches: src/core/pipeline.ts, src/core/segment.ts (BuildInput, ctx),
src/core/segment-google.ts, src/storage/vaultFile.ts, src/worker/queue.ts,
src/app/ItemAnswers.tsx (`describe`: "No stop here: <time range>"), and the tests above.
src/storage/vault.ts needs no change (same key).

## 8. Open questions

Both follow-ups are answered:

1. **The same answer on SEG-08 items** (a zero-duration stop on a round trip). Kirill 2026-12-17: not now. Options considered: (a) leave
   SEG-08 with "Leave as computed" only; (b) add "No stop here" there too, with the same
   mechanism. Recommendation: (b) in a separate issue if wrong SEG-08 splits show up on golden
   data; the code change would be small (one more rule in the check).
2. **Undo on the day-view row.** Kirill 2026-12-17: Undo is shown on the joined trip's row in the day view as well as on the Review page ("No stop here: <time range>" and an Undo button). The worker matches each stored answer to the drive trip that carries the SEG-07 "(No stop here)" evidence line and holds the middle of the answer's stay (`noStopRows` in src/worker/days.ts, sent in the day detail); an answer that matches no trip is on the Review page only.

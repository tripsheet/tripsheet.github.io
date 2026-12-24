# 0073. One answer for distances that are only a low estimate

Issue #472. Rules: DIST-04, REV-05, REV-06, REV-08, STO-02. Decision: D-110 (changes D-107 (7)). Builds on designs 0057, 0060, 0072.

**Status: accepted** (Kirill's answer of 2026-12-24, option a).

## 1. Goal and non-goals

- Goal: close in one go the DIST-04 questions that ask only because the route has too few points. No miles change; the drives leave review.
- Not here: bulk routing (D-22), a list by likely gain (D-32), a new threshold, a "keep" button on a single item without a road check.

## 2. Which drives

`Review.low` is set by DIST-04 when too few points is the only reason. `lowDistance` (src/core/road.ts) adds that the trip has no other
item about its distance (DIST-06, DIST-07 d, DIST-08, SEG-13 d, a stale road answer). Other questions do not matter: they stay open.

## 3. Data

- A `kept` answer per drive: `{ rule: 'DIST-04', start, end, meters }`. No new kind and no migration; an older app refuses a newer file, as with every new answer.
- One row per drive, not one for the batch: each has its own Undo, new imports add drives without touching old answers, and a changed drive reopens alone.
- `PIPELINE_VERSION` 65.

## 4. Applying

`applyKeptDistances` runs at REV-08's step, the last one, so an answer cannot move a split, a session or a category: while those are decided the question is still open, as before.
Each answer goes to the closest matching drive. Same shown distance and still `low`: the item closes, evidence is added to the distance, confidence stays 0.5
(nobody checked it). Otherwise the item stays and names the old distance (D-47).

A road answer (DIST-09) is applied earlier and removes the DIST-04 item, so it wins; undoing it brings the kept distance back.

## 5. Saving

The worker refuses a value that no drive offers now (times and exact meters), so the page cannot keep a doubtful ratio or another distance.
A new answer deletes older DIST-04 answers over the same drive.

## 6. Screen

- Review page: the button covers the items shown (the filters apply) with no waiting answer. It opens a confirmation with the count, the miles and what it means; the same list is saved.
- "Your answers": one line, "Keep the app's distance, without a road check: N drives (X mi)", with one Undo for all; the work day filter narrows it. The day view has Undo per drive.
- An answer that closes nothing now (the drive changed, is gone, or has a road distance) is left out of that line and listed alone, marked "not used now", with its own Undo.

## 7. Measured on the full private dataset (no saved answers)

1,230 DIST-04 items; 1,166 only because of too few points; 1,152 drives in the answer (14 have another distance question). With the answer applied no row changed
its miles, times, mode or category, and none of the 1,152 stayed open.

## 8. Tests

tests/core/road.test.ts and distance.test.ts (closing, doubtful ratio, changed distance, closest drive), tests/worker/road.test.ts (log in and out, refusal,
replacement), tests/storage/vaultFile.test.ts (shape), tests/app/itemText.test.ts (texts).

# 0066. Saved gap and file-choice answers with Undo on their day-view rows

Issue #257 (feature), the follow-up of design 0052 (section 8, Q2). Rules: REV-05 (reading added);
SEG-12, SEG-17, SRC-07, STO-09 (read, unchanged). Decision: D-75.

## 1. Context

Every saved answer about a stop or a trip is shown with Undo on its row (D-75). Two kinds are not:
`drives` (SEG-12) and `stretches` (SRC-07). The worker cannot find their rows from the answer alone:
matching a SEG-12 answer to its Google drive needs the Timeline facts, and an answered stretch leaves
no trace on items.

Since SEG-17 (design 0067), an answer that is not applied has an item about it, with Undo, on some
row. What is left are the answers that apply.

## 2. Goal and non-goals

Goal: each saved gap and file-choice answer is shown with Undo on one row.
Non-goals: a Change control on the row (the Review page has it), new wording, the kinds D-75 keeps
on the Review page, any change to how answers apply.

## 3. Design

The pipeline's last step, `answerRows` (src/core/answer-rows.ts), reads the final timeline and gives
one `{ kind, start, end, seq }` per answer, as `fuelPayments` does (design 0065); `start` and `end`
are the answer's vault key. It changes no item.

- **SEG-12.** The first that exists:
  1. the first item with an open question about the answer (SEG-17 (7), REV-07);
  2. the trip of the answered kind (own car: a drive) that shares the most time with the Google drive
     the answer is about (`driveAnswer`) and in which that drive has a say (SEG-17 (2));
  3. the item that shares the most time with it: the stop that stayed, or a recorded drive that the
     answer does not decide.

  An answer about no Google drive of now can still decide a recorded drive or a move (SEG-17). It is
  placed by step 1, or by step 2 with its own time on a trip whose evidence says it was answered
  (an own-car one not where an own-car answer about a drive of now explains that evidence).
- **SRC-07.** `mergeTimelines` puts the deciding answer's range on the stretch
  (`ConflictStretch.answer`). The row is the stretch's first drive trip, else its first item: where
  the open item was.
- Worker: `undoRows` places the two kinds by `answerRows`. The UI block of design 0052 shows them; it
  skips an answer whose Undo an open item on the row already has (`undoHidden`, src/app/rowAnswers.ts).
- `PIPELINE_VERSION` goes up: there is a new output. No vault change, no new table.

A first version recorded, inside the builder, the time each answer decided. It was dropped when
SEG-17 rewrote those paths: reading the result needs no hook in the builder, so it cannot drift from it.

STO-09: `sameOutcome` ignores the rows of `stretches` answers, as it ignores answered stretches: the
file that lost must stay removable.

## 4. Edge cases

- **The losing file is removed (STO-09) after a later import**: no stretch is left, the answer
  decides nothing, and it is on the Review page only.
- **An answer over several rows**: a split drive's longest part; the first drive of a stretch.
- **Saved but not applied yet** (STO-16): the open item shows it; a changed answer keeps its row,
  marked as pending.
- **A drive re-segmented by a new export**: the old answer matches nothing and has no row.
- **VEH-03 changed the mode of an own-car drive**: step 3 finds the trip by its time.

## 5. Tests

tests/core/answer-rows.test.ts: the SEG-12 steps, both file choices, answers that match nothing, and
over every SEG-12, SEG-17 and REV-07 fixture case: each answer about a Google drive has one row, and an open
item about it is on that row. tests/worker/days.test.ts: placement on the day's rows.
Golden impact: none (golden runs have no answers).

## 6. Open questions

None: placement was settled in the issue.

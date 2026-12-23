# 0066. Saved gap and file-choice answers with Undo on their day-view rows

Issue #257 (feature), the follow-up of design 0052 (section 8, Q2). Rules: REV-05 (reading added);
SEG-12, SRC-07, STO-09 (read, unchanged). Decision: D-75.

## 1. Context

Every saved answer about a stop or a trip is shown with Undo on its row (D-75). Two kinds are not:
`drives` (SEG-12) and `stretches` (SRC-07). The worker cannot find their rows: a SEG-12 answer is
matched to a Google activity or a camera run, which the build then merges, splits and trims, and an
answered stretch leaves no trace on items.

## 2. Goal and non-goals

Goal: each such answer that applied is shown with Undo on the row it acts on.
Non-goals: a Change control on the row (the Review page has it), new wording, the kinds D-75 keeps
on the Review page.

## 3. Design

The core records where an answer applied as a **time span**, and one function reads the row from the
final timeline, as `fuelPayments` does (design 0065). A field on items (as `closed`, design 0052)
would have to survive every merge, split and absorption after the point where the answer applies;
a span needs none of that, because the final items tile time (SEG-01).

- `buildTimeline` returns `answerSpans`: `{ start, end, answer, made }`, `made` being the trip mode
  the answer gave, or `stop`. Four places add one:
  1. `buildGoogleRange`, for each answered Google drive: cases (a) and (c), (b) answered own car,
     a drive over a whole standing range, and a drive outside dashcam time;
  2. case (b) answered taxi or other: the silence, `stop` (the stop stays, the question is closed);
  3. every answered drive of case (c) and (b) own car, where its stretch is made: another Google
     drive may win its time (SEG-02). When another answered drive already holds part of its time,
     the span is that part, so the answer is shown on the trip there;
  4. a camera run a taxi or other answer applies to (REV-07 c).
- `mergeTimelines` puts the deciding answer's range on the stretch (`ConflictStretch.answer`).
- `answerRows(items, spans, stretches)` (src/core/answer-rows.ts), the pipeline's last step, gives
  one `{ kind, start, end, seq }` per applied answer; `start` and `end` are its vault key.
  - SEG-12: the first item of the kind made that shares time with the span; with none (SEG-05
    absorbed the trip, or VEH-03 changed its mode), the first trip there, else the first item.
    Several spans: the best match wins, then the earliest row.
  - SRC-07: the stretch's first drive trip, else its first item: where the open item was.
- Worker: `undoRows` places the two kinds by `answerRows`. The UI block of design 0052 shows them;
  it skips an answer whose Undo an open REV-07 item on the row already has (`undoHidden`,
  src/app/rowAnswers.ts).
- `PIPELINE_VERSION` 26 → 27: the output changes. No vault change, no new table.

STO-09: `sameOutcome` ignores the rows of `stretches` answers, as it ignores answered stretches: the
file that lost must stay removable.

## 4. Edge cases

- **The losing file is removed (STO-09) after a later import**: no stretch is left, the answer
  decides nothing, and it is on the Review page only.
- **An answer over several rows** (a drive split at a stop, a stretch over two days): the first row.
- **Saved but not applied yet** (STO-16): the open item shows it; a changed answer keeps its row,
  marked as pending.
- **An answer that matches nothing** (an activity re-segmented by a new export): no row.
- **A drive over recorded standing that reaches at most 3 min into a moved silence**: the answer
  builds the drive (#304), so it is on that trip.
- **A second reading of a silence** (SRC-07 left open, #322; the SEG-13 d test joins): it records its
  spans in a list of its own, which is dropped, so it adds no row.

## 5. Tests

tests/core/answer-rows.test.ts: each SEG-12 path, both file choices, answers that match nothing.
tests/worker/days.test.ts: placement on the day's rows; another day's row and no row.
Golden impact: none (golden runs have no answers).

## 6. Open questions

None: placement was settled in the issue.

# 0080. An answer about a part of a cut drive stays with that part

Issue #487, points 1, 4 and 5. Rules: CLS-13, CAN-07 (d), EVT-08. Builds on issue #458 (`Stop.cancels`).

**Status: accepted** (order agreed with Kirill on 2026-12-29, in the issue).

## Context

"Personal stop" splits the dash, and the split lets an offer point cut a drive in two (EVT-08). Answers are stored by the times of the drive
they were given on. Three things went wrong:

1. An answer on the first part also matched the whole drive when the rest was under 2 min (CLS-13's tolerance). The split was taken back
   and the drives around it were business again without a question.
2. (Point 4) With two "Personal stop" answers in one window, "Cancelled order" on the first was stored for the last part only, so the stop was
   asked again when the other answer changed.
3. (Point 5) Until the next run the parts did not show the "Cancelled order" stored for the whole drive, and another category given there raised a CLS-13 question.

## Decision

- **A part is told from the whole by its cut, not by a tolerance.** EVT-08 cuts exactly at the offer text's time, which never moves. So an answer
  that starts or ends exactly at an offer inside the drive is about a part. Each drive carries those times (`Trip.offerTimes`), and `answerMatches`,
  which the run, the queue and the day view share, reads them. If the split is gone, the answer is a lost one and asks (CLS-13). Holds for every
  category, and for a road distance in EVT-08's test. No stored answer changes, so answers saved earlier are read correctly too.
- **`Stop.cancels` is set whatever other stops of the window say.** "Cancelled order" is about the drive into its stop. Another "Personal stop"
  keeps the other drives of the window personal.
- **While an answer about the whole drive waits for the next run, its parts show it** and offer categories for the whole drive (`wholeDrive`), so
  a change replaces the one answer.

## Consequences

- Point 4 changes miles in its own case only: the first part of that drive is business as soon as "Cancelled order" is given, not after the stop is asked again. An answer
  of the user's own on that part is replaced too, as for a single stop (issue #458).
- A category picked on a part while an answer about the whole drive waits is about the whole drive; the button does not say so.
- A road distance accepted on a part under 2 min and 200 m short of the whole still applied to the whole drive once the split is gone (DIST-09). Too low, never too high; settled in design 0081.
- "Cancelled order" stored earlier for a last part, where the first part is under 2 min, no longer matches the whole drive: it asks once the split is gone.
- An offer text that is no longer imported leaves no cut time, so the 2 min tolerance alone decides, as before.
- The private dataset holds no saved answers, so it cannot show any of this.

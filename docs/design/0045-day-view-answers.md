# 0045. Answers in the day view, with the map in view

Issue #224. Builds on designs 0026 (day view), 0027 (review queue), 0036 (FLX-02 in the day
view) and 0038 ("Not my car?" in the day view). Decisions read: D-47, D-52, D-60. New: D-67
(Kirill, 2026-12-16: Q1 option a, Q2 option b). Rules: REV-05, CLS-13.

## 1. Context

Today the day view shows a row's review items as questions only. Only FLX-02 (design 0036) and
"Not my car?" (design 0038) can be answered there. Everything else must be answered on the Review
page, which has no map; the user then goes back to the day to find where he stopped. Items with no
answer say "No answer is available for this question yet." (src/app/ReviewQueue.tsx:135), which
does not say why or when.

The worker already builds every item's answers: `buildQueue` and `offersOf` in
src/worker/queue.ts give each open item its offers, its Undo list and its day and seq. The day
view only has to show them.

v1: its review screen and map were separate (LEGACY_MAP T6.24, T6.44: "fix a neighbor in place",
marked "Not applicable: v1 review UI"). v1 defines no domain behavior here; this design covers
T6.44's idea. v1 was not readable from this session; the LEGACY_MAP rows are the reference.

## 2. Goal and non-goals

Goals:

1. Every review item on a day-view row offers the same answers as on the Review page (offers,
   Undo, the typed clock offset, the VEH-04 setup link), on that row.
2. Every drive trip offers a category answer (CLS-13) from its row, in review or not, and shows
   the user's answer with Undo.
3. "Next to review" in the day view selects the row of the next open item, across days.
4. Items with no answer say why and when one comes (D-67).

Non-goals: no change to rules, categories, answers, the pipeline or golden figures. No bulk
approve in the day view (REV-06 stays on the Review page). The Review page keeps all its buttons
(D-67, Q2 b).

## 3. Rules

- REV-05, new reading (design 0045, D-67): "An item's answers are the same on the Review page and
  in the day view: on the row that carries it, or, for an item with no row in a work day, under
  the day's other review items; an item outside every work day is answered on the Review page only.
  A row whose item is shown on an earlier row of the same key (design 0033, 5.4) points to that
  row. An item whose rule defines no answer says why: the distance and existence items (SEG-03,
  SEG-05, SEG-06, SEG-09, SEG-13, DIST-*) have no interim answer (D-52 (1)) and say so: SEG-03,
  SEG-06, SEG-13 and DIST-* say the trip stays out of the IRS log until road distance is checked
  (DIST-09, issue #19); SEG-05 says the absorbed miles are not counted until then; SEG-09 says the
  app cannot tell whether it was a drive, so it is not counted as one. The day view's
  Next to review selects the row of the first open item after the selected row, in work-day and
  row order (items with no row after the day's rows), wrapping to the first; it counts the items
  outside every work day and links to the Review page."
- CLS-13, new reading (design 0045): "The day view offers a category answer on every drive trip
  not awaiting a SEG-12 or SRC-07 answer: every category but `unknown` (D-52), the range being
  the trip's start to end. It shows the answer the trip follows (the latest stored answer that
  matches the trip and matches no other drive of the day more closely), with Undo. Saving
  replaces answers as REV-05 says."

No decision changes. D-67 records Kirill's two answers.

## 4. Data

`QueueItem` (src/worker/protocol.ts) gains one field:

```ts
/** REV-05 (design 0045, D-67): why the item has no answer yet, in plain words; null when it has one. */
noAnswer: string | null;
```

`WorkDayDetail`:

- loses `flexOffers` and `otherReviews`: the day view takes both from the queue (one mechanism).
  `otherReviews(work)` stays for `workDays` and `readQueue`.
- gains `categoryRows: Record<number, TripAnswers>` (seq of a drive trip to its category answers).
- `VehicleRow` is renamed `TripAnswers` (`{ offers; answer: { stored; text } | null }`), used by
  `vehicleRows` and `categoryRows`.

`categoryOffers(range)` (every category but `unknown`, labels as today) moves from `offersOf` into
src/worker/days.ts next to `flexOffers` and `vehicleOffer`; the queue and the day use it.

Nothing new in the vault or the working DB. No new request: the day view calls `getQueue()`.

## 5. Algorithm

Worker:

- `buildQueue`: after `offersOf`, `noAnswer` = null when the item has an offer, an Undo or a clock;
  else, for SEG-03, SEG-06, SEG-13 and DIST-*: "Nothing to answer yet. The app cannot check this
  trip's distance until it measures road distance (issue #19). Until then the trip stays out of the
  IRS log."; for SEG-05: "Nothing to answer yet. These absorbed miles are not counted until the app
  measures road distance (issue #19)."; for SEG-09: "Nothing to answer yet. The app cannot tell
  whether this was a drive, so it is not counted as one; an answer comes with road distance (issue
  #19)." Any other rule: "No answer is defined for this question yet."
  (unreachable today; kept as a guard).
- `readWorkDay`: for each drive trip with `awaiting === null`: offers = `categoryOffers(trip)`;
  answer = the latest stored `categories` answer that `answerMatches` the trip and no other drive
  of the day with a smaller offset (as CLS-13's pass in src/core/classify.ts:430-440, which gives
  the trip evidence line CLS-13); text = the category in words. One vault read per day.

Day view (src/app/WorkDays.tsx, src/app/WorkDayList.tsx):

- Load the queue with the index, once per `computedAt`. Answers show only while
  `queue.computedAt === detail.computedAt`; otherwise the questions show without buttons.
- Row items = queue items with this day's key and this seq. Each shows its rule, question and
  `ItemAnswers`. Evidence lines of those items that the row's "Why" lacks (REV-07's camera file
  names) are added to the row's "Why". A review on the row with no queue item at this seq but one
  of the same rule and key on another row says "Answer it on row N" (a button that selects N).
- Category control: "Your category: X" with Undo when `categoryRows[seq].answer` exists and no
  row item already offers Undo of the same key; a collapsed "Change category" with the offers,
  hidden when a row item already offers a `categories` answer (its own buttons do the job).
- Other review items of the day = queue items with this day and seq null, each with its "Why"
  (the item's evidence) and `ItemAnswers`.
- Every tap goes through the existing `send` (one request, full recompute, reload).
- Next to review: a pure helper `nextOpen(items, dayKeys, at)` in src/app/nextReview.ts. Positions
  are (day index, seq; null seq after every row); duplicates merge. It returns the first position
  after `at` (the selected row, else the start of the day), else the first one; null when none is
  open. The button sets `#days/<key>/<seq>` (or `#days/<key>`); the existing hash handling selects
  and scrolls the row, and the map, pinned on a phone (golden.css), highlights it. Label: "Next to
  review (N open)"; disabled with "Nothing to review" at zero. When `queue.unplaced > 0`: "M more
  not in a work day" linking to `#review`.

Shared UI: a new src/app/ItemAnswers.tsx takes `describe`, `keptNote` and `ClockOffset` out of
ReviewQueue.tsx and renders one item's answers: offer buttons, Undo buttons, the clock offset, the
VEH-04 setup link, the kept note, and `noAnswer`. ReviewQueue keeps its filters, Why, Open day,
bulk approve and "Your answers". `VehicleAnswer` becomes `TripAnswer` with a summary label ("Not my
car?" or "Change category"); its "saved for a wider range" note stays for `tripVehicles` only.

Cost: one more `readQueue` per recompute while the day view is open (the Review page already
does one per answer). Moving between days does not reload the queue.

## 6. Edge cases

- An item on several trips with one key (VEH-03, VEH-04, REV-07, SRC-07; design 0033, 5.4): the
  first carrier answers; the later rows point to it.
- A category item and the category control on one row: only the item's buttons show (they include
  "Keep: X" and, for CLS-07, "Keep: cancelled order"; D-52).
- A lost answer (CLS-13 item): Undo comes from the item; the row has no matched answer.
- A REV-07 (a) item on an answered trip: its Keep, Change and Undo show; the control's own Undo of
  the same key is hidden.
- A trip awaiting SEG-12 or SRC-07: no category control (it is not a drive yet); its own item asks.
- A distance item (SEG-03 etc.) on a trip with a category answer: the answer is stored; the trip
  stays out of the IRS log while the item is open, and the item's text says so.
- Two drives within 2 min of one answer: the nearer one follows it (CLS-13 pass), the row too.
- History cutoff (STO-13 i): hidden days and their items are hidden in both lists; Next skips them.
- Stale answer (another tab recomputed): `applyAnswer` refuses with MSG_CHANGED; the day view shows
  "The data changed; try again" and reloads (existing behavior).

## 7. Test plan

Worker (tests/worker/days.test.ts, tests/worker/queue.test.ts):

- Main path: a drive trip not in review has `categoryRows` offers (every category but `unknown`,
  range = the trip's); a put through `applyAnswer` makes the trip CLS-13 with that category, the
  row shows the answer and its key; removing it restores the computed category.
- Failure path: a trip awaiting SEG-12 and a walk trip have no `categoryRows` entry; of two drives
  matching one answer only the nearer shows it.
- `noAnswer`: a SEG-03 and a DIST-06 item get the road-distance text; an item with offers, an
  Undo or a clock gets null.
- The FLX-02 and other-review tests switch from `flexOffers` and `otherReviews` to the queue's
  items for the day (same expected offers and key starts).

App (tests/app/nextReview.test.ts, new): order across days; skips the selected row; null-seq items
after the day's rows; wraps to the first; none open gives null; items with no day are ignored.

Fixtures: the synthetic chains already in days.test.ts and queue.test.ts. Golden impact: none (no
pipeline change, no answers in golden runs).

Files touched: src/worker/protocol.ts, src/worker/queue.ts, src/worker/days.ts,
src/app/ItemAnswers.tsx (new), src/app/nextReview.ts (new), src/app/ReviewQueue.tsx,
src/app/WorkDays.tsx, src/app/WorkDayList.tsx, src/app/days.css, the tests above,
docs/spec/RULES.md, docs/DECISIONS.md, docs/spec/LEGACY_MAP.md.

Untouched: src/core, the vault and working DB schemas, `applyAnswer`, the map component, reports.

## 8. Open questions

None. Q1 (no interim answer for distance items; say why) and Q2 (answers in both places) were
answered by Kirill on 2026-12-16 and recorded as D-67.

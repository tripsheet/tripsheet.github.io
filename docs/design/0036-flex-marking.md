# 0036. Amazon Flex: marking blocks in the day view, and one-tap suggestions

Issue #152. Builds on designs 0015 (FLX-01, FLX-02), 0026 (day view) and 0027 (review queue).

## 1. Context

Amazon Flex has no data source (D-09): the user marks blocks, and the app suggests them from
visits to the Flex station. Without marks, Flex drives are never business miles (FLX-03, D-23).

What exists:

- Core: `flexBlocks` turns marks into blocks (FLX-01, src/core/classify.ts:92); the FLX-02 pass
  puts one review item on the station stop, keyed to the suggested range (classify.ts:543-553;
  `FLEX_SHORT_STOP_MS`, `FLEX_MIN_STOPS` at classify.ts:43-44).
- Vault: marks are `flexMarks` answers, a `TimeRange` keyed `start/end` (src/storage/vault.ts:129,
  146); every save runs the full recompute (STO-03).
- Queue: the FLX-02 item offers "Yes, a Flex block" (a mark, also the REV-06 approve) and "No, not
  a Flex block" (a `kept` answer, REV-08) (src/worker/queue.ts:63-68). The review queue lists
  stored marks with Undo (src/app/ReviewQueue.tsx:27).
- Day view: read-only; review questions are text with no buttons (src/app/WorkDayList.tsx:79).
- Tests: the fixture tests/fixtures/synthetic/FLX-02-suggest.json (3 cases) runs through the
  fixture loop in tests/core/classify.test.ts:33; FLX-01 merging is tested at classify.test.ts:158.

What is missing: a way to make, edit and remove a mark, and to answer a suggestion where the
user looks at the day. v1 had no Flex at all (design 0015, section 1), so there is no v1 code
or test to follow and no LEGACY_MAP entry.

## 2. Goal and non-goals

Goal: in the day view the user marks a block by selecting rows, sees the day's marks with Edit
and Remove, and answers an FLX-02 suggestion with one tap.

Non-goals: no change to FLX-01's or FLX-02's computation, FLX-03, SES-04 or any core code. No
new answer kind, no new protocol request. No bulk approve in the day view (the queue has it).

## 3. Rules

- FLX-01, new reading (design 0036): "In the day view the user taps the first and the last row
  (stop or trip) of a run; the mark runs from the first selected stop's arrival to the last selected stop's departure. A
  selection with no stop is not saved (it would make no block). Edit replaces a mark (remove and
  put in one transaction); Remove deletes it. A mark is a time range (STO-02), so recomputing
  keeps it."
- FLX-02, new reading (design 0036): "The day view shows the item on the station row with the
  suggested range and the same two answers as the queue." The question text is unchanged.

No rule changes its statement; no decision in docs/DECISIONS.md is touched.

Why rows and no separate time inputs: FLX-01 builds a block from whole stops, and the stops
inside any time range are consecutive rows. So every range the user could type makes the same
block as some first-row/last-row selection. Row selection is the time range, with no typing
and no time-zone parsing.

## 4. Data

Working DB and vault: unchanged. Core: unchanged.

`WorkDayDetail` (src/worker/protocol.ts) gains two fields, filled by `readWorkDay`:

```ts
/** FLX-01: the vault's marks that overlap the day's span, by start. */
marks: StoredAnswer[];
/** FLX-02: seq of the station row to its item's answers (the queue's offers). */
flexOffers: Record<number, Offer[]>;
```

To avoid a second copy of the offer logic, the FLX-02 branch of `offersOf` moves into an
exported `flexOffers(r: Review): Offer[]` in src/worker/days.ts (queue.ts imports days.ts already; the other way round would be an import cycle); `offersOf` and `readWorkDay`
both call it (two real uses).

## 5. Algorithm

Reading a day (`readWorkDay`):

1. `marks` = the stored `flexMarks` answers with `start < dayEnd` and `end > dayStart`.
2. For each row's FLX-02 review, `flexOffers[seq] = flexOffers(review)`.

Marking (day view, UI only):

1. "Mark Amazon Flex block" turns on selection mode; the hint says "Tap the first and the last
   row of the block".
2. The first tap selects one row, the second a second row; rows between are highlighted.
   Order does not matter. A third tap starts over. Cancel leaves the mode.
3. Save is enabled when the selection holds a stop; the range is computed by `markRange` (src/app/flexMark.ts). It sends one `answer` request: put
   `flexMarks {start, end}`, with `computedAt` of the shown day.
4. Edit on a listed mark enters the same mode; Save sends remove (old key) + put (new range) in
   one request. Remove sends remove only.
5. Every save recomputes (STO-03); the day reloads as it does today when `computedAt` changes.
   A refused request (old `computedAt`) reloads the day and shows "The data changed; try again".

Suggestions (day view): under an FLX-02 question the row shows "Suggested block 10:05 - 13:40"
(from the item's key, in the vault time zone) and the buttons from `flexOffers[seq]`. A tap sends
one `answer` request with that offer.

Marks list: "Amazon Flex block 10:05 - 13:40" per mark, with Edit and Remove. A mark that
reaches into another day shows its full times in both days.

Cost: one pass over the vault's marks and the day's rows; negligible.

## 6. Edge cases

- Selection of trips only (no stop): Save disabled; FLX-01 would make no block.
- First or last row is a trip: the mark starts at the first selected stop's arrival and ends at
  the last selected stop's departure, so the trip row adds no time. Using the trip's own start
  or end would be the neighbouring stop's end or start, which puts a zero-length stop there
  inside the mark (FLX-01 zero-length rule) and turns the tapped trip into `flex`. The trip next
  to the block is therefore classified by FLX-03, as for any block.
- New mark overlapping a stored one: both stay stored; FLX-01 merges them into one block.
  Removing one leaves the other's block.
- Edit to the same range: the request removes, then puts (queue.ts:240), so the mark stays.
- "Yes" on a suggestion: the station stop is now inside a block, so FLX-02 no longer fires.
- "No": a `kept` answer; the item is resolved while it matches (REV-08), and stays listed in
  "Your answers" with Undo.
- A block across two work days: mark each day's part; touching marks stay two blocks (FLX-01
  test at classify.test.ts:168). Rare: a work day opens at home or at the longest stop (OUT-11).
- A mark in a period with no rows (data removed later): no block; it stays in the vault and in
  the queue's "Your answers" with Undo.

## 7. Test plan

FLX-02 starting values, as new cases in tests/fixtures/synthetic/FLX-02-suggest.json (run by
the existing fixture loop; `stopReviews` is the expected result), each a variant of "station
and 3 short stops":

| Case | Expect |
| --- | --- |
| `a 10 min stop breaks the run` (2nd short stop exactly 10 min) | `[]` |
| `a 9 min 59 s stop counts` (2nd short stop) | `["FLX-02"]` |
| `a home stop in the run ends it` | `[]` |
| `a DoorDash event in the run ends it` (one order at the 2nd stop) | `[]` |
| `4 short stops then a long one` | `["FLX-02"]` |

Existing cases keep "3 needed" (`2 short stops`) and "not inside a block" (`inside a block`).
Inline in classify.test.ts: the suggested range runs from the station's arrival to the last
short stop's departure.

Pipeline (tests/core/pipeline.test.ts): with the suggested range as a mark, no FLX-02 item and
the run's trips are `flex` (main path); with a `kept` FLX-02 answer, no item and no block.

Worker (tests/worker/days.test.ts): `readWorkDay` returns a mark overlapping the day and not one
outside it, and `flexOffers` for the station row equals the queue item's offers. Answer roundtrip
(tests/worker/queue.test.ts): remove old key + put new range leaves exactly the new mark
(critical failure path: the old mark must not survive an edit).

Golden impact: none from code (no core change). Results change only when the user marks blocks.

## 8. Open questions

None blocking. For Kirill to confirm when he tries it: marking is by tapping the first and last
row, with no typed time range (section 3 explains why it gives the same blocks).

## 9. A block already marked in the suggested range (issue #419, D-106)

Added 2026-12-23. The queue compares the suggestion with the stored marks, not with the last run's
blocks, so a mark not applied yet counts (STO-16). Marks of other ranges that overlap it change the
question and its answers as FLX-02 says. No core change.

- `Offer` gains `remove`: the stored answers it deletes in the same request. It holds the keys the
  question named, so an answer never deletes a mark the user was not shown.
- A mark of exactly the suggested range is the "Yes" itself, shown as the item's answer; a "Yes"
  to another suggestion is not asked about then, a mark made by hand still is.
- Two visits to the station can make two overlapping suggestions. A "Yes" to one that covers the
  other, not applied yet, is shown as the answer of both; asking would offer to undo that "Yes".
- A mark that overlaps another mark but not the suggestion stays: the question does not name it.
- Undo of an answer that deleted a mark does not bring the mark back; it is marked again by hand. The question says so.

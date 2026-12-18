# 0052. Saved answers with Undo on their day-view rows

Issue #242 (feature). Kirill, 2026-12-17, answering #237: every answer control the Review page
has should also be on the row in the day view. Builds on designs 0027 (`kept` answers, REV-08),
0045 (answers in the day view, D-67), 0048 ("No stop here" on its row) and 0050 (stop answers).
Rules: REV-05, REV-08.

## 1. Context

The Review page lists every stored answer of the kinds it writes (`WRITTEN`,
src/worker/queue.ts:19) with Undo. The day view shows some of them on their rows:

- categories: `categoryRows` (src/worker/days.ts:251), with Undo;
- vehicles: `vehicleRows` (:225), with Undo;
- "No stop here": `noStopRows` (:274), on the joined drive trip;
- CAN-07 stop answers (`kept` CAN-07, `gas`, cancelled order): `stopAnswerRows` (:329);
- Flex marks: the day's marks list (src/app/WorkDays.tsx:191).

A saved "Leave as computed" answer (REV-08) is not among them. When it closes an item, the
pipeline's last step drops the review and adds the line "REV-08: left as computed by your answer
(<rule>)" (src/core/pipeline.ts:127-133). The review's key is gone, so the worker cannot tell
which stored answer closed which row. Rebuilding the key from the row does not work: the key of
an EVT-02 or EVT-07 stop is its position at the split, which VEN-03 may move later; an SRC-06
overlap key is the overlap range, not the row's range (src/core/segment.ts:1038-1043); FLX-02's
key is the whole suggested block (src/core/classify.ts:752).

v1 had no answers and no Undo: its corrections were `user_override` columns on rows
(docs/spec/LEGACY_MAP.md:214; V1_TRACE.md CLS-13). It defines no behavior here. v1 was not
readable from this session.

## 2. Goal and non-goals

Goal: a saved "Leave as computed" answer shows with Undo on the row whose item it closed, as
"No stop here" does. The same for a gas station answer on a stop that is no longer a CAN-07
stop (it still acts on that stop, but no row shows it today).

Non-goals: SEG-12 `drives` and SRC-07 `stretches` answers (section 8, follow-up); answers about a
place, a recording or an odometer interval (section 8, question for Kirill); any new answer or
wording; the Review page.

## 3. Rules

- **REV-08 (changed).** "... a stop or trip gains the evidence line 'REV-08: left as computed by
  your answer (<rule>)' and keeps the closed item's rule and key (`closed`, design 0052), ..."
- **REV-05 (reading added, design 0052).** A saved "Leave as computed" answer is shown with Undo
  on the row that carries an item it closed (REV-08's own match against the kept keys), the first
  such row of the day when several do. An answer that closed no row's item (a VEN-04 venue item,
  or nothing) is on the Review page only. A gas station answer that matches a stop with no CAN-07
  evidence (LOC-04 d's match) is shown with Undo on that stop's row.

No new rule ID.

## 4. Data

- Core: `Stop` and `Trip` (src/core/segment.ts) gain
  `closed?: { rule: string; key: Review['key'] }[]`: the items "Leave as computed" closed here.
  Absent when none. Only the REV-08 step sets it.
- Core: `keptMatches` (src/core/pipeline.ts:66) is exported, so the worker uses the same match.
- Working DB: no new table; items are stored as JSON, so the field rides along.
  `PIPELINE_VERSION` 19 → 20 (the output changes when answers exist).
- Vault: no change.
- Protocol: `WorkDayDetail.noStopRows` becomes `undoRows: Record<number, StoredAnswer[]>`: per
  row, the stored answers no other row control shows, each with Undo.

## 5. Algorithm

Core, REV-08 step (pipeline.ts, step 10): when it removes `gone` reviews from an item, it also
appends `{ rule, key }` of each to the item's `closed`. Nothing else changes.

Worker, `undoRows(stored, items, first, timeZone)` in src/worker/days.ts replaces `noStopRows`.
For each stored answer, in save order:

1. `kept` with `noStop`: as today (the drive trip with the SEG-07 "(No stop here)" line that
   holds the stay's middle).
2. `kept` with rule CAN-07: skipped (`stopAnswerRows` shows it).
3. Other `kept`: the first item of the day whose `closed` has an entry `keptMatches` accepts.
4. `gas`: skipped when `stopFinder` places it on a CAN-07 stop (`stopAnswerRows` shows it);
   else the first stop `gasAnswerAt` matches.
5. No match: no row (the Review page lists it).

`readWorkDay` reads `kept` and `gas` once for it. Cost: answers × the day's items, both small.

UI, src/app/WorkDayList.tsx: the "No stop here" block becomes one block for any row:
`describe(a)` and Undo for each answer in `undoRows[seq]`. The text is the Review page's
("Left as computed: EVT-02", "Refueling: <range>", "No stop here: <range>").

Why one function: all three are "a stored answer on the row it acts on, with Undo"; each uses
its own rule's matcher, so no second matcher is invented.

## 6. Edge cases

- **One answer closes items on two rows** (two keys within 2 min and 200 m): shown on the first
  row of the day only; Undo reopens both, as on the Review page.
- **Two answers close one item** (an old and a new key, both within tolerance): both show on the
  row, each with Undo; undoing one leaves the item closed by the other, which stays listed.
- **The item moves out of tolerance** after a new import: the answer closes nothing, `closed` is
  absent, the item is open again on its row; the old answer is on the Review page only.
- **VEN-04**: the item sits on a venue, not a row; Review page only.
- **FLX-02 "No, not a Flex block"**: closed on the Flex station stop, shown there.
- **SRC-06 overlap item**: closed on the item holding the overlap's end, shown there.
- **Gas answer, stop changed** (an order event now on it, so no CAN-07): shown on the stop it
  still matches; matches none: Review page only.
- **Out of history** (STO-13 i): the day is not listed, so neither is the row.

## 7. Test plan

- **Core** (tests/core/pipeline.test.ts, "REV-08: a kept answer closes..."): main path, the
  carrier's `closed` equals `[{ rule: 'EVT-02', key: first.key }]`; the `strip` helper also
  drops `closed`. Failure path: the shifted answer (121 s) leaves no item with `closed`.
- **Worker** (tests/worker/days.test.ts, new describe "REV-05: saved answers on their rows
  (design 0052)", inline synthetic items as the SEG-07 block there):
  - main path: a stop with `closed: [EVT-02 key]` and a REV-08 answer 1 min off gets the answer at
    its seq with its day; the "No stop here" cases move over from `noStopRows` unchanged; a gas
    answer on a plain stop lands on that stop.
  - failure path: an answer 3 min off, a CAN-07 `kept`, and a gas answer on a CAN-07 stop go to
    no row; one answer matching two rows lands on the first only.
- Golden impact: none (golden runs have no answers, so no `closed`). A version bump only.

Files: src/core/segment.ts, src/core/pipeline.ts, src/worker/days.ts, src/worker/protocol.ts,
src/app/WorkDayList.tsx, the two test files.

## 8. Open questions

1. **For Kirill: answers that are not about a stop or a trip.** The Review page also lists, with
   Undo: "this is my home" (a place label) and "not my home" (LOC-01), a dashcam clock offset
   (SRC-06 e, about a recording that may span days) and odometer interval answers (VEH-09, about
   weeks of one vehicle). No day row is theirs. Options: (a) Review page only; (b) also in the
   day view, under the day's other review items, on the day of the answer's start (as D-67 places
   items with no row); (c) also on their own screens (places, vehicles). Recommendation: (a),
   since they are not about a row, and this design is correct under any option.
   **Answered by Kirill, 2026-12-18: (a), the Review page only (D-75).**
2. **Follow-up, not a product question: SEG-12 `drives` and SRC-07 `stretches`.** Both act on
   rows but lack a place there, apart from a REV-07 item's Undo. Placing them needs the core to
   record where each answer applied (SEG-12 applies an answer along four paths; an answered
   stretch leaves no trace on items), so it is its own design. Placement would follow the open
   item's: the answered trip, or a stretch's first drive (design 0033, 5.4). Proposed: a new
   issue; this PR uses `Refs #242` until Q1 is answered. Filed as #257 (Kirill, 2026-12-18).

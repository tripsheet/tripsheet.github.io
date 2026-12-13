# 0040 — Odometer intervals in the review queue

Issue #198. Follow-up named in design 0034 (section 2, non-goals). Builds on designs 0001
(vehicles and odometer), 0032 (vehicle records as answer rows), 0033 (vehicle answers in the
queue, stale answers) and 0039 (items with no carrier trip). Decisions read: D-22, D-24, D-47,
D-52. Rules: VEH-09, OUT-09, REV-05, REV-06, STO-02, STO-06.

## 1. Context

`buildReport` (src/core/report.ts:116) already computes every VEH-09 interval: per vehicle, two
consecutive readings, the counted drive trips (OUT-01) starting in [r1, r2), `ratio`, `check`
(the VEH-09 band), `gap` and `factor` (report.ts:173-206). A trip's adjusted miles use the
factor, and `bad = check && !gap` marks the adjusted figure provisional (report.ts:222-240). The
report screen shows "needs a check" for such an interval (src/app/Report.tsx:134, :155).

What is missing: nothing asks the user, so an out-of-band interval stays provisional forever,
and the "explained" answer that VEH-09 and D-24 (3) define cannot be stored.

The report is computed when shown, never stored: odometer readings are not a pipeline input, and
saving or deleting one runs no recompute (src/worker/setup.ts:178-197; design 0034, 4). So the
intervals, and any item about them, can only be current if they are computed at read time.

What v1 did (from design 0001, section 1; the v1 repository was not reachable in this session,
so the references are those design 0001 recorded): `get_odometer_reconciliation`
(db.py:2147-2186) listed consecutive readings with the odometer delta against summed drive
miles, sorted by gap, over all vehicles together. A reading's `excluded` flag (someone else
drove, db.py:368-378) only hid its interval from "investigate"; its miles still counted in the
total (tests/test_api.py:3113; V1_TRACE.md:157 names
`test_odometer_reconciliation_flags_discrepancy_and_respects_excluded`). v1 had no adjusted
figure, so `excluded` changed no number. LEGACY_MAP.md:218 already maps `excluded` to this
answer; no LEGACY_MAP row changes.

## 2. Goal and non-goals

Goal: each out-of-band interval is one review item; the user can answer "Explained"; an
explained interval uses factor 1 in OUT-09, is flagged in the breakdown and no longer makes the
adjusted figure provisional. A stored answer that no interval matches any more goes to review.

Non-goals:

- The report screen itself (#150, design 0034). It only gains the "explained" flag.
- Any primary figure (OUT-01 to OUT-05, OUT-10 lines 30 to 33). Classification, distances.
- (Superseded by D-63: the second answer, "Not explained", is built; see Q1 in section 8.)
- DIST-09's clause for the dashcam share: DIST-09 is not built yet (src/core/sms.ts:194).

## 3. Rules

No rule changes meaning. Readings added in docs/spec/RULES.md:

- **VEH-09**: the item (when it exists, key, question, evidence, offer, not in a work day), the
  dashcam share as built, the answer's vault kind and key, the stale-answer item.
- **OUT-09**: "still in review" also excludes an explained interval; the breakdown flag.
- **REV-05**: the VEH-09 offer; a save that writes only VEH-09 answers runs no recompute.
- **REV-06**: the VEH-09 item joins the items without a default.
- **STO-02**: the key of the new kind.
- **STO-06**: the new kind's checks; it may name a vehicle or reading times the file lacks.

## 4. Data

### Core

In src/core/vehicles.ts, next to `OdometerReading`:

```ts
/** VEH-09: an answer about one interval, keyed to the vehicle and both reading times (design 0040). */
export interface IntervalAnswer { vehicle: string; from: number; to: number; answer: 'explained' }
```

`answer` has one value today. It is there so that Q1 (b), if chosen, adds a value and no field,
and files written now still import then.

In src/core/report.ts:

- `ReportInput.explained: readonly IntervalAnswer[]` (the stored answers, any order).
- `Interval` gains `explained: boolean`, `inReview: boolean` (check, not gap, not explained;
  replaces the three places that test `check && !gap`) and `dashcam: number` (miles of its
  counted trips whose `distance.source` is `track` or `track_gaps`, DIST-07 c or d).
- New pure function `intervalReviews(report: Report, input: ReportInput): Review[]` (5.1).

In src/core/segment.ts, `Review` gains one optional field:

```ts
/** VEH-09 (design 0040): the answer "Explained" stores, with the interval's numbers; `interval` null for a stored answer no interval matches. */
odometer?: { answer: IntervalAnswer; interval: IntervalFacts | null };

/** In src/core/report.ts: an Interval without its figures, small enough for the queue. */
export interface IntervalFacts {
  vehicle: string; from: OdometerReading; to: OdometerReading;
  odometer: number; measured: number; trips: number; dashcam: number;
  ratio: number | null; factor: number | null;
}
```

`PIPELINE_VERSION` does not change: nothing in the pipeline or the working DB changes.

### Working DB

No change. The items are computed when the queue is read, like the report.

### Vault

New answer kind `odometerIntervals` (type `IntervalAnswer`), a new line in `AnswerTypes` and
`ANSWER_KINDS` (src/storage/vault.ts:127-138). No migration (design 0020: a new kind is a new
line).

- STO-02 key: `vehicle/from/to` (the vehicle id and the two reading instants, epoch ms). Not
  reading ids: VEH-09 keys to times, and a reading deleted and typed again at the same time
  keeps its answer.
- `SHAPES.odometerIntervals`: exactly `vehicle`, `from`, `to`, `answer`; `isId(vehicle)`;
  `isReadingInstant(from)` and `(to)`; `from < to`; `answer === 'explained'`.
- STO-05: exported as every `answer` row; nothing new.
- STO-06: shape and key, as every kind. No cross-row check: the vehicle may be absent from the
  file and the times may match no reading of it. That state round-trips and shows as a stale
  item (5.4), as a VEH-03 answer naming a deleted vehicle does (design 0033, 5.7). No cap: each
  row is one tap, and the 16 MB limit bounds a crafted file.

### Worker protocol

No new field. The item travels as a `QueueItem` with offers and `undo`; the page needs nothing
else. `describe` reads the stored value (5.5).

## 5. Algorithm

### 5.1 The items (core, `intervalReviews`)

Input: the report's `intervals` and `input.explained`. Cost: one pass over each, with a set of
interval keys `vehicle/from/to`; O(intervals + answers).

1. In `buildReport`, an interval is `explained` when an answer has its vehicle and both reading
   times exactly (reading times are stored integers; no tolerance). `factor` = 1 when `gap` or
   `explained`; else as today. `inReview` = `check && !gap && !explained`.
2. For each interval with `inReview`, one review:
   - `rule` `VEH-09`; `key` `{ start: from.at, end: to.at }`, no position;
   - `odometer`: `{ answer: { vehicle, from: from.at, to: to.at, answer: 'explained' }, interval: facts }`;
   - `question` by direction, names and times as text (`localText`, `milesText`, vehicles.ts):
     - ratio below 0.75: "The odometer of <name> went up <O> mi from <from> to <to>, but your
       drives in it add up to <M> mi. Did someone else drive it, or are these miles otherwise
       not your trips?"
     - ratio above 1.03, or odometer 0: "Your drives in <name> add up to <M> mi from <from> to
       <to>, more than the <O> mi its odometer went up. Were some of these drives in another
       vehicle, or is a reading wrong? Is the difference explained?"
3. For each stored answer whose key matches no interval: one review, `rule` `VEH-09`, `key`
   `{ start: from, end: to }`, `odometer: { answer, interval: null }`, question "Your answer
   that the odometer of <name | a deleted vehicle> from <from> to <to> is explained no longer
   matches two readings in a row." This is the stale path of design 0033 (VEH-03 lost answer):
   one item, no carrier, Undo only.

An interval spanning a gap gets no item even when out of band: it already uses factor 1, and
OUT-09's reading (design 0034) says it is not in review. An answer on such an interval still
matches it and is flagged.

### 5.2 Where it runs (worker)

`inputOf` (src/worker/report.ts:20) moves to src/worker/days.ts as exported `reportInput(vault,
work, items)` and also reads `odometerIntervals` rows into `explained`. report.ts imports it from
days.ts, as it already imports `outputOf`. This avoids an import cycle (report.ts imports
queue.ts).

`readQueue` (queue.ts:218) adds `intervalReviews(buildReport(input), input)` to `others`. One
interval computation: `buildReport`'s. `readReport` already counts open items through
`readQueue`, so `openReviews` includes them by the year of the first reading.

### 5.3 Not in a work day

An interval covers weeks, not a day. In `buildQueue`'s `add`, an item with `odometer` gets
`day` null, so it is listed under "Not in a work day: N to review" (`unplaced`, design 0039,
5.2) and in no week count. `otherReviews` and the day views do not change, so a work day's
count and its list stay equal, and opening a day never runs the report.

### 5.4 Offers, Undo, saving (REV-05, REV-06)

`offersOf`, a branch before the rule switch, for `r.odometer`:

| Item | Offers | Stored |
| --- | --- | --- |
| open interval (`interval` set) | "Explained (for example, someone else drove)" | `odometerIntervals`: `odometer.answer` |
| stale answer (`interval` null) | none; Undo | — |

- `approve` is null for both: bulk approve never removes the provisional mark (REV-06).
- `undo`: `about` = `{ kind: 'odometerIntervals', key: answerKey(odometer.answer) }`, found as
  the VEH-03 and clock items find theirs (queue.ts:181). A stale item shows its stored row;
  an open item has none.
- `WRITTEN` gains `odometerIntervals`; `applyAnswer` checks the shape with `SHAPES`, then, for
  each put, that the vehicle has two readings in a row at `from` and `to` in the vault now.
  If not: "These odometer readings changed. Reload the list." and nothing is written. (A reading
  edit does not change `computedAt`, so the usual stale check cannot catch it.)
- When every put and remove of a request is `odometerIntervals`, `applyAnswer` writes in one
  transaction and returns `readStatus` with no recompute: the pipeline never reads this kind.
  The page reloads the queue as always, and the item is gone.

### 5.5 Evidence lines and "Your answers" (worker and page)

`intervalEvidence(facts, input)` in queue.ts, like `clockEvidence` (needs the time zone and
vehicle names). Lines, rule VEH-09 unless named:

1. "odometer: <r1> mi on <from> (<source>) to <r2> mi on <to> (<source>): <O> mi"
2. "measured: <M> mi in <n> drives of <name> starting in this interval"
3. "dashcam share: <D> mi of the measured miles (<p>%)", or "dashcam share: none"
4. "ratio measured / odometer: <0.62>; expected 0.75 to 1.03 (Timeline alone gives about 0.85,
   the dashcam about 0.97)", or "the odometer did not move"
5. OUT-09: "odometer-adjusted figure: factor <f> here, marked provisional; Explained makes it
   factor 1. The primary figure does not change." With no drive miles: "no drive miles here to
   scale".

A stale item has one line: "no two readings in a row of <name | a deleted vehicle> are at these
times now; Undo removes the answer".

`describe` (src/app/ReviewQueue.tsx:24) gets a case: "Odometer of <name | a deleted vehicle>,
<from> to <to>: explained". Undo only, no Change. Its `day` is null (no `start`), so it shows
under every day filter.

### 5.6 Report screen

src/app/Report.tsx: the provisional count uses `iv.inReview` (line 134); the flag column shows
"explained: factor 1" before "gap: factor 1" and "needs a check" (line 155).

SEG-01 is untouched: this adds no stop or trip.

## 6. Edge cases

From design 0001 (section 6, "v1 bugs not to repeat") and VEH-09:

- Odometer up 300 mi, no measured drives: ratio 0, item (low ratio). Factor is null; Explained
  sets factor 1 but no business trip is there to scale.
- Measured above the odometer (often a trip on the wrong vehicle): item with the high-ratio
  question. Explained there keeps measured miles unscaled (factor 1), as D-24 (3) says.
- Odometer 0 and 100 mi or more measured: high-ratio question; ratio shown as "did not move".
- Larger of the two under 100 mi: no item, whatever the ratio.
- Out of band but spanning a gap: no item; factor 1 already.
- A reading added inside an explained interval: two new intervals, each asked if out of band;
  the old answer matches neither and shows as stale with Undo.
- A reading's miles corrected at the same time: the answer still applies (keyed to times); the
  breakdown shows the new ratio with "explained".
- A reading's time edited or the reading deleted: stale item.
- A vehicle deleted: its readings go with it (src/storage/vault.ts:233), so its answers become
  stale items naming "a deleted vehicle". Undo clears them. Not deleted automatically, so one
  rule covers every way readings disappear.
- An interval across two tax years: one item; both years' adjusted figures follow the answer.
- A readings change in another tab between list and tap: refused, nothing written (5.4).
- A vault file from this version opened by an older app: unknown kind, newer-version message
  (STO-06, unchanged).

## 7. Test plan

Synthetic data only, built in the tests as report.test.ts does today.

- **Core** (tests/core/report.test.ts, `report-out09-explained`): the out-of-band interval of
  the existing OUT-09 test with a matching answer: `factor` 1, `explained` true, `inReview`
  false, adjusted business = measured, `adjusted.provisional` and the row's
  `alternative.provisional` false; `business` and every primary figure equal to the run without
  the answer. Without the answer: provisional, as today, and `intervalReviews` returns one
  VEH-09 item keyed to both reading times.
- **Core** (`report-veh09-items`): in band, under 100 mi and gap intervals give no item; low and
  high ratio give their questions; an answer with a time one ms off matches nothing: factor
  stays computed and one stale item with `interval` null; `dashcam` counts `track` and
  `track_gaps` trips only.
- **Worker** (tests/worker/queue.test.ts, day from tests/helpers/dayScenario.ts plus two
  readings around it): the item is listed with `day` null, counted in `unplaced`, one offer, no
  `approve`; putting it stores the row, `computedAt` does not change, the item is gone and
  `readReport`'s adjusted figure is not provisional. Deleting the second reading: one stale item
  whose Undo removes the row.
- **Failure path**: a put whose readings are no longer consecutive is refused and the vault is
  unchanged; a put with `answer: 'yes'` or `from >= to` is refused.
- **Storage** (tests/storage/vaultFile.test.ts): export and import round-trip the row; an
  answer naming a vehicle the file lacks imports; a wrong shape or a key that does not match
  refuses the file.

Main path: an out-of-band interval shows one item; Explained gives factor 1 and clears the
provisional mark. Critical failure path: unanswered stays provisional; a bad write stores
nothing.

Golden impact: none. Golden runs carry no answers, and golden comparison reads item reviews
only (src/core/golden-compare.ts:72); these items are not on items.

## 8. Open questions

**Q1. What can the user answer when an interval is not explained?**

VEH-09 defines one answer, "explained". OUT-09 says the adjusted figure is provisional "until
the review is answered". A user whose own trips GPS missed (design 0001 Q3: "a low ratio there
is often just GPS missing the driver's own miles") has no true answer to give, so the item and
the provisional mark stay forever, unless they fix the data (add a missed trip, move a trip to
the right vehicle, correct a reading).

- (a) Only "Explained". An unexplained interval stays open and provisional until the data
  changes.
- (b) Add a second answer, "Not explained: these are my own trips the app missed; keep the
  computed factor". It closes the item and ends the provisional mark for that interval; its
  factor stays odometer / measured. Stored in the same kind with `answer: 'computed'`.
- (c) As (b), offered only on low-ratio intervals. A high ratio means the measured trips exceed
  the odometer, which "my own missed trips" cannot explain.

**Answered by Kirill 2026-12-13: option (c)** (D-63). The second answer is stored as `answer: 'computed'`.
So sections 4 to 7 read: `answer` is `'explained' | 'computed'`; a below-0.75 item has two offers, a higher one only "Explained"; a `computed` answer keeps the computed factor and is not in review; a `computed` put is refused unless the ratio is below 0.75; and every put is checked against the current intervals (in review, or already answered). Import caps `odometerIntervals` rows at 10 000.

Recommendation was: (c). It lets the common case (Timeline missing part of the driving) finish,
says exactly what the user asserts, and keeps the high-ratio case open until a trip or reading
is fixed.

Built now, correct under every option: the item, "Explained", factor 1, the stale path, the
vault kind with its `answer` field. Left for the answer: the second offer and its OUT-09 clause.
Until then an unexplained interval keeps no default and stays in review.

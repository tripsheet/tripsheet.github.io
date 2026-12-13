# 0039 — Dashcam clock periods in the review queue

Issue #169. Follow-up named in design 0027 (section 6) and design 0010 (section 5, the review
item, line 228). Builds on designs 0010 (dashcam importer), 0027 (review queue) and 0033 (items with no
carrier trip). Decisions read: D-09, D-19, D-27, D-47, D-52. Rules: SRC-06 (e), REV-05,
REV-06, REV-08, STO-02, STO-03.

## 1. Context

`mergeDashcam` (src/core/dashcam.ts:265) gives each clock period a `status`. A `review` period
(no winning bin, or a file with over 1% of its fixes dropped as glitches) is not used at all:
its fixes keep their raw camera time and no rule reads them (dashcam.ts:500, :511). Nothing
shows the period to the user, so its drives silently fall back to Google (or vanish), and the
only way out is a `clock` answer that no screen can write. The vault kind exists (`SHAPES.clock`,
src/storage/vaultFile.ts:85; `answerKey`, src/storage/vault.ts:149) and the core already reads
it (`ClockAnswer`, dashcam.ts:93: `offsetMs` null keeps the computed offsets, ignored when the
period has no winner).

What exists to reuse:

- `ClockPeriod` holds what the question needs: `key` (first fix), `firstEpoch`, `lastEpoch`,
  `reasons`, `proposalMs`, `top`, `runnerUp`, `votes`, `fixes`, `droppedFixes` (dashcam.ts:71).
  `proposalMs` is the period's own first fine offset when it has a winner, else the offset of
  the nearest usable period (dashcam.ts:522, :530).
- Reviews with no carrier trip already travel as a pipeline output: `vehicleReviews`
  (src/core/pipeline.ts:61), written as a working-DB output by `writeWork` (every result field
  is an output, src/storage/work.ts:26), read by `otherReviews` (src/worker/days.ts:193), counted
  per work day by `workDays` (days.ts:70), listed by the day view and by `buildQueue`
  (src/worker/queue.ts:139).

What v1 did: nothing. v1 had no dashcam (docs/spec/V1_TRACE.md:24 marks SRC-06 as new; design
0010, section 1). No LEGACY_MAP row changes.

## 2. Goal and non-goals

Goal: each SRC-06 (e) period in review is one review item with its question and evidence; the
queue lists it, counts it per week, and stores the answer as a `clock` answer; the recompute
then uses the period.

Non-goals:

- Changing how periods, votes or proposals are computed (SRC-06 c, d).
- An item for a period that already has an answer (`status: 'answer'`). Its Undo is in "Your
  answers".
- Typing a true start time instead of an offset (see 6, camera reset to a default date).
- Day-view answers. The day view keeps listing the item as text, as it does for other items
  with no carrier.

## 3. Rules

No rule changes meaning. Readings added in docs/spec/RULES.md:

- **SRC-06 (e)**: the item, its key, its placement in a work day, its offers and the typed
  offset format (section 5).
- **REV-05**: the SRC-06 (e) item's offers (table in 5.3).
- **REV-06**: SRC-06 (e) joins the items without a default.
- **REV-08**: names the overlap item explicitly as "SRC-06 overlap"; the SRC-06 (e) item is not
  closed by `kept`.

## 4. Data

### Core

In src/core/segment.ts, `Review` gains one optional field (the only item that uses it):

```ts
/** SRC-06 (e): the clock period this item asks about (design 0039). */
clock?: ClockQuestion;

/** In src/core/dashcam.ts. */
export interface ClockQuestion {
  key: FixKey;                          // the answer's key (the period's first fix)
  firstEpoch: number; lastEpoch: number; // camera clock, seconds
  reasons: ClockPeriod['reasons'];
  proposalMs: number | null;
  fixes: number; dropped: number;       // kept fixes; fixes DIST-10 dropped
  votes: number; top: OffsetBin | null; runnerUp: OffsetBin | null;
  files: { fileId: string; read: number; glitches: number }[]; // the period's files, stream order
}
```

- `PipelineResult.clockReviews: Review[]` (SRC-06 e), next to `vehicleReviews`.
- dashcam.ts exports two pure helpers used by the worker and the page:
  `offsetText(ms)` ("+8 h 00 min", rounded to the minute, ASCII sign) and
  `parseOffset(text): number | null` (5.4).
- `PIPELINE_VERSION` 15 → 16 (a new working-DB output; take the next free number at merge).

### Working DB

One new output row, `clockReviews` (written by `writeWork` with no code change there). It is
small: one item per review period, no fixes. The whole `dashcam` output stays as it is; the queue
never reads it.

### Vault

No change. The answer is the existing `clock` kind: `{ epoch, lat, lng, offsetMs }`, key
`epoch/lat/lng` (STO-02). `SHAPES.clock` is unchanged. The page's input bound (5.4) is a typing
limit, not a data limit: a confirmed proposal can be any integer number of ms.

### Worker protocol

- `QueueItem.clock?: ClockQuestion` (the page needs the key and the epochs for the typed
  answer and its preview).
- `QueueIndex.unplaced: number`: open items outside every work day (5.2).

## 5. Algorithm

### 5.1 The item (core, src/core/dashcam.ts `clockReviews`)

`clockReviews(facts: DashcamFacts): Review[]`, pure, called by `runPipeline` right after
`mergeDashcam` and returned as `clockReviews`. For each period with `status === 'review'`, in
stream order, one review:

- `rule`: `'SRC-06'`; `clock`: the `ClockQuestion` above (files: the distinct `origin.fileId`
  of its fixes and dropped fixes, with `read` and `glitches` from `facts.files`).
- `key.start`, `key.end`: the period's first and last fix placed with the proposal,
  `firstEpoch * 1000 + proposalMs` and `lastEpoch * 1000 + proposalMs`; with no proposal, the
  raw clock times `firstEpoch * 1000`, `lastEpoch * 1000`. No `position`.
- `question`, by reasons:
  - `no-winner`: "The app could not tell how far off the dashcam clock was for this recording,
    so its drives are not used. Which clock offset is right?"
  - `dropped-fixes` only: "Many dashcam fixes in this recording were dropped as glitches, so
    its drives are not used until you confirm its clock. Is the computed offset right?"

No `settled` or `answer` period gets an item. Cost: one pass over periods and their fixes.

**Not a kept item.** The SRC-06 overlap item (segment.ts:945) keeps rule `SRC-06` and its
"Leave as computed". The new item is told apart by `clock !== undefined`:

- `offersOf` (queue.ts:67) tests `r.clock` before the `KEPT_RULES` branch.
- `isKept` (pipeline.ts:69) returns false when `r.clock` is set. Today the REV-08 step never
  sees `clockReviews`; the guard keeps it so if that changes.

SEG-01 is untouched: this adds no stop or trip.

### 5.2 Work day and week (worker)

`otherReviews` (days.ts:193) adds `outputOf<Review[]>(work, 'clockReviews')`. Then, with no
other change, the item is placed by `key.start` as every carrier-less item is: `workDays`
counts it in the day whose range holds `key.start`, the day view lists it there, and
`buildQueue` gives it that day (`dayOfTime`) and so its week.

Why the proposal time: it is the best guess of real time the app has. With no proposal the raw
clock time is used; the evidence says the time is uncorrected, so a wrong day is visible.

Outside every work day (common for `no-winner`: no Timeline overlap often means no work day at
those dates): the item is listed with `day` null, as LOC-01 items are today, and is counted in
`QueueIndex.unplaced`. The page shows it under the weeks list as "Not in a work day: N to
review", so the count never silently drops an item. This line counts every day-null item, of any
rule.

### 5.3 Offers (REV-05, REV-06)

`offersOf` for an item with `clock` (`range` unused; values are `clock` answers):

| Case | Offers, in order | Stored |
| --- | --- | --- |
| `no-winner`, proposal | "Use +8 h 00 min (the nearest confirmed recording's offset)"; typed offset | `{ ...key, offsetMs: proposalMs }` |
| `no-winner`, no proposal | typed offset only | `{ ...key, offsetMs }` |
| `dropped-fixes` only (has a winner) | "Keep the computed offsets"; typed offset | `{ ...key, offsetMs: null }` |

- A `dropped-fixes` period is not offered its own `proposalMs` as a constant: that would drop
  its drift (SRC-06 d). "Keep the computed offsets" keeps the drift.
- `approve` is null for all: bulk approve never moves a whole recording's miles (REV-06).
- `undo`: stored `clock` rows whose key equals `answerKey('clock', clock.key)` (an old `null`
  answer the period no longer honors, for example after a reimport took its winner away). Found
  as `about` is today (queue.ts:156), so Undo shows "Undo my old answer".
- `QueueItem.clock` is set so the page can build the typed offer.

The typed offset is not an `Offer` from the worker: the page builds
`{ kind: 'clock', value: { ...clock.key, offsetMs } }` and sends it with `sendAnswers`, like an
offer.

### 5.4 Typed offset (page, src/app/ReviewQueue.tsx)

- One text input, label "Offset to add to the camera clock (for example +8:00 or -7:30)", and a
  "Save offset" button, shown only on items with `clock`.
- Sign convention, as SRC-06 (d): true time = camera clock + offset. `+` means the camera is
  behind.
- `parseOffset`: trims; accepts `[+|-]H` or `[+|-]H:MM`, H 0 to 999, MM 00 to 59; no sign means
  `+`. Returns ms, or null. Anything else: the button stays disabled and the page says "Type
  hours and minutes, like +8:00." No HTML from data anywhere (CLAUDE.md rule 7): all text is
  React text.
- Preview under the input, before saving: "This puts the recording at <local start> to <local
  end>", from `(firstEpoch * 1000 + offset)` and `lastEpoch`, in the queue's time zone.
- The worker adds `clock` to `WRITTEN` (queue.ts:17). `applyAnswer` checks it with
  `SHAPES.clock` as every kind; a wrong shape writes nothing. An answer whose key matches no
  period is stored and does nothing (SRC-06 e: inherited only by the period holding that fix).
- Saving replaces a stored row of the same key (STO-02), then the full recompute (STO-03); the
  period becomes `answer`, its fixes are used, the item leaves.

### 5.5 Evidence lines (worker, queue.ts `clockEvidence`)

Built in the worker, because file names live in the vault (`readSourceNames`), as REV-07's
are. All lines have rule `SRC-06`:

1. "camera clock from <first> to <last>, as the camera counted it (not corrected)": epochs
   formatted in UTC, which is the camera's raw reading.
2. With a proposal: "with the proposed offset: <local start> to <local end>". Without: "placed
   in your days by the uncorrected camera clock".
3. "<fixes> fixes; <dropped> dropped as outliers (DIST-10)".
4. Votes: "no Timeline point matched this recording" when `votes` is 0; else "<votes> votes:
   best offset <top> with <n>; best non-adjacent <runnerUp> with <m> (a winner needs 100 and 5
   times the next)".
5. Per file: "camera file: <fileName>: <glitches> of <read> fixes dropped as glitches"
   (unknown name: the first 8 characters of its id).
6. The proposal's origin: "proposal: the nearest confirmed recording's offset" (`no-winner`) or
   "computed offset kept for drift; confirm or type one" (`dropped-fixes` only).

### 5.6 "Your answers"

`describe` gets a `clock` case (today it falls to "Not my home", ReviewQueue.tsx:35):
"Dashcam clock from camera time <first fix, UTC>: offset +8 h 00 min", or "...: computed
offsets kept" for `null`. The row has Undo only, no Change: after Undo the item comes back with
its offers and the input, which is the change path. Its `day` is null (no `start`), so it is
shown under every day filter, as labels are.

## 6. Edge cases

- Two review periods back to back with no usable neighbor: two items, no proposal, typed only.
- Answering one period gives the next one a proposal (nearest usable period) on recompute.
- The camera's newest file grows: the period keeps its first fix, so the answer still applies
  (SRC-06 e). A later import that splits it sends the part without that fix back as a new item.
- A stored `null` answer on a period that lost its winner after a reimport: the answer is
  ignored, the item shows with "Undo my old answer" and the `no-winner` offers.
- A period with both reasons: treated as `no-winner` (there is no computed offset to keep).
- A camera reset to a default date years off: no votes, and the neighbor's proposal is wrong by
  years; the typed limit of 999 h cannot reach it. The item stays open and the drives stay out
  (nothing is guessed). A true-start-time entry is a follow-up if real data shows it.
- An SRC-06 overlap item and a clock item on the same times: the overlap item still offers
  "Leave as computed"; a `kept` SRC-06 answer never closes the clock item.
- No dashcam files: no periods, `clockReviews` is `[]`.

## 7. Test plan

Synthetic data only, existing fixtures where they fit.

- **Core** (tests/core/dashcam.test.ts, `clockReviews`): `SRC-06-few-votes.json` (no winner):
  one item per review period, `reasons` and `key` as in 5.1, raw times when no proposal;
  `SRC-06-reset-no-votes.json`: the newer period's item has the neighbor's proposal and its key
  placed by it; `SRC-06-glitch.json`: `dropped-fixes` question, files with glitch counts;
  `SRC-06-known-offset.json`: settled, no item; same fixture with an answer: no item.
- **Core** (tests/core/pipeline.test.ts): `runPipeline` returns `clockReviews`; a `kept`
  SRC-06 answer with the item's times leaves it in place; items and SEG-01 unchanged.
- **Worker** (tests/worker/queue.test.ts, day from tests/helpers/dayScenario.ts plus a
  `no-winner` camera file over that day): the item is listed with its day and counted in the
  week; offers as in 5.3, none with `approve`; putting the proposal stores a `clock` row with
  that offset, and after the recompute the item is gone and the period is `answer`; a period
  outside every day counts in `unplaced`.
- **Failure path**: a `clock` put with a string `offsetMs` or an extra key is refused and the
  vault is unchanged; the SRC-06 overlap item still offers "Leave as computed" (the `clock`
  branch does not catch it).
- **Page** (tests/app if a parse test fits there, else core): `parseOffset` accepts `8`,
  `+8:00`, `-7:30`, `0:05`; refuses `8:60`, `1000`, `+8h`, empty.

Main path: a recording with no Timeline overlap shows one item; confirming the proposal brings
its drives in. Critical failure path: a wrong shape writes nothing.

Golden impact: none on stops, trips, miles or categories. Golden comparison reads item reviews
only (src/core/golden-compare.ts:72); `clockReviews` is a separate output.

## 8. Open questions

None. The reading follows SRC-06 (e) as written ("the user confirms or types the period's offset,
the app proposing the nearest confirmed one") and keeps the item out of bulk approve, as REV-06
already does for every item without a default.

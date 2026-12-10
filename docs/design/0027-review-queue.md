# 0027 — Review queue

Issue #148. Roadmap phase 3. Builds on #143 (vault, design 0020) and #147 (day view, design
0026). Decisions read: D-12, D-27, D-41, D-47, D-48, D-52. Rules: REV-05 and REV-06
(readings added). Kirill answered section 8 on 2026-12-10 (D-52); section 3a adds what his
answers need: REV-08 and the `kept` answer kind, CLS-13 (Q3), OUT-02 and OUT-05 (Q2), and
`PIPELINE_VERSION` 6 to 7.

## 1. Context

The day view (design 0026) shows review items as text. Nothing lets the user answer them, so
every trip with an item stays out of the totals forever (OUT-05, D-27).

The core already emits about 35 kinds of review items (`Review`, src/core/segment.ts:58: rule,
question, key of source facts, SRC-07's files). The pipeline already reads answers of ten kinds
(`PipelineAnswers`, src/core/pipeline.ts:21, plus labels and Flex marks), stored in the vault
by `putAnswer` (src/storage/vault.ts:115) under keys of source facts (STO-02). What is missing:
a list of open items, buttons that store answers, undo, and a recompute after each answer.

What v1 did. v1 approved one item at a time (`app.py:1294`); bulk approve was in its spec only
(v1 CLAUDE.md:1191). Its approve set a `user_override` flag on the row (docs/spec/V1_TRACE.md:168,
LEGACY_MAP.md:183, :214). v1 could not be re-read in this session; there are no v1 tests for the
queue. LEGACY_MAP.md needs no change: T6.24 and T6.86 are already mapped to REV-05 and REV-06.

## 2. Goal and non-goals

Goal: a `#review` screen listing every open item, filterable by work day and by rule, each
opening its day; one-tap answers where RULES.md defines them; bulk approve where approve is
defined; undo and change; open counts per week.

Non-goals: REV-07 (#133); DIST-09 routed distance (#19); AI suggestions (phase 4); answers for the
trip items D-52 leaves open (section 8); halt answers (SEG-11 c) and gas answers on any stop
(LOC-04 d), which have no review item; SRC-06 (e) clock periods (section 6); any change to
classification or to item questions.

## 3. Rules

- **REV-05 (reading added, statement unchanged).** An item offers exactly the answers its rule
  defines (table below); an item whose rule defines none shows its question and evidence with no
  buttons and no default. The answer's key is taken from the item's key, so it is a source fact
  (STO-02). Change replaces the stored answer (the old row is deleted, the new one stored, in one
  transaction); undo deletes the row. Every save runs the full recompute (STO-03).
- **REV-06 (reading added, statement unchanged).** Approve means "the answer equal to what the
  app computed or suggested", only where that answer exists: the CLS-13 category answer with the
  computed category, for items a category answer resolves, when the computed category is neither
  `unknown` nor `cancelled_order` (D-52: CLS-07 offers "Keep: cancelled order" one tap at a time,
  never in bulk, so a tap-through adds no miles from a suspicion); FLX-02, the suggested
  mark; LOC-04 (b), "gas station" (when suggestions exist; (e) items excluded); the other
  REV-08 items, "Leave as computed". Every other item is excluded from bulk approve: REV-07,
  items "without a default" (FLX-03, SEG-12, SRC-07, CLS-09), category items on a drive with a CLS-13 item
  (the user's lost answer is never replaced in bulk), and LOC-01.

### Item table

"Applied" means the pipeline already reads that answer kind. Keys: `start/end` is the item's
`key.start/key.end` (the trip for classification items, the activity for SEG-12, the stretch
for SRC-07, the suggested range for FLX-02).

| Rule (where emitted) | Question | One-tap answers (RULES.md) | Kind and key | Applied | Approve |
| --- | --- | --- | --- | --- | --- |
| CLS-03 detour (classify.ts:411) | Is the whole drive business? | a category (CLS-13 resolves CLS items) | categories, start/end | yes | computed (`delivery`) |
| CLS-06 (classify.ts:380) | Trip home mid-dash? | a category | categories | yes | computed (`personal`) |
| CLS-12 (classify.ts:371) | Part of the Flex block? | a category | categories | yes | computed (`flex`) |
| CAN-04 (classify.ts:489, :492) | Cancelled order / large detour? | a category (CLS-13 lists CAN-04) | categories | yes | computed |
| REV-02 (classify.ts:498) | One drive of 90+ min? | a category (CLS-13 lists REV-02) | categories | yes | computed |
| CLS-07 (classify.ts:389) | Cancelled order? | a category | categories | yes | no; "Keep: cancelled order" is a one-tap offer (D-52) |
| CLS-09 (classify.ts:272, :396) | What was this drive? | a category | categories | yes | none |
| FLX-03 (classify.ts:311, :338) | Between gigs, commute, where? | a category ("without a default") | categories | yes | none |
| CLS-13, answer lost (classify.ts:554-559) | Old answer still right? | a category on a drive (replaces the old answer, Q3), and Undo on the old one | categories | yes | none |
| SEG-12 a, b, c (segment-google.ts:481; segment.ts:579, :586) | Own car, taxi, other vehicle? | own car with the camera off / taxi / another vehicle or on foot | drives, start/end | yes | none |
| SRC-07 (segment.ts:861) | Which file is right? | one button per file in `files` | stretches, start/end + fileId | yes | none |
| FLX-02 (classify.ts:544) | Is this a Flex block? | confirm (stores a FLX-01 mark) / "No, not a Flex block" (REV-08) | flexMarks, start/end; kept | yes | the mark |
| LOC-01 (places.ts:145) | Is this your home? | yes (home label, 150 m, at `key.position`) / no | labels, id; notHome, lat/lng | yes | none |
| SEG-03, SEG-05, SEG-06, SEG-09 | gap, absorbed distance, lost movement, no mode | none (D-52) | none | no | excluded |
| SEG-13 d, DIST-04, DIST-06, DIST-07 d, DIST-08 | distance doubted | DIST-09 accept (not built, #19) | none yet | no | excluded |
| SEG-07, SEG-08 (segment-google.ts:704, :593) | dwell stop, loop stop | Leave as computed (REV-08) | kept, rule + start/end + position | yes (3a) | kept |
| EVT-02, EVT-06, EVT-07 (segment-events.ts:242, :157, :212) | where did the event happen; data error? | Leave as computed | kept | yes (3a) | kept |
| CAN-01, CAN-02, CAN-05 (classify.ts:525-532) | cancelled order, unmatched or long stop | Leave as computed | kept | yes (3a) | kept |
| VEN-04 (venues.ts:113), SRC-06 overlap (segment.ts:844) | other branch; which clock | Leave as computed | kept | yes (3a) | kept |

Not emitted today, so not in the queue: LOC-04 (b, e) gas suggestions, VEH-03/04/09, REV-07,
and SRC-06 (e) clock periods (`ClockPeriod.status = 'review'`, src/core/dashcam.ts:502, not a
`Review`).

Category buttons: "Keep: <computed>" first when approve is defined, then the thirteen
categories other than `unknown` (D-52). A category answer is
`{ start: key.start, end: key.end, category }` (CLS-13 matches within 2 min).

## 3a. Kirill's answers (D-52)

**`kept`, the "Leave as computed" answer (REV-08).** Core type, src/core/pipeline.ts:

```ts
export const KEPT_RULES = ['EVT-02', 'EVT-06', 'EVT-07', 'CAN-01', 'CAN-02', 'CAN-05',
  'VEN-04', 'SEG-07', 'SEG-08', 'SRC-06', 'FLX-02'] as const;
export interface KeptAnswer extends TimeRange { rule: (typeof KEPT_RULES)[number]; position?: LatLng }
```

- Value: `{ rule, start: key.start, end: key.end }`, plus `position: key.position` when the item
  has one. `PipelineAnswers` gains `kept` (`NO_ANSWERS`: `[]`); `readVaultInputs` fills it.
- STO-02 key (`answerKey`, src/storage/vault.ts): `rule/start/end`, or `rule/start/end/lat/lng`.
  `AnswerTypes` and `ANSWER_KINDS` gain `kept`. No migration (design 0020).
- `SHAPES.kept` (src/storage/vaultFile.ts): only `rule`, `start`, `end` and optional `position`;
  `rule` in `KEPT_RULES`; `range(a)`; `position` absent or `pos`.
- STO-06: text unchanged. An older app importing a vault with `kept` rows shows the
  newer-version message, as for any unknown kind.

**Pipeline step.** A last pure pass in `runPipeline`, right after `classify` (REV-08): for each
review on each item, and each `timeline.registry.reviews` entry (VEN-04), whose rule is in
`KEPT_RULES`, drop it when a `kept` answer matches: same rule, start and end each within 2 min,
positions within 200 m (both present or both absent). The item gains the evidence line
`{ rule: 'REV-08', note: 'left as computed by your answer (<rule>)' }`. Nothing after it reads
reviews, so categories, distances, sessions and blocks cannot change. Cost: reviews times
answers of the same rule; both are small.

**`PIPELINE_VERSION` 6 to 7**: the output changes for inputs that hold `kept` answers.

**Queue and worker** (src/worker/queue.ts, src/app/ReviewQueue.tsx):

- `WRITTEN` gains `kept`. Items of `KEPT_RULES` other than FLX-02 get one offer, "Leave as
  computed", which is also their `approve`. FLX-02 gets "Yes, a Flex block" (approve) and "No,
  not a Flex block" (`kept`, never approve).
- Q2: `NOT_OFFERED` becomes `['unknown']`; CLS-07 offers "Keep: cancelled order" first, not as approve; `CATEGORY_CHOICES`
  drops only `unknown`.
- Q3: the CLS-13 guard goes (category offers show on a drive with a CLS-13 item; Undo on the old
  answer stays). In `applyAnswer`'s one transaction: delete each `remove`; then, for each
  `categories` put, delete a stored category row whose range overlaps it (`s.start < p.end
  && s.end > p.start`) only if it matches the put's own trip (CLS-13 2-min test, `answerMatches`) or
  matches no current drive trip (the lost set `buildQueue` computes); a row that still matches
  another trip is never deleted; then store all puts. All deletes run before any put, so a request never
  removes its own answers.
- "Your answers" lists `kept` rows as "Left as computed: <rule>" with Undo, no Change.

## 4. Data

**Vault**: no migration; one new kind, `kept` (section 3a). One new function in src/storage/vault.ts:
`deleteAnswer(db, kind, key)`. `SHAPES` in src/storage/vaultFile.ts is exported so the worker
checks each answer from the page with the same test as a vault import.

**Working DB**: unchanged; the queue is read from the items and the `home` and `timeline`
outputs at request time, as `readWorkDays` does.

**Core**: one pure function, src/core/report.ts:

```ts
/** OUT-05, OUT-01: a drive trip with a category and a distance, not awaiting, with no open review item. */
export function clearDrive(it: Item): it is Trip
```

`totals()` in src/worker/days.ts uses it (today the same test is inline, days.ts:44); the IRS
log (#151) will add OUT-02's category test on top of it (with `cancelled_order`, D-52).

**Protocol** (src/worker/protocol.ts):

```ts
| { type: 'queue' }
| { type: 'answer'; computedAt: number; put: { kind: AnswerKind; value: unknown }[]; remove: { kind: AnswerKind; key: string }[] }

interface Offer { label: string; kind: AnswerKind; value: unknown }   // label is fixed text
interface QueueItem {
  day: string; seq: number | null;          // work day key; null for home and venue items
  rule: string; question: string; key: Review['key'];
  evidence: Evidence[];                     // the item's "Why" lines
  offers: Offer[]; approve: Offer | null;   // section 3
}
interface StoredAnswer { kind: AnswerKind; key: string; value: unknown; day: string | null }
interface QueueIndex { computedAt: number; timeZone: string; items: QueueItem[];
  answers: StoredAnswer[];                  // kinds this screen writes, newest first
  weeks: { week: string; monday: string; open: number }[] }
```

`WeekSummary` gains `reviews` (sum of its days'), shown in the day view's week summary too.

## 5. Algorithm

**Queue** (pure, src/worker/queue.ts, Node-tested): read the items and work days as
`readWorkDays` does; for each item's each review, and each home or venue review (dated by
`key.start`), build a `QueueItem` with the offers of section 3. SRC-07 buttons name the file
by its vault file name and import date. O(items + reviews).

**Answer** (worker): refuse when `computedAt` differs from the working DB's ("The results
changed; the list was reloaded"). Check every `put` against `SHAPES` and the kinds this screen
writes (categories, drives, stretches, flexMarks, labels, notHome); a LOC-01 label gets its id
here (`crypto.randomUUID`, outside core). In one vault transaction: delete each `remove`, then
`putAnswer` each `put` (duplicates collapse by kind and key). Then `recompute()` (STO-03) and
reply with the status; the page reloads its lists when `computedAt` changes.

Bulk approve sends every visible `approve` in one request: one transaction, one recompute.
Change sends `remove` of the shown answer plus the new `put`. Undo sends `remove` only.

**Recompute cost.** Full, through the existing `recompute()`: it re-parses every raw source and
reruns the pipeline. No partial path: answers can move stops, sessions and categories on other
days (SEG-12 opens a stretch, FLX-02 makes a block, LOC-01 changes homes), so a day-local rerun
would be a second pipeline. The page shows "Recomputing..." and disables buttons meanwhile. If
it takes more than a few seconds on Kirill's data, a follow-up keeps parsed files in worker
memory by SHA-256; out of scope here.

**Screens.** `#review`: filters (work day, rule), the weeks with open counts, then the items:
rule, question, evidence, buttons, "Open day" (`#days/<key>/<seq>`, the day view selects that
row). "Approve N shown" approves the visible items that have `approve`; the others stay. "Your
answers" lists the stored answers (day filter applies to range kinds) with Undo, and Change for
categories and drives. All text from files and questions is React text (CLAUDE.md rule 7).

## 6. Edge cases

- One trip, several items (CLS-06 and DIST-08): the category answer resolves the CLS item only;
  the trip stays out of the totals until the DIST item is answered.
- Two items answered by the same category (CLS-06 and REV-02 on one trip): one row.
- A category answer whose trip later shifts by under 2 min still matches (CLS-13); over 2 min,
  the CLS-13 item appears with Undo (REV-05: shows the answer as given).
- SEG-12 (b): taxi and other have the same effect (nothing counts); own car opens a stretch.
- SRC-07: one answer settles every trip of the stretch (all carry the same item).
- Stale screen: a second tab cannot exist (storage lock); a recompute between list and tap is
  caught by `computedAt`.
- New `PIPELINE_VERSION` or new import: answers live in the vault and are read again (STO-02).
- `kept` whose item moved more than 2 min or 200 m: the item comes back; the old row stays in
  "Your answers" with Undo. A stop with EVT-02 and CAN-05: keeping EVT-02 leaves CAN-05 open.
- SRC-06 overlap item on a trip (segment.ts:841 falls back to any item): `kept` clears it, so the
  trip can reach the totals; D-52 counts this item among those that change no miles.
- Q3: a lost answer spanning two trips is deleted by an answer on either; the other trip loses
  its CLS-13 item and shows its computed category. An answer that still matches a trip is kept.
- Q2: a computed `cancelled_order` with no item (order events within 15 min on both sides, CLS-07)
  is deductible once the IRS log exists (#151). A user's `cancelled_order` is never turned into
  `personal` by CLS-10 (answered trips are skipped, classify.ts:439).
- SRC-06 (e) periods are invisible today; a follow-up issue adds them (a small working-DB output,
  a version bump, the offset entry). The queue says nothing about them until then.

## 7. Test plan

Main path (tests/worker/queue.test.ts, synthetic day from tests/helpers/dayScenario.ts):
a CLS-06 trip is listed with "Keep: personal"; approve stores a categories row, recompute runs,
the item is gone and the trip counts under `personal`; undo brings the item back.

Critical failure path: a trip with an open item is never `clearDrive` and never in
`byCategory` (tests/core/report.test.ts and days.test.ts; D-27, the issue's test); an item
without a defined answer (SEG-09 fixture) has no offers and no `approve`; bulk approve skips it
and FLX-03 items.

Also: an answer survives a recompute after a `PIPELINE_VERSION` change (startStorage with a
stale stored version); `answer` with a wrong shape or a stale `computedAt` writes nothing;
SRC-07 and SEG-12 buttons store the expected kind and key; weekly open counts add up.

Section 3a: in tests/core, a `kept` answer on an EVT-02 item removes that item only, adds the
REV-08 line, and the rest of the result equals the run without it; a shift over 2 min or 200 m,
or another rule, leaves the item. `SHAPES.kept` refuses a rule outside `KEPT_RULES` and an extra
field; a vault with `kept` rows round-trips through export and import. Queue: a CAN-05 item
offers "Leave as computed" as approve; FLX-02 offers both; CLS-07 offers "Keep: cancelled
order" with no approve; a category put deletes the overlapping stored row of its own trip or a lost one, keeps one that still
matches another drive, and a bad shape writes nothing; a category item on a drive with a CLS-13 item has no approve.

Fixtures: `queue-cls06`, `queue-seg09`, `kept-evt02` (synthetic, built in tests). Golden impact:
none (golden runs use no vault answers, and the golden DEDUCTIBLE list mirrors OUT-02, with `cancelled_order`).

## 8. Open questions

None. Kirill answered on 2026-12-10 (issue #148; D-52):

- Q1: option (c). "Leave as computed" (`kept`, REV-08) closes the items that change no miles.
  Trip items with a doubtful distance or existence (SEG-03/05/06/09, SEG-13 d, DIST-*) keep no
  buttons, waiting for DIST-09 (#19) and specific answers.
- Q2: changed after discussion. `cancelled_order` is offered and counts as business miles, like
  a drive to a pickup (OUT-02); `unknown` is not offered. CLS-07 still sends its suspicion to
  review; only the user's answer, or no open item, puts the trip in the IRS log (OUT-05).
- Q3: option (a). A new category answer replaces every old one whose range overlaps (CLS-13).

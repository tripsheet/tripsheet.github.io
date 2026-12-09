# 0019 — Showing clear evidence against a user answer

Issue #64. Decision D-46 (the issue's direction). Decisions read: D-12, D-15, D-19, D-26,
D-27, D-35, D-41. Builds on designs 0011 (timeline builder) and 0015 (classification).
Rules: REV-07 (new); Conventions (user answers), CLS-13, SEG-12, VEH-03, DIST-09, REV-05,
REV-06 (one clause each). Questions 1 to 5 wait for Kirill (section 8).

## 1. Context

Today a user answer replaces the computed value and recomputation never changes it
(RULES.md Conventions, CLS-13). Kirill finds this too absolute: he may answer what he
believes without being sure. When the sources clearly say the answer is wrong, he wants the
app to show him that evidence. The direction he gave (D-46):

- The app never silently overrides an answer: the tax log must not change behind his back.
- When the sources clearly contradict an answer, a review item shows the answer, the
  contradicting evidence and the rules behind it, and offers to keep or change it.

What exists now. Answers are inputs to the pure pipeline (`PipelineAnswers`,
src/core/pipeline.ts:15). A category answer replaces the computed category with confidence 1
and keeps the computed one as evidence (src/core/classify.ts:413-428). An answer that matches
no trip after recomputation already raises an item showing the old answer
(src/core/classify.ts:544-557; D-41 (3)); VEH-03 and DIST-09 do the same. Nothing checks an
answer that still matches but is contradicted. The vault and the review screen are not built
yet (phase 3), so this design fixes the rules and the core output.

What v1 did. Nothing: a `user_override` flag simply guarded the row from every later stage
(classifier/graph_repair.py:418; test
`test_post_processing::test_cancelled_order_user_override_unchanged`; via
docs/spec/V1_TRACE.md:85, as v1 could not be re-read in this session). LEGACY_MAP.md is
unchanged: no v1 stage is covered.

## 2. Goal and non-goals

Goal: one mechanism (REV-07) that checks answers against a short list of clear facts, keeps
applying the answer, and raises one review item per contradicted answer, never twice for the
same evidence.

Non-goals:
- Changing any answer automatically. Recomputation never edits, drops or overrides an answer.
- A generic "the computed value disagrees" check (section 5 says why).
- Tax settings (OUT-12, OUT-13) and data the user enters as records (vehicles, periods,
  odometer readings): they are choices or facts, not answers to an inference. VEH-06 and VEH-09
  already check readings.
- The review screen layout (phase 3).

## 3. Rules

Exact statements in docs/spec/RULES.md. In short:

- **Conventions** (changed): an answer is never changed, dropped or overridden silently; when
  its facts no longer match it (CLS-13, VEH-03, DIST-09) or clear evidence contradicts it
  (REV-07), it still applies and an item shows it. A "not sure" mark is Open (Q1).
- **REV-07** (new): the contradiction check, its evidence list, the item and the kept facts.
- **CLS-13** (changed): REV-07 (a) checks category answers; a REV-07 item is not one of the
  classification items an answer resolves.
- **SEG-12** (changed): an own-car answer over recorded standing is applied and checked by
  REV-07 (b); a taxi or other answer over a camera run waits for Q2, and meanwhile the run's
  trip applies with one review item showing the replaced answer (Q2 as its note).
- **VEH-03** (changed): a "no car" answer over a camera run waits for Q2.
- **REV-05** (changed): an item about an answer shows the answer; keeping it is an answer.
- **DIST-09** (changed): until Q4 is answered, a routed distance the camera now replaces is
  kept in the vault, and one review item shows it (Q4 as its note).
- **REV-06** (changed): whether REV-07 items can be approved in bulk waits for Q5.

### Inventory: every answer kept in the vault

| Answer (rule) | Checked | Why |
| --- | --- | --- |
| Trip category (CLS-13) | yes, REV-07 (a) | Order events are near-certain facts (D-19: DoorDash time is correct). Kirill's own example. |
| Drive with the camera standing: own car, taxi, other (SEG-12) | own car: yes, REV-07 (b); taxi/other: Q2 | The camera recording the car standing is the strongest fact we have (D-19). Kirill's own example. |
| Trip vehicle or "no car" (VEH-03) | "no car": Q2 | A camera run means the car with the camera moved. |
| Traffic or stop for a halt (SEG-11 c) | no | Both answers fit the camera; a pickup in a halt can be a drive-through (EVT-07). |
| Gas station yes or no (LOC-04 d) | no | A pickup at a gas station is normal (convenience store orders). |
| Place labels: home, work, Flex station (LOC-03, LOC-05), "Is this your home?" (LOC-01) | no | No source contradicts what a place is; a delivery next to home is a customer stop (SEG-10). |
| Manual venue (VEN-07) | no new check | VEN-04 already asks about a pickup far from it. |
| Flex marks and confirmed suggestions (FLX-01, FLX-02) | no new check | CLS-12 already asks about DoorDash events inside a block. |
| Timeline file choice (SRC-07), dashcam clock (SRC-06) | no | Asked only when the data could not decide; no later fact is clearly stronger. |
| Accepted routed distance (DIST-09) | no | The camera's distance replaces it (D-19, DIST-09); until Q4 is answered, an item shows the replaced distance. |

## 4. Data

Core, in the answer types the pipeline already takes:

- `kept?: readonly string[]` on `CategoryAnswer` (src/core/classify.ts:61) and `DriveAnswer`
  (src/core/segment.ts:68), and on the VEH-03 answer when vehicles are built. The fact keys the
  user saw and kept the answer against. Empty or missing for a new answer.
- Fact keys are source identities that survive recomputation and re-import:
  `order:<Order.id>` (SRC-04 identity, src/core/doordash.ts:21) and
  `dashcam:<fileId>` (SHA-256 of the file, SRC-05; `DashcamOrigin.fileId`).
- `Review` (src/core/segment.ts:58) gains an optional
  `contradiction: { answer: string; computed: string | null; facts: string[]; evidence: Evidence[] }`:
  the answer as given, the computed value it replaced (null when there is none), the fact keys
  that keep needs, and the evidence in plain words with rule IDs.

Vault: the same `kept` list on each stored answer (the answer record already lives there).
Working DB: the item, rebuilt on every recomputation. No migration: the vault is not built yet
(D-15).

## 5. Algorithm

Clear evidence means a fact, not an inference: order times from DoorDash, the camera's fixes.
Each check rests on evidence of confidence 0.9 or more, and only these checks exist. A generic
check ("the computed category differs with high confidence") was rejected: computed categories
mix facts with tax rules (D-34 commute) and with missing data (DoorDash exports no cancelled
orders, so a drive to a cancelled order looks personal). It would nag about deliberate answers.

The checks, each on an answer that applies after recomputation:

- **(a) Category vs an order in hand.** The answer is `personal` or a commute category, the
  trip is not one of the two trips around a home stop that CLS-03's detour check sends to
  review, and some order was picked up at or before the trip's start and delivered at or after
  its end (EVT-04 times). D-26 says such a drive is business, whatever its origin or
  destination. Facts: each such order. Confidence 0.9 (CLS-03). The exclusion keeps the answer
  to CLS-03's own detour-home question ("Is the whole drive business?") from being questioned
  right after it is given; any other trip to or from home is checked.
- **(b) Own car vs recorded standing.** The SEG-12 answer is own car and SEG-12 (c) holds for
  its drive: the camera recorded the car standing (no silence over 60 s) over that time. Facts:
  the dashcam files of the halt's fixes over the drive. Confidence 0.95 (SEG-11 halt). Typical
  case: the answer was given at the edge of dashcam time (SEG-12 a), and later camera files
  show the car parked.
- **(c) Not my car vs a camera run** (Open, Q2). A VEH-03 "no car" answer, or a SEG-12 taxi
  or other answer, over a trip the camera recorded as a run (SEG-11). Facts: the run's files.
  Confidence 0.95. For SEG-12 answers this also means the answer starts to apply to the run's
  trip. Until Kirill answers, the run's trip applies (D-19) and one review item on it shows the
  replaced answer, with Q2 as its note, so nothing is replaced silently.

For each check that fires:

1. Compute its fact keys. If every key is in the answer's `kept`, stop: same evidence, no item.
2. Otherwise raise one REV-07 item on the answered trip (for (b), the first drive trip of the
   Google stretch the answer made), keyed to the answer's time range. Whether keys not in
   `kept` after a keep ask again is Q3; until Kirill answers, such evidence raises the item,
   with the question as its note.
3. The answer still applies: value as answered, confidence 1, evidence CLS-13 or SEG-12 plus
   REV-07 and the facts. The item holds the trip out of the IRS log until resolved, as any open
   item does (OUT-05, D-27).

Keep adds the item's fact keys to the answer's `kept`. Change stores a new answer (its `kept`
starts empty) or removes the answer, so the computed value applies. Either way the pipeline
reruns, as after any answer.

Where: (a) runs in classify right after the CLS-13 pass (src/core/classify.ts:413), with the
orders it already has. (b) runs in buildTimeline where SEG-12 (c) applies an answered drive
(src/core/segment.ts:568-571), which already knows the halt and its fixes. Both call one small
helper that filters by `kept` and builds the item. Cost: one pass over answers with a binary
search over orders; negligible.

## 6. Edge cases

- Same files imported again: same keys, no item after a keep.
- Kept, then another order turns out to be in hand (a new DoorDash file): a new key (Q3).
- Kept, then the answer is changed to another non-business category: new answer, empty
  `kept`, the item comes back for the same order. Correct: a new claim.
- An answer that no longer matches any trip: CLS-13's orphan item, not REV-07 (never both).
- (b) inside a silence where the car did not move (SEG-12 b): no item. The camera was off, so
  a round trip with it off cannot be ruled out.
- Detour home with an order in hand, answered personal on a trip CLS-03 sent to review: no
  item (check (a)). A plain delivery that ends at home, answered personal: an item.
- A routed distance the camera now covers (DIST-09), or a taxi answer a run replaces
  (SEG-12): the camera's value applies and one interim item shows the old answer (Q4, Q2).
- Golden runs use no answers (`NO_ANSWERS`), so they never raise REV-07.

## 7. Test plan

Synthetic fixtures in tests/fixtures/synthetic/, each with the SEG-01 invariant test:

- Main path: `REV-07-order-in-hand` (answer personal on a trip between pickup and delivery:
  the category stays personal, one REV-07 item listing the order, D-26 and the computed
  `delivery`).
- Critical failure path: `REV-07-kept-same-evidence` (the same answer with that order kept:
  no item; the category stays personal).
- `REV-07-detour-home` (a trip around a CLS-03 detour-home stop: no item),
  `REV-07-delivery-to-home` (order in hand, trip ends at home, no detour item: an item), `REV-07-new-order-after-keep` (a second
  order in hand: an item, pending Q3), `REV-07-changed-answer` (new answer, item again).
- `REV-07-own-car-standing` (SEG-12 own car, then a camera file covering that time with the
  car standing: the drive still counts, one item naming the file); `REV-07-own-car-silence`
  (silence, car did not move: no item).
- `DIST-09-camera-replaces-route` and `SEG-12-run-replaces-taxi`: the camera's value
  applies and one interim item shows the old answer.
- Golden impact: none (golden runs carry no answers). Miles and categories never change from
  this rule. A trip with an open REV-07 item leaves the IRS log rows until it is answered
  (D-27, OUT-05), so the log can shrink while items are open.

## 8. Open questions (for Kirill)

1. **A "not sure" mark on answers?**
   (a) No mark. Every answer binds until the user changes it; clear evidence against it is
   always shown (REV-07). (b) A "not sure" mark makes the app check that answer against weaker
   evidence too (any computed value of confidence 0.9 that changes deductibility), still never
   changing it by itself. (c) A "not sure" answer gives way to clear evidence automatically,
   with a note on the trip.
   Recommendation: (a). REV-07 already shows clear evidence against every answer, so "not
   sure" adds a second kind of answer without adding safety; (c) lets the log change without a
   tap, which the direction rules out.

2. **Which answers are checked in the first version?**
   (a) The two from the issue (category vs an order in hand; own car vs the camera standing)
   plus "not my car" (VEH-03 "no car", SEG-12 taxi or other) vs a camera run, which also stops
   a camera run from silently replacing a taxi answer. (b) Only the two from the issue; then a
   run keeps replacing a SEG-12 taxi or other answer, an exception to D-46 (1), and only the
   interim item tells the user.
   (c) (a) plus more kinds: gas station answers vs an order at the stop, Timeline file choices
   once new data makes one file clearly better.
   Recommendation: (a). The third check rests on the same camera evidence as the second;
   the kinds in (c) have no clear evidence (gas stations sell DoorDash orders).

3. **After "keep", does new evidence ask again?** The same evidence never asks again.
   (a) Ask again when the evidence names a fact the user has not kept: another order, another
   camera file. (b) Never ask again about that answer until it is changed.
   Recommendation: (a). Re-importing the same files never re-asks, and a new file is
   new evidence the user has not seen.

4. **An accepted routed distance when the camera later covers the trip.** Today the camera's
   distance replaces it with no item and the answer is deleted (D-19, DIST-09). (a) Keep that:
   routing is an estimate, the camera measured. This is an exception to D-46 (1): the answer
   goes without a tap. (b) Raise an item showing both distances once.
   Recommendation: (a). D-19 already settled that the camera's distance wins without review.
   Until Kirill answers, the answer is kept and one item shows it, with this question as its
   note.

5. **Can contradiction items be approved in bulk?** REV-06 lets visible items be approved
   together. (a) No: each contradiction item is opened on its own, since it exists so the user
   looks at the evidence (as LOC-04 (e) excludes combined items). (b) Yes, like other items.
   Recommendation: (a). Until Kirill answers, REV-07 items are answered one at a time (the
   review route of hard rule 8), with this question as their note.

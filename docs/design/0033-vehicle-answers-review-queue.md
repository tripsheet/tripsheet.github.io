# 0033 — Vehicle answers in the review queue

Issue #191. Follow-up 1 of design 0032 (section 8). Builds on designs 0001 (vehicles), 0011
(SEG-12), 0019 (REV-07), 0020 and 0021 (vault kinds and import checks), 0027 (review queue) and
0032 (vehicles in the app). Decisions read: D-19, D-47, D-52, D-59. Rules: VEH-03, VEH-04,
SEG-12, REV-05, REV-06, REV-07, STO-02, STO-06.

## 1. Context

Design 0032 built VEH-01 to VEH-04 without answers. Its review items ("Which vehicle?", the
VEH-04 exception, the two VEH-04 b bulk items) show a question and a hint to edit periods, with
no buttons (src/core/vehicles.ts:170, `HOW_TO_RESOLVE`; src/worker/queue.ts:117). It also left
SEG-12 asking on every date, because gating it then would have swapped an answerable question for
a dead one (design 0032, 5.3).

What exists to reuse:

- Answers are vault rows keyed by source facts (STO-02; `answerKey`, src/storage/vault.ts:141),
  read in save order, latest last (`readVaultInputs`, vault.ts:198).
- The queue builds offers per rule (`offersOf`, src/worker/queue.ts:36) and writes them through
  `applyAnswer` (queue.ts:150): shape check, one transaction, full recompute.
- "Your answers" lists stored answers with Undo; an item about an old answer gets an `undo` list
  (queue.ts:110, CLS-13).
- REV-07 is designed (0019) but not built (#133); nothing in src names it.

What v1 did. v1 (not readable in this session; via design 0001 and LEGACY_MAP.md:217) stored a
manual `legs.vehicle_id` on the leg row, which a reimport lost. VEH-03 (a) replaces it with an
answer keyed to a time range, so it survives recomputation. v1 had no "no car" answer, no
period extension and no deleted-vehicle check. LEGACY_MAP.md needs no change: line 217 already
maps the override to VEH-03 (a).

## 2. Goal and non-goals

Goal: every VEH-03 and VEH-04 item can be answered in the queue; answers live in the vault,
survive recomputation, extend periods when they must, and are shown again when they no longer
fit (deleted vehicle, lost, contradicted by the camera). SEG-12 (a) stops asking on dates no
period covers.

Non-goals:

- Reports (#150), the "Unassigned" line, VEH-07 to VEH-09.
- REV-07 (a), (b) and the SEG-12 half of (c) (#133). Only VEH-03's part of (c) is built here.
- A "Change vehicle" control in the day view. Answers come from review items.
- Merging duplicate one-day periods the extension may leave (the user edits them on `#setup`).

## 3. Rules

No rule changes meaning. Wording updated in docs/spec/RULES.md:

- **VEH-03**: (a) the answer is a vehicle, "no car" or other (VEH-04 already offers other "as
  VEH-03 answers"); other makes the trip `other`, counted in no total, as SEG-12's "another
  vehicle". Readings point here for blocks, deleted and lost items. A pending note for Q2.
- **VEH-04**: the per-day block is one question per local date; the bulk item's "mark as no car"
  is one answer over the item's range.
- **SEG-12**: a pending note: until Q1 is answered, the period gate applies to (a) only.
- **REV-05**: offers are in the tables of designs 0027 and 0033.
- **REV-06**: VEH-03 and VEH-04 join the items without a default.
- **REV-07 (c)**: "a VEH-03 'no car' or other answer" (other is a "not my car" answer, D-47 (3)).
- **STO-06**: a trip vehicle answer may name a vehicle the file does not hold (VEH-03 asks).

## 4. Data

### Vault: one new answer kind, no migration

| kind | json (core type `TripVehicleAnswer`) | key |
| --- | --- | --- |
| `tripVehicles` | `{ start, end, vehicle: <vehicle id> \| 'taxi' \| 'other', keptFacts?: string[] }` | `start/end` |

- `start`, `end`: epoch ms UTC, the range of the item answered (STO-02: source times, never a
  trip index).
- `vehicle`: a vehicle id, `'taxi'` ("no car") or `'other'`. The two words are reserved: a
  vehicle record's id may not be `taxi` or `other` (worker ids are UUIDs; `my-car` is fine).
- `keptFacts`: REV-07's kept facts, `dashcam:<sha256>` each (design 0019). Absent means none.
  It is not part of the key, so Keep replaces the same row.
- Same range again replaces the row and takes a new `seq` (STO-02). Different ranges accumulate;
  where they overlap, the latest `seq` wins (VEH-03 a). Nothing deletes older answers.
- Deleting a vehicle does not delete answers naming it (`deleteVehicle`, vault.ts:222, stays as
  is): VEH-03 asks about them.

### Core

- `PipelineAnswers.tripVehicles: readonly TripVehicleAnswer[]`, save order; `NO_ANSWERS` gets
  `[]`; `readVaultInputs` fills it.
- `Review` gains two optional fields: `answer?: TripVehicleAnswer` (the stored answer an item is
  about: deleted vehicle, lost, REV-07) and `facts?: string[]` (REV-07's fact keys). #133 may fold
  them into 0019's `contradiction` when it adds the other checks.
- `BuildInput.seg12Asks?: (t: number) => boolean` (absent: always true).
- `VehicleContext` gains `dashcam: readonly ClockPeriod[]`, to name a run's files.
- `PIPELINE_VERSION` 12 → 13.

Working DB: no table change; items and `vehicleReviews` carry the new reviews.

## 5. Algorithm

### 5.1 VEH-03 (a) in `assignVehicles` (src/core/vehicles.ts)

Runs where it runs now, after the Flex blocks. It still changes only fields of drive trips, so
SEG-01 holds by construction.

1. **One car** (VEH-01) unchanged: every drive gets it; no review. Answers: see Q2 (interim:
   a drive inside an answer that is not the only car gets a VEH-03 item, Undo only).
2. **Valid answers**: those whose `vehicle` is `taxi`, `other` or an existing vehicle. An answer
   naming a deleted vehicle is ignored for matching.
3. **Match** each drive trip: walk the valid answers from latest to earliest; the first whose
   `start <= trip.start <= end` applies. Confidence 1; evidence VEH-03 "your answer: <name |
   no car | another vehicle>", plus "without your answer: <what 4 below gives>" (REV-07 wants
   the computed value shown).
   - a vehicle: `vehicle` = that id.
   - `taxi`: `mode` = `taxi`, `vehicle` null (CLS-11, OUT-07).
   - `other`: `mode` = `other`, `vehicle` null; counted in no total (as SEG-12).
4. No answer: today's VEH-03 b, c, d and VEH-04, unchanged except the blocks in 5.2.
5. **Deleted vehicle**: for each answer from step 2's ignored set, a review on every drive trip
   whose start it contains: rule VEH-03, key = the answer's range, `answer` set, "You answered
   that these drives were in <the deleted vehicle>, which you deleted. Which vehicle was it?".
   The trips meanwhile take their computed value (rule text: "ignored").
6. **Lost**: an answer (valid or not) whose range contains no drive trip's start gets one item in
   `vehicleReviews` (no carrier), rule VEH-03, key = its range, `answer` set, "Your vehicle answer
   for <range> no longer matches any drive." A lost answer never also gets step 5's item.
7. **REV-07 (c)**: an applied `taxi` or `other` answer over trips with a dashcam part (SEG-11
   run). Facts: `dashcam:<fileId>` of the fixes in those parts (`origin.fileId`,
   src/core/dashcam.ts:66). If some fact is not in `keptFacts`: one REV-07 item, key = the
   answer's range, `answer` and `facts` set, on each such trip; evidence "REV-07: the camera
   recorded this drive (D-19)". The answer still applies; the open item keeps the trip out of
   the IRS log (OUT-05). All facts kept: no item.

Cost: trips × answers; both are hundreds to thousands. A sort plus a scan is enough if needed.

### 5.2 VEH-04 exception: one block per local date

Exception trips (camera, SEG-13 stretch, own-car answer, work day) are grouped by their local
start date. Each group gets one review on each of its trips, same key and question:

- key: first trip's start to last trip's end;
- question: "No vehicle was in use on <date>, but <reasons>. Which vehicle did you use for
  these drives?", reasons from the group ("the camera recorded a drive", "you said a drive was
  your own car", "you worked that day").

The answer covers the range, so it also applies to that date's other drives between the first
and last (VEH-04 a made them `taxi`). That is intended: it answers the day.

VEH-03 d stays per trip (key = trip range). VEH-04 b keeps its two bulk items (key = first to
last trip of the side).

### 5.3 SEG-12 period gate

`runPipeline` builds `seg12Asks` from `vehicleGate(given.vehicles, timeZone)` (vehicles.ts):
always true under VEH-01's one car or when no period exists; otherwise true when a period of an
existing vehicle covers the local date of `t`. `buildTimeline` reads it where SEG-12 (a) marks an
edge drive awaiting (src/core/segment.ts:448, :455): not asked → the drive is built as a plain
Google drive trip, and VEH-04 takes it (taxi, the exception block, or the bulk item). A stored
SEG-12 answer still applies (`answerFor`, segment.ts:412).

Not gated, pending Q1: SEG-12 (b), (c), and an edge drive that covers a whole dashcam range
(it "asks as (c)", segment.ts:462). Those drives are no trips until answered, so VEH-04 has
nothing to take; they keep asking SEG-12's question, which is the review-queue route.

The 0032 branch "VEH-04 waits for the SEG-12 answer" stays: it is reached only with two or more
vehicles and no period at all, where the gate is off.

### 5.4 Offers in the queue (REV-05, REV-06)

No item here has `approve` (no default): bulk approve skips them all. "All vehicles" is every
vehicle, in save order; labels are the user's names, rendered as text.

| Item | Question (core) | Offers | Value range |
| --- | --- | --- | --- |
| VEH-03 d, "Which vehicle?" | as today | the vehicles in use that date, then "No car (taxi or ride-share)", "Another vehicle, or on foot" | trip |
| VEH-04 exception block | 5.2 | all vehicles, no car, other | block |
| VEH-04 b bulk | as today | "Mark all as no car"; a link to `#setup` ("Add a vehicle or an in-use period") | item |
| VEH-03 deleted vehicle | 5.1 step 5 | all vehicles, no car, other; Undo | answer |
| VEH-03 lost | 5.1 step 6 | Undo only | — |
| REV-07 (c) | "You said no car, but the camera recorded these drives. Keep your answer?" | "Keep my answer" (same row, `keptFacts` ∪ `facts`); all vehicles; the other of no car/other; Undo ("Remove my answer": the computed value) | answer |

An offer's value is `{ start, end, vehicle }`. Answering an item with the answer's own range
replaces that row (same key). Undo uses the existing `undo` list, found by `answerKey` of
`r.answer`. REV-07 evidence lines name the files by vault file name (`readSourceNames`).

**Duplicate items.** A block or answer item sits on several trips with one key. `buildQueue`
keeps one queue item per (rule, key start, key end), at the first carrier's seq. SRC-07, which
already puts one item on each trip of a stretch (src/core/segment.ts:858), collapses the same
way; its answers do not change.

### 5.5 Period extension on save (worker, `applyAnswer`)

For each `tripVehicles` put that names a vehicle id, inside the same vault transaction as the
answer:

1. The vehicle must exist in the vault: else refuse, write nothing ("This vehicle no longer
   exists.").
2. Dates: the local start dates of the working DB's trips whose start lies in the range and that
   VEH-03 reads as drive trips (`isVehicleTrip`: mode `drive`, or made `taxi`/`other` by VEH-03 or
   VEH-04, told by their evidence). Pure, vehicles.ts `answerDates`.
3. For each date, ascending, not covered by that vehicle's periods: extend a period of it whose
   `last` is the day before (`last` = date) or whose `first` is the day after (`first` = date);
   else add a one-day period. Consecutive dates chain. Pure, vehicles.ts `extendPeriods`; the
   worker gives new ids.
4. Each changed or new period passes `checkRange` (the setup write check). Overlap with another
   vehicle never asks VEH-02's default question and stores no default (as "Not now"): VEH-03 d
   then asks about that date's other drives, so nothing is guessed.
5. Then the full recompute, as today.

Undo deletes the answer only; added dates stay periods. "Your answers" says so next to Undo:
"Undo keeps the dates added to <vehicle>'s in-use periods; change them under Vehicles and
settings."

### 5.6 Worker protocol and UI

- `WRITTEN` gains `tripVehicles`; `SHAPES.tripVehicles` checks every put.
- `QueueIndex` gains `vehicles: { id, name }[]` so "Your answers" can describe a row ("Drives
  <range>: <name | no car | another vehicle>", or "a deleted vehicle").
- src/app/ReviewQueue.tsx: the `describe` case, the bulk item's link, the Undo note. No new
  screen; buttons come from `offers` as today.
- src/core/vehicles.ts drops `HOW_TO_RESOLVE`; queue.ts drops `vehicleHint`.

### 5.7 Vault import (STO-06 step 5)

- `SHAPES.tripVehicles`: keys `start`, `end`, `vehicle`, optional `keptFacts`; `range(a)`;
  `vehicle` is `taxi`, `other` or an `isId`; `keptFacts` an array of
  `dashcam:<64 lowercase hex>`. Key = `start/end`.
- `SHAPES.vehicles`: id not `taxi` or `other`.
- A trip vehicle answer naming no vehicle of the file is accepted (the deleted-vehicle state is
  valid and round-trips); VEH-03 raises its item after the recompute.
- An older app meets an unknown kind and shows the newer-version message (design 0020).

## 6. Edge cases

- Two answers overlap: the latest wins on the overlap; undoing it brings the older one back.
- A trip split by recomputation: both parts start inside the range, both get the answer
  (design 0001, section 6). A trip that grows earlier than the range: the answer no longer
  contains it; if no other drive starts inside, the lost item shows.
- A "no car" day block whose range also holds a VEH-04 a `taxi` drive: it stays `taxi`, now with
  confidence 1. With other, it becomes `other`.
- Answering a camera day with a vehicle: the date joins that vehicle's periods, so the day's
  other drives get it by VEH-03 b.
- A vehicle picked for a date another vehicle covers (deleted-vehicle or REV-07 item): no default
  is stored; the date's other drives go to "Which vehicle?".
- The vehicle is deleted between list and tap: refused, nothing written.
- New camera file under a kept "no car": a new fact, REV-07 asks again (0019, Q3).
- A bulk "no car" over a work day: allowed by VEH-04 b; a camera run in it raises REV-07.
- SEG-12 (a) gated drive on a work day inside the span: the exception block asks; outside the
  span: the bulk item; elsewhere `taxi`.
- No vehicle entered (D-59): nothing here runs; no item, no gate. Golden runs are this case.

## 7. Test plan

Synthetic data built in the tests (invented numbers only); every core case asserts SEG-01 and
that items' kinds, starts and ends equal the run without answers.

- **Core** (tests/core/vehicles-answers.test.ts): `veh-answer-matching` (latest wins on overlap;
  start on the range's edge matches; a split trip keeps the answer; taxi and other set the mode;
  confidence 1); `veh-day-block` (two exception trips on one date carry one key; a `taxi` drive
  between them takes the block answer); `veh-deleted-vehicle` (answer ignored, computed value
  applies, VEH-03 item with `answer` on each trip); `veh-lost-answer` (one standalone item, never
  also a deleted item); `veh-no-car-camera-run` (taxi applies, REV-07 item names the file;
  with that file in `keptFacts` no item; a second file asks again); `seg12-period-gate` (edge
  drive on an uncovered date is not awaiting and becomes `taxi`; on a covered date it awaits;
  one car: unchanged; a (c) drive still asks).
- **Extension** (tests/core/vehicles-checks.test.ts): `extendPeriods` extends after, before,
  chains consecutive dates, adds a one-day period, leaves a covered date alone.
- **Worker** (tests/worker/queue.test.ts): a vehicle answer on a no-vehicle day stores the answer
  and the extended period in one transaction and the trip comes back with that vehicle; a put
  naming a deleted vehicle writes nothing; offers per item as in 5.4, none with `approve`; one
  queue item per key for a block.
- **Storage** (tests/storage): round-trip of `tripVehicles` with `keptFacts`; an answer naming a
  missing vehicle is accepted; a bad `vehicle`, a bad fact key, or a vehicle id `taxi` is refused
  and the vault is unchanged.

Main path: a work day with no period asks once; picking a car fixes the day and extends the
period. Critical failure path: a "no car" answer on a camera run stays applied and shows REV-07.

Golden impact: none. Golden runs have no vehicles and no answers (D-59), so the gate is off and
no item changes.

## 8. Open questions

Two questions for Kirill (section 9). Everything else stays within VEH-01 to VEH-04, SEG-12,
REV-05 to REV-07 and STO-02, STO-06. Safe whichever way he answers: the answer kind, matching,
blocks, the extension, deleted and lost items, REV-07 (c), the offers, the import checks and
the gate for SEG-12 (a).

Left for the answers: Q1 changes only which SEG-12 (b)/(c) drives ask (5.3); Q2 changes only
step 1 of 5.1. Until then both go to the review queue as described, with no default.

## 9. Open questions for Kirill

**Q1. SEG-12 on a date with no car in use, when the camera saw the car standing.** SEG-12 says
that once periods exist it asks only on dates a period covers, and "VEH-04 handles the rest".
That works when Google's drive is a trip at the edge of camera time (a). But in cases (b) and
(c) the camera recorded the car standing (or silent and not moved) while Google shows a drive:
there the drive is not a trip until answered, so VEH-04 has nothing to decide, and D-19 says
such a drive goes to review.

- (a) Do not ask: no trip, no miles, no question (like VEH-04's "not your car"). Risk: a gig day
  with incomplete periods loses its question silently.
- (b) Make it a trip and let VEH-04 decide: `taxi` on a plain day, the "Which vehicle?" block on a
  work day, the bulk item outside the periods. Risk: Google's drive over camera standing counts
  as an unassigned drive outside the periods.
- (c) Keep asking SEG-12's question for these drives on every date (only (a) is gated).
  Few extra questions: it needs camera data on a day no car was in use.

Recommendation: (c). It never decides silently, follows D-19, and the existing question already
offers own car, taxi or other. It is also what the code does until you answer.

**Q2. One car again, with stored vehicle answers.** VEH-01 (D-59) says that while one vehicle
exists with no in-use period, every drive gets it and no vehicle review appears; VEH-03 does not
run. If you had two cars, answered "no car" for some drives, and then deleted the second car and
the first car's periods, those drives would count again as your car, with no message. D-47 says
an answer is never overridden silently.

- (a) Keep VEH-01 as written: answers are ignored while one car applies.
- (b) Answers still apply under one car: "no car" and other keep those drives out; a vehicle
  answer is the one car anyway. No vehicle review.
- (c) Ignore them, but show each such answer as a review item with Undo.

Recommendation: (b). It keeps your word and adds no question. Until you answer, the app does
(c), so nothing changes in the log without you seeing it.

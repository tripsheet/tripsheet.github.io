# 0032 — Vehicles, odometer readings and tax-year settings in the app

Issue #149. Roadmap phase 3. Builds on design 0001 (vehicles, odometer), 0020 (vault), 0021
(export and import), 0027 (review queue), 0006 (OUT-12) and 0018 (OUT-13). Decisions read: D-12,
D-24, D-34, D-38, D-45, D-47, D-48, D-52. Rules: VEH-01 to VEH-06, OUT-12, OUT-13 (meaning
unchanged); STO-02, STO-05, STO-06 and the VEH section header (wording updated).

## 1. Context

The reports need facts no file holds: which cars the user drove and when, odometer readings, and
two yes/no settings per tax year (home office, OUT-12; accepted orders, OUT-13). Design 0001
settled the rules; nothing of them is built. src/core has no vehicle code
(src/core/golden-compare.ts:189 says so), the vault has only `answer` and `setting` rows
(src/storage/vault.ts:14-49), and there are no reports (#150).

What v1 did (from design 0001, section 1; v1 could not be read in this session): vehicles and
ranges in tables that survive a reimport (db.py:321-360); the trip vehicle derived from the trip
start, never stored, "ambiguous" or "unassigned" instead of a guess (db.py:1889-1919); odometer
readings with no monotonic check (db.py:362-387). Its bugs: a bare `active_to` date read as UTC
midnight, so the last day was lost (app.py:1328-1349, db.py:1869-1886); reconciliation summed all
vehicles' legs (db.py:2167-2171).

## 2. Goal and non-goals

Goal: one screen where the user enters vehicles, in-use periods, overlap defaults, odometer
readings and the per-year settings; all stored in the vault, exported and imported with it; every
write checked; vehicle and period changes recompute the trips (VEH-02 to VEH-04, so `taxi` on a
no-vehicle date appears).

Non-goals (follow-up issues, section 8):

- Answers to vehicle review items ("Which vehicle?", "no car", the bulk VEH-04 b answer), the
  period extension of VEH-03, deleted-vehicle and lost-answer items, REV-07 (c) for "no car".
- SEG-12 asking only inside periods (see 5.3 for why it waits).
- Reports: VEH-07 to VEH-09, OUT-10, applying OUT-12 and OUT-13 (#150).
- Odometer CSV import (design 0001).

## 3. Rules

No rule changes meaning. Exact text in docs/spec/RULES.md.

- **VEH section header**: VEH-02 to VEH-04 run after the timeline and the Flex blocks are built
  (VEH-04 reads the blocks), before SES-02 to SES-04, EVT-08 and CLS. Design 0001 said "right after
  EVT"; the blocks come later in today's pipeline (src/core/pipeline.ts:95).
- **STO-02**: vehicles, in-use periods, overlap defaults and odometer readings are answer rows,
  keyed by their own id (like labels).
- **STO-05**: the allowlist stays `answer` and `setting`; vehicle records travel as answer rows.
- **STO-06**: step 5 checks the new kinds, their vehicle references and VEH-06, and the two
  per-year setting keys.

## 4. Data

### Vault: answer rows, no migration

Design 0020 already planned new kinds "as a new line, no migration" and the per-year settings
"as rows, with no migration" (0020, section 4). Answer rows give, for free: the export allowlist,
the STO-08 triggers, the import path with shape and key checks, and `seq` as the entry order
that VEH-02's "latest wins" needs. Tables would add a migration, twelve triggers, a second
replace path and foreign keys the in-memory import database must also enforce, for no new
guarantee: the cross-row checks (references, VEH-06) are code either way. Labels already set the
precedent of a user-made record with its own id.

| kind | json (core type) | key |
| --- | --- | --- |
| `vehicles` | `{ id, name, ownership: 'owned' \| 'rented', inService: date \| null, line34, line35, line36: 'yes' \| 'no' \| null }` | id |
| `vehiclePeriods` | `{ id, vehicle, first: date, last: date \| null }` (null = still in use) | id |
| `overlapDefaults` | `{ id, vehicle, first: date, last: date \| null }` | id |
| `odometer` | `{ id, vehicle, at: epoch ms UTC, miles, source: 'photo' \| 'service_record' \| 'manual', note: string }` | id |

`date` is a local calendar date `YYYY-MM-DD` (OUT-08's time zone). Ids are made by the worker
(`crypto.randomUUID`, as for labels). Editing a record puts the same id again: it replaces the
row and takes a new `seq`, so an edited default becomes the latest.

### Vault: settings rows

| key | json | absent |
| --- | --- | --- |
| `homeOffice/<year>` | `{ "on": false }` or `{ "on": true, "office": { "lat", "lng" } }` | no |
| `acceptedOrders/<year>` | `{ "on": boolean }` | no |

`<year>` is four digits. "Yes" for OUT-12 always carries the picked home's position (OUT-12).

### Core

- `PipelineInput.given.vehicles: { vehicles, periods, defaults }`, each in `seq` order. Readings
  and the two settings are not pipeline input: they only feed reports.
- `Trip.vehicle: Inferred<string> | null` (vehicle id; null for non-drives and for "Unassigned"
  drives; with no vehicle entered, the assumed car `my-car`, VEH-01, D-59).
- `PipelineResult.vehicleReviews: Review[]` for the two VEH-04 b bulk items (no carrier trip);
  the worker's `otherReviews` (src/worker/days.ts:210) lists them.
- `PIPELINE_VERSION` 10 → 11.

Working DB: unchanged tables; items carry `vehicle`.

## 5. Algorithm

### 5.1 Write checks (pure, src/core/vehicles.ts)

Used by the worker on every write and by vault import step 5; one function per check, each
returning null or a fixed message.

- **Vehicle**: name 1 to 200 characters after trimming ("Give the vehicle a name."), not equal to
  another vehicle's name ("Another vehicle already has this name."); `inService` a real date.
- **Period / default**: real dates, `first <= last` when `last` is set ("The last day cannot be
  before the first day."); the vehicle exists.
- **VEH-05**: miles a finite number, at least 0, below 10 000 000, at most one decimal (checked as
  `Math.abs(m * 10 - Math.round(m * 10)) < 1e-6`; the page accepts only `^\d{1,7}(\.\d)?$`):
  "Miles must be a number of at least 0 with at most one decimal."; source from the list; note at
  most 500 characters; the vehicle exists.
- **VEH-06**: take the vehicle's stored readings, drop the one being edited (same id), add the new
  one, sort by time. Same instant: "Not saved: <vehicle> already has a reading at <time>
  (<miles> mi)." Lower than an earlier one: "Not saved: the odometer cannot go down. The reading
  at <time> shows <miles> mi, more than this one." Higher than a later one: "Not saved: the
  odometer cannot go down. The later reading at <time> shows <miles> mi, less than this one."
  Equal values pass. `<time>` is local, e.g. "Mar 3, 2026, 2:15 PM"; `<miles>` like "41,230.5".
  The vehicle name is the user's text, shown as text.
- **Local time to UTC** (VEH-05): `utcFromLocal(date, time, timeZone)` in src/core/time.ts, next
  to `utcFromParts`; pure, uses `Intl` like src/core/places.ts:70. A time that does not exist (the
  spring-forward hour) is refused: "This time does not exist on that date (clocks moved forward)."
  A time that occurs twice (fall back) takes the earlier instant. The worker converts with the
  vault's time zone; the page sends the date and time as typed.
- **VEH-02 overlap ranges**: `overlapRanges(period, periods)`: the maximal date ranges inside the
  new period where periods of two or more different vehicles cover each date, each with its
  vehicles and the vehicle of the latest stored default covering the whole range (or null).
  Periods of the same vehicle never make an overlap.

### 5.2 Writes (worker)

1. Parse and check the request (5.1). A failure writes nothing and returns the message.
2. Saving a period whose `overlapRanges` is not empty, sent without `defaults`: nothing is written;
   the reply lists the ranges. The page asks "Which vehicle is the default on <first> to <last>?"
   with one button per vehicle (the current default preselected) and "Not now: ask me per trip".
   The page sends the period again with the picks; "Not now" stores no default (VEH-03 d then
   asks, so nothing is guessed).
3. One vault transaction: the put or delete, plus the picked defaults. Deleting a vehicle deletes
   its periods, its readings and the defaults naming it in the same transaction, after a
   confirmation that says so ("Delete <name>? Its 2 in-use periods and 5 odometer readings are
   deleted too."). Deleting a period leaves defaults alone (a default only acts where two
   vehicles cover a date).
4. Recompute: after a write of `vehicles`, `vehiclePeriods` or `overlapDefaults` the full
   recompute runs (STO-03), as after a review answer (src/worker/queue.ts:187); its failure says
   "Your change was saved, but recomputing failed: ...". Readings and settings run nothing: the
   pipeline does not read them, so its output cannot change. OUT-12 and OUT-13 say a setting
   change recomputes the reports only, and there are none yet; #150 computes reports from the
   working DB and the vault when they are shown, or recomputes on these writes if it stores them.

### 5.3 Core: VEH-02 to VEH-04 (src/core/vehicles.ts, `assignVehicles`)

Runs once per pipeline, after `flexBlocks` (src/core/pipeline.ts:95), on the built items. It
changes only fields of drive trips (`mode`, `vehicle`, `confidence`, `evidence`, `reviews`); it
never adds, removes or moves an item, so SEG-01 holds by construction.

1. One car (VEH-01, D-59): with no vehicle, the assumed car `my-car`, "My car". While exactly one
   vehicle exists and no period names it, every drive trip gets it, 0.95, evidence VEH-01 "only
   one car: <name>"; steps 2 to 4 are skipped and there are no reviews.
2. For each drive trip, its local start date `d` (one `Intl` formatter, compared as
   `YYYY-MM-DD` strings, so the last day counts in full: fixes v1's bug).
3. Vehicles with a period covering `d` (VEH-02):
   - one: that vehicle, 0.95, evidence names the period (VEH-03 b);
   - two or more: the latest default containing `d` names one of them → that vehicle, 0.8
     (VEH-03 c); otherwise a review on the trip, VEH-03, "Two or more of your vehicles were in
     use on this date. Which vehicle was this?", no default, evidence names the vehicles (d).
4. None covers it (VEH-04), with the declared span from the earliest `first` to the latest
   `last` (open reaches past the data):
   - a trip awaiting SEG-12 stays as it is, evidence "VEH-04 waits for the SEG-12 answer". Its
     question already offers own car, taxi or other; applying SEG-12's period gate now would
     swap an answerable question for one with no buttons. The gate comes with the answers;
   - inside the span, the trip has a dashcam part (SEG-11), SEG-13 evidence or a SEG-12 "my own car" answer (its evidence "the user answered the question about this drive"), or `d` has a
     DoorDash order event or overlaps a Flex block: a review on the trip, VEH-04, "No vehicle
     was in use on this date, but <the camera recorded this drive | you said this was your own car | you worked that day>. Which
     vehicle was this?", no default;
   - inside the span otherwise: `mode` becomes `taxi`, confidence min(current, 0.9), evidence
     VEH-04 with the date. The trip keeps its measured distance for reference (CLS-11);
   - outside the span: the trip stays a drive with `vehicle` null and joins the bulk item of its
     side: one review before the span and one after, keyed from the first to the last such trip,
     "No vehicle entered for these dates: add a vehicle, or mark as no car". With two or more
     vehicles but no periods, all drives are "before".

Until the follow-up, the screen notes on these items how to resolve them without a per-trip
answer: add or extend a period, or set a default (VEH-03 d, VEH-04). The queue already shows an
item with no offers as question and evidence only (design 0027, REV-05).

Size: thousands of trips, tens of periods: O(trips × periods), well under a second.

### 5.4 Vault import (STO-06 step 5)

Added after the existing checks, in row order, each failure naming table, row and check only:

- the four new kinds pass `SHAPES` and their key equals the id;
- every period, default and reading names a `vehicles` row of the file ("names no vehicle");
- period and default `first <= last`;
- VEH-06 per vehicle over the file's readings ("odometer reading out of order (VEH-06)" or "two
  readings at the same time (VEH-06)"); one failure refuses the whole file;
- settings: `timeZone`, or a key `homeOffice/<4 digits>` or `acceptedOrders/<4 digits>` with the
  shape above; another key gets the newer-version message, as today.

The confirmation counts (STO-06) count vehicle records as answers; the wording stays.

### 5.5 Worker protocol

```
| { type: 'setup' }                                   -> { setup: SetupIndex }
| { type: 'setupWrite'; op: SetupOp }                 -> { setup } | { overlap: OverlapRange[] } | error
SetupOp =
  | { op: 'vehicle'; vehicle }            | { op: 'deleteVehicle'; id }
  | { op: 'period'; period; defaults: { first, last, vehicle }[] | null }
  | { op: 'deletePeriod'; id }            | { op: 'deleteDefault'; id }
  | { op: 'reading'; reading: { id?, vehicle, date, time, miles, source, note } }
  | { op: 'deleteReading'; id }
  | { op: 'homeOffice'; year; on; office: LatLng | null }
  | { op: 'acceptedOrders'; year; on }
```

`SetupIndex`: time zone; vehicles, periods, defaults, readings (with `at`, which the page shows in
local time); the tax years; the homes. A missing `id` makes a new record. Size limits as in
`applyAnswer` (src/worker/queue.ts:142-144).

- **Homes** (OUT-12): read from the working DB's `home` output, the same as the queue
  (src/worker/queue.ts:133). Each: position, name (its home label's name, or "Home" with the local
  date of its first Google `HOME` visit, which is `from` plus the 30-day margin of LOC-01), and
  whether it is a night home waiting for its LOC-01 answer. The worker accepts an office only at
  one of these positions.
- **Office found**: per year with "yes", whether a home lies within 150 m of the stored position;
  if not, the year counts as no and the screen warns "Pick your home office again".
- **Tax years**: every local year from the first to the last timeline item, plus every year that
  has a stored setting; newest first. No data: "Import your files to set the tax-year settings."

## 6. UI: one screen, `#setup`

"Vehicles and settings", linked from the home screen like `#review`. One column, 44 px targets,
native inputs (`type=date`, `type=time`, `inputmode=decimal`). Every name, note and message is a
React text node; nothing uses `innerHTML` (CLAUDE.md rule 7).

- **Vehicles**: one card per vehicle: name, owned or rented, date placed in service, and the three
  Part V questions as Yes / No / Not set (line 34 "Was the vehicle available for personal use
  during off-duty hours?", 35 "Was the vehicle used primarily by a more than 5% owner or related
  person?", 36 "Is another vehicle available for personal use?"). Under it: in-use periods (first
  day, last day or "Still in use") and odometer readings (date, time, miles, source, note), each
  with Edit and Delete. "Add vehicle" at the end. With no vehicle stored, the card shows the
  assumed "My car" (D-59) with no Delete, under "Tripsheet assumes every drive was in one car.
  Rename it and fill it in below; add another vehicle only if you drove more than one." A rename,
  a Part V answer, a reading or a period stores it in the same transaction. Its periods list says
  "No period needed: while this is your only vehicle, it is in use on every date." Adding a second
  vehicle while the only one has no period returns the question (nothing written); the form then
  asks "When was <name> in use?" (first day prefilled with the first date with data, still in use
  or a last day) and sends the vehicle again with `firstPeriod`, saved with it in one transaction.
- **Default vehicle on shared dates**: the stored defaults, each with Delete.
- **Tax-year settings**: per year two questions, each with the note RULES.md gives, default No:
  - "Is your home your principal place of business (a qualifying home office)?" Note: "You and
    your tax preparer decide this (IRS Pub. 463, ch. 4; Rev. Rul. 99-7)." With Yes, the homes on
    the map and as a list to pick from; preselected when there is one, never a night home waiting
    for its answer. Save is off until a home is picked.
  - "Count driving after DoorDash offered an order you accepted as business?" Note: "IRS rules
    treat the drive to the first work stop as commuting (Pub. 463, ch. 4; Rev. Rul. 99-7). Decide
    this with your tax preparer."
- While a recompute runs: "Saving and recomputing..."; refusals show the message under the field.

## 7. Test plan

Synthetic data built in the tests (invented numbers only).

- **Write checks** (tests/core/vehicles-checks.test.ts): VEH-05 refuses -1, 12.34, NaN; accepts
  0 and 41230.5. VEH-06: a lower later reading refused with the earlier reading's time and miles in
  the message; equal accepted; same instant refused; editing a reading does not conflict with its
  own old value. Period `first > last` refused. `utcFromLocal`: a normal time; the spring-forward
  gap refused; the fall-back hour gives the earlier instant. `overlapRanges`: an owned car and an
  overlapping rental give one range; two periods of one vehicle give none; three vehicles split
  into ranges with constant vehicle sets.
- **Core** (tests/core/vehicles.test.ts), fixtures from design 0001: `veh-two-sequential` (switch
  day; a trip at 23:30 local on the last day, already the next day in UTC, stays on the first
  car); `veh-overlap-default` (default, a later default replacing it on some dates, an overlap
  with no default going to VEH-03 review); `veh-no-vehicle-day` (inside the span a plain Timeline
  drive becomes `taxi`; a dashcam trip and a trip on an order day go to review; drives before the
  first period give one bulk item and stay drives). Every case asserts that items' kinds, starts
  and ends equal the run without vehicles (SEG-01), and that with no vehicles the result equals
  today's.
- **Storage** (tests/storage): vault export and import round-trip of all four kinds and both
  settings; an import with a decreasing reading, a dangling vehicle id, or a bad setting key or
  value is refused and the vault is unchanged; deleting a vehicle removes its periods, readings
  and defaults in one transaction.
- **Worker**: a reading or setting write leaves `computedAt` unchanged; a period write recomputes
  and a no-vehicle trip comes back `taxi`; an overlapping period without defaults writes nothing
  and returns the ranges.

Main path: add a car with one period, see a non-gig drive outside it become `taxi`. Critical
failure path: a decreasing reading never reaches the vault, by the screen or by an import.

Golden impact: none. Golden runs give no vehicles, so every drive gets the assumed car (D-59), which
changes no mode, distance or category; the Car column stays not
compared (src/core/golden-compare.ts:189) until the private fixtures carry vehicles.

## 8. Open questions

None for Kirill: every choice above stays inside VEH-01 to VEH-06, OUT-12 and OUT-13.

Follow-up issues to file:

1. **Vehicle answers in the review queue** (VEH-03 a): the "Which vehicle?" item, the VEH-04
   exception item (vehicle, no car, other) asked per local day, the VEH-04 b bulk answer, the
   period extension on save, deleted-vehicle and lost-answer items, REV-07 (c) for "no car", and
   SEG-12 asking only inside periods.
2. **Reports** (#150, already open): VEH-07 to VEH-09 with the "explained" answer, OUT-10, OUT-12
   and OUT-13 applied, the "Unassigned" line, and the recompute rule for settings (5.2 step 4).

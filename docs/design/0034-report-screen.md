# 0034 — Report screen

Issue #150. Roadmap phase 3, item 10. Builds on designs 0001 (vehicles, odometer), 0006 (OUT-12),
0018 (OUT-13), 0026 (day view), 0027 (review queue), 0032 (vehicles in the app) and 0033 (vehicle
answers). Decisions read: D-22, D-24, D-27, D-29, D-34, D-38, D-45, D-47, D-52, D-59, D-60.
Rules: OUT-01 to OUT-04, OUT-06 to OUT-10, OUT-12, OUT-13, VEH-07 to VEH-09 (readings only, see 3).

## 1. Context

The app builds classified trips but shows no tax figure. `src/core/report.ts` has only
`clearDrive` (the "no open item" test of the day totals). The day view sums categories by work day
(src/worker/days.ts:40, `totals`), not by calendar date and tax year. Vehicles, periods, readings
and the two per-year settings are stored (design 0032), but nothing reads the readings or the
settings: VEH-07 to VEH-09, OUT-09, OUT-10, and the OUT-12/OUT-13 clauses of OUT-02 are not built.

What v1 did (v1 is not readable in this session; references via docs/spec/V1_TRACE.md and
design 0001, section 1):

- Drive total, deductible miles and share in `get_summary` (db.py:1305-1311); unclassified drives
  were in the drive total (test_db::test_get_summary_odometer_includes_null_classification).
- Taxi as a count (db.py:1313-1318; test_db::test_get_summary_taxi_counted_separately).
- One 2025 rate for every date (config.py:3). Wrong for 2026 (OUT-04).
- Per-vehicle totals with "Unassigned" and "Ambiguous" buckets, so miles never vanish
  (`get_summary_by_vehicle`, db.py:1922-1993). No Part V row.
- Reconciliation summed all vehicles' legs per interval (db.py:2147-2186); `excluded` hid an
  interval (test_api::test_odometer_reconciliation_flags_discrepancy_and_respects_excluded).
- Bugs not to repeat: the drive total and the weekly table used different filters (T6.64); exports
  counted trips still in review as final (T6.65).

## 2. Goal and non-goals

Goal: a `#report` screen that shows, per tax year, the figures the user files, each one opening
the trips and rules behind it.

In scope:

- OUT-01 drive total, OUT-02 deductible miles (with OUT-12 and OUT-13 applied), OUT-03 share with
  the odometer denominator, OUT-04 deduction at the dated rate, OUT-07 taxi count.
- VEH-07, VEH-08 and the VEH-09 intervals (ratio and "needs a check" flag) as report figures.
- OUT-09 adjusted figure next to the primary one, with its interval list; the gap clause (factor 1).
- OUT-10 Part V row per vehicle, its alternative row, and the Unassigned line.
- OUT-06 trace for every number; D-24 flags; D-38 "home not confirmed" mark; OUT-12 "pick your
  home office again" warning; open review count with a link.

Non-goals:

- **VEH-09 review items and the "explained" answer.** Follow-up issue (to file): a new vault
  kind, STO-05/STO-06 checks, a queue item per interval and its answer. Until it lands, an
  out-of-band interval keeps its factor and the adjusted figure is marked provisional, which is
  exactly what D-24 (3) says for an interval still in review. So this screen stays correct, and
  the follow-up only adds the factor-1 path for "explained". Kept apart because it touches the
  vault and the import checks, which this screen does not.
- The IRS log, its CSV and PDF, weekly totals and OUT-05 purposes (#151).
- #120's other parts (import of texts, map markers, LOC-06). Its "Reports" bullet is covered
  here, except the OUT-05 purpose (#151).
- Classification and distance rules. Categories, distances, stops and trips do not change.
- No tax advice beyond the notes RULES.md already gives.

## 3. Rules

No rule changes meaning. Readings added to docs/spec/RULES.md (each says "design 0034"):

- **OUT-01**: a drive trip with an open review item counts; only trips awaiting an answer are out,
  as the rule lists. The report says how many of these miles are in review. VEH-07, VEH-09 and
  OUT-09 measure with the same trips.
- **OUT-02**: counts only clear trips (no open item, not awaiting; `clearDrive`), the trips of
  the IRS log, so the log's total equals the report's deductible miles.
- **OUT-03**: an unassigned trip is added to the denominator unless every vehicle whose stretch
  contains its start has readings before and after it (only then is it "already in" an odometer
  total). The share is flagged GPS-based when any part of the denominator is measured.
- **OUT-04**: a trip dated in a year the table lacks gets no dollar figure (open question Q1).
- **OUT-09**: "spanning a gap" and "still in review" made exact (5.5).
- **OUT-10**: whole miles; trips in review are in neither line 30 nor 31, so they fall into
  line 32, and the row says how many; which vehicles get a row.
- **OUT-12**: straightness and the home end are recorded per drive trip by classification; a
  chain that starts at the start of the data is not straight.
- **VEH-08**: the stretch with VEH-01's one car and no period is the whole tax year; stretch ends
  are local midnights.

## 4. Data

### Core: one new trip field

`Trip.chain: { straight: boolean; homes: string[] } | null` (src/core/segment.ts). Set by
`classify` on every drive trip from the chain it already builds (`chainsOf`,
src/core/classify.ts:142); null elsewhere and from the builders. `straight`: the chain has an
anchor at both ends and its only inner stops are offer points (Conventions). `homes`: the ids of
the homes (LOC-01, `KnownPlace.id` = `Home.id`) that hold either end stop during it. It changes no
category. `PIPELINE_VERSION` goes from 13 to 14.

Why a stored fact: OUT-12 needs the anchors, which need order times and blocks that the report
does not have. Recomputing them in the report would be a second copy of the chain logic.

### Core: the report (src/core/report.ts)

Miles inside the report: each trip's meters / 1609.344, unrounded; rounded only on screen.

```ts
export const COMMUTE: readonly Category[];           // the five commute categories (OUT-10 line 31)
export interface Rate { first: DateText; last: DateText; perMile: number; source: string }
export const RATES: readonly Rate[];                 // OUT-04 table, the one place it lives
export function rateOn(date: DateText): Rate | null;

/** OUT-06: one trip's part of a figure. `rule`: the clause that counted it. */
export interface TraceRef { seq: number; rule: string; miles: number; factor?: number; rate?: number }
export interface Figure { id: string; miles: number; trips: TraceRef[] }

export interface YearSettings { officeHome: string | null; officeLost: boolean; acceptedOrders: boolean }
export interface ReportInput {
  items: readonly Item[]; timeZone: string;
  vehicles: readonly Vehicle[];            // vehiclesOf(stored): the assumed car when none
  periods: readonly VehiclePeriod[]; readings: readonly OdometerReading[];
  settings: ReadonlyMap<number, YearSettings>;
  homeUnconfirmed: boolean;                // D-38 (2)
}
export interface OdoValue { at: number; miles: number; case: 'a' | 'b' | 'c' | 'd'; readings: string[] }
export interface OdometerTotal {           // VEH-08
  miles: number; from: number; to: number; start: OdoValue; end: OdoValue;
  estimated: Figure;                       // VEH-07 c, d: measured trips standing in for readings
  noReadings: boolean;                     // D-24 flag
}
export interface Interval {                // VEH-09, OUT-09
  id: string; vehicle: string; from: OdometerReading; to: OdometerReading;
  odometer: number; drive: Figure; business: Figure;
  ratio: number | null; factor: number | null; gap: boolean; check: boolean;
}
export interface PartVRow {                // OUT-10
  vehicle: Vehicle; drive: Figure; line30: Figure; fromCommute: Figure; line31: Figure;
  total: OdometerTotal; line32: number; inReview: Figure;
  alternative: { line30: Figure; line31: Figure; line32: number; provisional: boolean };
}
export interface YearReport {
  year: number;
  drive: Figure; driveInReview: Figure;    // OUT-01 and its part with open items
  inReview: Figure;                        // every drive kept out of business: open item or awaiting
  business: Figure; fromCommute: Figure; byCategory: Partial<Record<Category, Figure>>;
  commuting: Figure;
  deduction: { parts: { rate: Rate; miles: number; dollars: number }[]; dollars: number; noRate: Figure };
  share: { value: number | null; denominator: number; unassignedAdded: Figure; gpsBased: boolean };
  adjusted: { business: Figure; dollars: number; provisional: boolean };
  taxi: { count: number; noVehicle: number; trips: TraceRef[] };
  rows: PartVRow[]; unassigned: { drive: Figure; line30: Figure; line31: Figure; inReview: Figure } | null;
  flags: ('home_unconfirmed' | 'office_lost')[];
}
export interface Report { years: YearReport[]; intervals: Interval[] }
export function buildReport(input: ReportInput): Report;
export function figuresOf(r: Report): Figure[];      // every figure, for the trace lookup by id
```

Figure ids are built by the core and unique: `2026/business`, `2026/business/delivery`,
`2026/v/<vehicle id>/line30`, `2026/u/line30` (Unassigned), `interval/<vehicle id>/<n>/drive`.

### Worker and protocol

- `src/worker/report.ts`: `readReport(vault, work): ReportIndex` and
  `readTrace(vault, work, { computedAt, id, offset }): TracePage | null`.
- `ReportIndex` = the report with every `trips` list replaced by its length, plus `computedAt`,
  `timeZone`, vehicle names, and `openReviews` per year.
- `TracePage`: `{ id, miles, total, byRule: { rule, miles, trips }[], rows: TraceRow[] }`, 200
  rows from `offset`. `TraceRow`: seq, work-day key, local date and time, mode, vehicle name,
  category, miles, rule, factor, rate, dollars, open review rules, and the evidence lines
  (trip, category, distance, vehicle) as `{ rule, note }`.
- Requests `{ type: 'report' }` and `{ type: 'reportTrace'; computedAt; id; offset }`.

Nothing new in the vault or the working DB besides the trip field: the report is computed when
shown, never stored. So reading and setting writes need no recompute (closes design 0032, 5.2
step 4).

## 5. Algorithm

`buildReport` is one pass over the items, then per-vehicle work on sorted readings.
O(n log n) for n trips (binary search over trip starts); a few thousand trips a year.

### 5.1 Sort each trip (OUT-01, OUT-02, OUT-07, OUT-08)

One predicate per bucket, used everywhere (T6.64):

- `counted(t)`: drive, not awaiting, distance set. In OUT-01, per vehicle and Unassigned.
- `clearDrive(t)` (exists): counted and no open item.

For each trip, its year is the local date of its start (OUT-08). Then:

1. `taxi` mode → `taxi`, `noVehicle` when its evidence has VEH-04 (a VEH-03 or SEG-12 answer
   replaces that evidence). Count only (OUT-07).
2. Other non-drive modes → nowhere.
3. Drive, not counted (awaiting SEG-12 or SRC-07) → `inReview` only, rule = the awaited rule.
4. Counted → `drive` and its vehicle's `drive` (or Unassigned). With open items also
   `driveInReview` and `inReview`, rule = first open item's rule, and nothing else.
5. Clear → by category, first match:
   - in DEDUCTIBLE → business, rule `OUT-02`;
   - `commute_accepted` and the year's `acceptedOrders` → business, `OUT-13`, also `fromCommute`;
   - in COMMUTE, the year's `officeHome` set, `chain.straight`, and `chain.homes` empty or
     holding `officeHome` → business, `OUT-12`, also `fromCommute`;
   - in COMMUTE otherwise → `commuting` (line 31);
   - `personal` → only the drive total.
   A trip both OUT-12 and OUT-13 count is added once (the first match).

### 5.2 Deduction (OUT-04)

For each business trip, `rateOn(local date)`. Sum miles per rate; dollars = miles × rate per rate
period; total = sum. No rate → `noRate`, no dollars. A trip on 2026-06-30 23:30 local is $0.725
even when its UTC time is July 1.

### 5.3 Odometer value and yearly total (VEH-07, VEH-08)

Per vehicle: readings sorted by time; the vehicle's counted trips sorted by start, with prefix
sums, so `M(a, b)` = measured miles of trips starting in [a, b).

Value at instant t:

- (a) a reading at t.
- (b) between readings r1 < t < r2: `r1 + (r2 − r1) × M(r1, t) / M(r1, r2)`; by time share when
  `M(r1, r2)` is 0.
- (c) before the first reading: `first − M(t, first)`; after the last: `last + M(last, t)`.
- (d) no readings: only differences are needed, so the total is `M(from, to)`.

Stretch (VEH-08): local midnight starting the first period's first date to local midnight after
the last period's last date (open → no end), clipped to the year. With VEH-01's one car and no
period: the whole year. Total = value(to) − value(from). `estimated` = the trips of the parts
computed by (c) or (d); `noReadings` when the vehicle has none.

### 5.4 Share (OUT-03)

Denominator = sum of the rows' totals + `unassignedAdded`: counted Unassigned trips of the year,
except those for which every vehicle whose stretch contains the start has readings before and after
it. `gpsBased` when any row has `estimated` miles or `unassignedAdded` is not empty.
Share = business / denominator; null when the denominator is 0. Per row: line 30 / line 33.

### 5.5 Intervals and adjusted figure (VEH-09, OUT-09)

Per vehicle, each pair of consecutive readings is an interval: `odometer` = r2 − r1, `drive` =
trips starting in [r1, r2), `ratio` = drive / odometer (null when odometer is 0).

- `check` (VEH-09 band): larger of the two ≥ 100 mi and ratio < 0.75 or > 1.03 (or odometer 0).
- `gap`: the vehicle has periods, and some local date from r1's date to r2's date lies between
  its first period's start and its last period's end but in none of its periods.
- `factor`: 1 when `gap`; else odometer / drive; null when drive is 0 (no business to scale).

Each clear business trip and each clear commute trip (line 31) takes its interval's factor (the
interval of its own vehicle holding its start); outside every interval, or Unassigned: 1.
Adjusted miles = miles × factor; dollars at the trip's date rate. The year's adjusted figure and
a row's alternative are `provisional` when any of their trips sits in an interval with `check`
and not `gap`. Alternative line 32 = total − adjusted line 30 − adjusted line 31.

### 5.6 Part V rows (OUT-10)

A row for each vehicle whose stretch overlaps the year or that has trips dated in it. Lines 30,
31 and 33 are rounded to whole miles first; line 32 is computed from the rounded values, so the
row adds up as filed. Negative line 32 is shown and flagged, never clamped. `inReview`: the
vehicle's counted trips with open items (their miles sit in line 32). Lines 34 to 36 and the
date placed in service come from the vehicle (VEH-01). The Unassigned line has no lines 32 to 36.

### 5.7 Worker

`readReport`: null-safe on an empty working DB. Reads items, vehicles (`vehiclesOf`), periods,
readings (`readAnswers(vault, ['odometer'])`), both per-year settings, and the homes output. Office
home per year: the home nearest the stored position within 150 m (as src/worker/setup.ts:73);
none → `officeLost`, the year counts as no. `homeUnconfirmed`: a home with source
`night_visits`. Open reviews per year: `readQueue` items by the local year of `key.start`.

`readTrace`: rebuilds the report, finds the figure by id (`figuresOf`), returns null when
`computedAt` changed or the id is gone; maps seqs to work days with `readWorkDays`.

### 5.8 Screen (src/app/Report.tsx, `#report`)

Text only: vehicle names, store names and evidence notes are React text (rule 7). Phone first,
44 px targets, the `.golden` layout like the day view.

- **Bar**: Back, a year `<select>` (newest first).
- **Notices** (only when they apply): "Provisional: your home is not confirmed" → `#review`;
  "Pick your home office again" → `#setup`; "12 review items open in 2026. Business figures
  leave out 9 trips (41.2 mi) still in review." → `#review`; "No odometer readings for My car:
  its total is GPS-measured" → `#setup`.
- **Totals**: drive total ("includes 30.1 mi of 6 trips in review"), business miles with a
  per-category list, share (with "÷ odometer total" or "GPS-based"), deduction with one line per
  rate period ("Jan 1 – Jun 30: 1,000.0 mi × $0.725 = $725.00"), commuting, taxi trips ("3, of
  which 1 on a date with no vehicle in use").
- **Alternative (D-22)**, labeled "Odometer-adjusted: an alternative; you and your tax preparer
  choose which to file": adjusted business miles and deduction, "Provisional: 1 interval needs a
  check", and the interval table (readings, odometer, drive, business, factor, "gap: factor 1",
  "needs a check").
- **Form 4562 Part V**: one card per vehicle with lines 30 to 36, "of which 12 mi from commute
  categories", "estimated 140 mi (no reading at year end)", "4 trips still in review", line 32
  "negative: check the readings and the trips"; the alternative row in smaller type; then the
  Unassigned line with a link to `#review`.
- **Trace (OUT-06)**: every number is a button. It opens a panel under it: the figure, its rule,
  a by-rule summary ("OUT-02: 1,200.0 mi · OUT-12: 34.5 mi"), then rows: "Mon 2026-03-02 14:05 ·
  My car · delivery · 3.2 mi · OUT-02", factor or rate when the figure has one, tags of the
  evidence rules, a "Why" `<details>` with the evidence lines, and "Open day" →
  `#days/<key>/<seq>`. 200 rows, then "Show more". Odometer totals show their two values with
  the case in words ("between readings of Dec 20 and Jan 15, VEH-07 b") and the readings used.
- **Empty**: "No results yet. Import files on the home page."
- Home page: a "Your tax year report" link.

## 6. Edge cases

- Trip at 2025-12-31 23:50 local (UTC already 2026): year 2025, rate $0.70.
- Trip in 2024 or 2027: miles counted, no dollars, "No IRS rate in the table for 2024" (Q1).
- Interval with no drive miles: no factor; its odometer miles still count in VEH-08.
- Readings only outside the year: both ends by (c), so the whole total is `estimated`.
- Equal readings with trips between: odometer 0, ratio null, `check` when drive ≥ 100.
- A vehicle with a stretch but no trips in the year: a row with line 30 = 0.
- A trip whose vehicle answer lies outside the vehicle's periods (a period deleted later): in
  lines 30/31 but not in line 33; line 32 can go negative and is flagged.
- Commute chain from the start of the data (no anchor before it): not straight, stays commute.
- Straight chain between a home that is not the office and a pickup: stays commute (OUT-12 c).
- Taxi under a REV-07 item: counted as taxi; the item is in the open review count.
- Recompute between index and trace: `readTrace` returns null; the page reloads the report.
- One car (D-59), no periods: stretch = year, no gap. Golden runs are this case.

## 7. Test plan

Synthetic items built in the tests (invented numbers, America/New_York). Every core test also
checks the trace invariant: each figure's miles equal the sum of its trace, and ids are unique.

- **Core** (tests/core/report.test.ts):
  - `report-rate-split-2026`: trips on 2026-06-30 23:30 and 2026-07-01 00:30 local → $0.725 and
    $0.76; a 2025 trip $0.70; a 2024 trip in `noRate`.
  - `report-year-boundary`: the 2025-12-31 23:50 trip in 2025, the 2026-01-01 00:10 one in 2026.
  - `report-review-excluded`: a clear delivery, a delivery with a CLS-07 item, an awaiting SEG-12
    drive: business = the clear one; drive total holds the first two; `inReview` holds the last
    two; business = sum of the clear DEDUCTIBLE trips (the log's rows).
  - `report-taxi-count`: VEH-04 taxi, SEG-12 taxi answer, VEH-03 "no car" → 3, `noVehicle` 1.
  - `report-out12-out13`: straight commute from the office home counts (OUT-12); with an errand
    stop, or from another home, stays commute; OUT-13 counts `commute_accepted`; both on: once;
    a 2025 setting does not touch 2026; `officeLost` counts as no.
  - `report-veh07-cases`: (a), (b) by miles, (b) by time, (c) both sides, (d); `estimated` and
    `noReadings` set as expected.
  - `report-share`: odometer denominator; an Unassigned trip inside a covered stretch not added,
    inside a no-readings vehicle's stretch added, `gpsBased` then true.
  - `report-part-v`: two vehicles and Unassigned; line 32 = 33 − 30 − 31 on whole miles;
    business miles above the odometer total → negative line 32, flagged, not clamped; sum of
    lines 30 plus Unassigned = business.
  - `report-out09`: factor = odometer / drive; gap interval → factor 1, not provisional;
    out-of-band interval keeps its factor, provisional; no drive miles → no factor; trips
    outside intervals factor 1; adjusted dollars at each trip's rate; commuting scaled in the
    alternative row; over a stretch fully inside readings, sum of trips × factor = VEH-08 total
    (design 0001, step 6).
- **Classify** (tests/core/classify.test.ts): `chain-shape`: home → first pickup straight with
  the home id; with an errand not straight; through an offer point straight; from data start not.
- **Worker** (tests/worker/report.test.ts): readings and settings read from the vault; office
  resolved, and lost when no home is near; open reviews per year from the queue; a trace page of
  200 rows with `offset`; a stale `computedAt` → null.

Main path: a year with readings shows the totals, the share over the odometer total and Part V.
Critical failure path: trips in review never reach business miles or the deduction, and a
negative line 32 shows flagged.

Golden impact: none. Categories, distances, stops and trips do not change; `chain` is a new field
the comparison does not read; golden runs have no vehicles or readings. The golden comparison
stays green after the `PIPELINE_VERSION` bump. Yearly figures join the private fixtures once
Kirill has checked a whole year (not now).

Files the implementer touches: src/core/segment.ts (field), src/core/classify.ts (`chain`), the
trip builders (`chain: null`), src/core/pipeline.ts (version), src/core/report.ts,
src/worker/report.ts, src/worker/protocol.ts, src/worker/storage.worker.ts, src/worker/client.ts,
src/app/Report.tsx, src/app/App.tsx, and the tests above.

## 8. Open questions

**Q1. Years with no rate in OUT-04's table (2024, 2027).** The table has 2025 and 2026 only. The
app keeps data from January 1, 2024 (D-53), so 2024 trips appear; the 2027 rate is not in the
table yet.

- (a) Add 2024 at $0.67 per mile (IRS Notice 2024-08) now, and each new year's rate when the
  IRS publishes it, by an issue that cites the notice.
- (b) Leave the table as is: 2024 miles are shown with no dollar figure.

Answered by Kirill 2026-12-12: option a (D-61).

Recommendation: (a). A 2024 return may still be amended, and the rate is a published fact. Until
the answer, a year without a rate shows its miles and "No IRS rate in the table for <year>", and
no dollars; this stays correct under either option.

Settled by existing text, so not asked:

- What "deduction" means when readings exist: the primary figure (OUT-02 × OUT-04) is the
  deduction (D-22); the adjusted one is priced the same way and shown as the alternative (OUT-09).
- Trips in review in OUT-01: they count, since OUT-01 lists its exclusions and these are not
  among them (as in v1); the label says how many.
- Line 30 and trips in review: line 30 is OUT-02, clear trips only; OUT-10 already asks the row
  to show the trips still in review, and line 32 takes their miles so the row adds up.

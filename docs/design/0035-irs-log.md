# 0035. The IRS mileage log: view, CSV and print to PDF

Issue #151. Depends on the report screen (design 0034, issue #150).

## 1. Context

The user needs the IRS mileage log for a tax year: one row per business trip with the date, the
destination, the business purpose and the miles, plus the totals the log needs (OUT-05, D-27).
The report screen (design 0034) already computes the deductible miles from the clear trips only
(OUT-02's reading), keeps the trips behind every figure (`Figure.trips`, `TraceRef.rule`), and
leaves the log, its weekly totals and the OUT-05 purposes to this issue.

v1 (not reachable from this session; facts from docs/spec/LEGACY_MAP.md): T4.1 exported CSV in
local time with unclassified drives included and marked, T4.2 made a PDF over a date range, and
T6.65 records that v1's exports counted trips still in review as final. D-27 replaces both
behaviors: trips in review never enter the log, and the app shows how many there are next to it.

Kirill's answer on the issue (2026-12-12): the PDF comes from the browser's print dialog ("Save as
PDF") on a print-styled view. No library, no new dependency (D-08). Recorded as D-62.

The LOC-06 reverse geocoder (Nominatim) does not exist yet: no client, no CSP host. LOC-06
already says what the log shows until a lookup succeeds, so this design names destinations from
data the items already carry and adds no network code.

## 2. Goal and non-goals

Goal: a log screen per tax year at `#log/<year>`, opened from the report screen. It shows the rows
and totals, prints cleanly to PDF with `window.print()`, and downloads the rows as CSV.

Non-goals:

- The geocoder and the "<city>, <neighborhood>" suffix of LOC-06 (follow-up, see 8).
- Other formats, date ranges other than a tax year, a per-vehicle log, street addresses (D-27).
- Any change to report figures, categories, distances or review items.

## 3. Rules

No rule changes meaning. Readings added to RULES.md, marked "design 0035":

- **OUT-05**: the period is a tax year (OUT-08), as on the report screen. The rows are exactly the
  trips of the year's business figure (OUT-02), so the log's total is the report's deductible
  miles by construction. A row's purpose comes from its category and the clause that counted it
  (`TraceRef.rule`: OUT-02, OUT-12 or OUT-13). Weeks are ISO weeks named by their Monday, cut at
  the year's edges. Miles show one decimal; totals are sums of unrounded miles. CSV format below.
- **LOC-06**: the order in which a row's destination is chosen (5.2), the destination of a
  `cancelled_order` trip (the store CLS-07 matched), and the names used while no lookup exists.

New decision: **D-62** (PDF through the print dialog).

## 4. Data

Nothing stored. The log is computed when shown, like the report.

Core (`src/core/log.ts`, new, pure):

```ts
type Named = 'store' | 'customer' | 'gas' | 'cancelled_store' | 'home' | 'label' | 'unnamed';
interface LogRow {
  seq: number; date: DateText; monday: DateText;
  destination: string; named: Named; via: number | null; // via: the offer point skipped (LOC-06)
  category: Category; rule: 'OUT-02' | 'OUT-12' | 'OUT-13'; purpose: string; miles: number;
}
interface LogNames { labels: ReadonlyMap<string, string>; registry: Pick<Registry, 'venues' | 'pins'> }
interface Log {
  year: number; rows: LogRow[]; total: { miles: number; trips: number };
  weeks: { monday: DateText; miles: number; trips: number }[];
  byCategory: { category: Category; purpose: string; miles: number; trips: number }[];
}
function buildLog(y: YearReport, items: readonly Item[], names: LogNames, timeZone: string): Log;
function logCsv(rows: readonly LogRow[]): string;
```

Moved to core because they gain a second real use (no behavior change):

- `storeOf(orderId)` from src/worker/days.ts to src/core/doordash.ts (work-day view and log).
- `isoWeek(date)` from src/worker/days.ts to src/core/time.ts (weekly summary and log).
- `nearVenue` from inside `classify` to src/core/venues.ts as `venuesNear(registry, p)`
  (CLS-07 and the log's cancelled-order destination).

Worker: `readLog(vault, work, year)` in src/worker/report.ts; protocol message
`{ type: 'log'; year }` answering `{ computedAt, log: Log | null }` (null: no such year).
The screen also reads `getReport()` for the drive total, the share, the alternative and the
in-review count, so those figures are the report's own.

## 5. Algorithm

### 5.1 Rows

1. Build the report as `readReport` does (`buildReport(inputOf(...))`) and take the year.
2. For each `TraceRef` of `y.business.trips`, in item order: the trip is `items[seq]`, its miles
   are the ref's miles, its date is the local date of its start (OUT-08).
3. Purpose: the OUT-05 text of its category (5.3).
4. Destination: 5.2.
5. Weeks and categories: sums of the rows' unrounded miles. Total: the sum of all rows, which is
   `y.business.miles` (same refs, same order of addition).

O(n) over the year's business trips; a cancelled-order row scans the registry once.

### 5.2 Destination (LOC-06), first match wins

Let E be the stop after the trip (`items[seq + 1]`, by the stop → trip → stop invariant). If E is
an offer point (EVT-08), move to the stop after the next trip, repeatedly, and record the first
skipped stop in `via`: the trip is named by its chain's destination.

1. Category `refuel` → "Gas station" (`gas`).
2. E's first order event is a pickup whose order id names a store → that store (`store`, via `storeOf`); a malformed id (no store, SRC-04) falls through.
3. E's first order event is a delivery → "DoorDash customer" (`customer`).
4. Category `cancelled_order` → the store of the nearest registry venue within the store match
   distance of E, as CLS-07 matches it (`cancelled_store`).
5. E is at a home (`type.value` is `home`, SEG-10) → "Home" (`home`).
6. E is at a labeled place → the label's name (`label`; the Flex station, work, LOC-02, LOC-05).
7. Otherwise → the unnamed text of 8 Q1 (`unnamed`). Replaced by design 0050, 5.3.

Pickups and deliveries are tested before the category, so a `to_pickup`, a `between_gigs` into a
first pickup or a commute to a first pickup all get the store.

### 5.3 Purpose (OUT-05)

| Category | Counted by | Purpose |
| --- | --- | --- |
| `to_pickup` | OUT-02 | Drive to DoorDash pickup |
| `delivery` | OUT-02 | DoorDash delivery |
| `between_orders` | OUT-02 | Between DoorDash orders |
| `flex` | OUT-02 | Amazon Flex |
| `refuel` | OUT-02 | Refuel during deliveries |
| `cancelled_order` | OUT-02 | Drive to DoorDash pickup (order cancelled) |
| `between_gigs` | OUT-02 | Between orders (8 Q1 a, Kirill's answer) |
| `commute_to_dash` | OUT-12 | Drive to first DoorDash pickup |
| `commute_from_dash` | OUT-12 | Drive back after DoorDash deliveries |
| `commute_to_flex` | OUT-12 | Drive to Amazon Flex block |
| `commute_from_flex` | OUT-12 | Drive back after Amazon Flex block |
| `commute_accepted` | OUT-12 or OUT-13 | Drive to DoorDash pickup after an accepted offer |

One table in src/core/log.ts. A category outside it cannot reach the business figure; a test
checks the table covers `DEDUCTIBLE` and `COMMUTE`.

### 5.4 CSV

- Header `Date,Destination,Business purpose,Miles`; one line per row, in time order; nothing else
  (no totals lines, so a spreadsheet can sum the column).
- UTF-8 with a byte order mark (so spreadsheets read accented store names), CRLF line ends.
- RFC 4180: a cell holding a comma, a double quote, CR or LF is quoted, quotes doubled.
- Formula neutralization, on every cell before quoting: a cell starting with `=`, `+`, `-`, `@`,
  (also after leading white space), tab, CR or LF gets a leading `'`. Store names and labels are the only free text; dates and miles are
  ours, but the same function handles every cell.
- Miles: one decimal, no thousands separator (`1234.5`).
- File name `tripsheet-irs-log-<year>.csv`, saved through the existing Blob + object URL helper in
  src/worker/client.ts (exported as `downloadText`). A download link to a `blob:` URL is not a
  fetch, so `connect-src` does not apply, and the backup download already works this way: no CSP
  change.

Rounding: each row is rounded on its own, so a spreadsheet sum of the CSV column can differ from
the printed total by a few tenths. Rounding rows to force the sum would move some trips away from
their measured miles, so the total stays the report's figure and the screen says so in one line.

### 5.5 The screen (`src/app/Log.tsx`, `#log/<year>`)

- Report screen: a link "IRS mileage log" for the selected year. App.tsx routes `#log/<year>`.
- Top, screen only: buttons "Print or save as PDF" (`window.print()`) and "Download CSV"; the
  in-review notice "N trips (X mi) still in review are not in this log" with a link to `#review`
  (`y.inReview` from the report), and the D-38/OUT-12 notices `noticesOf` already gives.
- The log: title "IRS mileage log, <year>", the time zone, a table Date / Destination / Business
  purpose / Miles. All text rendered as React text (CLAUDE.md rule 7).
- Totals under it: business miles (the total), by category (purpose words), by week ("Week of Mon
  Jan 5"), drive total, business-use share (with the report's GPS-based note), and a separate
  block "Alternative (odometer-adjusted), not part of the totals above" with its business miles,
  provisional mark and the interval table (OUT-09), reusing the report's data.
- Print CSS (`log.css`, `@media print`): hide `.noprint` (buttons, notices, links), black on
  white, the table header repeated on every page, no row split across pages.
- Stale data: like the report, reload when `computedAt` changes.

## 6. Edge cases

- Trip in review, or awaiting SEG-12/SRC-07: not in the business figure, so not a row (D-27,
  T6.65). A computed `cancelled_order` with a CLS-07 item appears only after the answer (D-52).
- OUT-12/OUT-13 trip counted by both clauses: one ref in the business figure, one row (OUT-13's
  rule, as the report records it).
- Trip ending at an offer point: named by the next real stop (LOC-06).
- Stop with a pickup and a delivery: its first event decides (2 or 3 in 5.2).
- A labeled place that is also near a store (cancelled order): the store wins (4 before 6).
- Week crossing New Year: each year's log holds only its own dates; the week line says "Week of"
  its Monday, which may lie in the previous year.
- A year with no business trips: "No business trips in <year>"; the CSV button is disabled.
- A store name like `=HYPERLINK(...)`, `@SUM`, `-2+3`, or with commas, quotes or line breaks.
- Trip dated in a year with no IRS rate (OUT-04 Q1): still a row; the log has no dollars.

## 7. Test plan

Unit (Node, synthetic items built in the test, as tests/report.test.ts does):

- `buildLog` main path: a day with pickup, delivery, between-orders, refuel and a Flex block; check
  each row's destination, `named`, purpose and miles; total equals `y.business.miles`; weeks and
  categories sum to the total.
- Critical failure path: a trip with an open review item and one awaiting SEG-12 produce no row;
  the in-review count stays in the report.
- Offer point skipped; cancelled-order store via `venuesNear`; home; label; unnamed.
- OUT-12 commute with the setting on gets its commute purpose; with it off, no row.
- `logCsv`: header, BOM, CRLF; quoting of comma, quote, CR, LF; neutralization of `=`, `+`,
  `-`, `@`, tab, CR; a plain name unchanged.
- Purpose table covers `DEDUCTIBLE` and `COMMUTE`.
- Existing tests of `storeOf`, the weekly summary and CLS-07 keep passing after the moves.

Fixtures: in-test synthetic items only; no new files in tests/fixtures/synthetic/.

Golden impact: none on any figure, category or distance. The log is new output; on golden data
the check is that the log total equals the report's business miles for each year.

Manual: on the phone, open the log, print to PDF, download the CSV and open it in a spreadsheet.

## 8. Open questions

**Q1 (needs Kirill): two names OUT-05 and LOC-06 do not give.**

(a) The purpose of a `between_gigs` trip (DoorDash to a Flex block or back). **Answered by Kirill
2026-12-12: "Between orders".** No gig-specific wording, so other gig apps need no new texts.

(b) The destination of a business trip that ends at a stop with no order event, no home and no
label: a between-orders waiting spot, a stop with an order in hand, or a Flex block stop. Options:
by kind, "Amazon Flex customer" in a Flex block and "Stop during DoorDash deliveries" otherwise
(recommended; the geocoder later adds ", <city>, <neighborhood>" as for "DoorDash customer"); or
the chain's next destination, as for offer points (rejected in the recommendation: the row would
name a place the trip did not end at).

**(b) answered by Kirill 2026-12-12 and 2026-12-13 (issue #203, D-72, design 0050).** Inside a
Flex block: "Amazon Flex customer", as recommended. During a DoorDash session the placeholder
"Stop during DoorDash deliveries" is dropped: such a stop gets a CAN-07 question (cancelled
order, refueling, personal stop), its trips stay out of the log until it is answered, and a short
personal stop joins its two trips into one row to the next point (LOC-06, OUT-05, design 0050).

The text below is the reasoning before the answer, kept for the record. Both are text only: no
miles, rows or totals depend on them, and sending these trips to review
would change the report figures this issue must not touch. So the implementation keeps them in
the one table of 5.3 and the one fallback of 5.2, using the recommended text, and an answer changes
only that text and its test. The PR says `Refs #151` until Kirill answers.

Follow-up (not a question): the LOC-06 reverse geocoder with its shared client, cache and CSP host
(issue #120 or a new one); it fills the city and neighborhood of "DoorDash customer", "Gas
station" and the Q1 (b) names.

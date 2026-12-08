# 0009 — DoorDash CSV importer

Issue #67. Rules: SRC-03, SRC-04, SRC-07 (DoorDash part, applied); SRC-05 (DoorDash origin
sentence added); EVT-04, VEN-05 (constraints on the output). No open question (section 8).

## 1. Context

Read the DoorDash export (docs/spec/SOURCES.md) into orders, a pickup and a delivery each,
with origins. Event times also feed `CrossCheck.orderEventTimes` (timeline.ts, design 0008).

What v1 did (v1 not reachable; refs from docs/spec/V1_TRACE.md and LEGACY_MAP.md):

- v1 read the CSV in parser/doordash.py:15-99 `load_events` and skipped bad rows
  (`test_parser::test_gap_over_24h_skipped`, `::test_delivery_before_pickup_skipped`,
  `::test_delivery_equals_pickup_skipped`; T4.8). It warned on empty files (T4.9).
- Origin: `csv_row` (parser/doordash.py:93).
- Duplicates: v1 deduplicated single events by type, time and store
  (classifier/sessions.py:515-607; db.py:466-467; T1.1a). Two stacked orders with the same
  pickup time and store lost one pickup (T6.75,
  `test_incremental_import::test_stacked_pickups_identical_timestamp_no_silent_event_loss`).
  SRC-04 fixes this by comparing whole order rows.
- Re-import: `::test_reimport_same_file_is_noop`, `::test_reimport_superset_csv_adds_only_new_rows`.

## 2. Goal and non-goals

Goal: parse one CSV into orders with typed warnings; merge all files into one sorted list
with no double counting, each order naming every row it came from.

Non-goals: venues (VEN), linking events to stops (EVT, #69), cancelled orders (CAN),
storage, the money columns. Money impact: none directly, but a lost or doubled order would
change business miles later; SRC-04 and SRC-07 guard against both.

## 3. Rules

- SRC-03: as written; warnings carry codes (section 4). Rows not `Order Delivered` are
  skipped and counted in one warning per file. Exactly 24 h is kept.
- SRC-04: over all rows of all files, so a row repeated inside one file collapses too.
- SRC-05 (added): DoorDash origin = file id (SHA-256) plus the spreadsheet row number
  (header = row 1); a collapsed order keeps every origin.
- SRC-07: DoorDash part as written. EVT-04: an order is one object, so its pickup and
  delivery are paired by construction. VEN-05: `STORE_NAME` is only trimmed.

## 4. Data

All in core (`src/core/doordash.ts`). Times are epoch ms UTC.

```ts
interface DoorDashOrigin { fileId: string; row: number }        // SRC-05
type DoorDashWarningCode =
  | 'DD_NOT_CSV' | 'DD_MISSING_COLUMN'          // file rejected
  | 'DD_BAD_TIME' | 'DD_NOT_AFTER' | 'DD_OVER_24H'  // row skipped
  | 'DD_NOT_DELIVERED'                           // per file, with the count
  | 'DD_EMPTY_STORE'                             // row kept
  | 'DD_NO_ORDERS';                              // file read, no delivered orders
interface DoorDashWarning { code: DoorDashWarningCode; text: string; origin?: DoorDashOrigin }

interface Order {
  id: string;            // SRC-04 identity: pickup key | delivery key | store
  store: string;         // trimmed STORE_NAME (VEN-05)
  pickup: number; delivery: number;
  origins: DoorDashOrigin[];   // row order within a file, files in input order
}
interface DoorDashFile { fileId: string; orders: Order[]; warnings: DoorDashWarning[] }
type DoorDashParse = { ok: true; file: DoorDashFile } | { ok: false; warning: DoorDashWarning };

function parseDoorDash(fileId: string, text: string): DoorDashParse;
function mergeDoorDash(files: readonly DoorDashFile[]): Order[];
function orderEventTimes(orders: readonly Order[]): number[];  // for CrossCheck
```

Timeline's `Origin` holds a segment index, not a row, hence a DoorDash type. Warnings keep
Timeline's shape (`code`, `text`, `origin?`); a shared generic type waits for a third importer.

A time key is the time written as `YYYY-MM-DD hh:mm:ss.fffffffff` (fraction padded to nine
digits). Keys of this fixed width sort in time order, so SRC-04 compares at full precision
while everything downstream uses ms.

## 5. Algorithm

### Parse one file (SRC-03, SRC-05)

1. CSV, by RFC 4180, hand-written (no new dependency): a leading UTF-8 BOM is dropped;
   fields are split on commas; a quoted field may hold commas, newlines and doubled quotes;
   records end at LF, CRLF or a lone CR; a final empty line is not a record. Text after a
   closing quote joins the field (lenient, as spreadsheet tools read it). An unclosed quote,
   or text with no non-blank cell, rejects the file with `DD_NOT_CSV`.
2. Header (record 1): columns are found by trimmed name, extra columns ignored. Missing any
   of `ACTUAL_PICKUP_TIME`, `ACTUAL_DELIVERY_TIME`, `STORE_NAME`, `ORDER_STATUS` rejects
   the file with `DD_MISSING_COLUMN`, naming the column.
3. Each later record is one row; its number is its record number, so a quoted newline does
   not shift later rows. A blank line counts as a row and is skipped silently. A short
   record reads its missing cells as empty.
4. Status: trimmed `ORDER_STATUS` other than `Order Delivered`: count it, skip.
5. Times: `YYYY-MM-DD hh:mm:ss` with an optional `.` and 1 to 9 digits, read as UTC, with the
   range checks of timeline.ts `parseTime` (month, hour, minute, second, impossible dates).
   Missing or not matching: `DD_BAD_TIME`. ms = the fraction cut to 3 digits.
6. Delivery key not after the pickup key: `DD_NOT_AFTER`. Delivery more than 24 h after
   pickup (in ms; on an exact 24 h tie in ms, the digits past ms decide): `DD_OVER_24H`.
7. Store: trimmed `STORE_NAME`. If empty, the order is kept with `DD_EMPTY_STORE` (see 6).
8. Each kept row becomes an order with one origin. After the loop: `DD_NOT_DELIVERED` with
   the count if any; `DD_NO_ORDERS` if no order was kept (still `ok: true`).

Skipped-row warnings carry the origin. Warnings are in row order, file-level ones last.

### Merge files (SRC-04, SRC-07)

Group every order of every file by `id`; a group becomes one order whose origins are all
the group's origins. Sort by pickup key, then delivery key, then store (plain code-unit
compare, not locale). The result does not depend on file order, apart from the order of
`origins`. Stacked orders differ in delivery, so their ids differ and both stay.

`orderEventTimes` returns every pickup and delivery time of the merged orders, sorted.

Cost: linear plus one sort (a year is a few thousand rows).

## 6. Edge cases

- Delivery equal to or before pickup, or 24 h + 1 s after: skipped (v1 tests above).
- Same row in two exports, a superset re-export, or twice in one file: one order.
- Stacked orders (T6.75): two orders.
- Two rows differing only past the ms digit: two orders, as SRC-04 compares exact times.
- Empty `STORE_NAME`: SRC-03 lists the skip reasons and this is not one, so the order is
  kept with a warning. It moves no miles by itself; the pickup simply has no store name.
- Store names with commas or quotes, such as `"Cafe ""A"", Main St (City)"`: read whole.
- A time with `T`, an offset or `Z`: not the documented format, `DD_BAD_TIME`.
- Header only: `DD_NO_ORDERS`, ok.
- Pickup and delivery less than 1 ms apart (for example `.0000001` and `.0000002`): the
  delivery is after the pickup, so the order is kept, with equal ms times. Event attachment
  must not assume delivery ms > pickup ms.
- The same file merged twice (same file id): counted once, origins not repeated.

## 7. Test plan

Fixtures in tests/fixtures/synthetic/, invented stores and times:

- Main path: `SRC-03-normal.csv`: three delivered rows, extra columns, CRLF, BOM, a quoted
  store with a comma, a 9-digit fraction. Three orders, ms times, origins rows 2 to 4, no
  warnings.
- Critical failure path: `SRC-03-skipped-rows.csv`: missing pickup, bad date (Feb 30),
  delivery equal to and before pickup, 24 h + 1 s, exactly 24 h, a cancelled status, an
  empty store. Asserts each code with its row; exactly 24 h and empty store kept.
- `SRC-03-no-delivered.csv`: header plus one non-delivered row: `DD_NOT_DELIVERED`,
  `DD_NO_ORDERS`, ok. Inline: an unclosed quote gives `DD_NOT_CSV`; a header without
  `STORE_NAME` gives `DD_MISSING_COLUMN`.
- `SRC-04-stacked.csv`: two rows, same store and pickup, different delivery, plus one row
  repeated: three orders, the repeated one with two origins.
- `SRC-07-orders-a.csv` / `-b.csv`: overlapping exports, b a superset. Merge gives the union
  once; the same result for [a, b] and [b, a] apart from origin order; `orderEventTimes`
  has two times per order.

Golden: p01's order count and event times must match the draft's DoorDash facts; the
collapsed-row count (origins beyond the first) is reported once there.

## 8. Open questions

None for Kirill. SRC-03 and SRC-04 fix the behavior; this note only settles reading
details (row numbers, exact 24 h, non-delivered rows, empty store).

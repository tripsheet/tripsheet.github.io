# 0026 — Day view

**Changed by D-121:** a date has at most one work day, so the `b` and `c` keys below no longer exist (OUT-11).

Issue #147. Roadmap phase 3. Decisions read: D-19, D-21, D-29, D-30, D-38, D-39. Rules: OUT-11
(readings added), STO-03 (changed: the working DB also holds trip tracks). No core logic change;
`PIPELINE_VERSION` goes from 5 to 6 because the working DB gets a table (STO-03). No open question
for Kirill (section 9).

## 1. Context

After #146 the user can import files, but sees only counts. Issue #147 asks for a screen to check
any work day of their own data: stops and trips next to a map, each trip with category, miles,
confidence and the rule IDs that produced it (CLAUDE.md rule 5).

The golden review screen (design 0003, D-30) already has the shape: day picker, list, MapLibre
map, map pinned on phones. It reads a golden draft, never pipeline output, and stays as it is.

OUT-11 (work days) and the work-day half of OUT-08 are implemented nowhere yet.

What v1 did. v1 could not be read in this session (no access to `gtldd-parse`). V1_TRACE.md:181
maps OUT-08 to v1 `application/summary.py:48`, pinned by
`test_api::test_summary_weekly_buckets_by_local_week_not_raw_utc_week`: weeks by local date, not
UTC. v1 had no work days (D-29 is new), so no v1 edge cases exist for OUT-11.

## 2. Goal and non-goals

Goal: `#days` shows the pipeline's result one work day at a time, with a weekly summary, on a
phone. Read-only.

Non-goals: answering reviews (#148), routed distance (#19), venue lookup, offer markers (#120, design 0037),
tax reports (calendar dates, OUT-08), changes to the golden screen's behavior, any core rule.

## 3. Rules

- **OUT-11 (readings added, statement unchanged).** The first stop of the data opens the first
  work day. A work day runs from its opening stop up to the trip into the next opening stop. The
  36 h is measured from the end of the opening stop to the start of the next one; such a stretch
  is cut at its longest stop strictly inside it (the earliest on a tie), and again until no
  stretch is longer than 36 h. The stretch after the last opening stop runs from its end to the start of the last stop of the data. Two work days with the same date get the keys `2026-01-05`,
  `2026-01-05b`, `2026-01-05c` (as golden drafts, design 0003). No home known: a stop opens a work
  day when its end falls on a later local date than the previous stop's end; so each trip lands
  on the local date of its start, as OUT-08 dates trips.
- **STO-03 (changed).** The working DB also holds each trip's map track (section 4). Adding the
  table is a working-DB table change, so STO-03 itself asks for the version bump.
- OUT-08 (unchanged): a week holds the work days whose date falls in it (ISO week, Monday).

Code names OUT-11 and OUT-08 where it implements them, SEG-01 where it checks alternation, and
SRC-04 where it reads a store from an order id.

Why OUT-11 sits outside core. The issue keeps src/core untouched, and work days serve only this
view: tax figures use calendar dates (OUT-08). The split is pure (items, a boolean, a time zone)
and lives in src/worker/days.ts, tested in Node. If reports ever need it, it moves into core.

## 4. Data

**Working DB**, one new table, written by `writeWork` in the same transaction as the items:

```sql
CREATE TABLE track (seq INTEGER PRIMARY KEY, json TEXT NOT NULL) STRICT; -- seq of a trip item
```

`json` is `TrackPiece[]`, built at recompute from the full result already in memory:

```ts
interface TrackPiece { source: 'dashcam' | 'timeline' | 'line'; points: [number, number][] } // lat, lng
```

Why a table and not on request: the `dashcam` output row holds every fix of every file (1 Hz);
parsing it per day request would take seconds. Built once per recompute, the page then gets one
day at a time. `PIPELINE_VERSION` 5 → 6 (src/core/pipeline.ts, the constant only) so an old
working DB without the table is rebuilt at startup.

**Protocol** (src/worker/protocol.ts), two requests:

```ts
| { type: 'workDays' }
| { type: 'workDay'; computedAt: number; first: number; last: number }   // seq range of the day
```

Replies `{ id, ok: true, status, days: WorkDayIndex }` and
`{ id, ok: true, status, day: WorkDayDetail | null }`; `null` when `computedAt` no longer matches
(a recompute ran in between: the page reloads the index).

```ts
type Opened = 'start' | 'home' | 'longest' | 'calendar';      // why this day begins (OUT-11)
interface Totals {                                          // meters; summed before converting
  byCategory: Partial<Record<Category, number>>;            // clear drive trips only
  inReview: { trips: number; meters: number };              // awaiting, or with a review item
  notCounted: number;                                       // walk, cycle, taxi, other trips
}
interface WorkDaySummary { key: string; date: string; opened: Opened; first: number; last: number;
  start: number; end: number; stops: number; trips: number; reviews: number; totals: Totals }
interface WeekSummary { week: string; monday: string; keys: string[]; totals: Totals } // '2026-W02'
interface WorkDayIndex { computedAt: number; timeZone: string; homeKnown: boolean;
  days: WorkDaySummary[]; weeks: WeekSummary[] }
interface WorkDayDetail {
  items: Item[];                       // seq first..last, core objects unchanged
  next: Stop | null;                   // the next day's opening stop, shown greyed
  tracks: Record<number, TrackPiece[]>;
  names: Record<string, string>;       // place id -> home name (home output) or label name (vault)
  stores: Record<string, string>;      // order id -> store (SRC-04)
  unattached: OrderEvent[];            // D-39 events inside the day's span
  otherReviews: Review[];              // home and venue reviews whose key starts in the day
}
```

**Code** (outside src/core):

```
src/worker/days.ts        pure: workDays(items, homeKnown, timeZone) (OUT-11), totals(items),
                          weeks(days) (OUT-08), buildTracks(result), downsample(points, 20),
                          storeOf(orderId) (SRC-04); glue: readWorkDays(vault, work),
                          readWorkDay(vault, work, req)
src/storage/work.ts       track table in the schema; writeWork(..., tracks)
src/worker/recompute.ts   buildTracks(result) passed to its three writeWork calls
src/worker/storage.worker.ts, client.ts   two cases; getWorkDays(), getWorkDay(...)
src/app/MapView.tsx       the MapLibre shell taken out of DayMap.tsx (lazy load, sources,
                          layers, tap, fit); DayMap.tsx keeps build() and renders it
src/app/WorkDays.tsx, WorkDayList.tsx, WorkDayMap.tsx, days.css
src/app/App.tsx           #days route, link "Check your work days"
```

`storeOf`: SRC-04 builds the id as `pickupKey|deliveryKey|store` (src/core/doordash.ts:143);
the keys are timestamps with no `|`, so the store is everything after the second `|`. This avoids
a second copy of the orders in the working DB. A test pins it against `mergeDoorDash`.

## 5. Algorithm

**Work days (OUT-11)**, one pass over items in seq order (SEG-01: first and last are stops):

1. Opening stops: the first stop; then, with a home known (`home.homes` not empty), every stop
   with `type.value === 'home'` lasting 4 h or more (`opened: 'home'`); with none, every stop
   whose end's local date is later than the previous stop's (`'calendar'`).
2. With a home known, every stretch from an opening stop's end to the next opening stop's start
   longer than 36 h gets its longest inner stop as an opening stop (`'longest'`); repeat on both
   halves.
3. Day = opening stop up to the item before the next opening stop. Date = local date (vault time
   zone) of the opening stop's end; keys get `b`, `c` on repeats.

Each item lands in exactly one day by construction; no repair. O(n) plus the 36 h recursion,
which only runs on long stretches.

**Totals (OUT-08, OUT-01, OUT-05)**, per day, then per week by summing days:

- A drive trip with a category, `awaiting` null, no review item and a distance: its
  `distance.value` adds to its category.
- A drive trip that is awaiting (SEG-12, SRC-07) or has a review item: `inReview`, never in a
  category, as OUT-05 keeps such trips out of the log.
- Walk, cycle, taxi, other: `notCounted` (CLS-11; taxi counted, not summed, OUT-07).
- `reviews` per day: item reviews plus `otherReviews`.

**Tracks (at recompute)**, per trip: each part in order. A dashcam part: fixes
`first..last` of `dashcam.periods[period]` → `dashcam`. A timeline part: `facts.points` inside
its time range (binary search) → `timeline`. Each piece downsampled: keep a point 20 m or more
(`haversineMeters`) from the last kept one, plus the last point (design 0003); coordinates
rounded to 5 decimals. A trip with no piece of 2 points gets one `line` piece between its two
stop positions (DIST-06 look). O(total fixes) once per recompute.

**Requests.** `workDays`: read all item rows, `home`, vault time zone; run the three pure
functions. `workDay`: check `computed_at`; read items `first..last+1` (the extra one is `next`),
their track rows, names, stores, and the `timeline.unattached` events and the home and registry
reviews inside the day's span.

## 6. Screen

Text only (CLAUDE.md rule 7): place names, home and label names, store names and evidence notes
are React text; the map shows no file text, only our own item numbers.

- **Bar**: Back, Previous, a `<select>` of days ("Mon 2026-01-05 · 42.1 mi · 3 to review"),
  Next. The key stays in the hash (`#days/2026-01-05b`) so a reload keeps the day.
- **Week box** (collapsible, above the list): "Week of Mon 2026-01-05 — work-day view, not tax
  figures (tax totals use calendar dates)". Miles per category; "In review: 4 trips, 12.3 mi";
  "Not driving: 2 trips". No deductible subtotal here: that belongs to reports with OUT-12/13.
- **Day header**: why it starts ("Leaves home", "Cut at the longest stop: no 4 h home stop for
  36 h", "Calendar date: no home known", "Start of your data"), with OUT-11.
- **List**, one row per item, alternating, so stop → trip → stop is visible as such:
  - Stop: times; kind and confidence ("Venue 90%"); name (home, label, or the stores of its
    pickups); position source; its order events (time, pickup/delivery, store).
  - Trip: times; mode; category and confidence; miles (one decimal) and source in words
    ("dashcam", "dashcam + Timeline", "Google distance", "Timeline points", "straight line");
    an "awaiting answer" tag.
  - "Why" (`<details>`): every evidence line as `RULE: note`, from the item, its category and
    distance, in order; rule IDs as tags on the row.
  - Review items inline under the row: `RULE` plus the question, and a "To review" tag on the
    row. When #148 lands, each becomes a link into the queue by its key.
  - Last row: the next day's opening stop, greyed, "Next work day starts here", tapping opens it.
  - Under the list: "Other review items" (home, venue) and "Orders with no location data"
    (D-39) when any.
- **Map** (MapView): solid line = dashcam, dashed = Timeline or straight line (D-19, as 0003);
  stop circles, home darker; pickup and delivery dots offset at their stop. Tapping selects the
  row; selecting a row highlights and fits it.
- **Phone**: the `.golden` layout rules (map 40% pinned on top under 768 px, 44 px targets); the
  root uses that class, days.css adds the rest.
- **Empty**: "No results yet. Import files on the home page."

## 7. Edge cases

- Evening-to-morning home stop: opens the morning's day, dated by its end (OUT-11).
- Home stop of 3 h 59 min: no cut. Lunch at home for 5 h: two work days on one date, `b` key.
- Several homes (D-38): any home counts; a drive between homes is an ordinary trip.
- Out of town for 3 days with no home stop: cut at the longest stop, header says so.
- No home known: calendar days; a trip from 23:50 to 00:20 stays on the earlier date.
- A multi-day stay at home: one stop opening one day; dates in between have no day.
- Trailing opening stop at the end of the data: a day with one stop and no trips, listed.
- DST change: dates from `Intl` in the vault time zone.
- Recompute while the screen is open: `null` detail → reload the index, keep the key if present.
- Drive trip with no distance (DIST should prevent it): "miles unknown", in no total.
- A review whose key lies outside every day: not shown here; #148 will list it.

## 8. Test plan

tests/worker/days.test.ts, Node; items built in the test (a tiny stop/trip helper), time zone
`America/Chicago`:

- **Main path**: home 22:00 → 09:00, a shift, home 21:00 → 08:00, a shift: two days, dated by
  the mornings, `opened: 'home'`; every seq in exactly one day; each day starts with a stop.
- **Critical failure path**: `workDay` with an old `computedAt` returns `null`; an empty working
  DB gives no days.
- OUT-11: 3 h 59 min no cut; 5 h midday home → `b` key; 40 h without home → cut at the longest
  stop; no home → calendar, the midnight trip on its start date.
- Totals: awaiting trip and reviewed trip in `inReview` only; walk in `notCounted`; week box
  sums days by ISO week (a Sunday-dated day in the previous week).
- Tracks: 1 Hz dashcam fixes downsample to points 20 m apart, last kept; timeline part dashed;
  no points → one `line` piece.
- `storeOf` equals `Order.store` for every order of `SRC-03-normal.csv` through `mergeDoorDash`.
- Worker, tests/helpers/memoryDb.ts: recompute `SRC-01-valid-day.json`, `SRC-03-normal.csv`,
  `SRC-06-lines.txt`; `readWorkDays` covers all item rows; `readWorkDay` returns a track per trip;
  `startStorage` on a working DB stored with version 5 recomputes.

No new fixtures. Checked by hand in `npm run preview` on a phone, and the golden screen once to
see it unchanged after the MapView split. Golden impact: none (no core rule changes; `npm run
golden` reads no storage).

## 9. Open questions

None for Kirill. Visible choices made within the issue and the rules: trips awaiting an answer or
with a review item show as "In review", never in a category (OUT-01, OUT-05); the week box shows
no deductible subtotal; review items show inline until #148.

For the caller (engineering, not product): the issue says src/core stays untouched, but STO-03
requires a `PIPELINE_VERSION` bump for a new working-DB table. This note bumps the constant only.
The alternative, building tracks on each request from the `dashcam` row, keeps core untouched at
the cost of seconds per day on a large dashcam history.

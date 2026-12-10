# 0016 — Golden comparison against v1

Issue #74. Builds on design 0002 (format, section 5 "Comparison", "CI access") and 0003 (draft
file). Decisions D-11, D-22, D-27, D-28, D-30, D-34, D-35. Rules: none added. Values set from
golden data: SEG-11 (c) N, EVT-07's 5 min, DIST-10's 25 m/s, the 180 min windows of CLS-01,
CLS-05 and FLX-03. Phase 2 gate. No question for Kirill now (section 8).

## 1. Context

The core now builds the timeline, attaches events, measures and classifies (designs 0011 to
0015). Two golden periods are fully checked by Kirill: `p01` (dashcam, no v1) and `p02` (v1, no
dashcam). The phase 2 gate reads: every difference from v1 on golden periods is explained as a
fix or an agreed change.

What is missing:

- No core function runs the whole pipeline. Each test wires its own steps
  (tests/core/classify.test.ts:12-24 `pipeline`; tests/helpers/dayScenario.ts builds facts, not
  files). The order is fixed in design 0011 §5 (steps 1-5), 0013 §5 (steps 1-5) and 0015 §5.
- No comparison program. 0002 §5 fixed pairing and tolerances and left the program to phase 2.

What v1 did. No golden data and no comparison. Its threshold tools (T7.4 threshold report, T8.3
sensitivity script) map to "thresholds are judged on golden datasets" (LEGACY_MAP.md:199, :204).
v1's answer for a period is its results database, kept privately: tables `legs`
(`start_time`, `end_time` as UTC ISO text with an optional microsecond fraction,
`movement_type`, `classification`, `needs_review`, `distance_meters`, `to_stop_id`,
`vehicle_id`) and `stops` (`arrival_time`, `departure_time`, `type`). v1's `vehicle_id` is the
VEH-03 column (V1_TRACE.md:150). The v1 repository could not be read in this session; references
come from V1_TRACE.md and LEGACY_MAP.md, as in designs 0011 to 0015.

Where the checked truth lives (read in the private repository). `draft.json` holds the drafted
rows with exact times, but its categories and kinds are the draft's, not Kirill's. His answers
are merged into the day tables `days/*.md` (columns `Kind`, `Car`, `Category`, `Ok`, `Note`, and
the markers `[merge next]` and `[not a stop]`). The merge tool keeps row ids and Time cells equal
to the draft's. So the runner reads both: times from `draft.json`, answers from the tables.

## 2. Goal and non-goals

Goal: one command, run locally with both repositories, that runs v2 on a golden period's inputs,
compares v2 and v1 with the golden, labels every difference and says whether the gate passes.
Then use it to set the four starting values.

Non-goals:

- The CI job. It needs the `FIXTURES_TOKEN` secret and a check that `actions/checkout` works
  with SHA-256 object IDs (0002, CI access). The runner gets the CI-safe output mode now; the
  workflow is a follow-up issue.
- Vehicles. VEH-01 to VEH-04 are not in core yet and v1's `vehicle_id` is empty, so `Car` is
  not compared on either side; the report says so. It joins when VEH lands.
- Odometer checks (VEH-09). Miles stay report-only, as 0002 says.
- Rewriting the test helpers to use the new pipeline function.

## 3. Rules

None added or changed by the comparison itself; tolerances are tool constants (0002 §3).

Later in this issue (section 5, Thresholds), RULES.md changes only in values and wording:

- SEG-11 (c): "N is set from golden data" becomes the chosen N; the "until it is set" review
  is removed.
- EVT-07, DIST-10, CLS-01, CLS-05, FLX-03: "a starting value to check on golden data" becomes
  "checked on golden data (design 0016)", or the new value if one changes (see section 8).

## 4. Data

Nothing in the vault or the working DB. All new code is pure core plus one Node script.

**src/core/pipeline.ts (new)**: the composition the app's worker will call.

```ts
export interface PipelineAnswers {       // the vault's answers; all [] in golden runs
  clock: readonly ClockAnswer[]; stretches: readonly StretchAnswer[]; notHome: readonly LatLng[];
  drives: readonly DriveAnswer[]; halts: readonly HaltAnswer[]; venues: readonly ManualVenue[];
  gas: readonly GasYes[]; categories: readonly CategoryAnswer[];
}
export const NO_ANSWERS: PipelineAnswers;
export interface PipelineInput {
  timeline: readonly TimelineFile[];     // import order, oldest first (SRC-07)
  doordash: readonly DoorDashFile[];
  dashcam: readonly DashcamFile[];
  given: { timeZone: string; labels: readonly PlaceLabel[]; flexMarks: readonly TimeRange[] };
  answers: PipelineAnswers;
}
export interface PipelineResult {
  items: Item[];                         // classified, SEG-01 holds
  timeline: Omit<Timeline, 'items'>;     // runs, silences, registry, unattached
  home: HomeResult; sessions: Session[]; blocks: FlexBlock[];
  dashcam: DashcamFacts; facts: TimelineFacts;
}
export function runPipeline(input: PipelineInput): PipelineResult;
```

**src/core/golden.ts (changed)**: `DEDUCTIBLE` (OUT-02 without the home office setting):
`to_pickup`, `delivery`, `between_orders`, `flex`, `between_gigs`, `refuel`. Next to
`CATEGORIES`; the report code reuses it later.

**src/core/golden-compare.ts (new)**: readers, comparison and report, all pure.

```ts
export type Field = 'structure' | 'kind' | 'car' | 'category' | 'miles';
export interface RowRef { day: number; id: string }          // day: index in draft.days
export interface GoldenTrip {
  ref: RowRef; start: number; end: number; kind: TripKind;
  category: Category | null; miles: number | null;
  status: Status; checked: ReadonlySet<Field>;               // the day's `checked`, mapped
  endStop: { ref: RowRef; kind: StopKind; status: Status } | null;
}
export interface Golden {
  period: string; span: TimeRange;
  days: { stem: string; span: TimeRange; trips: GoldenTrip[]; stops: GoldenStop[] }[];
}
export interface ActualTrip {
  start: number; end: number; kind: TripKind; category: Category | null;
  inReview: boolean; miles: number | null; endKind: StopKind | null;
  rules: string[];                       // review and evidence rule IDs, for triage
}
export interface Actual {
  side: 'v2' | 'v1'; covers: TimeRange;
  trips: ActualTrip[]; stops: { start: number; end: number; kind: StopKind }[];
}
export interface Note { id: string; rows: { stem: string; id: string }[]; fields: Field[];
  status: 'v1 bug' | 'v2 bug' | 'agreed' | 'open' }
export interface Difference {
  side: 'v2' | 'v1';
  type: 'missed_trip' | 'extra_trip' | 'time' | 'kind' | 'stop_kind' | 'category'
      | 'trip_miles' | 'day_miles';
  rows: RowRef[]; golden: string | null; actual: string | null; rules: string[];
  confident: boolean;                    // category only: wrong with no review item
  label: 'fix' | 'agreed' | 'bug' | 'unexplained' | 'report_only'; note: string | null;
}
export function parsePeriod(text: string): Period | { errors: string[] };
export function parseDayTable(text: string): DayTable | { errors: string[] };
export function parseNotes(text: string): { notes: Note[]; errors: string[] };
export function readGolden(draft: Draft, tables: DayTable[]): Golden | { errors: string[] };
export function fromV2(items: readonly Item[]): Actual;
export function fromV1(legs: readonly V1Leg[], stops: readonly V1Stop[]): Actual;
export function compare(golden: Golden, actual: Actual, notes: readonly Note[]): SideReport;
export function formatReport(r: PeriodReport, mode: 'aggregates' | 'detail'): string;
```

If the file grows past about 400 lines, the readers move to `golden-read.ts`.

**scripts/golden.mjs (new)**: plain JavaScript, I/O only. Run as `npm run golden -- <fixtures
path> [--period pNN] [--detail]` (`node --disable-warning=ExperimentalWarning
scripts/golden.mjs`). It loads the core through Vite's `runnerImport` (installed Vite 8; no new
dependency, no tsx). It is plain JS because the project has no Node type definitions; all logic
it calls is typed and tested core.

**Private repository format (golden/README.md there, updated by the implementer):**

- `notes.md` entries keep their shape; the runner reads three lines of each `## K<n>` entry:
  `Row:`/`Rows:` (day stems, each followed by row ids), `Field:` (any of `stops`, `trips`,
  `kind`, `car`, `category`, `miles`) and `Status:` (`v1 bug`, `v2 bug`, `agreed change (<D-,
  rule ID or Kirill's answer>)`, `open`).
- `given.places` entries gain `kind` (`home`, `work`, `flex_station`, `other`; LOC-03, LOC-05);
  `given.flex_marks` are `[start, end]` ISO times with offset. Both are empty in both periods.

## 5. Algorithm

### runPipeline

The order of designs 0011, 0013 and 0015; no step feeds an earlier one.

1. `orders = mergeDoorDash(doordash)`.
2. `dashcam = mergeDashcam(files, points of every Timeline file in time order, answers.clock)`.
3. `runs0 = findRuns(dashcam.periods, [], orderEventTimes(orders))` (CrossCheck runs).
4. `facts = mergeTimelines(timeline, { orderEventTimes, dashcamRuns: runs0 }, answers.stretches)`.
5. `home = findHome(facts.visits, labels, answers.notHome, timeZone)`;
   `places = knownPlaces(home.homes, labels)`.
6. `spans = buildSessions(orders, [], places, [])` as ranges (SES-01 for SEG-05).
7. `tl = buildTimeline({ periods, facts, orders, sessions: spans, places, answers, venues })`.
8. `blocks = flexBlocks(tl.items, flexMarks)`;
   `sessions = buildSessions(orders, tl.items, places, blocks)`.
9. `items = classify({ items: tl.items, orders, sessions, places, registry: tl.registry,
   blocks, gas, answers: categories, points: { facts, periods } })`.

### Reading a golden period

1. `parsePeriod`, `parseDraft` (existing, design 0003), `parseDayTable` per day, `parseNotes`.
2. Day table: front matter `checked:`; rows from the table whose header has `#`, `Kind`, `Car`,
   `Category`, `Ok`, `Note` (cells split on unescaped `|`). `ok` is ok, `?` unsure, empty
   unchecked; anything else is an error. The row ids must equal the draft's, in order; else
   fail loudly ("day table and draft differ").
3. Times, miles and positions come from `draft.json`; kind, category and status from the table.
   `checked` maps `stops`/`trips` to `structure`, the rest by name.
4. Markers, applied once while reading: `[merge next]` on stop sK drops trip tK and joins sK
   with sK+1; `[not a stop]` on sK joins tK-1 and tK into one trip and drops sK. A joined row
   keeps a kind or category only when both parts agree (else that field is not compared), the
   weaker status, and the sum of miles.

### Inputs (script side)

Each input path from `period.json` is read, gunzipped when it ends in `.gz`, and its SHA-256
checked against `period.json`; a mismatch fails the period. Files get ids `in1`, `in2`… (never
the path, which holds a date), are parsed with `parseTimeline`, `parseDoorDash`,
`parseDashcam` by extension, and run through `runPipeline` with `NO_ANSWERS` and the period's
`given`. The pipeline runs on the whole inputs, as a user would; only the period is compared.

v1 (`period.json` `v1`): gunzip into a fresh `os.tmpdir()` folder (outside both repositories),
check its SHA-256, open with `node:sqlite` (`DatabaseSync`, read-only; built into Node 22.5+,
the project pins 22), select the needed columns of `legs` and `stops`, close, delete the folder.
`fromV1` maps: times with the fraction cut to ms; `movement_type` to kind; `classification` to
category (null on non-drives); `needs_review` to `inReview`; `distance_meters` to miles;
`stops.type` of `to_stop_id`: `restaurant` → `venue`, `customer`, `home`, `work`/`other` →
`place`, `unknown` → `stop`. `covers` is v1's first arrival to last departure.

`fromV2`: trips' `mode`, `category?.value`, `distance` in miles, `inReview` when the trip holds
any review item (D-27: such a trip is out of the IRS log until answered), the next stop's
`type.value`. `covers` is the first item's start to the last item's end.

### compare (0002 §5)

1. Scope. Actual trips count when at least half their time lies in the golden span. Golden
   trips count for a side when at least half lies in that side's `covers`; others are counted
   as "outside coverage", not differences. v2 runs on all inputs, so its `covers` is the golden
   span: a golden trip v2 lacks is a `missed_trip`, never outside coverage. Only v1 has a
   narrower `covers` (its first arrival to its last departure). A side with no golden trip
   compared fails its gate: nothing was checked.
2. Pairing. Sweep both sorted lists to collect overlapping pairs; a pair qualifies when the
   overlap is at least half the shorter trip (a zero-length trip: its instant inside the
   other). Take pairs by largest overlap, ties to the earlier golden then actual start; each
   trip pairs once. Unpaired golden: `missed_trip`; unpaired actual: `extra_trip`. Linear sweep
   plus a sort of the candidates.
3. Fields, per pair, only on `ok` rows and `checked` fields:
   - `time`: start or end more than 5 min apart;
   - `kind`: trip kind; `stop_kind`: the end stop's kind, on the stop row's own status. Golden
     `place` (Google's work/other visit type) equals an actual `stop`, because v2 types `place` only
     from a user label (SEG-10) and golden periods give none. Comparing
     the single stop of a golden day that has no trip is deferred: no such day exists, because
     `parseDraft` rejects a day that does not end with a trip (SEG-01);
   - `category`: golden drives with a category. Equal: match. Different and `inReview`:
     counted as "sent to review", not a difference. Different with no review: `confident`
     difference, listed first. Not compared when the kinds differ (`kind` covers it).
   Unsure and unchecked rows are compared for existence only and counted as "unsure".
4. Miles, `report_only`: per pair, more than max(0.2 mi, 3%) off the golden; per day, the
   `DEDUCTIBLE` miles of actual drive trips starting in the day's span more than 2% off the
   golden's. Actual trips in review are left out of that sum: such a trip is out of the IRS log
   until answered (D-27). A day counts only when all its golden trips are in the side's `covers`.
5. Notes apply per side: `agreed change` to both sides, `v2 bug` to v2 only, `v1 bug` to v1
   only, `open` to none. A marker that cannot apply (`[merge next]` on a day's last stop,
   `[not a stop]` on its first) is a read error.

### Labels

Each difference gets one label, first match wins:

1. `report_only`: miles.
2. `fix`: a v1 difference where v2 matches the golden on the same rows and field. No note
   needed: the golden is the evidence.
3. A note lists one of the difference's rows (an extra trip: the golden trips it overlaps, or, when
   it overlaps none, the golden stop it lies in) and its field (`structure` is `stops` or `trips`):
   `v2 bug` labels a v2 difference `bug`; `v1 bug`
   labels a v1 difference `fix`; `agreed change` labels either side `agreed`; `open` does not
   apply.
4. Otherwise `unexplained`.

Notes live only in the private `notes.md`, because they name rows. A `v2 bug` also gets a public
bug issue that names only the rule IDs and counts. A difference on an unsure row is resolved by
asking Kirill about that row (his answer changes the golden), never by a default.

**Gate**, per period and side: no `unexplained` and no `bug`. The phase 2 gate passes when both
periods pass.

### Output

`aggregates` (default; safe for public CI): per period id and side, counts only: golden trips
compared, matched, sent to review, confident wrong categories, missed, extra, time, kind,
stop kind, trip and day miles differences, unsure, outside coverage, car not compared, labels
fix / agreed / bug / unexplained, and the gate. Errors print as `<period>: <stage> failed` or
`<period>/dN` (day number), never a message from a parser, a path, a date, a time or a place.

`detail` (local only, never pasted into GitHub): one line per difference, confident wrong
categories first: day stem, row id, side, type, golden and actual values, local times, rule IDs,
label and note. No place names or coordinates; the row id leads to them in the private table.

Exit code: 0 when every gate passes, 1 when one fails, 2 on an error.

### Thresholds

One procedure for each value. In a scratch working tree, set the constant to each candidate, run
`npm run golden` (aggregates) on both periods and record the counts. Pick the value with, in
order: fewest confident wrong categories, fewest missed plus extra trips, fewest other v2
differences, fewest trips sent to review. Change a starting value only when the best beats it
by at least 2 on the deciding count and is not worse on an earlier one; otherwise keep it and
record "checked". The counts go to the private period README, the value to RULES.md.

| Value | Where | Candidates | Judged on |
| --- | --- | --- | --- |
| SEG-11 (c) N | segment.ts, new `TRAFFIC_HALT_MS` | 3 (every halt a stop), 4, 5, 6, 8, 10, 15 min | p01 |
| SEG-11 run minimums | segment.ts `RUN_MIN_METERS` (duration minimum dropped, #95) | duration none, 30, 45, 60, 90, 120 s; track 150 to 500 m | p01 |
| EVT-07 window | segment-events.ts:15 `LATE_PICKUP_MS` | 2, 3, 5, 8, 10 min | p01 |
| DIST-10 limit | track.ts:9 `OUTLIER_SPEED_MPS` (implemented, #50) | 20, 25, 30, 40 m/s | p01, p02; trip miles differences, then period drive miles against the golden's |
| Commute windows | classify.ts, the `SESSION_GAP_MS` uses of CLS-01, CLS-05, FLX-03 only (not SES-01) | 60, 120, 180, 240 min | p01, p02 |

Notes on the table:

- N needs code first. SEG-11 (c) today sends every such halt to review (segment.ts:428-445,
  :560). New branch: a halt shorter than N stays in the drive trip, as an answered "traffic"
  does, with evidence SEG-11 and the minutes, confidence 0.9; a longer one is a stop with no
  review. N = 3 min reproduces "always a stop" (halts with no visit or event last 3 min or more).
- FLX-03 has no Flex block in either period: its window stays 180 and RULES.md says "not yet
  judged on golden data".
- The golden drafts made every camera standstill of 3 min or more a stop, and a checker tends to
  accept what is drafted (0002 §5). If N lands at 3, record that it may carry that bias.

## 6. Edge cases

- One golden trip split by v2 (a home stop Timeline missed, SEG-07): one pair plus an extra
  trip; a note on the golden trip explains both.
- Golden rows missing because the source had no fact: same, explained by a note.
- v1's results ending inside a period: golden trips past `covers` are "outside coverage".
- A trip across midnight or across two work days: compared in absolute time; day miles use the
  day where it starts.
- DST: times come from `draft.json` (ISO with offset), never from the Time cells.
- `[merge next]` or `[not a stop]` next to rows of different categories: that field is not
  compared on the joined row.
- A golden drive with an empty category on an `ok` row: category not compared.
- A note with no known field or no parseable row: a format error in the report, explains nothing.
- An input or v1 SHA-256 mismatch, a day table out of step with the draft: the period fails
  with exit 2.
- A walk in the golden that v2 absorbs (SEG-05): `missed_trip`, needs a note.

## 7. Test plan

Fixture `tests/fixtures/synthetic/golden-mini/` (invented, as 0002 §7): `period.json` (id `p90`,
no inputs), `draft.json` with one day `s1 t1 s2 t2`, `days/<day>.md` with both trips `ok` and
categories, `notes.md` with one `agreed change` and one `open` entry. The actual sides are
written in the tests, so no pipeline run is needed.

tests/core/golden-compare.test.ts:

- Main path: an actual equal to the golden: every trip matched, no differences, gate passes.
- Critical failure path: t1 with a different category and no review, t2 missing: a `confident`
  category difference listed first and a `missed_trip`; gate fails; `formatReport(…,
  'aggregates')` contains neither the day stem, nor a `HH:MM` pattern, nor a row id.
- Same with t1 in review: "sent to review", no difference.
- Labels: the `agreed change` note on t2 makes it `agreed`; the `open` one leaves it
  `unexplained`; a v1 difference where v2 matches is `fix` with no note.
- Readers: markers on an inline table; a table whose ids differ from the draft fails.
- `fromV1`: `restaurant` → `venue`, a time with a microsecond fraction, a leg outside `covers`.

tests/core/pipeline.test.ts: main path on the existing synthetic raw files
(`SRC-01-valid-day.json`, `SRC-03-normal.csv`): `checkTimeline` empty, every drive trip has a
distance and a category. Failure path: empty inputs give empty items, no throw.

SEG-11 (c) N branch: `SEG-11-traffic-halt` cases for a halt under N (one trip) and at N (a stop,
no review).

Golden impact: this creates the first measured baseline for p01 and p02. The only behavior
changes are N and any value the procedure changes, each recorded with its counts.

## 8. Open questions

None now. The four values are delegated to golden data by their rules (D-35 (5), SEG-11 (c),
EVT-07, DIST-10, CLS-01, CLS-05).

Conditional: D-35 (2) names the 5 min EVT-07 window and D-34 names the 180 min commute window.
If the procedure picks a different value for either, that contradicts a decision: the issue gets
`needs-decision` with the aggregate counts per candidate, and the value stays until Kirill
answers.

## Implementation order

1. `runPipeline` and its test.
2. `DEDUCTIBLE`; `golden-compare.ts` with golden-mini and tests.
3. `scripts/golden.mjs` and the `golden` npm script; update the private README formats.
4. SEG-11 (c) N branch with its fixture cases.
5. Threshold procedure; RULES.md values and wording.
6. Run, triage every difference: private notes, Kirill's answers, bug issues (fixed under the
   bug gate). The issue closes when both periods pass.
7. Follow-up issue: the CI job (0002, CI access), aggregates mode only.

## 9. Learned store centers against v1 (issue #145, D-49)

A check of the venue registry (VEN-01 to VEN-04), report only: it never fails the gate.

- **Input.** For each period that pins a v1 database: v1's `known_stores` (center `center_lat`,
  `center_lon`) with the number of its `store_observations` rows (`V1_STORES_SQL`), and the registry of
  the same v2 run (`timeline.registry`). Both sides learn from their whole inputs, not only the period's
  days, so a later raw export gives v2 more stores; that is expected.
- **Which stores.** Those with a center that a side would use: 3 or more observations (VEN-03; v1's own
  rows for v1). Names match exactly (VEN-05). Stores placed by hand are not learned and are skipped:
  v2's manual venues (VEN-07) and v1's `locked` rows.
- **Same place.** Centers within 150 m (D-35's "car moved", SEG-13 a's threshold). Farther is `apart`;
  a center on one side only is `only_v1` or `only_v2`.
- **Output.** One line of counts per period; `--detail` adds one line per difference with the store name
  and the observation counts (local use only). A v1 database without the store tables, or any error in
  the check, prints `pNN: venues failed` and leaves the gate and the exit code alone.

The kinds of difference on golden data (counts in the private notes; explained in issue #145):
`only_v2` comes from v2's longer inputs; `only_v1` from v1 counting the same stop several times (v2
counts a stop once, VEN-01); the two `apart` stores show VEN-03's leave-one-out missing a group of
outliers (bug #161).

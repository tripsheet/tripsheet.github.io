# 0002 — Golden datasets

Issue #8. Rules: none added or changed (this is test tooling, not app behavior). Builds on D-11,
D-19, D-22, D-26, D-27. Roadmap: phase 1 (format, first checked period), phase 2 (comparison).

## 1. Context

A golden dataset is a stretch of real days with answers Kirill checked: which stops and trips
happened, the vehicle, the IRS category and the miles. It is the final judge for anything that
changes miles, classification or totals (CLAUDE.md), and the phase 2 gate reads "all differences
from v1 on golden datasets are explained".

Golden data is real data, so it lives only in the private repository `tripsheet-fixtures` (D-11),
next to the raw exports in `raw/` (append-only, gzipped, SHA-256 per original in `MANIFEST.md`).

What v1 did: no golden datasets. Its checks were unit tests with constructed scenarios and manual
looks at real days in its UI. Its results database (`legs`, `stops` tables) is kept in the private
repository and is the "v1 answer" for the days it covers. v1's category names equal ours (CLS); its
stop type `restaurant` is our venue stop (SEG-10). v1 tooling for thresholds (T7.4, T8.3) was
replaced by "judge thresholds on golden datasets" (LEGACY_MAP.md).

## 2. Goal and non-goals

Goal: one format that Kirill can read and correct on a phone and a program can compare against;
a minimal drafting tool; the CI access the phase 2 comparison needs.

Non-goals:

- The comparison program and its CI job (phase 2, after the core exists).
- Checking every mile. Kirill cannot verify a trip's miles; miles are reference values (section 5).
- A web UI for checking. GitHub's own markdown view is the UI.

## 3. Rules

None. The comparison tolerances below are constants of the test tool, not processing rules. If a
golden difference leads to a behavior change, that change gets its rule ID in RULES.md as usual.

## 4. Data

All of it lives in the private repository, under `golden/<period-id>/`:

```
golden/README.md          the format, concretely (private copy of this section)
golden/p01/
  period.json             machine part: boundaries, time zone, inputs, what the user would enter
  README.md               human part: why this period, status per day, period totals
  days/YYYY-MM-DD.md      one file per work day, named by the date it leaves home: the expected
                          stop → trip → stop table
  notes.md                known disagreements, each with an ID the day tables point to
```

**Period ids are opaque** (`p01`, `p02`…), never dates. Public CI logs may name a period; a date
in a log would reveal when Kirill drove.

**`period.json`**:

- `from`, `to`: local dates, both included: the period holds the work days that leave home on these
  dates; `time_zone` (IANA).
- `inputs`: list of `{ path, sha256 }`. `path` points into `raw/` (or `inputs/` for typed data);
  `sha256` is of the original, uncompressed file as in `MANIFEST.md`. Inputs are never copied.
- `given`: what a user would type into the app before any review answers: vehicles with in-use
  periods (VEH-01, VEH-02), odometer readings as an input file reference (VEH-05), Amazon Flex
  marks (FLX-01), labeled places (LOC-03, LOC-05). No review answers: the golden tests the
  pipeline as it runs before the user answers anything.
- `v1`: optional reference to v1's results database, for periods v1 covered.

**Work days.** Dash sessions often run past midnight, so the golden is split into work days, not
calendar dates (Kirill, 2026-12-05). A work day ends where a home stop of 4 h or more begins and
the next one starts where that stop ends; the long home stop itself is the first row of the next
work day's file, and the work day is dated by the end of that stop (leaving home). A stretch with no such home stop for 36 h (a trip away) is cut at its longest
stop, with a note. Work-day boundaries come from the golden's own confirmed home stops, so they
do not depend on the pipeline; the comparison works in absolute time and does not need them.
The app's day view and reports are not affected by this (OUT-08, see section 8).

**Day file** `days/YYYY-MM-DD.md`. Front matter (GitHub shows it as a small table):

| Field | Meaning |
| --- | --- |
| `checked_by` | Who confirmed the answers (Kirill) |
| `checked_on` | Date of his answer |
| `checked` | Fields he confirmed: any of `stops`, `trips`, `kind`, `car`, `category` |
| `unchecked` | Fields left as drafted, usually `miles` |
| `source` | Where his answer came from: chat, issue comment, file edit |
| `miles_from` | Source of the reference miles for the day: `dashcam` or `timeline`; a trip whose miles come from the other source says so in its `Note` |

Then one table in timeline order, stops and trips alternating (SEG-01):

| Column | Stops | Trips |
| --- | --- | --- |
| `#` | `s1`, `s2`… | `t1`, `t2`… |
| `Time` | `HH:MM–HH:MM` local; `+1` / `-1` suffix for the next / previous day; on a DST change day the rows of the repeated or skipped hour carry their UTC offset | same |
| `Kind` | `home`, `venue`, `customer`, `venue+customer` (SEG-10 allows both), `place`, `stop` (unknown) | `drive`, `walk`, `cycle`, `taxi`, `other` |
| `Car` | — | vehicle short name from `period.json`, drives only |
| `Place` | label and a map link (store name, "customer", a labeled place) | `from → to` |
| `Mi` | — | reference miles, one decimal |
| `Category` | — | a CLS category name, drives only |
| `Ok` | `ok` Kirill confirmed the row; `?` he is unsure; empty not yet checked | same |
| `Note` | a notes.md ID such as `K3`, or a short remark | same |

Below the table: day totals by category, deductible miles (OUT-02), drive total (OUT-01), trip
count. They are generated from the rows, never typed.

Every row belongs to exactly one work day. Times are relative to the work day's date: `+1` after
midnight, `-1` for the start of the opening home stop when it began the evening before.

**`notes.md`**: one entry per known disagreement: ID, day and row, field, what golden says, what
v1 or v2 says, why, and status (`v1 bug`, `v2 bug`, `agreed change` with the D- or rule ID,
`open`). A difference that points to a note is explained.

## 5. Algorithm

**Drafting a period.** A small script in the private repository (`tools/golden.py draft`) reads
the raw files and writes the day tables from source facts only:

1. Stops are Timeline visits as they are, no merging; where the dashcam covers the day, a car
   standstill of 3 min or more inside a Timeline trip also becomes a stop. Trips are the gaps
   between stops, with Google's mode, or `drive` where the dashcam shows movement.
2. DoorDash pickups and deliveries are written into the stop that holds their time (or a new
   stop when none does), with the store name.
3. Reference miles: the dashcam track length where it covers the trip (D-19), otherwise Google's
   number. The source is written in the day's front matter (`miles_from`).
4. Category is prefilled only where it follows from facts with no judgment, which is only after a
   pickup has already happened, so CLS-01 (`commute_to_dash`) cannot apply: with an order in hand
   at the start, a trip that ends at a pickup stop is `to_pickup` (CLS-02, which comes first) and
   any other is `delivery` (CLS-03, D-26). Every other drive is left blank for Kirill, including
   every trip into the first pickup of a session (it may be a commute) and every trip inside or
   next to an Amazon Flex mark (CLS-12).
5. Gap trips under 1 min or 0 m between two visits are flagged in `Note` so Kirill can merge the
   two stops if they are one; otherwise each would become a "missed trip" when v2 merges them (SEG-04).

Why not prefill from v1 or v2: a person checking a filled-in answer tends to accept it, so the
golden would repeat the pipeline's mistakes and the comparison would find nothing. The draft
therefore shares no code with v1 or the v2 core and makes no judgment calls. When the pipeline
and the golden disagree later, the golden changes only on Kirill's answer, recorded with its
source, never to make a test pass.

**How Kirill checks.** Superseded by D-30: he checks in the day review screen (issue #35), which opens a machine-readable draft and exports his answers; the tables stay as the record. The text below describes the original table-based check.

**Table check (original).** He opens a day file in the GitHub app or phone browser and scrolls the
table, with the map links for unclear stops. He answers in the chat or as a comment ("Tuesday
t14 personal, pharmacy"); the agent edits the file and fills the front matter. One pass per day:
he confirms the list of stops and trips, fills blank categories and marks what he is unsure of
with `?`. Rows become `ok` only when he confirms them, row by row or by saying the whole day is
right ("day ok"), and `source` records which; silence confirms nothing. After each edit, `tools/golden.py totals` rewrites
the generated totals and fails on a broken table, a gap in the alternation or an input whose SHA-256
does not match.

**Comparison (phase 2, documented here so the format serves it).** The pipeline runs on the whole
inputs, as a user would, and only the period's days are compared.

1. Pair each golden trip with the actual trip that overlaps it most in time, at least half of the
   shorter one; one to one. Unpaired trips on either side are differences (missed or extra trip).
2. For each pair, on rows marked `ok` and fields listed as `checked`:
   - start and end: within 5 min;
   - kind and car: exact;
   - the kind of each paired trip's end stop: exact (stops are compared through the trips that
     reach them; a day with no trips compares its single stop row);
   - category: exact. An actual trip in review counts as "sent to review", not as wrong; a
     confident wrong category is the worst result and is always listed first.
3. Miles: per trip within max(0.2 mi, 3%) of the reference; per day, deductible miles within 2%.
   Miles differences are reported only and block nothing: they are reference values, not checked
   answers. The odometer (VEH-09) is the check on total miles.
4. Every difference that points to a `notes.md` entry is explained. The comparison's own bar is
   no unexplained differences for v2; the phase 2 gate in the roadmap is the same bar against v1
   on the periods v1 covers.

Size: a week holds a few hundred rows; pairing is a sorted sweep, linear.

**CI access.** The comparison job in this public repository checks out the private one with a
fine-grained token (D-11). The job prints only aggregates per period id: counts of matches,
reviews, wrong categories, missed and extra trips, miles differences. Never a date, time, place,
store name or row. A second step runs scripts/compare-real.mjs on the full dataset (issue #470) and prints
counts only: no miles, since a PR that changes one drive would publish that drive's own distance. Errors are caught and named only as `<period-id>/dN` (day number in the
period), never with a file path, which holds a date, or a test name built from a file. Details are read in a local session with both repositories, never uploaded as
a workflow artifact (artifacts of a public repository are downloadable). The job skips itself when
the secret is missing (forks, Dependabot), like the Claude review job. Both repositories use
SHA-256 object IDs (D-18); if `actions/checkout` fails on that, report it in an issue. An expired
token is not a missing secret: the job catches the failed checkout and prints "FIXTURES_TOKEN
expired or invalid: repeat the token steps in design 0002".

**Steps for Kirill** (once; the GitHub mobile app has no settings for tokens, so use the phone's
browser at github.com; if a menu is missing, switch the browser to "Desktop site"):

1. Profile photo → Settings → Developer settings → Personal access tokens → Fine-grained tokens →
   Generate new token.
2. Token name `tripsheet-fixtures-read`. Expiration: the longest offered up to one year; note the
   date. When it expires the golden job fails with a message, and these steps are repeated.
3. Resource owner: your account. Repository access: "Only select repositories" →
   `tripsheet-fixtures` only.
4. Permissions → Repository permissions → Contents: "Read-only". Leave everything else as is
   (Metadata read-only is added automatically).
5. Generate token, then copy it. GitHub shows it only once.
6. Open the `tripsheet` repository → Settings → Secrets and variables → Actions → New repository
   secret. Name `FIXTURES_TOKEN`, paste the token, Add secret.
7. Do not paste the token anywhere else, including the chat. Nothing needs to be checked now; the
   phase 2 job confirms it works.

**Choosing a period.** One week of work days, Monday to Sunday by the date they leave home, where:

- the sources the period tests are dense (Timeline; DoorDash; dashcam for D-19 periods), with no
  export gap;
- odometer readings lie at or near both ends, so the drive total has a ground truth;
- the days are typical work, plus at least one harder case (two sessions in a day, a home visit
  mid-session, a personal errand, a day off); rare cases (vehicle switch, Flex) get their own
  later period instead of crowding the first;
- Kirill can still remember them, or has another record (the DoorDash app's history).

## 6. Edge cases

- A row Kirill marks `?`: compared for nothing but its existence; listed as "unsure" in the report.
- The pipeline splits one golden trip in two (or merges two): the pairing leaves one side unpaired,
  reported as a difference; a note explains it if the split is right.
- A work day that crosses midnight is one file; its rows after midnight carry `+1`.
- A home stop of just under 4 h does not split the day; Kirill may ask for a split, recorded in
  the day's front matter like any other answer.
- A new raw export covering the same days (D-25): the period keeps its pinned inputs; moving it to the
  new export is a deliberate change with Kirill's re-check of the affected days.
- A day with no driving still gets a file (one stop row), so "no trips" is a checked answer.
- An input whose SHA-256 no longer matches: `totals` and the comparison fail loudly.

## 7. Test plan

Phase 1 (this task): `tools/golden.py totals` passes on the first checked period; it rejects a
hand-broken copy (missing trip row, wrong SHA-256) made in the scratch directory.

Phase 2 (comparison): unit tests on an invented period under `tests/fixtures/synthetic/golden-mini/`
in this repository: one day, two stops and two trips. Main path: identical answer → all match.
Failure path: one trip with a wrong confident category and one missed trip → both reported, and
the printed summary contains no time or place. Golden impact: this note creates the golden
baseline; it changes no existing result.

## 8. Kirill's answers (2026-12-05)

- **Q1. First period:** both kinds, a recent week with the dashcam first (`p01`), then a week
  inside v1's range (`p02`).
- **Q2. Period length:** one week, checked one work day at a time.
- **Q3. What he checks:** one pass per work day confirming the stops and trips ("day ok" or row by
  row), plus the categories the draft left blank.
- **Work days instead of calendar dates:** dash sessions often cross midnight, so the golden is
  split into work days at long home stops (section 4), not at midnight.

Open, for the app rather than the golden: whether the app's day view should use the same work
days (OUT-08 buckets reports by calendar date, and the IRS log keeps calendar dates).

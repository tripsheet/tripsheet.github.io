# 0003 — Day review screen

Issue #35; draft version 2 (segmented tracks, partly covered trips) from issue #39; version 3 (order events) from issue #49. Rules: none added or changed (test tooling, section 3). Builds on D-14, D-21, D-28,
D-29, D-30 and design 0002. Roadmap: phase 1, built to stay as the first piece of the phase 3
day view.

## 1. Context

Kirill checks golden periods (0002) one work day at a time. The markdown tables cannot be read
on a phone, so D-30 moves the check into the app: open a draft file, go day by day with a list
and a map, confirm or correct rows, export the answers. The agent merges them into the private
repository.

v1 had no golden data and no checking screen (0002, section 1). The facts come from
`tools/golden.py draft` in the private repository: stops (Timeline visits, dashcam standstills,
stops added for order events) with a position, which may be unknown; trips between them with
a kind, reference miles and their source (dashcam or Timeline); categories prefilled only
with an order in hand (CLS-02, CLS-03); draft notes such as `merge?`. Times are epoch seconds
inside the script; each work day lists its stops and the trips leaving them, so a day starts
with a stop and ends with the trip into the next day's opening home stop.

## 2. Goal and non-goals

Goal: open a draft, check it on a phone, export answers that `golden.py merge` writes into the
day files.

Non-goals: pipeline output (D-30), raw-export import, vault, review queue, reports, importing
an answers file back into the app, moving answers between devices, editing miles, trip kind
or car (a note covers those), restructuring rows in the app.

## 3. Rules

None. The draft and answers formats are inputs and outputs of a test tool, like 0002's tables.
No inference runs: the screen shows facts and records Kirill's answers. Code names SEG-01 where
it checks alternation, as the reason for the check; that rule's statement is unchanged.

## 4. Data

The format is documented here only; the TypeScript types and the synthetic example are its
executable copy. Nothing in this section is stored in the vault.

**Draft file** (`golden/<id>/draft.json` in the private repository, committed next to
`period.json`). Invented example:

```json
{
  "format": "tripsheet-golden-draft",
  "version": 3,
  "period": "p01",
  "time_zone": "America/Chicago",
  "days": [{
    "day": "2031-05-12",
    "rows": [
      { "type": "stop", "id": "s1", "start": "2031-05-11T21:40:00-05:00",
        "end": "2031-05-12T10:05:00-05:00", "kind": "home", "label": "home",
        "lat": 41.13502, "lng": -100.76511, "note": "" },
      { "type": "trip", "id": "t1", "start": "2031-05-12T10:05:00-05:00",
        "end": "2031-05-12T10:19:00-05:00", "kind": "drive", "car": "car1",
        "miles": 4.2, "miles_source": "dashcam+timeline", "category": null,
        "track": [
          { "source": "timeline", "points": [[41.13502, -100.76511], [41.13311, -100.75804]] },
          { "source": "dashcam", "points": [[41.13311, -100.75804], [41.13120, -100.75002]] }
        ], "note": "" }
    ],
    "events": [
      { "time": "2031-05-12T10:25:12-05:00", "type": "pickup", "order": 1, "store": "Example Burger" },
      { "time": "2031-05-12T10:44:00-05:00", "type": "delivery", "order": 1, "store": null }
    ]
  }]
}
```

- `day`: the day file's stem (`YYYY-MM-DD`, with `b`, `c` for a second work day on one date).
  Dated by leaving home (OUT-11).
- Times: ISO 8601 with the local offset, whole seconds. Chosen over epoch ms because the agent
  reads these files in diffs, and the offset makes DST days unambiguous. Instants are compared
  after parsing, never as strings.
- Stop: `id` `s1`, `s2`… per day; `kind` one of `home`, `venue`, `customer`, `venue+customer`,
  `place`, `stop`; `label` (store names, "customer"); `lat`/`lng` or both `null` (position
  unknown); `note` (draft notes joined with `; `).
- Trip: `id` `t1`, `t2`…; `kind` one of `drive`, `walk`, `cycle`, `taxi`, `other`; `car` (drives
  only, else `null`); `miles` with one decimal or `null`; `miles_source` `dashcam`, `dashcam+timeline`,
  `timeline` or `null` (null exactly when miles is null); `category` a CLS name or `null`; `track`; `note`.
- No `prefilled` flag: the draft fills a category only by 0002 step 4, so every draft category
  is prefilled. The app marks it "prefilled" until Kirill confirms or replaces it.
- Miles and track of a drive follow DIST-07 (a), (c) and (d) on every drive with a dashcam fix
  inside it (issue #39; Kirill, 2026-12-06: use the dashcam as much as possible). The dashcam's
  first fix often comes 2.5 to 5 min after the car starts, so short first trips were mostly
  uncovered. `miles_source` is `dashcam` when the trip is covered (DIST-07 a, 3 min at the ends),
  `dashcam+timeline` when it has a gap (more than 60 s between fixes, or more than 3 min at the
  start or end), even if a gap is filled by a straight line, and `timeline` for a trip with no
  dashcam fix (Google's distance). Gaps adding up to more than 5 min put `dashcam missing for N
  min of this trip` in the note (the review of DIST-07 d). Non-drive trips keep the previous
  behavior: the dashcam only when it covers the whole trip within 60 s. The golden takes any fix
  inside a drive, where DIST-07 says "contains a dashcam run" (SEG-11): the draft has no run
  detection, and Kirill reviews every trip anyway. Miles stay reference values (0002); a trip on
  which the pipeline and the golden disagree for this reason is a known disagreement, not a bug.
- `track`: segments in time order, each `{ "source", "points" }` with at least 2 `[lat, lng]`
  points, 5 decimals (about 1 m), no times (nothing uses them). `source` is `dashcam` (fixes, one
  segment per run with no gap over 60 s), `timeline` (Timeline path points: a gap fill joined to
  the fixes and stops on both sides, or the whole track of a trip without dashcam fixes) or
  `line` (a straight gap fill, including the short joins from a stop to the first fix and from
  the last fix to the next stop that DIST-07 c counts). `[]` when nothing is known. Each segment
  is downsampled by keeping a point only when it lies 20 m or more from the last kept one, plus
  the last point; a segment left with fewer than 2 points is dropped. A week is then roughly 1
  to 2 MB. `golden.py` prints the file size; the app refuses files over 20 MB before reading them.

- `events` (issue #49): the DoorDash pickups and deliveries the draft placed in the day's stops,
  in time order (`[]` when none), so Kirill can tell which order a stop belongs to. `time` as
  above (floored to the second, like the rows, so an event stays inside its stop); `type`
  `pickup` or `delivery`; `order` numbers the day's orders 1, 2… by their first event in the day,
  so a pickup and its delivery share a number; `store` the store name on pickups, `null` on
  deliveries. Every event lies within the day's rows (first row's start to last row's end).
  Read-only: answers do not refer to events. `golden.py draft --json-only` rewrites only
  `draft.json` and refuses unless the rebuilt rows equal the existing ones, so a period whose
  answers are already merged gets events without touching its day files. Rewriting changes `draft_sha256`, so
  open answers are exported and merged first.

**Answers file** (exported by the app; committed by the agent as
`golden/<id>/answers-<checked_on>.json`):

```json
{
  "format": "tripsheet-golden-answers",
  "version": 1,
  "period": "p01",
  "draft_sha256": "<64 hex>",
  "checked_by": "K.",
  "checked_on": "2031-05-20",
  "source": "day review screen",
  "days": [{
    "day": "2031-05-12",
    "day_ok": true,
    "rows": [
      { "id": "t1", "start": "2031-05-12T10:05:00-05:00", "end": "2031-05-12T10:19:00-05:00",
        "status": "ok", "category": "commute_to_dash" },
      { "id": "s3", "start": "...", "end": "...", "status": "unsure", "note": "two stores?" }
    ]
  }]
}
```

- `draft_sha256`: SHA-256 of the draft file's bytes (WebCrypto in the app, `hashlib` in
  `golden.py`). Answers never apply to another draft.
- `checked_by`: typed once in the app and kept with the answers. `checked_on`: the local date of
  the export. `source` is fixed.
- A row key is `day` + `id` + `start` + `end`. Only touched rows are listed; a missing row is
  unchecked.
- `status`: `ok`, `unsure` or `unchecked`. Optional corrections: `category` (drive trips, CLS
  name), `kind` (stops, stop kind), `merge_next: true` (stop: this stop and the next stop are
  one; the next stop must be in the same day), `not_a_stop: true` (stop, not a day's first row:
  the car only passed through), `note` (text, at most 500 characters). `merge_next` and
  `not_a_stop` exclude each other and `kind`.
- A correction on an unchecked row sets it to `ok`; `unsure` stays `unsure` ("maybe this"). A note
  alone does not confirm a row. Clear (back to unchecked) drops the row's corrections and keeps its note.
- **Day ok** marks every still-unchecked row of the day `ok` and records `day_ok: true`, so
  `source` can say "day ok" (0002). It never overrides `unsure` or a correction. Setting a row
  back to unchecked clears `day_ok`.

**In the browser**: answers in localStorage under `tripsheet.golden.<draft_sha256>`, written on
every change, through `src/storage/goldenAnswers.ts` (only src/storage touches storage). The
draft itself is not stored: after a reload Kirill opens the same file again and his answers
come back.

## 5. Algorithm

**Open** (`src/core/golden.ts`, pure): `parseDraft(text) → { draft } | { errors }`. All or
nothing; the screen renders nothing from a file with errors. Checks, in order:

1. JSON; `format` and `version` exact; `period` matches `p` + digits; `time_zone` accepted by
   `Intl.DateTimeFormat`.
2. Days: `day` matches the stem pattern, unique, ascending; at least one row each.
3. Rows: ids are exactly `s1, t1, s2, t2…` in order, so the day starts with a stop and
   alternates (SEG-01) and ids are unique; times match the strict pattern and `start <= end`.
4. Contiguity: each row's start equals the previous row's end, across day boundaries too.
5. Kinds known; category a CLS name and only on drives; car only on drives; miles >= 0 or null,
   with `miles_source` to match; coordinates finite, lat within ±90, lng within ±180, both or
   neither null; each track segment has a known `source` and at least 2 valid points.
6. Events: a list; each with a valid time, in time order, inside the day's rows; a known type;
   `order` a whole number from 1; a non-empty store on pickups and `null` on deliveries.

Error messages name the place and the problem, for example `day 2031-05-12, row t3: category
on a walk trip`. A day or row id appears only after it matched its pattern; otherwise its
position (`day #2, row #5`). File values are never echoed. The first 5 errors are shown, plus a
count of the rest.

**Restore** (pure): `applyAnswers(draft, sha, saved) → { answers, conflicts }`. Saved answers
are validated like a file. A different `period` or `draft_sha256` rejects them all. A row whose
key is not in the draft (id missing, or start or end differ) is a conflict: listed, not applied.
The rest apply. The screen shows "N saved answers did not match this draft" when there are any.

**Export** (pure builder, app downloads it): the answers object above, rows in draft order.

**Merge** (`golden.py merge <id> <answers.json>`, private repository). It checks everything
first and writes nothing if anything fails. Conflicts, each reported as `<day> <row>: reason`:

- `format`, `version` or `period` wrong, or `draft_sha256` differs from `draft.json`: refuse
  the whole file ("answers belong to another draft").
- A row key not found in `draft.json`, or the day file's row with that id has a different
  `Time` cell from the one rendered from the draft: refuse.
- The day file already holds a different answer for the row (an `Ok`, `Kind` or `Category`
  that differs from both the draft and this answer): refuse. Identical answers are skipped, so
  merging a later, cumulative export is safe.

Writing: `Ok` gets `ok` or `?`; `Category` and `Kind` take corrections; `Note` gets
`[merge next]` or `[not a stop]` first, then the note with `|` and line breaks replaced by
spaces. Row ids never change: structural answers are markers that the phase 2 comparison
applies, so a later answers file still finds its rows. Front matter of each touched day:
`checked_by`, `checked_on`, `source` (`day review screen`, plus ` (day ok)` when `day_ok`);
`checked: [stops, trips, kind, car, category]` when no row of the day is left unchecked, else
unchanged. Then `totals` runs as today. golden/README.md gets the two markers.

`golden.py draft` also writes `draft.json` from the same rows it renders; its existing
`--force` guard covers it.

Size: a few hundred rows a week; every step is one linear pass.

**Screen.** `src/app/GoldenReview.tsx` (screen), `DayList.tsx` (rows and the inline row editor),
`DayMap.tsx` (lazy). Reached from a button on the home page; `#golden` in the URL keeps the
screen across reloads.

- Top: file picker, then the day picker by work day, each entry with its unchecked count;
  `checked_by` field; Export button (disabled until `checked_by` is set).
- List row: time, kind, label, miles with their source ("camera", "camera + Google",
  "Google" for `dashcam`, `dashcam+timeline`, `timeline`), category with a "prefilled" tag, status. Under
  the row, its order events, one per line: time, `pickup` or `delivery`, `#order`, and the store on
  pickups (React text). An event goes under the row whose time holds it; at the instant a trip
  ends and a stop starts, under the stop; an event between stops shows at its trip. Tapping a row
  selects it and opens its editor: Ok, Unsure, Clear; category select (drives); kind select
  (stops); "merge with next stop"; "not a stop"; note. A "Day ok" button above the list.
- Map: MapLibre GL with the OpenFreeMap `liberty` style (D-14), default attribution kept. One
  GeoJSON source for the day's tracks (a solid line layer for `dashcam` segments, a dashed one
  for every other segment, so solid always means camera) and one for stops (circle layer, plus a
  symbol layer showing only the row id). Tapping a feature selects its row; selecting a row
  highlights it and fits the map to it. Fits the whole day on day change.
- Rule 7: file text is rendered only as React text. The map never shows file text: no popups,
  no HTML markers, and the only label is the row id, which passed its pattern check.
- Phone: below 768 px the map (40% of the screen height) sits above the list and stays pinned to
  the top of the screen while the list scrolls under it; a selected row scrolls to just below the
  map (issue #45). Buttons are at least 44 px tall. Wider screens: list left, map right.

**Dependency**: `maplibre-gl` (BSD-3-Clause), about 250 KB gzipped plus its CSS, loaded with a
dynamic `import()` inside `DayMap`, so the home page bundle does not grow. Its worker is built
by Vite from our origin, so `worker-src 'self' blob:` already covers it.

**CSP** (vite.config.ts): add `https://tiles.openfreemap.org` to `connect-src` (style JSON,
vector tiles, glyphs, sprites, all fetched). `img-src 'self' data: blob:` already covers
decoded sprites. The implementer confirms in the browser that the style references no other
host and adds any that it does, with a reason, in the same PR.

## 6. Edge cases

- Stop with unknown position: listed with "no position", no marker; its trips draw no line to it.
- Trip with an empty track: a dashed straight line between its two stops when both have
  positions, else nothing on the map.
- A long dashcam gap inside a trip (a stop Google missed, say) shows as a dashed fill through the
  Timeline points, plus the `dashcam missing` note, so it stays visible.
- Zero-length gap trip (`merge?` note): shown like any trip; "merge with next" on the stop
  before it is the expected answer.
- Day crossing midnight: times show `+1` (or `-1` for the opening home stop), as in the tables.
- DST day: the offset in each time is shown when it differs from the day's first row.
- A day's last stop is followed by the trip into the next day's opening stop, so "merge with
  next stop" is not offered on it, nor "not a stop" on a day's first row: work-day boundaries
  never move from the screen.
- Redraft with `--force` after Kirill started: old answers do not restore (different
  fingerprint) and `merge` refuses them; the agent merges before redrafting.
- Two stops joined by a trip under one second long share a floored instant; an event at it shows
  under the first stop even if the draft placed it in the second. Rare, and the time is still right.
- Storage full or unavailable: the screen says answers will not survive a reload and keeps
  working; export still works.

## 7. Test plan

Vitest, `tests/core/golden.test.ts`, on `tests/fixtures/synthetic/golden-draft-mini.json`: one
invented work day in Nebraska in 2031, `America/Chicago`, rows s1 home, t1 drive (blank
category), s2 venue, t2 drive (prefilled `delivery`), s3 customer, t3 drive into the next day.

- Parse, main path: the fixture parses; row count, kinds and the prefilled category are right.
- Parse, bad file: the fixture with t2's start moved one minute later is rejected with
  `day 2031-05-12, row t2` in the message and no draft returned.
- Merge, main path: saved answers (t1 `commute_to_dash`, s2 unsure with a note, day ok) restore
  onto the draft; the unchecked count drops to zero.
- Merge, conflict: one saved row with a shifted end time is reported and not applied; the
  others apply.
- Events (issue #49): the fixture's pickup lands on s2 and its delivery, at the t2/s3 boundary, on
  s3; moved into t2's time it lands on t2; a pickup without a store and an event after the day's
  last row are rejected.

Private repository: `tools/test_golden.py` (standard library `unittest`) on an invented
two-row day in a temporary directory: merge main path, and a row already answered differently
is refused with nothing written. Golden impact: none; no pipeline behavior changes.

## 8. Open questions

None. D-30 and the issue settle the behavior; day ok follows 0002 (one pass, row by row or the
whole day), and the merge markers are private tooling.

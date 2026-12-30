# 0051 — Advanced cleanup menu

Issue #212 (feature). Follow-up to #178 (D-64 (7); design 0041, section 9). Decisions read: D-12,
D-47, D-49, D-53, D-55, D-58, D-63, D-64. Rules: STO-15 (new); STO-01, STO-03,
STO-07, STO-10, VEH-09 (changed); STO-13 (read). Vault schema 4 to 5. No pipeline
change, so `PIPELINE_VERSION` stays. No new dependency, no new host.

Kirill answered the six questions (section 8, D-74); everything below is built.

## 1. Context

Kirill (2026-12-13, issue #178): any imported data may be removed, not only the oldest years.
Removing the oldest years is the easy option in the storage panel (STO-13, built). Finer cleanup
goes in an advanced menu deeper in the settings. The issue asks for:

- remove a chosen stored file, or a date range, of one kind or all kinds;
- remove odometer readings, only on explicit request;
- remove the facts kept by a history removal (design 0041, 5.4), which a cutoff reset keeps
  (D-64 (6));
- each action states what it removes, frees and changes, offers a full backup first, and keeps
  results stable by the kept facts where it can; where it cannot, it says what will change.

What exists (src/worker/history.ts, src/core/history.ts):

- `removeHistory` (history.ts:113-178): full run, cut copies (`cutAll`, 46-71), kept facts,
  a run on the cut files, the safety check `keptDifference` (core/history.ts:242), then the
  working DB and one vault transaction (`commitHistoryRemoval`, vault.ts:171).
- Cuts are prefixes only: `cutDoorDash(text, at)` (doordash.ts:161), `cutCopy(stored, cutMs)`
  (timelineCompact.ts:151), `cutSmsText`, `cutDashcamText` (core/history.ts:92, 116).
- A single odometer reading can already be deleted in the settings (`deleteReading`,
  src/worker/setup.ts:193). VEH-09 already says what happens to an answer keyed to it: it
  becomes a review item with only Undo.
- A restore believes a cut DoorDash or dashcam row only with kept facts (backup.ts:117-122).

v1 kept no raw files: it re-imported into one server database (LEGACY_MAP T1.1, T1.1b). Nothing
comparable to port. The v1 repository was not reachable in this session.

## 2. Goal and non-goals

Goal: one menu, "Advanced cleanup", at the bottom of the settings screen, folded by default. Each
action goes the same way: choose, check (what it removes, frees and changes), optional full backup,
confirm, done.

Non-goals: automatic cleanup; partial removal of the kept facts; editing a stored file; a
day-by-day before/after view; cleanup on golden sets; changing the easy option of STO-13.

## 3. Rules

**STO-15 (new)** is in docs/spec/RULES.md, with the answers of section 8.

Changed with the build:

- STO-01: a row may also be removed or range-cut by STO-15; a row gains `cut_ranges`.
- STO-03: the commit writes the working DB as STO-09 and STO-13 do.
- STO-07: manifest `cutRanges`; a DoorDash or dashcam entry whose bytes differ from its id
  needs `cutBefore` or `cutRanges`.
- STO-10: what a re-import of a range-cut file does (Q1).
- VEH-09: the interval answers a removed reading takes with it (Q2).

## 4. Data

### Vault (migration 5; schema 4 to 5)

```sql
ALTER TABLE raw_source ADD COLUMN cut_ranges TEXT; -- STO-15: JSON [[from, to], ...] in epoch ms; null when never range-cut
```

Sorted, not overlapping, `from < to`, each a pair of integers. A row may have both `cut_before`
(STO-13) and `cut_ranges`. Raw rows are not in the vault JSON, so STO-05 and STO-06 do not change.
`cut_ranges` goes into each manifest source as `cutRanges` (absent when null).

No other new table. Readings are `answer` rows (STO-02); the kept facts are `history_fact` rows.

### Core (pure)

```ts
/** STO-15: what a cut removes; a prefix is { from: -Infinity, to }. */
export interface CutRange { from: number; to: number }
/** STO-15: what changes, per tax year, between two reports. */
export interface YearChange { year: number; before: YearFigures; after: YearFigures }
export interface YearFigures {
  businessMiles: number; deduction: number; driveMiles: number; adjustedMiles: number | null;
  vehicleMiles: { vehicle: string; miles: number }[];   // VEH-08
  reviewItems: number;
}
export interface CleanupChanges {
  years: YearChange[];            // only years where a figure differs
  daysChanged: string[];          // local dates outside the picked dates whose items differ
}
```

- The four cut functions take a `CutRange` instead of one instant. The prefix call of STO-13
  passes `{ from: -Infinity, to: at }`, so there is one cut per kind, not two.
- `cleanupChanges(beforeReport, afterReport, beforeRun, afterRun, range)` in src/core/cleanup.ts.

### Worker protocol

`checkCleanup(action)` (read-only) and `runCleanup(action, checked: CleanupChanges)`, where
`action` is `{ file: sha256 }` or `{ range: CutRange, kinds: 'all' | SourceKind }` (plus readings
and facts after Q3 and Q4).

## 5. Algorithm

### 5.1 One mechanism

Every action is a change set: rows removed, rows cut (new bytes and `cut_ranges`), answer rows
deleted, fact rows deleted. The check and the commit are the same for all of them:

1. Needs a current working DB (STO-03, no STO-11 mark), as STO-13 (a).
2. Full run F, as recompute does, under STO-11's mark.
3. Build the change set; run R on it (cut files, answers without the removed ones, facts as left).
4. Build both reports; `cleanupChanges` lists what differs.
5. The check stops here and writes nothing (the mark is dropped).

After the confirmation, the commit repeats 2 to 4. If its changes are not equal to the ones the
user saw, nothing is written: "Your data changed since the check, so nothing was removed. Check
again." Else: the working DB from R (STO-03), then one vault transaction for the change set, then
a best-effort vacuum as STO-13 (e).

This is `removeHistory` with the safety check replaced by "equal to what the user confirmed".
It reuses `cutAll`, `withCuts`, `guarded`, `writeWork` and `reportInputOf`; no parallel copy.

### 5.2 Remove a file

The menu lists every stored file: kind, name, import date, size. The first and last date a file
holds are left out: they need every file parsed when the menu opens.
The change set removes the row. Re-importing it later stores it again (D-64 (5): re-importing
is not restricted otherwise).

### 5.3 Remove a date range

The user picks a first and a last local date and a kind (all, Timeline, DoorDash, dashcam,
texts). The range edges are seams, as STO-13 (b): each edge moves to the start of the work day
that contains it (D-29), so a dash across midnight is kept or removed whole. `from` is the seam
of the first date's midnight, `to` the seam of the day after the last date.

Each file of the chosen kinds is cut by its kind, keeping every original index (SRC-05):

- Timeline: segments and raw positions wholly inside the range are left out; a unit crossing an
  edge stays. A full file stored before design 0028 becomes a version-2 copy first.
- DoorDash: a row delivered inside the range becomes an empty line.
- Texts: a message inside the range becomes a blank sent message.
- Dashcam: lines whose corrected time is inside the range become empty lines. Lines of a clock
  period in review (time unknown) or with a clock answer stay: the check lists the file as
  "kept whole" with the reason.

A file with nothing left is removed whole. A cut copy its parser rejects leaves the file whole.
No margin or block alignment as in STO-13 (c): those keep results stable, and here R shows what
moves instead.

### 5.4 What the check shows

Plain text, every number ours, file names as text (rule 7):

> Remove Timeline data from March 1 to March 31, 2025? Removed: 2 files. Cut: 1 file. Frees about
> 40 MB.
> This changes your results:
> 2025: business miles 8 200 → 7 400; deduction $5 494 → $4 958; review items 12 → 15.
> Days outside these dates that change: April 1, 2025.
> This cannot be undone: download a full backup first if you may need this data.
> [Download full backup] [Remove] [Cancel]

When nothing outside the range changes, the second part says "Results outside these dates stay
the same." The exact figures shown are Q6.

### 5.5 Kept facts and ranges

The kept facts of STO-13 stand for everything before their seam T. A range that ends at or
before T changes nothing in the kept years: the run reads those years' learned data from the
facts. A range after T works as above. No new facts are taken by a range removal (Q5 is the one
case that could).

### 5.6 Odometer readings and kept facts

Depend on Q2, Q3 and Q4. With the recommended answers, a reading removal deletes the reading rows
(and per Q2 the interval answers that lose their interval) as one change set; R is F with a new
report only (readings do not enter the pipeline). A facts removal deletes every `history_fact`
row; R is a run with `preserved: null`. The kept facts' trips make a removed reading exact for the
years kept (design 0041, 5.4), so the check shows true figures.

### 5.7 Cost

Check and commit each cost two pipeline runs, as STO-13's removal. Memory as STO-13 (both results
held at once).

## 6. Edge cases

- Range edge inside a dash across midnight: the seam moves, the dash stays whole. When the dash runs into
  the first date, the evening before goes with it and the check names that date (issue #545).
- Range over a dashcam clock period with an answer: kept whole, listed with the reason.
- Range that holds a whole file: the file is removed, not left empty.
- Range of one kind only (DoorDash of March): trips stay, classification changes; the check
  shows it.
- Range before the kept facts' seam: no change in kept years (5.5).
- Range inside years hidden by the cutoff (STO-13 (i)): nothing visible changes; allowed, it frees
  space.
- File removal of the only file of a kind: allowed; the check shows the change.
- Another tab imports between the check and the commit: the commit's changes differ, nothing is
  written.
- Tab killed during the commit: STO-11's mark; the vault transaction is all or nothing.
- Restore of a backup with a range-cut row: `cutRanges` believed when well formed and every `to`
  is not after the backup was made; the bytes are still proven by `bytesSha256`.
- A removed reading that leaves a vehicle with one reading: no intervals; VEH-07 (c) estimates.

## 7. Test plan

Synthetic fixtures (tests/fixtures/synthetic/, invented coordinates near `10°, 20°`):
the STO-13 files `STO-13-timeline.json`, `STO-13-doordash.csv` and `STO-13-sms.json` (December
2023 to early 2024; STO-15 needs no copies of its own). Dashcam cuts are tested in core with
generated scenarios (`tests/helpers/dashcamScenario.ts`). Zone America/New_York.

- **Core:** each kind's range cut keeps the units outside the range, with their original indexes;
  a prefix range gives exactly STO-13's current output (existing STO-13 tests stay green
  unchanged); `cleanupChanges` lists only differing years and days.
- **Worker main path:** check a March range of all kinds: nothing written, vault byte-identical;
  commit: rows cut with `cut_ranges`, working DB equals R, counts match the check.
- **Critical failure path:** an import between check and commit; the commit refuses, vault
  byte-identical.
- **File removal:** the row is gone; re-import stores it again.
- **Backup:** `cutRanges` round-trips; a cut DoorDash entry without `cutBefore` or `cutRanges` is
  refused.

Golden impact: none. No pipeline change; cleanup never runs on golden sets.

## 7a. Built as (deviations from the plan above)

- A facts removal (5.6) records each row's `cut_before` as the cut range `[0, cut_before]` and
  clears `cut_before`; a row whose `cut_before` is 0 or less has no range to record and loses
  `cut_before` too.
- The `to` of every recorded range is capped at the time of the removal, so a backup never holds
  a range reaching past its own time.
- A dashcam file whose protected clock period (review or answer) lies partly inside the range is
  cut outside that period; the period stays whole (5.3).
- Q5 (from the start to a December 31) is offered for past years only: the current year cannot
  be removed that way (D-74 (7)). A December 31 after all the data is an ordinary range.
- A re-import refills a range-cut Timeline row only when the new read starts no later than the
  row's own earliest kept data; otherwise the row stays and the file is "already imported".
- The commit compares the whole check (files removed, cut and held, readings, answers, facts,
  changes), not only the changes.

## 8. Answers of Kirill

Kirill answered all six questions with option (a) on 2026-12-18 (issue #212); recorded as D-74.

- **Q1 (a).** A range removal sets no cutoff. A later import or re-import of a file cut by a range
  brings those dates back: the row is refilled in place and `cut_ranges` is cleared. The
  confirmation says so.
- **Q2 (a).** Removing a reading deletes the `odometerIntervals` answers keyed to it in the same
  step; the check names them.
- **Q3 (a).** The date-range removal has the box "Also remove odometer readings in these dates",
  off by default. Single readings stay in the vehicle settings.
- **Q4 (a).** Removing the kept facts is offered only while no history cutoff is set ("Reset the
  history cutoff first").
- **Q5 (a).** A range of all kinds from the start of the data to a December 31 works like the
  oldest-years removal (kept facts, later years exact, sets the cutoff), for any year up to the
  current one, only in this menu. Built as: the year after that December 31 is at most the current
  year (so the current year itself is never removed by it).
- **Q6 (a).** Per changed tax year: business miles, deduction, each car's miles, odometer-adjusted
  miles and the number of trips in review (`reviewItems` is the count of the year's trips in
  review), before to after; plus the dates outside the range whose trips change.

Rule text: STO-15 (e) to (h), STO-01, STO-03, STO-07, STO-10, VEH-09 in docs/spec/RULES.md.

Found while building:

- A facts removal (Q4) leaves rows with `cut_before` whose backup entry a restore would refuse, since
  STO-07 believes `cutBefore` only with facts in the backup. The removal therefore turns each
  `cut_before` into the cut range `[0, cut_before]` (STO-15 g).
- A cut range's `to` is stored not after the time of the removal (the last picked date may be
  today), so STO-07's "not after the backup was made" holds.
- Dashcam: lines of a protected clock period stay and the rest of the range is cut; a file that
  would change only in protected lines is listed as kept whole, with the reason.
- Q5 reuses `removeHistory` with a check mode (no write) and without the window limit.

## 9. Build order

Core cuts and `cleanupChanges`, the vault migration, backup and re-import, `checkCleanup` and
`runCleanup` (file, range, readings, kept facts), the "from the start" case through `removeHistory`,
then the menu in the storage panel, next to "Old history".

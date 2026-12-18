# 0051 — Advanced cleanup menu

Issue #212 (feature). Follow-up to #178 (D-64 (7); design 0041, section 9). Decisions read: D-12,
D-47, D-49, D-53, D-55, D-58, D-63, D-64. Rules: STO-15 (new, partly open); STO-01, STO-03,
STO-07, STO-10 (changed when built); VEH-09, STO-13 (read). Vault schema 4 to 5. No pipeline
change, so `PIPELINE_VERSION` stays. No new dependency, no new host.

Six questions wait for Kirill (section 8). Section 9 says what can be built before the answers.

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

**STO-15 (new).** The independent part is in docs/spec/RULES.md now; the parts marked *Open* wait
for section 8. Draft text of the open parts is in section 8 with each question.

Changed when built (not edited now, so the rules stay true of the code):

- STO-01: a row may also be removed or range-cut by STO-15; a row gains `cut_ranges`.
- STO-03: the commit writes the working DB as STO-09 and STO-13 do.
- STO-07: manifest `cutRanges`; a DoorDash or dashcam entry whose bytes differ from its id
  needs `cutBefore` or `cutRanges`.
- STO-10: what a re-import of a range-cut file does (Q1).
- VEH-09: only if Q2 picks (a).

## 4. Data

### Vault (migration 5; schema 4 to 5; only with Q1 (a) or (b))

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
  daysChanged: string[];          // local dates outside the removed range whose items differ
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

The menu lists every stored file: kind, name, import date, first and last date it holds, size.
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

- Range edge inside a dash across midnight: the seam moves, the dash stays whole.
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
`STO-15-timeline.json` (February to April 2025, a dash across March 31), `STO-15-doordash.csv`
(orders in all three months), `STO-15-dashcam.txt` (two clock periods, one with a clock answer),
`STO-15-sms.json`. Zone America/New_York.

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

## 8. Questions for Kirill

**Q1. Do removed dates stay removed?** (open point 1)

You remove March 2025. Later you import a new DoorDash or Timeline export that holds March 2025
again.

- (a) March comes back, as if never removed. The removal is a one-time cleanup. Re-importing a
  file you cut also brings its March back. The confirmation says so.
- (b) The app remembers the removed dates and skips them on every later import, as the history
  cutoff does for old years, until you reset it in the settings.
- (c) Only allow removing whole files, not dates in the middle.

Recommendation: (a). One clear meaning, nothing new to remember or reset; (b) means a list of
holes that every import must respect.
Draft rule (a): "A range removal sets no cutoff. A re-import of a range-cut file refills it in place
(as STO-13 (f)) and clears `cut_ranges`."

**Q2. A removed reading had an answer on its interval.** (open point 2)

You marked the odometer stretch between two readings "Explained" (D-63), then remove one of those
readings. The stretch no longer exists; a new, longer one takes its place.

- (a) The removal also deletes that answer, in the same step. The check names it: "Your answer
  'Explained' on Jan 5 to Mar 2 is removed with this reading." The new stretch may ask again.
- (b) As today when you delete a reading in the settings: the answer stays, and the review queue
  shows it as a lost answer with only Undo.
- (c) The app refuses to remove the reading until you undo the answer.

Recommendation: (a). You asked for the removal, so a leftover item is busywork. The deletion is
named before you confirm, so it is not silent (D-47).
Draft rule (a): "Removing a reading in STO-15 deletes the `odometerIntervals` answers keyed to it,
named in the check."

**Q3. How are readings removed in the menu?**

A single reading can already be deleted in the settings.

- (a) The date-range removal has a box "Also remove odometer readings in these dates", off by
  default. Single readings stay in the vehicle settings.
- (b) A separate list of all readings in the menu, with boxes to tick.
- (c) Nothing in the menu; the vehicle settings are the only way.

Recommendation: (a). It covers the bulk case with one box and adds no second list.

**Q4. Removing the kept facts while a history cutoff is set.**

The kept facts keep later years exact while old data is gone. The cutoff stops old data from
coming back.

- (a) Offered only after the cutoff is reset; the menu says "Reset the history cutoff first".
- (b) Removing the facts also resets the cutoff, in one step; the check says so.
- (c) Allowed, the cutoff stays: later years may change, and old data cannot be brought back to
  fix them.

Recommendation: (a). Two clear steps, and no state the app does not handle today.
Draft rule (a): "Offered while no cutoff is set; deletes every `history_fact` row; the check shows
what changes."

**Q5. Removing everything before a recent year.**

The easy option removes only years before the Timeline window (today: before 2024).

- (a) In the menu, a range of all kinds from the first stored data to a December 31 works as the
  easy option: results of later years stay the same (kept facts), and it sets the cutoff. Any
  year up to the current one.
- (b) It works as any other range: no kept facts, no cutoff; the check shows what changes.
- (c) Not allowed: only the easy option removes from the start.

Recommendation: (a). It is the one case where results can stay exact, as the issue asks.
Draft rule (a): "STO-13's removal with year Y, without its window limit."

**Q6. What does "what will change" show?**

- (a) For each tax year that changes: business miles, deduction, each car's total miles,
  odometer-adjusted miles, review items, before → after; and the dates outside the range whose
  trips change.
- (b) Only the years that change: "Results for 2025 will change".
- (c) (a) plus a day-by-day list of every changed trip.

Recommendation: (a). Enough to judge a tax figure, short enough for a phone.

## 9. Built before the answers

Independent of every answer:

- `cleanupChanges` (it computes every figure of Q6 (a); the options differ only in what is shown).
- `checkCleanup` and `runCleanup` (5.1) with file removal (5.2), with tests.

Needed by Q1 (a) and (b), not by (c), so it waits for Q1:

- Migration 5 (`cut_ranges`), manifest `cutRanges` and its restore check.
- The four cuts taking a `CutRange`, with STO-13 calling them as a prefix; range removal (5.3).

Depends on other answers:

- The menu itself, since every check shows Q6's text.
- Re-import of a range-cut file (Q1).
- Readings (Q2, Q3), kept facts (Q4), the "from the start" case (Q5).

Until answered, no menu is shown and no default is given (CLAUDE.md rule 8). The worker and core
parts are unused but tested.

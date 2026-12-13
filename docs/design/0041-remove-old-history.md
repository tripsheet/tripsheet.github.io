# 0041 — Remove history older than the kept tax years

Issue #178 (feature). Follow-up to design 0028, Q1 ("for later"). Kirill accepted the issue's
points on 2026-12-12 (section 1). Decisions read: D-12, D-29, D-45, D-47, D-49, D-53, D-55,
D-56, D-58. Rules: STO-13 (new, proposed); STO-01, STO-03, STO-07, STO-10, REV-05, OUT-08
(changed when built). Vault schema 3 to 4. `PIPELINE_VERSION` does not change.
No new dependency, no new host. Two open questions (section 8).

## 1. Context

Stored raw sources only grow. SRC-11 cuts a new Timeline file at the window (import date minus
6 months, from January 1 of that year minus 2), but stored data is never cut again (D-53 (4)),
except STO-09's positions-only copy (D-55). DoorDash, dashcam and text files have no cutoff at all.
An older Timeline export that still holds years a newer one left out stays for good (STO-09).

Kirill accepted, 2026-12-12:

1. The storage panel gets a user-triggered option (not automatic, not never) that removes raw
   sources of all kinds by whole tax years, only years before the SRC-11 window, with "today"
   in the vault time zone as the import date.
2. Before removing it shows the size each choice frees and asks for confirmation.
3. A file that spans the cutoff is cut to the kept years, not kept whole.
4. Answers in the vault stay.
5. A full backup (STO-07) is offered first, since removal cannot be undone.

Existing precedent: STO-09 removes and trims stored files only after a proof run
(src/worker/recompute.ts:104-162). It writes the working DB first, then one vault transaction
(`supersedeRawSources`, src/storage/vault.ts:113-118). The trim rewrites a row in place and keeps
its id, name, file id, import time and order; `positionsOnlyCopy` (src/core/timelineCompact.ts:133)
is the cut. This design reuses that pattern.

What v1 did: nothing comparable. v1 kept no raw files and re-imported incrementally into one
server database (LEGACY_MAP.md T1.1, T1.1b; design 0022, section 1). The v1 repository was not
reachable in this session. No LEGACY_MAP row changes.

## 2. Goal and non-goals

Goal: from the storage panel, the user removes everything before January 1 of a chosen year Y
(Y no later than the first year of the window), sees the space it frees and what changes in the
kept years, may download a backup, confirms, and the data before Y is gone from storage and from
later backups. Kept facts keep their origins.

Non-goals:

- Automatic removal (Kirill: not automatic).
- Removing one year in the middle. Choices are cumulative: "everything before Y". A hole in the
  middle would make its edges compute differently, and nothing asks for it.
- Removing answers, settings, vehicles or readings (accepted point 4).
- Running STO-09 as part of the removal. STO-09 keeps its trigger (after an import, D-49).
- Any pipeline change.

## 3. Rules

**STO-13 (new, proposed).** Exact text in docs/spec/RULES.md. In short:

- Choices: each year Y from the second year that holds stored data up to the window's first
  year C (SRC-11's `timelineKeepFrom` for now). K = local midnight, January 1 of Y.
- Seam: the cut instant T is the start of the work day (D-29, OUT-11) that contains K, or K when
  none does. So a dash across New Year's Eve stays whole. T is never after K.
- Cut per kind, keeping every index (section 5.3). A copy that keeps nothing removes the row.
- Check run, then confirmation, then one commit, as STO-09 (section 5.4).
- Out of history: after a removal, review items and report years before K are not shown.
- *Open*: Q1 (a difference in the kept years), Q2 (re-importing a removed file).

**Changed when built** (not edited now, so the rules stay true of the code):

- STO-01: "a row is removed only by STO-09 or by a restore" gains "or by STO-13", and "never cut
  again, apart from ..." gains "and STO-13's cut". A row gains `cut_before`.
- STO-03: STO-13's commit writes the working DB like STO-09's run (records without removed rows,
  cut rows with their new `size`).
- STO-07: the manifest carries `cutBefore` per source and, when a removal happened, `history`.
  A DoorDash or dashcam entry with `cutBefore` is proven against `bytesSha256`, like an SMS copy.
- STO-10: the outcome for a removed file (Q2).
- REV-05 and OUT-08: the out-of-history filter.
- SRC-11 and D-53 (4): "a stored copy is never cut again" gains STO-13.

DECISIONS.md: no entry now. Following the repository's practice, one entry (D-64) records the
accepted points and the answers to Q1 and Q2 together, once Kirill answers.

## 4. Data

### Vault (migration 4; schema 3 to 4)

```sql
ALTER TABLE raw_source ADD COLUMN cut_before INTEGER; -- STO-13: T in epoch ms, null when never cut
CREATE TABLE history (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  kept_from  TEXT    NOT NULL,  -- 'YYYY-01-01', the K of the last removal
  removed_at INTEGER NOT NULL   -- epoch ms
) STRICT;
-- Only if Q2 is (a):
CREATE TABLE removed_source (sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64)) STRICT;
```

`history` describes the raw sources, so it travels with them, not with answers:

- Not in the vault export (STO-05) and not replaced by a vault import (STO-06), which leaves raw
  sources alone.
- In the full backup's `sources.json`, as `"history": {"keptFrom", "removedAt"}` (plus
  `"removed": [...]` under Q2 (a)), present only after a removal. A restore replaces it with the
  backup's, or clears it when the backup has none, as it replaces raw sources.
- Not watched by STO-08's triggers: removal changes no answer or setting.

`cut_before` goes into each manifest source as `cutBefore` (absent when null).

### Core (pure)

New src/core/history.ts:

```ts
/** STO-13: what decides the cut of one file; `fixTime` from the current result's clock periods. */
export interface CutContext {
  cutMs: number;                                   // T
  fixTime(key: string): number | 'keep' | null;    // corrected time; 'keep' = period kept whole; null = unknown
}
export type CutResult = { kind: 'keep' } | { kind: 'remove' } | { kind: 'cut'; text: string; removedBytes: number };
export function cutSource(kind: SourceKind, fileId: string, text: string, ctx: CutContext): CutResult;
export function localYearStart(year: number, timeZone: string): number;   // timelineKeepFrom uses it
```

In src/core/timelineCompact.ts, next to `positionsOnlyCopy`: `cutCopy(stored, cutMs)` for a
compact copy (both versions). A full Timeline file stored before design 0028 goes through
`createTimelineCompactor(cutMs)`, which already keeps original indexes.

### Worker protocol

Two requests: `planHistory` and `removeHistory { year, confirm: string | null }`. The reply of
an unconfirmed `removeHistory` is a `HistoryCheck` (section 5.4) with a `token`.

### Working DB

No change.

## 5. Algorithm

### 5.1 Precondition

The working DB is current: pipeline version current, not stale (STO-03), no STO-11 mark. Else
the panel says "Recompute from scratch first" and offers nothing. Call its result F.

### 5.2 Plan (`planHistory`, read-only)

1. C = the window's first year (`timelineKeepFrom(now, vault zone)`).
2. Read every raw source once, one at a time (STO-11's way), decompress and parse it.
3. For each unit (segment, raw position, order row, dashcam line, message) note its time and its
   byte length. Times: as in 5.3.
4. For each Y up to C with stored data before K(Y): bytes freed, estimated as the removed
   uncompressed bytes times the row's compressed length over its `size`. Shown as "about".

Cost: one read of every file, linear, no pipeline run.

### 5.3 The cut of each kind

All kinds cut at T, keep crossing units whole (as SRC-11 does), and keep every original index, so
SRC-05 origins of kept facts do not change.

- **Timeline.** Drop segments whose `endTime` parses and is before T, and raw positions whose
  `timestamp` is before T. `segmentIndex` and `signalIndex` keep the original indexes. A full
  pre-0028 file becomes a version-2 copy. A positions-only copy (D-55) loses its old positions.
- **DoorDash.** A row read as an order (SRC-03) whose delivery is before T becomes an empty line.
  A blank line is still a record, so row numbers stay (src/core/doordash.ts:114-115). Rows the
  parser skips stay as they are.
- **Dashcam.** A file's lines are in real time order, even across a clock reset. So the cut is a
  prefix: every line before the first fix that is not known to be before T becomes an empty line.
  A blank line still counts, so line numbers stay (src/core/dashcam.ts:195-201). Times are the
  corrected times of F's clock periods, by fix key (`epoch,lat,lng`, SRC-06 f), never the camera's
  own clock, which can be years off after a reset. Not known to be before T: a fix with a corrected
  time at or after T; a fix of a period in review (its time is not known); a fix of a period with a
  clock answer that reaches T or later (the answer is keyed to the period's first fix, so that
  period stays whole, like a crossing segment); a fix found in no period. Glitch lines, `V` lines
  and bad lines never decide; they go with the prefix.
- **Texts.** A message whose `time` is before T becomes
  `{"adress": <its sender>, "body": "", "time": <its time>, "type": 2}`: still a DoorDash
  message, never read (SRC-09 ignores sent messages), so every index stays and the sender test
  does not move.

A file with no fact at or after T (no segment or position, order, fix or used text, judged on
its parse) is removed whole. Otherwise its cut copy must pass its parser; one that does not
leaves the file whole (as D-55).

### 5.4 Check, confirm, commit (`removeHistory`)

Without `confirm` (the check):

1. Precondition (5.1). T from F's work days (`workDays`, src/worker/days.ts:70).
2. Build each cut copy (5.3), parse it, pack it (STO-12) to measure; drop the packed bytes.
3. Run the pipeline on the cut files and the same answers, under STO-11's mark. Result R.
4. Compare F and R over the kept history: every item ending at or after K, every review item
   whose range ends at or after K, and the report (OUT figures, as the report screen computes
   them) of each year from Y on. Equality as `sameOutcome`, origins included this time: a kept
   fact must keep its origin.
5. Reply: the exact bytes freed; files removed and cut, by name; per kept year, the business
   miles, deduction and open review items of F and R, and how many trips differ; `token` = a hash
   of the vault's raw source record (STO-03), F's `computedAt`, Y and the reply.

The page shows (plain text):

> Remove everything before January 1, 2024 from this browser? It frees 182 MB. 3 files are
> removed and 2 are cut. Your answers and settings stay. Nothing changes in 2024 to 2026.
> This cannot be undone: download a full backup first if you may need these years.
> [Download full backup] [Remove] [Cancel]

When the kept years differ, Q1 decides what the page does.

With `confirm` (the commit): steps 1 to 4 again (the worker keeps nothing between requests),
then, only if the new token equals `confirm`:

6. Write the working DB from R (STO-03; records without removed rows, cut rows with their new
   `size`).
7. One vault transaction: delete removed rows, replace cut rows' bytes (`gzip`, STO-12) and set
   their `cut_before` = T, write `history` (`kept_from` = K's date, `removed_at` = now), and under
   Q2 (a) add the removed ids. A failed transaction changes no row; the working DB's record then
   differs from the vault, so the next start recomputes (STO-03), as for STO-09.
8. Vacuum, best effort under STO-11's mark, when the free pages are at least 32 MiB (STO-12's
   "at least half" does not apply: the user asked for the space).

A token that differs (an import or answer in between): "Your data changed since the check. Check
again." Nothing is written.

Cost: one pipeline run per request, as a recompute. A tab killed in step 3 or 6 leaves STO-11's
mark and no row changed; killed in 8 leaves the removal done and the mark.

### 5.5 Out of history

When `history` exists, with K its date in the vault zone:

- Report and IRS log: years before K's year are not listed. The report says "History before
  January 1, 2024 was removed from this browser on <date>." Part of the last removed year can
  remain (between T and K); it is context, not a reported year.
- Review queue: an item is hidden when its work day ends before K, or, with no work day, its range
  ends before K. This covers VEH-03 answers whose drives were removed (src/core/vehicles.ts:308),
  VEH-09 intervals wholly before K, and clock periods placed before K. Counts follow the list.

One filter at read time (queue and report), no pipeline input, so no `PIPELINE_VERSION` change.

### 5.6 Interactions

- **STO-09.** Unchanged and not run by the removal. A file kept only for years a newer file left
  out (D-53 (4)) loses them in the cut; at the next import STO-09 finds it covered and removes it.
  A trimmed positions-only copy is cut like any copy.
- **Re-import.** A cut file keeps its row and id, so it is "already imported" (STO-01, as D-55).
  A Timeline file imported later is cut by SRC-11 at a window that only moves forward, so its old
  years never come back. A removed DoorDash, dashcam or text file: Q2.
- **STO-11.** Check and commit run under the mark; a cut-off run is not repeated at startup.
- **STO-08.** Unchanged. The confirmation offers the backup; making one marks the vault exported.
- **Compressed storage (STO-12).** Every cut copy is packed and verified before it is written.

## 6. Edge cases

- A dash across midnight of December 31: the seam moves T to the start of that work day, so the
  whole session stays.
- A segment or order crossing T: kept whole.
- A dashcam file covering December and January: its December prefix becomes empty lines; line
  numbers of January fixes do not change.
- A camera whose clock reset to 2019 during 2026: its fixes have corrected times in 2026 and stay.
- A clock period in review before T: kept whole; its item is hidden (out of history).
- A clock period with an answer, from November to February: kept whole, answer still matches.
- A texts file with no used text after T: removed whole. One whose kept part has more unused
  DoorDash texts than used ones fails SRC-09's sender test, so it stays whole. It is small.
- An odometer interval from October to March: its measured miles lose October to December, so
  its ratio and the adjusted figure of the first kept year change. The check shows it (Q1). A
  reading on January 1 avoids it.
- Category answers in removed years: match nothing; CLS-13 raises nothing where no item overlaps
  (src/core/classify.ts:568-581). VEH-03 lost answers before K: hidden.
- Restore of a backup made before the removal: everything comes back and `history` is cleared.
- A vault JSON import afterwards: `history` stays (it belongs to the raw sources).
- A second removal a year later: choices start after the current `kept_from`; `history` moves on.
- The vault time zone changes after a removal: K keeps its date, read in the new zone.
- A full Timeline file stored before design 0028: becomes a version-2 copy; re-importing its
  original is "already imported".

## 7. Test plan

Synthetic fixtures (tests/fixtures/synthetic/, invented coordinates near `10°, 20°`):
`STO-13-timeline.json` (segments ending in December 2023, one crossing midnight, January 2024
ones, raw positions both sides), `STO-13-doordash.csv` (December and January orders, one with a
quoted line break, one picked up December 31 and delivered January 1), `STO-13-dashcam.txt` (a
December prefix with `V` lines and a glitch, January fixes), `STO-13-sms.json` (offers both
sides). Vault zone America/New_York, `now` in December 2026.

- **Core** (tests/core/history.test.ts): each kind's cut keeps the expected units; the cut copy
  parses to exactly the original's kept facts, origins included; crossing units stay; a copy with
  nothing kept gives `remove`; the dashcam prefix stops at a `keep` or unknown fix.
- **Worker main path** (tests/worker/history.test.ts): plan lists 2024 with a size; the check says
  nothing changes in kept years; commit with its token cuts the rows (same id, name, file id,
  import time, order, `cut_before` = T), the kept items equal F's with origins, `history` is set,
  `isStale` is false; re-importing a cut file is "already imported".
- **Critical failure path:** a token from before an import is refused and the vault is
  byte-identical; a throw before the vault transaction leaves every row; a kept-year difference
  (a January trip that depends on a removed December order) is reported per year.
- **Out of history:** a VEH-03 answer and a review item before K are not listed; the report has
  no 2023.
- **Backup** (tests/worker/transfer.test.ts): a backup after removal round-trips `cutBefore` and
  `history`; a DoorDash entry with a different `bytesSha256` and no `cutBefore` is refused.

Golden impact: none. Golden runs never remove. Checked by hand on Kirill's data: the check's
summary of the kept years, before any commit.

## 8. Open questions

**Q1. What happens when removing old years would change the kept years?**

Some results learn from all stored history: store places (D-51), homes from night visits and
home windows (D-38), the dashcam clock offsets (SRC-06), odometer intervals that start before
January 1 (VEH-09, OUT-09). Removing old years can move them a little, so a few trips or the
odometer-adjusted figure of the first kept year can change. The check (5.4) always finds this
before anything is removed.

- (a) Remove only when the kept years stay exactly the same; otherwise remove nothing and show
  what would change.
- (b) Show what would change in each kept year (business miles, deduction, trips that differ,
  open review items, before and after) in the confirmation, and remove only when the user
  confirms.
- (c) Remove without comparing; the kept years are recomputed afterwards.

Recommendation: (b). The tax log never changes without the user (D-47 (1)), yet the removal is
still possible. Under (a), an odometer interval crossing January 1 alone would block it.

Built now, correct under every option: the check and its summary. Until answered, a check that
finds a difference shows it and removes nothing (no Remove button). Only the no-difference case
completes.

**Q2. What happens when a removed file is imported again?**

The file id is the SHA-256 of the original file. A cut file keeps its row, so it is "already
imported". A file removed whole has no row left. Timeline is safe either way: SRC-11 cuts it at
the window. This is about DoorDash, dashcam and text files.

- (a) Removed stays removed: the vault remembers the ids of removed files, and importing one
  again stores nothing, with "This file was removed with the history before January 1, 2024." A
  file never imported before is stored as usual; its old part stays hidden (out of history) and
  the panel offers to remove it again.
- (b) Nothing special: a removed file imports like a new one. Its old years are stored again
  (hidden in the report and queue), and they feed store places and the clock again, so kept
  years can change a little.

Recommendation: (a). Picking a folder of old exports by accident should not undo the removal or
shift the kept years.

Built now, correct under both: everything except the `removed_source` table and the import
outcome. Until answered, a removed file imports as today.

# 0041 — Remove old history, and a history cutoff

Issue #178 (feature). Follow-up to design 0028, Q1. Kirill answered in two rounds (2026-12-12 and
2026-12-13; section 1). Decisions read: D-12, D-29, D-38, D-45, D-47, D-49, D-51, D-53, D-55,
D-56, D-58. Rules: STO-13 (new, proposed); SRC-06 (c), SRC-03, SRC-09, SRC-11, STO-01, STO-03,
STO-05 to STO-10, VEN-01, LOC-01, VEH-07, VEH-09, REV-05, OUT-08 (changed when built). Vault schema
3 to 4. `PIPELINE_VERSION` goes up by one (section 5.6). No new dependency, no new host. One open
Open questions: none (Q1 answered, section 8).

## 1. Context

Stored raw sources only grow. SRC-11 cuts a new Timeline file at its window, but stored data is
never cut again (D-53 (4)), apart from STO-09's positions-only copy (D-55). DoorDash, dashcam and
text files have no cutoff at all.

Kirill's answers (issue #178; the second round in comment 7672013368):

1. A storage panel option, started by the user, removes raw sources of all kinds by whole tax
   years, only years before the SRC-11 window ("today" in the vault time zone).
2. It shows the size each choice frees and asks for confirmation.
3. A file that spans the cutoff is cut to the kept years.
4. Answers in the vault stay. Odometer readings stay.
5. A full backup (STO-07) is offered first; removal cannot be undone.
6. Choices are cumulative; the cut is at the start of the work day that contains January 1;
   removed years are not shown in the report or IRS log, which say when they were removed;
   review items in removed years are hidden.
7. No before/after comparison for the user. Instead the small, valuable learned data is
   extracted first and kept, so the removal cannot change the kept years.
8. A history cutoff setting, none by default. A removal sets it. From then on no import of any
   kind stores data before it. The user can reset it in the settings and load old data again.
   Re-importing files is not restricted otherwise.
9. Any imported data may be removed, but finer cleanup belongs in an advanced menu deeper in the
   settings. That menu is a follow-up (section 9).

Precedent: STO-09 removes and trims files after a proof run (src/worker/recompute.ts:104-162),
writes the working DB first, then one vault transaction (`supersedeRawSources`,
src/storage/vault.ts:113-118). A trimmed row keeps its id, name, file id, import time and order.

v1 kept no raw files and re-imported incrementally into one server database (LEGACY_MAP.md T1.1,
T1.1b; design 0022, section 1). Nothing comparable. The v1 repository was not reachable in this
session. No LEGACY_MAP row changes.

## 2. Goal and non-goals

Goal: the user removes everything before January 1 of a chosen year from storage and from later
backups, and every result of the kept years stays exactly as it was. Later imports respect the
cutoff until the user resets it.

Non-goals: automatic removal; removing a year in the middle; removing answers, settings,
vehicles or readings; the advanced cleanup menu (section 9); running STO-09 as part of the
removal.

## 3. Rules

**STO-13 (new, proposed).** Exact text in docs/spec/RULES.md. In short: choices, the seam, the
cut of each kind, the preserved facts, the safety check, the cutoff setting at import and its
reset, and "out of history". Q1 answered: option (b).

**SRC-06 (c) (changed, edited with the code).** "Every 20th moving fix" becomes "a moving fix whose `epoch` is a
multiple of 20 s". Why: section 5.6.

**Changed when built** (not edited now, so the rules stay true of the code):

- SRC-03, SRC-09, SRC-11: the import cut at the cutoff (5.8); for Timeline, from the later of the
  window and the cutoff.
- VEN-01, LOC-01, VEH-07, VEH-09, OUT-09: they also read the preserved facts (5.5).
- STO-01: rows may be cut or removed by STO-13; a row gains `cut_before`; the refill (5.8).
- STO-03: the commit writes the working DB as STO-09's run does.
- STO-05, STO-06: the `historyCutoff` setting and the `history_fact` table are exported and
  checked.
- STO-07: `cutBefore` per manifest source; a cut DoorDash or dashcam entry is proven against
  `bytesSha256`.
- STO-09: after an import, new dashcam files are cut at the cutoff before its candidates (5.8).
- STO-10: the outcomes "older than the history cutoff" and "refilled".
- REV-05, OUT-08: the out-of-history filter.

DECISIONS.md: D-64.

## 4. Data

### Vault (migration 4; schema 3 to 4)

```sql
ALTER TABLE raw_source ADD COLUMN cut_before INTEGER;  -- STO-13: T in epoch ms; null when never cut
CREATE TABLE history_fact (
  seq  INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'pickup', 'visit', 'clock', 'trip')),
  json TEXT NOT NULL
) STRICT;
-- plus its three STO-08 change triggers
```

New setting `historyCutoff`: `{"date": "2024-01-01", "at": <T, epoch ms>, "removedAt": <epoch ms>}`;
absent means no cutoff.

The setting and the facts go together. They are vault data: the raw data they stand for is gone,
so they cannot be recomputed (D-12). So:

- Both are in the vault export (STO-05) and replaced together by a vault import (STO-06) and by a
  restore (STO-07). Moving to another device with the vault file keeps the cutoff and the facts.
- Both are watched by STO-08's triggers, so a removal makes the export reminder due.
- STO-06 checks each fact's shape by kind, and the setting's shape (`date` a January 1, `at` an
  integer not after that date's midnight). The 16 MB file limit holds: a year of pickups is about
  1 MB.

`cut_before` goes into each manifest source as `cutBefore` (absent when null).

### Core (pure)

```ts
/** STO-13: what stands for the removed data, all before `at` (T). */
export interface PreservedFacts {
  at: number;
  files: { fileId: string; kind: SourceKind; fileName: string }[];  // for evidence and origins
  pickups: PickupObservation[];   // VEN-01 to VEN-04 inputs, stop start before T
  visits: Visit[];                // HOME visits and visits starting at night (LOC-01), start before T
  clocks: PreservedClock[];       // SRC-06, the clock period crossing T
  trips: PreservedTrip[];         // VEH-07, VEH-09, OUT-09
}
export interface PreservedClock { key: FixKey; winningBinMs: number; anchors: DayOffset[] }
export interface PreservedTrip { vehicle: string; start: number; miles: number; dashcam: boolean; business: boolean }
```

- `PipelineInput.given.preserved: PreservedFacts | null`; `ReportInput.preserved` likewise.
- `Registry` gains `observations` (today local to src/core/segment.ts:1006-1013), so extraction
  reads them from the full run.
- New src/core/history.ts: `cutSource(kind, fileId, text, ctx)` (5.3), `extractFacts(full, T,
  readings, previous)` (5.4), `localYearStart(year, zone)` (`timelineKeepFrom` uses it).
- src/core/timelineCompact.ts: `cutCopy(stored, cutMs)`, next to `positionsOnlyCopy`.

### Worker protocol

`planHistory`, `removeHistory { year }`, `resetHistoryCutoff`. Import results gain the outcomes
of 5.8.

## 5. Algorithm

### 5.1 Plan (`planHistory`, read-only)

Needs a current working DB (STO-03, no STO-11 mark); otherwise "Recompute from scratch first".

Choices: each year Y up to C (the window's first year, `timelineKeepFrom(now, zone)`) while stored
data lies before K(Y), local midnight of January 1 of Y. Each choice shows the space it frees,
"about": per file, the bytes of the units before T (5.2) times the row's compressed length over
its `size`. Times come from one read of every file; dashcam times from the working DB's clock
periods. No pipeline run.

The confirmation (plain text):

> Remove everything before January 1, 2024 from this browser? It frees about 180 MB. Results for
> 2024 to 2026 stay the same: store locations, homes and odometer figures learned from the
> removed years are kept. Answers, settings and odometer readings stay. Imports will not store
> data before January 1, 2024 until you reset that in the settings. This cannot be undone:
> download a full backup first if you may need these years.
> [Download full backup] [Remove] [Cancel]

### 5.2 The seam T

T is the start of the work day (D-29, `workDays`, src/worker/days.ts:70) that contains K, or K
when none does. A work day starts where a home stop of 4 h or more begins, so after T the car
stands at home for 4 h or more. Every window under 4 h (sessions, commute chains, offer pairing)
cannot reach across T.

### 5.3 The cut of each kind

Every kind keeps its original indexes, so SRC-05 origins of kept facts do not change. A unit that
crosses the cut instant is kept whole.

- **Timeline.** Cut at T minus 12 h, SRC-06 (c)'s vote window, so every clock vote of a fix after
  T keeps its points. Segments ending before it and raw positions before it are left out (SRC-11's
  rule with that cutoff). A full file stored before design 0028 becomes a version-2 copy.
- **DoorDash.** A row read as an order delivered before T becomes an empty line. A blank line is
  still a record, so row numbers stay (src/core/doordash.ts:114-115).
- **Dashcam.** A file's lines are in real time order, even across a clock reset, so the cut is a
  prefix: those lines become empty lines, so line numbers stay (src/core/dashcam.ts:195-201).
  Times are the corrected times of the full run's clock periods, never the camera's clock, which
  can be years off after a reset. The prefix ends at least 1 770 valid fixes before the first fix
  at or after T, on a multiple of 60 valid fixes, and leaves at least 3 600: then SRC-06 (b)'s
  glitch blocks and windows for every fix after T are the same as before
  (src/core/dashcam.ts:164-182). A file that cannot meet this stays whole. A period in review
  (time unknown) and a period with a clock answer that reaches T are never cut (the answer is
  keyed to the period's first fix).
- **Texts.** A message before T becomes
  `{"adress": <its sender>, "body": "", "time": <its time>, "type": 2}`, a sent message, which
  SRC-09 never reads, so indexes and the sender test stay.

A file with no fact left after the cut is removed whole. A cut copy its parser rejects leaves the
file whole (as D-55).

### 5.4 The preserved facts

From the full run F, everything the pipeline learns from all of history, taken before T:

| Fact | Learned by | What is kept |
| --- | --- | --- |
| `pickups` | Store places and sites (VEN-01 to VEN-04, D-51): means over all pickups | Every pickup observation whose stop starts before T, as computed |
| `visits` | Homes (LOC-01, D-38): Google HOME groups, their first and last visit, night clusters | Every visit that is HOME or starts at night, starting before T |
| `clocks` | Dashcam offsets (SRC-06 d) of each period crossing T that is not in review | Its key, last fix key, winning bin, the day anchors of days that vote before T and the last such day |
| `trips` | VEH-07 year-start and year-end odometer estimates, VEH-09 intervals, OUT-09 factors | Per vehicle, every counted drive trip (OUT-01) before T: start, miles, dashcam or not, business or not (a few numbers each), so readings added or removed later stay exact |
| `files` | Evidence | The id, kind and name of each file cut or removed |

Nothing else learns from history before T. Checked in src/core/pipeline.ts:74-127: sessions,
Flex blocks, classification and offer pairing work inside windows under 4 h; stations are learned
from vault answers (src/core/places.ts:211); LOC-02 regular places are not used by the pipeline.
The safety check (5.7) covers anything missed.

A second removal adds to the facts: the old ones stay, facts from [old T, new T) are added, and
`clocks` and `trips` are taken again for the new T.

### 5.5 How the pipeline reads them

The rule is one partition: before T from the preserved facts, from T on from the run.

- VEN-01: the registry learns from `pickups` plus the run's observations whose stop starts at or
  after T. Evidence: "12 pickups, 5 of them from history removed on 2026-12-13 (STO-13)".
- LOC-01: `findHome` reads `visits` plus the run's visits starting at or after T. Evidence names
  the visit "kept from removed history (STO-13)".
- SRC-06: a `clocks` entry applies to the period that contains its key or its last fix key (the first fix is blanked by the cut, and a longer copy of the growing file has later fixes), as a clock answer does,
  unless a clock answer applies. That period uses the kept winning bin; its anchors are the kept
  ones, then the computed ones of days whose first vote is at or after T, the chain starting from
  the last kept anchor. Evidence: "offsets before <T> kept from removed history (STO-13)".
- VEH-07, VEH-09, OUT-09: the report counts `trips` with the run's counted trips. Each figure's
  trace (OUT-06) shows them as one line: "N trips, X mi before <date>, from removed history
  (STO-13)".

The run's items before T (the margin of 5.3) are context only: they are never learned from twice.

### 5.6 Can cutting dashcam data shift the kept clock corrections?

Yes, without this design. Three concrete ways, from src/core/dashcam.ts:

1. **The vote sample.** A moving fix votes when a counter of moving fixes over the whole
   recording stream reaches a multiple of 20 (`++moving % VOTE_EVERY`, line 340). Removing any
   earlier moving fix changes which later fixes vote, in every later clock period, even those
   wholly after T. The day anchors are medians of those votes (lines 462-482), so every corrected
   time moves by a few seconds. Fix at the root: a moving fix votes when its `epoch` is a multiple
   of 20 s. The same thing happens today when an older dashcam file is imported.
2. **The period that crosses T.** Its votes before T come from Timeline points, which the
   removal cuts. Without them it loses its anchors before T. A fix after T but before the first
   anchor after T was interpolated between anchors; it would get the first anchor's offset
   instead (SRC-06 d), and the chain of `ref` and the 100-vote winning test change too. Keeping
   the period's fixes whole does not prevent this. Fix: `clocks` (5.4).
3. **The glitch filter.** Its blocks of 60 and its window of 3 600 fixes count lines from the
   start of the file (lines 164-182). A prefix cut of the wrong length shifts every block. Fix:
   the aligned margin of 5.3.

With these, the votes, periods and offsets of every fix after T are computed from the same inputs
as before. One remaining case, a camera reset within a few hours of T, can still move a period
boundary; the safety check catches it.

`PIPELINE_VERSION` goes up for (1). Golden impact: dashcam offsets move by seconds.

### 5.7 Remove (`removeHistory`), after confirmation

1. Full run F, as recompute does, under STO-11's mark. T from F's work days.
2. Cut copies (5.3), each parsed; preserved facts (5.4).
3. Run R on the cut files with the preserved facts and the same answers.
4. Safety check: R equals F, origins included, over items starting at or after T, review items
   ending at or after T, homes, the store registry, and the report of each year from Y on. R must
   be computed anyway to rewrite the working DB, so the check costs almost nothing. If R differs,
   it is a bug: nothing is removed, and the panel says "Removing this history would change results
   in the years you keep, so nothing was removed. Please report this."
5. Write the working DB from R (STO-03, as STO-09: records without removed rows, cut rows with
   their new `size`).
6. One vault transaction: delete removed rows; replace cut rows' bytes (packed, STO-12) and set
   `cut_before` = T; write the `historyCutoff` setting and the `history_fact` rows. A failed
   transaction changes nothing in the vault; the next start recomputes (STO-03).
7. Vacuum, best effort under STO-11's mark, when at least 32 MiB of pages are free.
8. Report: the space freed, files removed and cut, by name.

Cost: two pipeline runs, like STO-09's import run. A tab killed before step 6 leaves STO-11's mark
and every row as it was.

### 5.8 The cutoff at import

With the setting present, K = its date in the vault zone.

- Timeline: SRC-11's copy keeps from the later of its window and K.
- DoorDash, texts: cut at K at import, as in 5.3.
- Dashcam: stored whole, since its corrected time is known only after a run. In STO-09's run after
  the import, a newly added dashcam file with fixes known to be before K is cut (5.3, with K for
  T), the file is rewritten, and the run repeats once before STO-09 picks its candidates.
- A file with nothing at or after K is not stored: "Every part of this file is older than your
  history cutoff, January 1, 2024. Nothing was stored."
- Re-import of a stored file with the same id: "already imported", as today, unless its row is
  cut (`cut_before` set) and the current cutoff now allows earlier data (no cutoff, or K before
  the row's cut). Then the row is refilled in place from the new read, cut at today's cutoff and
  window, keeping its id, name, import time and order (as SRC-11's version-1 upgrade); the
  outcome says "refilled". For Timeline, SRC-11's window still applies, so years before the window
  never come back from Timeline (D-53).

### 5.9 Reset

The settings screen shows "History cutoff: January 1, 2024 (set when you removed older history on
<date>)" with "Reset". Reset deletes the setting in one vault transaction, then recomputes. Old
files can then be imported again. Q1, option (b): the preserved facts stay, with their seam T (stored
with the facts, not only in the setting), and keep standing in for the data before T, even after old
files are imported again; old-year days and reports then show the re-imported data. The reset
confirmation says so. The facts are removed only on the user's explicit request, in the advanced
cleanup menu (section 9).

### 5.10 Out of history

While the setting is present:

- The report and IRS log list no year before K's year. The report says "History before
  January 1, 2024 was removed from this browser on <date>." The margin left between T and K is
  context, not a reported year.
- The day and week lists hide a work day that ends before K, and a week with no day left
  (Kirill, issue #178).
- The review queue hides an item whose work day ends before K (with no work day: whose range ends
  before K), and says nothing about hidden items (Kirill, issue #178). This covers VEH-03 answers whose drives were removed (src/core/vehicles.ts:308),
  VEH-09 intervals wholly before K and clock periods placed before K. Counts follow the list.

A filter at read time (day and week lists, queue, report, log), not in the pipeline.

### 5.11 Interactions

- **STO-09.** Not run by the removal. A file kept only for years a newer file left out (D-53 (4))
  loses them; the next import's STO-09 removes it when covered. A positions-only copy is cut like
  any copy.
- **STO-11.** Both runs of the removal are under its mark; a cut-off run is not repeated.
- **STO-06.** A vault JSON import cannot bring back raw sources, so it is refused, with a fixed
  text, when a local raw row is cut and the file's facts do not cover the local ones (no facts, or a
  seam before the local one): "This vault file was made before you removed history older than
  <date>. Importing it would lose what was kept from that history. Restore a full backup made after
  the removal, or the one offered before it." Otherwise its confirmation names the kept history
  facts and the cutoff it replaces, and a vault holding only facts asks too. The file's facts are
  checked against each other: seams in 1900 to 2100 and not decreasing, every fact starting before
  the seam, a bounded clock count and finite, non-negative miles per trip, and a cutoff that is not in the future, not
  before the seam and has file facts.
- **STO-07.** A manifest `cutBefore` is believed only when the backup's own vault holds the facts
  of a removal and the time is not after the backup was made.
- **STO-08.** The confirmation offers a full backup (which marks the vault exported once the user says it was saved, D-120); the removal
  then writes allowlisted rows, so the reminder asks for a vault export of the new facts.
- **STO-12.** Every cut copy is packed and verified before it is written.

## 6. Edge cases

- A dash across midnight of December 31: T moves to the start of that work day; the session stays.
- A segment or order crossing the cut: kept whole.
- A dashcam file from December to February: its December prefix, minus the aligned margin, becomes
  empty lines; January's line numbers do not change.
- A camera clock reset to 2019 during 2026: corrected times are in 2026, so those fixes stay.
- A clock period in review before T: kept whole; its item is hidden (out of history).
- A camera reset within a few hours of T: the safety check may fail; nothing is removed.
- An odometer interval from October to March: `trips` carries October to December, so its ratio,
  factor and the year-start estimate (VEH-07) stay the same.
- A reading added later before T: its interval wholly before K is hidden; one crossing T still
  sums `trips` from its start.
- A store whose old pickups were all removed: its places and sites still come from `pickups`.
- A Google home whose first HOME visit was removed: its window still starts from the kept visit.
- A texts file whose kept part fails SRC-09's sender test: stays whole. It is small.
- Category answers in removed years match nothing; CLS-13 raises nothing where no item overlaps
  (src/core/classify.ts:568-581).
- Restore of a backup made before the removal: raw sources, setting and facts all come back as
  they were.
- A vault import from another device holding a cutoff: the cutoff and facts apply here; stored
  data before K stays until the user removes it, and is hidden meanwhile.
- A fresh Timeline export holding every year: SRC-11 keeps from the later of window and cutoff.
- The vault time zone changes after a removal: K keeps its date, read in the new zone; T is an
  instant and does not move.

## 7. Test plan

Synthetic fixtures (tests/fixtures/synthetic/, invented coordinates near `10°, 20°`):
`STO-13-timeline.json` (December 2023 and January 2024 segments, one crossing, HOME visits both
sides, raw positions), `STO-13-doordash.csv` (orders both sides, one with a quoted line break,
one delivered after midnight), `STO-13-dashcam.txt` (one clock period from December into January,
over 3 600 fixes, `V` lines and a glitch), `STO-13-sms.json`. A store with pickups both sides; an
odometer reading in October 2023 and in March 2024. Zone America/New_York, `now` in December 2026.

- **Core** (tests/core/history.test.ts): each kind's cut keeps the expected units and parses to
  the original's kept facts, origins included; the dashcam margin is aligned; `extractFacts`
  keeps the listed facts and nothing after T.
- **Core, SRC-06** (tests/core/dashcam.test.ts): removing the first 37 moving fixes of a stream
  leaves the votes and offsets of every later fix unchanged (fails with today's counter).
- **Worker main path** (tests/worker/history.test.ts): plan lists 2024 with a size; remove cuts the
  rows (same id, name, file id, import time, order; `cut_before` = T), writes the setting and the
  facts, and every kept item, the registry, the homes and the 2024 report equal those before,
  origins included; the 2024 interval and VEH-07 estimate are unchanged.
- **Critical failure path:** a forced difference in R (a test hook) removes nothing, vault
  byte-identical; a throw before the vault transaction leaves every row.
- **Cutoff at import:** a DoorDash file of 2023 is refused with the cutoff text; a mixed file is
  cut; a Timeline export keeps from the later date; a dashcam file with 2023 fixes is cut after
  the run; after reset, re-importing a cut file refills it.
- **Out of history:** a VEH-03 answer and a review item before K are not listed; no 2023 in the
  report.
- **Storage:** vault export and import round-trip the setting and the facts; STO-06 refuses a bad
  fact; a backup round-trips `cutBefore`; a DoorDash entry with a different `bytesSha256` and no
  `cutBefore` is refused.

Golden impact: the SRC-06 (c) change moves dashcam offsets by seconds; record the counts and
miles in the PR. Removal is never run on golden sets.

## 8. Answered questions

**Q1. What does resetting the history cutoff do to the facts kept from removed history?**

While the cutoff holds, the kept facts stand in for the removed data (store locations, homes, the
crossing clock period, odometer trips before T). After a reset the user may import the old files
again, and then the same data would exist twice: once as kept facts, once as rebuilt trips and
stops.

- (a) Reset deletes the kept facts. Until the old files are imported again, results of the years
  kept can change a little (store locations, homes, odometer estimates learned from less data).
  The reset confirmation says so; restoring a backup made before the removal brings everything
  back exactly.
- (b) Reset keeps them, and they keep standing in for everything before T. Old files imported
  again are shown (days, old-year reports), but store locations, homes and the odometer of the
  kept years still come from the kept facts. Old-year reports then mix two sources.
- (c) No reset in the settings; a restore of a backup made before the removal is the only way back.

Recommendation: (a). It is the one clear meaning ("the history is back to what is stored"), the
user is warned, and a backup restore remains exact. (b) needs two sources for the same years.

**Answer (Kirill, 2026-12-13): (b).** The preserved facts stay after a reset until the user removes
them by hand; that action belongs to the advanced cleanup menu (section 9).

## 9. Follow-up: advanced cleanup menu (separate issue)

Kirill (2026-12-13): any imported data may be removed; finer choices go in an advanced menu deeper
in the settings. Proposed issue, not designed here:

- Remove a chosen stored file, or a date range, of one kind or all kinds.
- Remove odometer readings, only on explicit request.
- Remove the facts preserved by a removal (5.4), which a cutoff reset keeps (Q1, option b).
- Each action states what it removes, frees and changes, offers a backup first, and keeps the
  kept results stable where it can by the same preserved facts (5.4); where it cannot (a range in
  the middle, a reading), it says what will change.
- Open points for that issue: whether a range in the middle sets the history cutoff; how a removed
  reading affects answers keyed to it (VEH-09, D-63).

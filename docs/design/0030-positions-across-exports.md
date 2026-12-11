# 0030 — Raw positions across monthly exports

Issue #183 (P0 bug). Decision D-55 (issue #183, option b), which amends D-49 and D-53. Decisions
read: D-12, D-25, D-49, D-53, D-54. Rules changed: SRC-07, SRC-11, DIST-11, STO-01, STO-03,
STO-09, STO-10. `PIPELINE_VERSION` goes up by one. No new dependency, no new host.

## 1. Context

Kirill imports one Timeline export per month. Each export holds segments for years, but raw
positions (D-54) only for about the last 30 days.

- June export: positions May–June.
- July export: segments for years (May–June included), positions June–July.

Today SRC-07 gives a position to the file that owns its time by segments
(`ownerOfPosition`, src/core/timeline.ts:593), and only then to path-point or position owners.
The July file owns May–June by its segments, so the June file's May positions are dropped from
`facts.positions` (timeline.ts:599-603).

Then STO-09 finds no origin in the June file (src/core/supersede.ts:24-38), the proof run is the
same, and `recomputeAfterImport` deletes the June file (src/worker/recompute.ts:103-126). Its May
positions are lost for good: no later export has them.

v1 never read `rawSignals` and kept whole files (LEGACY_MAP T1.1; design 0029 section 1), so no v1
code or test covers this. LEGACY_MAP.md does not change.

## 2. Goal and non-goals

**Goal.**

1. Every raw position of every stored file is used where no newer file has positions for that
   minute.
2. An older export whose only contribution is its positions is kept, but shrunk to its positions
   (Kirill, option b), so storage does not grow with years of repeated segments.

**Non-goals.** No change to how segments or path points are owned (SRC-07 folds, seams, stretches).
Positions still never build (Conventions). No time cutting of positions. Full Timeline files stored
before design 0028 and version-1 copies are never trimmed.

## 3. Rules

**SRC-07 (changed).** The sentence on points and positions becomes:

> Path points come from the owner of their time (dropped DIST-10 points follow the same owner;
> outside every owner's range, from the latest file with a point in that minute), so files never
> interleave there. Raw positions are measurements, not segments, and are not compared (issue
> #183; design 0030): the raw positions of a minute, kept and dropped by DIST-10, all come from
> the latest file holding a raw position in that minute, whichever file owns the minute's
> segments and points. So positions never change which segments or points survive.

The last sentence becomes: "An older file that adds nothing to the result is removed from storage
after an import, and one that adds only raw positions is cut to them (STO-09; D-49, D-55)."

**DIST-11 (changed).** "SRC-01's raw positions after DIST-10 and SRC-07" gains "(each minute from
the latest file with positions in it)".

**STO-09 (changed).** Adds the trim:

> Timeline trim (D-55): a Timeline file other than the newest, not removed, that no pending
> stretch names and that has no visit, activity, path point or dropped path point origin, but
> has a raw position or dropped raw position origin, and whose stored bytes are a version-2
> SRC-11 copy with at least one segment, is a trim candidate. Its positions-only copy is the
> stored copy with `segmentIndex` and `semanticSegments` empty and `signalIndex` and
> `rawSignals` unchanged. One proof run covers both kinds: the pipeline runs without the removal
> candidates and with each trim candidate replaced by the parse of its positions-only copy. Same
> outcome: the working DB is written, then one vault transaction deletes the removed files and
> replaces the trimmed files' bytes (each row keeps its id, file name, file id, import time and
> order). A positions-only copy that does not parse leaves its file whole. A proof that differs
> or a run that fails keeps every file and writes the full result. A failed transaction keeps
> every file; the next start recomputes (STO-03).

**SRC-11 (changed).** "A stored copy is never cut again" gains: "apart from STO-09's
positions-only copy (D-55)". Add: "A positions-only copy parses with SRC-01's no-visits warning,
which no screen shows: recompute does not list parser warnings and the copy is never imported.
Re-importing the original of a trimmed file is 'already imported' (the stored copy is version 2)."

**STO-01 (changed).** "never edited or cut again, apart from that addition" becomes "apart from
that addition and STO-09's positions-only copy (D-55)".

**STO-03 (changed).** "for STO-09's run, without the removed files" becomes "for STO-09's run,
without the removed files and with the trimmed files' new byte lengths".

**STO-10 (changed).** The summary lists the files STO-09 trimmed, as one line:
`Raw positions kept, the rest replaced by newer files: june.json (Timeline)`.

## 4. Data

- Core, `supersededCandidates` (src/core/supersede.ts) returns `{ remove: Set<string>; trim:
  Set<string> }` instead of one set. `trim` holds Timeline file ids only.
- Core, src/core/timelineCompact.ts: `positionsOnlyCopy(stored: string): string | null`. It
  returns `null` unless the text is a version-2 copy with a non-empty `segmentIndex`. Otherwise it
  returns `{"format":"tripsheet-timeline","version":2,"segmentIndex":[],"semanticSegments":[],
  "signalIndex":[...],"rawSignals":[...]}` written with the module's `stringify` (keeps `-0`), as
  `upgradeCopy` does.
- No marker field. The empty `segmentIndex` already says "positions only", and SRC-01 accepts it
  (an empty list is increasing and matches zero segments).
- Vault (src/storage/vault.ts): `deleteRawSources` becomes `supersedeRawSources(db, removed:
  string[], trimmed: { sha256: string; bytes: Uint8Array }[])`, one transaction. No schema change.
- Worker: `recomputeAfterImport` returns `{ status, replaced, trimmed }`; `ImportSummary` gains
  `trimmed: ReplacedSource[]` (src/worker/protocol.ts). Same type, no new type.
- STO-07: backups hash the stored bytes when made (src/storage/backup.ts:29), so `bytesSha256`
  follows the trimmed bytes with no change. A backup made before the trim still counts as
  complete for that file (files are compared by `sha256`).

## 5. Algorithm

**Merge (SRC-07), src/core/timeline.ts step 10.**

1. Build `positionsLatest`: for each file in import order, for each kept and each dropped position,
   set map[minute] = file id. The last write wins, so it holds the latest file per minute.
2. A position (kept or dropped) of file F is taken when `positionsLatest[minute] === F`.
3. `ownerOfPoint` is unchanged; positions no longer read `owners` or `pointsLatest`.

O(positions); one map entry per minute.

**STO-09, src/worker/recompute.ts `recomputeAfterImport`.**

1. Full run, as today.
2. `supersededCandidates` gives `remove` and `trim`.
3. For each trim id: decode its stored bytes, call `positionsOnlyCopy`, parse the result with
   `parseTimeline`. A `null` copy or a failed parse drops the id from `trim` (the file stays
   whole).
4. If `remove` and `trim` are both empty: write the full result, done.
5. Proof run: Timeline files in import order, removed ones left out, trimmed ones replaced in
   place by their positions-only parse; other kinds without their removed files.
   `sameOutcome(full, proof)` or keep everything and write the full result.
6. Write the working DB from the proof result; its source record leaves out the removed files and
   uses the trimmed files' new byte length.
7. One vault transaction: delete removed rows, update trimmed rows' bytes. If it throws, report
   nothing replaced or trimmed. The working DB's source record then differs from the vault, so the
   next start recomputes (STO-03), as today for a failed delete.

Why the proof is trustworthy: the positions-only parse yields the same positions and dropped
positions as before (same `signalIndex`, `rawSignals`, and DIST-10 runs per file on positions
alone). What disappears is segments and path points, which by step 2 owned nothing. Anything else
that read them (SRC-06 c clock votes read every file's points) is caught by `sameOutcome`.

## 6. Edge cases

- **June then July (the bug).** June's May positions are used; June is trimmed, not deleted.
- **Trimmed file later fully covered.** When newer files hold positions in every minute it has,
  it has no origin left and is removed as today (no special case).
- **Trimmed file used again by segments.** Cannot happen: it has none. Its import order stays,
  so the per-minute "latest file" for positions is unchanged by the trim.
- **Positions-only copy in the fold.** It has no coverage, so it owns no time and starts no
  stretch. Already allowed today (a file with no segments is stored with SRC-01's warning).
- **File in a pending stretch, or a stretch winner.** It owns segments or is named, so it is
  never a trim candidate.
- **Full file stored before design 0028, or a version-1 copy.** Never trimmed (`null` copy). A
  version-1 copy has no positions anyway.
- **Already trimmed copy.** `segmentIndex` is empty, `positionsOnlyCopy` returns `null`, nothing
  is written again.
- **Re-import of a trimmed file's original.** `addRawSource` finds the id; the stored copy is not
  version 1, so it is "already imported" (src/worker/import.ts:151-171). Segments stay with the
  newer export.
- **Restore.** STO-09 never runs on a restore. A backup made before the trim brings the full copy
  back; the next import trims it again.
- **Proof differs** (for example a clock vote from an old path point). Nothing is removed or
  trimmed; the next import tries again.
- **Two phones recording the same minutes** (residual risk of the new SRC-07 rule). The latest
  file wins each minute it has positions in; the other phone's positions fill only minutes the
  latest file lacks. Not seen in real data; positions measure only inside trips (DIST-11). To
  watch on golden data.

## 7. Test plan

Synthetic fixtures (tests/fixtures/synthetic/):

- `SRC-07-positions-older.json`: visits and an activity on day 1 and day 2, positions on day 1
  and day 2 (a drive on day 1 with at least 3 positions).
- `SRC-07-positions-newer.json`: the same segments and path points for days 1 to 3, positions on
  day 2 and day 3 only.

Tests:

1. **Main path (core, tests/core/timeline.test.ts).** Merge older then newer: day-1 positions come
   from the older file, day-2 and day-3 from the newer; the day-1 drive is DIST-11 covered.
   `supersededCandidates` puts the older file in `trim`, not in `remove`.
2. **Trim (worker, tests/worker/recompute.test.ts).** Import both as copies; after
   `recomputeAfterImport` the older row has the same id, file name, `sha256`, import time and
   order; its bytes parse to zero segments and the same positions; the stored items equal a plain
   `recompute` before the trim; `trimmed` names it; `isStale` is false.
3. **Remove a positions-only file.** A stored positions-only copy whose position minutes all have
   positions in a newer file is removed and listed in `replaced`.
4. **Critical failure.** Make the proof differ (an older path point the newer file lacks that
   changes a clock vote or a trip): both files stay byte-for-byte; the full result is written.
5. **Re-import.** Re-importing the original of a trimmed file is "already imported" and the bytes
   do not change.
6. `positionsOnlyCopy`: `null` for a version-1 copy, a full file and an already trimmed copy;
   `-0` kept.

Existing tests to update, not skip: "SRC-07: positions follow the owner of their time…" and
"SRC-07: positions never take a minute from path points…" (tests/core/timeline.test.ts:278, 285)
become "positions come from the latest file with positions in the minute" and "positions never
change which path points survive"; supersede tests read `.remove`.

**Golden impact.** No change for a set with one Timeline file. With several monthly exports,
older months gain positions, so more drives become DIST-11 covered and their miles change
(expected closer to the dashcam, D-54). Record the counts in the PR.

## 8. Open questions

None. Kirill chose option b on #183 (recorded as D-55).

# 0022 — Superseded raw sources

Issue #156. Roadmap phase 3, with the import screen (#146). Decisions read: D-12, D-25, D-48,
D-49 (new, Kirill's answer of 2026-12-10). Rules: STO-09 (new); STO-01, STO-03, STO-07,
SRC-06 (c), SRC-07 changed. `PIPELINE_VERSION` goes up by one, to 3 after #160 took 2 (section 5, step 0). No open question.

## 1. Context

STO-01 stores every file whose bytes differ. A user who imports a fresh Timeline export every
week, each holding the whole history, ends up with ten raw sources after ten weeks. SRC-07
does not double-count them, but storage, the full backup (STO-07) and every recompute carry
all ten. Kirill wants the backup to hold only the current file when exports fully overlap, and
several files when they cover different periods.

He answered the issue's question with (a) (D-49): an older file is kept while any stretch of
the result still comes from it, and removed once newer files win everywhere. The cleanup must
never change a mile, stop, trip, classification, review item or total.

What v1 did (v1 could not be read in this session; references from docs/spec/LEGACY_MAP.md
and V1_TRACE.md). v1 re-imported incrementally into one server database and kept the older
import at a boundary (T1.1, T1.1b; classifier/engine.py:104-178 `_resolve_import_boundary`;
`test_incremental_import::test_reimport_superset_csv_adds_only_new_rows`,
`::test_reimport_same_file_is_noop`). It never stored raw files, so it had nothing to prune.
Its superset test is the DoorDash case here: a newer export that holds every older row.

Today: no import UI exists yet. Raw sources are added only by `addRawSource`
(src/storage/vault.ts:66) and by restore (src/storage/backup.ts:78). Recompute is
src/worker/recompute.ts:24; the pipeline src/core/pipeline.ts:49.

## 2. Goal and non-goals

Goal: after an import, remove every older raw source that provably adds nothing to the result,
and tell the import summary which files were replaced.

Non-goals: the import screen and its summary text (#146; this note gives it one function);
pruning at startup, on "Recompute from scratch", on vault import or on restore; deleting
answers that name a removed file (STO-02: answers are never dropped); cutting a file into the
part still used and the part not used.

## 3. Rules

Exact text in docs/spec/RULES.md. In short:

- **STO-09 (new)**: superseded raw sources. Candidate test per kind, then a proof run without
  the candidates; removal only when the result is the same. Runs only after an import.
- **STO-01 (changed)**: "Raw sources are never edited"; a row is removed only by STO-09 or by
  a restore that replaces raw sources (STO-07).
- **STO-03 (changed)**: after an import, recompute is STO-09's run.
- **STO-07 (changed)**: a restore stores exactly the backup's raw sources; STO-09 does not run.
- **SRC-06 (c) (changed)**: a Timeline point held by several files (same time, lat, lng)
  votes once.
- **SRC-07 (changed)**: points to SRC-06 (c) for points and to STO-09 for storage.

## 4. Data

No vault migration and no new table. Everything is computed from what is stored.

- src/core/supersede.ts (new, pure):
  - `supersededCandidates(input: SourceFiles, result: PipelineResult): Set<string>` — file ids.
    `SourceFiles` is `Pick<PipelineInput, 'timeline' | 'doordash' | 'dashcam' | 'sms'>`,
    each array in import order.
  - `sameOutcome(a: PipelineResult, b: PipelineResult, fileIds: ReadonlySet<string>): boolean`.
- src/storage/vault.ts: `deleteRawSources(db, sha256s: readonly string[]): void`, one vault
  transaction.
- src/worker/recompute.ts: `recomputeAfterImport(vault, work, now): { status: StorageStatus;
  replaced: ReplacedSource[] }` with `ReplacedSource = { kind: SourceKind; fileName: string;
  importedAt: number }`, in import order. This is the one function #146 calls after it has
  added all the files of one import action with `addRawSource`.
- src/core/pipeline.ts: step 2 de-duplicates Timeline points; `PIPELINE_VERSION = 3`.

Working DB: unchanged. It holds the result of the run that matches the vault after pruning.

## 5. Algorithm

**Step 0, pipeline (SRC-06 c).** Step 2 today feeds the points of every Timeline file to
`mergeDashcam` (pipeline.ts:55), and every copy of a point votes (dashcam.ts:316-339). Ten
copies of one export give ten times the votes, so the vote thresholds (20 per day, 100 per
period) depend on how many copies are stored. That breaks SRC-07's "never double-counts",
and it would make every proof below fail for the main use case. Fix: before the sort, keep
each `(time, lat, lng)` once, the first in import order (SRC-01's key, timeline.ts:168).
This changes output only when two stored Timeline files hold the same point, hence the version
bump. Nothing else in the pipeline reads more than the SRC-07 owner's facts.

**Candidates (cheap test, on the full run's result).** Only files the parser read; a rejected
file is never a candidate (a later parser may read it, STO-01). The newest file of a kind is
never one.

- Timeline: no visit, activity, path point or dropped point of `result.facts` has an origin
  with its file id, and no stretch with `resolution: 'pending'` names it (`newerFile` or
  `olderFiles`). A file that won a stretch, by evidence or by the user's answer, owns pieces,
  so it stays.
- DoorDash: every order id (SRC-04) it holds is also held by a newer DoorDash file.
- Dashcam: every fix it holds, kept or glitch, by the SRC-06 (f) key `(epoch, lat, lng)`, is
  also held by a newer dashcam file.
- SMS: every text record `(kind, time, store)` it holds is also held by a newer SMS file.

The candidate test only narrows the search. It cannot see every trap: an owner-less Timeline
file still sends points to the clock votes, an older dashcam copy can fill a fix the newer
copy's glitch filter dropped, a file boundary changes SEG-12 (segment.ts:357), a clock answer
is keyed to a period's first fix, SMS resends depend on order. The proof catches all of them.

**Proof.** Run the pipeline again on the same parsed files minus the candidates, with the
same answers. `sameOutcome(full, without)` compares the two results:

- every field of every part of `PipelineResult`, deeply, with numbers compared exactly;
- except keys `origin` and `origins` (SRC-05: they naturally point at other files and rows),
  file ids elsewhere (a pending stretch's `newerFile`, `olderFiles`) compare exactly: a candidate
  is in no pending stretch, so they are the same in both runs;
- `facts.stretches`: only the pending ones are compared. A resolved stretch the candidate lost
  is a record of a contest that no longer exists; D-49 accepts that it goes.
- `dashcam.files`: compared as the union of the files' `[first, last]` ranges, which is what
  SRC-08 reads (dashcam.ts:569); per-file counts naturally differ.

Every imprecision here makes results look different, never equal, so a doubt keeps files.

**Decision and writes.**

1. Parse every raw source once (today's loop), run the full pipeline.
2. No candidates: write the full result (STO-03), `replaced = []`.
3. Candidates: run without them. If that run throws or `sameOutcome` is false, write the full
   result and keep all files. No retry one by one; the next import tries again.
4. Same outcome: write the result *without* the candidates to the working DB (one work
   transaction), then delete the candidates (one vault transaction). Return them as
   `replaced`.

Order matters. The vault and the working DB are two files, so one transaction cannot cover
both. Writing the working DB first means a tab killed between the two writes leaves the vault
with the extra files and a working DB that shows the same outcome, with origins that point
only at files still stored; the next import prunes again. The other order would leave origins
pointing at deleted files. After step 4, a "Recompute from scratch" gives exactly what was
written, because the pipeline is deterministic.

Not changed here: the window between `addRawSource` and the recompute that #146 owns (today a
killed tab there leaves a stale working DB until the next recompute).

**When it runs.** Only in `recomputeAfterImport`, after an import action adds files. Startup,
"Recompute from scratch", vault import (STO-06) and restore (STO-07) call plain `recompute`:
a restore keeps exactly what the backup holds, and recompute never deletes user files.

**Cost.** One extra pipeline run per import while candidates exist (usually last week's
export), none otherwise. Parsing is not repeated. Memory holds two results at once.

## 6. Edge cases

- Weekly exports from one phone, each the whole history: the older ones agree, the newest owns
  everything (SRC-07: the latest wins), the older ones are removed. One Timeline file is left.
- Exports of different periods: each owns its own time; all kept.
- Partial overlap (a phone switch): each file owns its side of the seam; both kept.
- An older file that disagrees and won a stretch by evidence or by answer: owns pieces; kept.
- An older file in a pending conflict: kept, so the review question and OUT-01's exclusion stay.
- A stretch answered for the newer file: the older file loses everywhere and is removed; the
  answer stays in the vault, unused (STO-02).
- Consequence of D-49, for the record: a file that lost a stretch only on the evidence present
  at the time is gone once pruned. A dashcam or DoorDash file imported later for that time can
  no longer make it win. The log then keeps the newer file's version there, which is what
  the evidence chose when it was pruned; the cleanup itself changed nothing.
- DoorDash: an older export that is a subset of a newer one is removed; a newer subset of an
  older export is kept (only older files are candidates), and so is an older export with one
  order the newer one lacks.
- Dashcam: the camera's newest file grows between copies; the older copy is a prefix and is
  removed when the proof agrees. The two-newest-files retention (SRC-08) makes this common.
- Same order id, different other field (for example `ORDER_CREATED_TIME`, read by EVT-08): the
  union keeps the older file's values, so the proof may differ; then both stay.
- A rejected file: never removed, still listed as unreadable.
- Several files in one import action: one call after all `addRawSource` calls.
- A vault delete that fails after the working DB was written: the import reports nothing
  replaced; the working DB holds the same outcome and the next import tries again.
- A pipeline version with changed rules cannot weigh a file removed under an earlier version;
  D-49 accepts this, as it accepts that later evidence cannot bring a removed file back.

## 7. Test plan

Synthetic fixtures (new, tiny, invented):

- `STO-09-week-a.json`: Timeline, two days with visits, drives and path points.
- `STO-09-week-b.json`: the same two days, segments and points identical, plus a third day.
- `STO-09-week-c.json`: two later days that share no time with b.
- `STO-09-conflict-orders.csv`: one order whose pickup sits at `SRC-07-conflict-a.json`'s stop
  (08:30), so the older file wins its stretch by evidence.

Reused: `SRC-07-conflict-a/b.json`, `SRC-07-orders-a/b.csv` (a is a subset of b),
`SRC-06-growing-copy.json`, `SRC-06-few-votes.json`.

tests/core/supersede.test.ts (main path and the regression test "with and without cleanup is
identical"; each case asserts the candidates, then `sameOutcome` on the two runs, and for removed
files also `items` deep-equal after dropping origins):

1. week-a then week-b: candidates {a}; outcome same.
2. week-b then week-c: no candidates.
3. conflict-a then conflict-b with `STO-09-conflict-orders.csv`: a owns the stretch; no
   candidate. Without orders: the stretch is pending; no candidate, and the result keeps the
   review. With a stretch answer for b: candidates {a}; outcome same.
4. orders-a then orders-b: candidates {a}; outcome same. Order reversed: no candidate.
5. Dashcam prefix then the full growing copy: candidate {prefix}; outcome same.
6. `sameOutcome` alone: results that differ only in origins are the same; one
   trip distance changed by 1 m, or one review item more, is not.

tests/core/pipeline.test.ts (step 0): a dashcam scenario with its Timeline points in one file,
and the same points in two files: equal `dashcam.periods`. Use the scenario whose vote count
crosses a threshold when doubled (`SRC-06-few-votes.json` is the likely one; check).

tests/worker/recompute.test.ts:

- Main path: week-a and week-b stored; `recomputeAfterImport` leaves one raw source, returns
  `replaced = [{ kind: 'timeline', fileName: 'week-a.json', importedAt: 1 }]`; the stored items
  equal those of a plain `recompute` before the call (origins dropped); a plain `recompute`
  after it writes item JSON identical to what the call wrote.
- Critical failure path: the proof fails, nothing is removed. Two Timeline files with the same
  segments and their points shifted by 1 s (so step 0 keeps both), plus the dashcam file of the
  step 0 scenario: the older file owns nothing but its votes change a period's status. Result:
  `replaced = []`, both rows stored, the working DB holds the full run.
- Restore and plain `recompute` never remove a row (one assertion each on the week-a/b vault).

Golden impact: none expected. Step 0 changes output only where one golden period holds two
Timeline files with the same points; the golden run shows it if so.

## 8. Open questions

None. D-49 settles the behavior. Section 6 records one consequence of (a) for Kirill's
information: a file that lost a stretch on the evidence of its time cannot win it later once
pruned.

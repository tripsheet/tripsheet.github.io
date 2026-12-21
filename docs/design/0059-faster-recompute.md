# 0059. Faster recompute after an answer

Issue #267 (bug, P2). Rules: STO-03, STO-11 (text changed); SEG-11, SRC-06 (code only, same
output). Decisions read: D-12, D-56. No question for Kirill (section 8).

## 1. Context

Every saved answer (`applyAnswer` in src/worker/queue.ts, `acceptRoad` in src/worker/road.ts)
ends with STO-03's full recompute (`runRecompute`, src/worker/recompute.ts:119). It reads,
decompresses and parses every raw source, runs the pipeline over the whole history and
replaces the working DB. On a full history a phone needs about a minute, and the review queue
holds `busy` ("Recomputing...") the whole time.

Measured by the coordinator on an invented history (60 work days, dashcam at 1 fix/s, 87 MB
of dashcam text, a 17 MB Timeline file), Node on a desktop, ms:

| Phase | Before | After (a) |
| --- | --- | --- |
| load (read, gunzip, parse) | 3500 | 3500 |
| runPipeline | 6000 | 2600 |
| buildTracks + buildRoadPlans | 190 | 190 |
| writeWork | 1900-2400 | 2000 |

The pipeline grew faster than the history: 950 ms at 14 days, 6000 at 60.

v1 reprocessed only part of the data after a change (T6.45, T6.72). That gave duplicate trips
and non-transactional writes; LEGACY_MAP.md:144 and :169 drop it, and STO-03 rebuilds the
working DB whole. This note keeps that: every change below leaves the output of a full
recompute byte for byte the same.

## 2. Goal and non-goals

Goal: an answer's recompute does only the work whose result can change, with output
identical to today's full run.

Non-goals:
- Recomputing only the affected days (dropped with T6.45, T6.72).
- A page that stays usable during a recompute. The worker runs the pipeline synchronously;
  answering reads meanwhile needs a second reader or a chunked pipeline. Separate issue if
  still needed after this one.
- Speeding up `parseDashcam` (`parseClip`, `readFix`). After (b) it runs only on cold loads
  (startup after an upgrade, import, restore, "Recompute from scratch"). Follow-up issue.
- Slimming the stored `facts` output (24 MB in the measurement). Follow-up if writeWork
  still shows up after (c).
- Any UI change. "Recomputing..." stays as it is.

## 3. Rules

- **SEG-11, SRC-06**: no text change. The two algorithm fixes (a) give the same answer for
  every input, so `PIPELINE_VERSION` does not go up for them.
- **STO-03**: the stored pipeline result leaves out each dashcam clock period's `fixes` and
  `droppedFixes`. This changes a working DB table, so `PIPELINE_VERSION` goes from 22 to 23.
- **STO-11**: the worker keeps each raw source's parse result in memory between runs, for as
  long as no raw source row changes. Its bytes and text are still dropped once parsed.

Exact texts are in docs/spec/RULES.md.

## 4. Data

- **Working DB** (`output` row `dashcam`): `{ periods, files }` where each period is a
  `ClockPeriod` without `fixes` and `droppedFixes`. New type `DashcamSummary` in
  src/core/dashcam.ts. Measured size: 192 MB of JSON before, well under 1 MB after.
- **Worker memory** (src/worker/recompute.ts, not stored): a parse cache per open vault
  connection, `WeakMap<Database, { generation, byRowId: Map<number, ParsedFile | reason> }>`.
- **Vault connection** (not stored, not exported, no migration): a `temp` table holding one
  counter, and `TEMP` triggers on `main.raw_source` (after insert, update, delete) that add 1
  to it. Any write of a raw source row, by any path, bumps the counter, the way STO-08's
  triggers catch every answer write.
- src/core gets one new pure function `dashcamOf(input)` in src/core/pipeline.ts: step 2 of
  `runPipeline` (Timeline points de-duplicated and sorted, then `mergeDashcam`). Two uses:
  `runPipeline` and `planHistory`.

## 5. Algorithm

**(a) Keep the two fixes now in the working tree.**
- `overlapsRange` (src/core/segment.ts): stops sorted by start, with the running maximum of
  their ends. "Some stop has start < e and end > s" becomes: among stops starting before `e`
  (one binary search), the largest end is after `s`. Same truth value; O(log n) instead of
  O(n) per moving fix.
- `mergeDashcam` (src/core/dashcam.ts): a fix's key string is built only when its `epoch` is
  one of the epochs a preserved clock or a clock answer names. The key starts with the epoch,
  so a fix with another epoch can never match. Same result; no strings built when there are
  no answers or preserved clocks.

**(b) Keep parsed raw sources between runs (worker only).**
1. At the start of `load`, make sure the temp counter and triggers exist (create them if
   not; a missing trigger also clears the cache). Read the counter.
2. If it differs from the cache's generation, empty the cache first (so memory never holds
   old and new parses together), then set the generation.
3. For each row in import order: a cache hit gives its parse result or its rejection reason,
   with no read, no gunzip, no parse. A miss does today's read, unpack, parse, and stores the
   outcome only if the counter still equals the generation read in step 1. A row that is
   gone (`row === null`) is never cached.
4. Everything else in `load` is unchanged: the file arrays are built fresh in every call, so
   callers that replace or filter them (STO-09, STO-13) never touch the cache.

A new vault connection gets a new cache through the `WeakMap`. A transaction that rolls back
also rolls back the counter (the temp schema is part of the same transaction).

Memory: the peak of a run does not rise. A cold run already holds every parsed file; a warm
run holds the same objects and parses nothing new. What changes is that they stay resident
between runs. (c) removes a 192 MB JSON string (about 384 MB as a JS string) from every run,
so the peak drops overall. If an idle tab is killed for memory, the next start reloads; no
data is at risk (STO-11 marks only runs).

**(c) Stop storing every dashcam fix in the working DB.**
- `writeWork` stores `dashcam` as `DashcamSummary`.
- `importSummary` (src/worker/import.ts:363) reads only period `status`, `start`, `end` and
  `files`, so it works unchanged on the summary (`checkDashcamRetention` takes the narrower
  type).
- `planHistory` (src/worker/history.ts:82) needs every fix's corrected time and its period's
  status (`cutDashcamText`, src/core/history.ts:116-150). It now calls `load(vault)` (warm
  after any recompute in this session) and `dashcamOf` on the loaded files, answers and
  preserved facts, instead of parsing the stored row. Today it parses a 192 MB JSON row, so
  it gets no slower. `removeHistory`, STO-15 and STO-13 (f) already use a fresh run and do not
  change.

**Expected speedup** for an answer with a warm cache, desktop, 60 days:

| Phase | Before | After |
| --- | --- | --- |
| load | 3500 | under 100 (listing and vault inputs only) |
| runPipeline | 6000 | 2600 |
| tracks + roads | 190 | 190 |
| writeWork | 2000 | about 250 |
| Total | about 11 600 | about 3 100 |

About 3.7 times faster; a minute on a phone becomes roughly 15 s. The pipeline is then most
of what is left (see section 8, note for the coordinator).

## 6. Edge cases

- A raw source cut, trimmed, refilled, upgraded (SRC-11), removed, compressed or restored:
  the trigger bumps the counter, the whole cache is dropped, the next load is cold.
- Two writes inside one transaction, or a write during another request's `await`: the
  generation check in step 3 keeps a stale parse out of the cache.
- A stored file the parser rejects or that does not decompress: its reason is cached, so the
  `rejected` list is the same warm or cold.
- STO-13 (f) re-reads new dashcam files itself; unchanged.
- `mergeDashcam`: a clock answer or a preserved clock whose epoch matches a fix but whose
  lat or lng do not; a preserved clock found by its `lastKey`; an answer on a fix that is not
  the period's first.
- `overlapsRange`: no stops; a stop ending exactly at `s` or starting exactly at `e` (no
  overlap); a long stop that contains later short ones (the running maximum matters);
  stops given out of order.
- `planHistory` after a recompute that failed (the previous working DB stays): it now cuts by
  the current vault's clock answers, as `removeHistory` already does. No wrong cut: the
  commit re-checks with a full run.

## 7. Test plan

Main path (tests/worker/recompute.test.ts, synthetic vault built with tests/helpers/rawSources.ts
and tests/helpers/dashcamScenario.ts, reusing STO-13-timeline.json, STO-13-doordash.csv and a
dashcam scenario):
1. **Warm equals cold.** Recompute (fills the cache), save an answer, deep-freeze every cached
   parsed file (test-only, so an in-place change by the pipeline throws), recompute warm. Then
   open a second connection to the same vault (empty cache) and recompute cold into a second
   working DB. Every table of both working DBs is equal, except `computed_at`.
2. **Invalidation.** After a warm run, change one raw source row with SQL (bytes and size);
   the next recompute equals a cold one on the changed vault.

Critical failure path:
3. A transaction that writes a raw source row and then throws leaves the cache valid and the
   next run equal to a cold one.

Equivalence (anything that affects miles gets regression tests):
4. tests/core/segment.test.ts: export `sortRanges` and `overlapsRange`; compare with a brute
   force scan over a fixed table of ranges and queries covering section 6 (no randomness).
5. tests/core/dashcam.test.ts: the `mergeDashcam` cases of section 6, against expected
   periods (status, winning bin, which answer applied).

Working DB shape (c):
6. The stored `dashcam` periods have no `fixes` or `droppedFixes`; existing tests of
   `importSummary` (tests/worker/import.test.ts) and `planHistory`
   (tests/worker/history.test.ts) pass unchanged.

Golden impact: none. Items, totals and reviews are byte-identical; `npm run golden` must show
no change.

## 8. Open questions

None for Kirill: no user-visible behavior changes, and no decision is reopened (D-56 asks that
file bytes are dropped once parsed; they still are).

Note for the coordinator: after (a) the pipeline still grew faster than the history in the
measurement. The implementer should rerun the profile at 14 and 60 days after (b) and (c); if
the pipeline is still superlinear, file a follow-up with the hot function, not fix it here.

## Steps for the implementer

1. Keep the working-tree changes to segment.ts and dashcam.ts; add tests 4 and 5.
2. Add `dashcamOf` to src/core/pipeline.ts and call it from `runPipeline`.
3. Add `DashcamSummary`; `writeWork` stores it; `checkDashcamRetention` takes it;
   `PIPELINE_VERSION` 23.
4. `planHistory`: `load` plus `dashcamOf` instead of the stored row.
5. The parse cache and temp triggers in src/worker/recompute.ts `load`; tests 1 to 3.
6. Profile again (manual, not committed), put the numbers in the PR description.

Untouched: the vault schema and migrations, STO-09, STO-13 (e) and (f), STO-15, the UI and
`protocol.ts`, every processing rule's output.

# 0060. Batched answers

Issue #285 (feature). Rules: STO-16 (new); STO-03, STO-11, REV-05, REV-06 (text changed).
Decisions read: D-12, D-56, D-75; recorded: D-83 (Kirill's answer). No open question for
Kirill (section 8).

## 1. Context

Every saved answer (`applyAnswer`, src/worker/queue.ts:338; `acceptRoad`,
src/worker/road.ts:37) ends with `recompute` (src/worker/recompute.ts:155): the whole
pipeline over the whole history, then a new working DB. After design 0059 that is about
3.7 s on a desktop for 60 invented days, roughly 15 s on a phone. The storage worker runs
the pipeline synchronously, so every read waits, and the page shows "Recomputing...".

The run must stay whole. An answer can change other days and the totals: homes and places
are learned from all history (LOC-01), a clock answer covers a whole clock period (SRC-06),
trips and sessions cross midnight, and the report sums everything. v1 patched results in
place (T6.45, T6.72); that drifted from a full run and was dropped (LEGACY_MAP.md:144, :169).
No v1 behavior applies here: v1 was a server app.

Kirill's answer (D-83): option (b) of the issue, changed.
1. Answers are saved at once and applied in batches. A run starts 3 min after the last
   answer (each answer restarts the timer), when the user leaves the day view, or when the
   user presses "Apply now", whichever comes first.
2. Leaving the day never waits. The next day opens at once from the current results; the
   run goes on in the background.
3. When the run ends: if the open day changed, a notice says so; if not, the day refreshes
   silently.
4. The page never blocks during a run. Answers given meanwhile wait for the next run.

From (b): an answered row shows the answer at once, marked "not applied yet"; totals are
marked out of date while answers are pending; the report, the IRS log and its export apply
pending answers first.

## 2. Goal and non-goals

Goal: answers are saved at once, applied by one whole run per batch, computed off the
storage worker's thread, with a working DB identical to today's full run.

Non-goals:
- Recomputing only some days (dropped with T6.45, T6.72).
- Making the pipeline faster (0059's follow-ups stay separate).
- Background runs for anything but answers. Startup after an upgrade, "Recompute from
  scratch", vault import and restore, the cutoff reset, setup changes, imports (STO-09),
  history removal (STO-13) and cleanup (STO-15) stay as they are: they hold the request
  queue while they run, as today.
- Showing which days a pending answer will change. Totals are marked out of date as a
  whole: only a run can tell.

## 3. Rules

- **STO-16** (new): batched answers. What "pending" means, the triggers, the background
  run, failure, the marks, the notices, the report's wait.
- **STO-03**: the working DB also records the vault inputs its run read (a fingerprint and
  the answer rows). The plain run is computed by a second worker, the pipeline worker.
  `PIPELINE_VERSION` goes from 23 to 24 (working DB contents change).
- **STO-11**: the parse cache moves to the pipeline worker. Loads in the storage worker
  (STO-09, STO-13, STO-15) parse without keeping and empty that cache first. A batched run's
  mark is told apart from other runs' marks.
- **REV-05**: a save no longer runs the recompute; the `odometerIntervals` exception goes
  (those answers are not pipeline input, so they are never pending).
- **REV-06**: bulk approve's answers wait for the next batched run like any other.

Exact texts are in docs/spec/RULES.md.

## 4. Data

**Working DB** (no vault migration):
- `meta` row `inputs`: SHA-256 (hex) of the JSON of exactly what the run gave the pipeline
  from the vault: `{ given, answers }` as `load` builds them (time zone, labels, Flex marks,
  vehicles, preserved facts, and every `PipelineAnswers` list). One function builds this
  object; `load`, the snapshot and the pending check all use it.
- `output` row `applied`: the answer rows of pipeline kinds that run read, each as
  `[kind, key, json]`, `json` being the vault's stored text. Pipeline kinds are those
  `readVaultInputs` passes on (so not `odometerIntervals`, `odometer`).
- `run_started` gets a column `batch` (0 or 1), so a batched run's mark can be told apart.

**Vault connection** (temp, not stored, like 0059's counter): a TEMP counter with TEMP
triggers on `main.answer`, `main.setting` and `main.history_fact`. It memoizes the current
vault fingerprint, so hashing runs once per write, not once per request.

**Protocol** (src/worker/protocol.ts):
- `StorageStatus` + `pending: boolean`, `applying: boolean`, `applyError: string | null`.
- `WorkerEvent` + `{ type: 'status'; status }`, posted when a batched run starts and ends.
- `StorageRequest` + `{ type: 'apply' }`. The reply comes at once; it does not wait for
  the run.
- `StoredAnswer` + `pending: boolean` ("not applied yet").
- `QueueItem` + `answered: StoredAnswer | null`: a pending answer of the same kind and key
  as one of the item's offers.

**Pipeline worker** (new, src/worker/pipeline.worker.ts, thin): created by the storage
worker. Messages: `run` (the job), `pull` (a row id) and `row` (its stored bytes,
transferred, or null), `drop` (empty the cache), `done` (the rows to write) or `failed`
(a message). The pure-of-browser part lives in src/worker/compute.ts.

src/core: nothing changes.

## 5. Algorithm

**Saving.** `applyAnswer` and `acceptRoad` keep every check and the one vault transaction,
then stop: no run. They reply with the status (`pending` true). The storage worker restarts
its 3-min timer. Checks still read the results on screen (the current working DB), which is
also what the user saw.

**Pending.** `pending` = the vault's current fingerprint differs from the working DB's
`inputs` (a missing record counts as different). A stored row is not applied yet when
`[kind, key, json]` is not in `applied`. An Undo of a pending answer can make `pending`
false again; then no run starts.

**Triggers** (STO-16 b). All of these ask for a run; a run starts only if `pending`:
- the timer, 3 min after the last save;
- the page's `apply` request: "Apply now", leaving the day view (another day, or another
  page), opening the report or the IRS log;
- storage opening with pending answers (right after `ready`, not before), unless a run mark
  was found (below).

**A batched run** (one at a time; a trigger during a run sets "again"):
1. On the request queue, synchronously: set STO-11's mark with `batch = 1`; take the
   snapshot: the raw-source counter (0059's `parse_gen`), the raw source list (id, sha256,
   kind, encoding, size, name), the `{ given, answers }` object, its fingerprint and the
   `applied` rows. Post a `status` event (`applying`).
2. Send `run` to the pipeline worker. The storage worker goes back to serving requests.
3. The pipeline worker: if the job's counter differs from its cache's, it empties the cache.
   For each source in order: a cache hit, or a `pull` of that one row. The storage worker
   answers a pull at once (outside the queue, one synchronous read; the bytes are
   transferred). Then unpack, parse, cache; then `runPipeline`, `buildTracks`,
   `buildRoadPlans`, and the serialized rows (`serializeWork`, below). Reply `done`.
4. On `done`, in one synchronous step: if the raw-source counter changed since step 1,
   drop the result, clear the mark, set "again". Else write the rows in one transaction
   (`writeRows`), with the snapshot's fingerprint and `applied`. Then STO-03's
   `dropObsoleteRoads`; if it deleted answers, record the fingerprint and `applied` of the
   snapshot without them (DIST-09: they change nothing), so they do not make the next state
   pending.
5. Post a `status` event. If "again" is set and answers are still pending, put a new start
   on the request queue.

**Failure.** On `failed`, a thrown write, or the pipeline worker's `error` event: clear the
mark, keep the previous working DB, set `applyError` (cleared when the next run starts).
A dead pipeline worker is created again at the next run (its cache is gone).

**Mark at startup.** Any mark found at startup still stops every run on its own, as STO-11
says (so an out-of-memory run never loops). Only the notice depends on the kind. A mark with
`batch = 1` most often means the page was closed during a batched run, so it does not show
STO-11's memory notice: `applyError` is "Applying your answers did not finish last time."
and the day view offers "Apply now". Runs the user starts (an answer's timer, `apply`,
"Recompute from scratch") work as usual and replace the mark. `runCutOff` in the status is
true only for a `batch = 0` mark, and never while a run of this session is going.

**Same bytes as a full run.** `writeWork` is split into `serializeWork` (the JSON strings,
exactly as today) and `writeRows` (the transaction). Every writer uses both, so a batched run
and a full run write the same rows. Peak memory: the serialized rows exist in both workers
for a moment (tens of MB on a full history); measure it in the PR.

**Other runs.** `recompute` (startup when stale, "Recompute from scratch", vault import,
cutoff reset, setup changes) goes through the same runner and is awaited on the queue, as
today. Every storage-side run (`guarded`) and every storage-side `load` first waits until no
batched run is in flight. `load` then sends `drop` and parses cold, keeping nothing, so the
parsed files never sit in both workers. Every writer records the inputs of its own run
(STO-13: the cut run's `given` with the new preserved facts), so pending answers it read are
applied by it.

**Fallback.** Where a worker cannot start a worker, the same `compute` runs in the storage
worker (blocking, as today). Node tests use it too.

**Page.** The timer lives in the worker; the page only sends `apply`.
- Day view (WorkDays.tsx): while `pending`, one line at the top: "Totals are out of date:
  your latest answers are not applied yet." with "Apply now"; while `applying`, "Applying
  your answers..."; `applyError` in red with "Try again". Buttons stay enabled. Leaving a
  day key, or unmounting, sends `apply` when `pending`.
- Rows: each `StoredAnswer` with `pending` shows "(not applied yet)". A review item with
  `answered` shows that answer, marked the same way; its other offers stay (a different
  offer replaces it). Items with `answered` are left out of bulk approve.
- When `computedAt` changes, the page reads the day again. Same `items` and `next` (JSON
  equal): replace silently, keeping the selected row, marking and placing, each shifted by
  the change in the day's first seq. Otherwise replace, clear the modes, and show "This
  day just changed: your answers were applied." If the day key is gone, open the day whose
  range holds the end of the old day's opening stop (else the nearest earlier day) with that notice.
  A pure helper in src/app decides this.
- Review page: reloads on `computedAt`, with "Your answers were applied; the list was
  updated." "Recomputing..." goes.
- Report and IRS log: while `pending`, they send `apply` once and show "Applying your latest
  answers..." with no figures. When `pending` turns false, they load as today. After a
  failure: the previous figures, marked "Out of date: your latest answers are not in these
  figures", the error, and "Try again"; print and CSV stay off while `pending`.
- Vault export and backup do not wait: they hold the answers themselves.

## 6. Edge cases

- An answer saved during a run: not in the snapshot, so still pending after the write; its
  own timer (or a leave, or "Apply now") starts the next run.
- Several answers in one batch, each checked against the results on screen. A later one can
  be overtaken by an earlier one (a category on a trip that "No stop here" will merge). The
  run treats it like an answer left behind by an import: CLS-13 lost answers, REV-07.
- Undo of a pending answer: it goes; nothing to apply. Undo of an applied one: the row shows
  no answer, the totals are marked out of date until the run.
- An answer refused because a run landed (MSG_CHANGED): the existing "The data changed; try
  again" after the reload.
- The page closed before the timer fires: the next start finds `pending` and runs at once.
- The page closed during a run: `batch = 1` mark, see "Mark at startup".
- Import files while answers are pending: `finishImport`'s STO-09 run waits for a batched
  run in flight, reads every answer, records its inputs; nothing stays pending.
- `addSource` during a run: the raw-source counter changes, the result is dropped, the run
  starts again.
- Only `odometerIntervals` changed: not pipeline input, never pending.
- Obsolete road answers deleted after a run: the record follows, no extra run.
- Pipeline worker out of memory: its `error` event fails the run; the tab lives on.
- The open day's seqs shift because an earlier day changed, but its stops and trips do not:
  silent, with the selection shifted.
- Two runs never overlap: storage-side runs wait; batched runs are single-flight.

## 7. Test plan

Node tests with the in-process `compute` and synthetic vaults (tests/helpers/rawSources.ts,
tests/helpers/dashcamScenario.ts; STO-13-timeline.json, STO-13-doordash.csv; CLS-13-answer.json
for answers). New file tests/worker/batch.test.ts.

Main path:
1. **Batch equals full run.** Save three answers: no run, `computedAt` unchanged, `pending`
   true, each marked not applied, the item they answered has `answered`. Start a run: every
   table equals a direct `writeWork(runPipeline(load))` on the same vault, except
   `computed_at`; `pending` false; no marks.
2. **Answer during a run.** A `compute` that waits on a test promise. Save answer A, start,
   save answer B, release. A applied, B pending and marked; a second run clears it.
3. **Reload.** Save an answer, open a new connection on the same files: `startStorage`
   returns `ready` with `pending`, then a run starts and clears it.

Critical failure path:
4. A `compute` that throws: the working DB is unchanged (all tables), no mark, `pending`
   true, `applyError` set; the next run succeeds and clears it.
5. A raw source row written during the run: result dropped, still pending, one more run.

Also:
6. `batch = 1` mark at startup: no run, `runCutOff` false, `applyError` set; `apply` runs.
7. A storage-side run (`recomputeAfterImport`) asked during a batched run waits for it, then
   records its inputs: `pending` false.
8. Obsolete road answers dropped after a run: `pending` false.
9. Undo of a pending answer: `pending` false. An `odometerIntervals` save: `pending` false.
10. Timer: fake timers, two saves 2 min apart start one run 3 min after the second.
11. tests/app: the day-change helper (equal items: silent with shift; changed: notice; key
    gone: nearest day).
12. Existing tests that expect results right after `applyAnswer` or `acceptRoad` call
    `recompute` after it.

Golden impact: none. Same pipeline, same rows; `npm run golden` must show no change.

## 7a. Changes after review

- A nested worker that cannot start (spawn throws, or an error before its first message; the worker posts `ready` first) makes
  the client use the in-process `compute` for good and re-run the job there; an error after `ready` fails the run. Messages carry
  a run id and a second run while one is pending is refused.
- D-56: a mark of a cut-off run (either kind) stops every automatic run (timer, leave-day, page opening, startup); the `apply`
  request has `explicit`, set by Apply now and Try again only. The report and log then show the previous figures marked out of date.
- `status.applyError` is reported only while answers are pending. Obsolete road answers are deleted only while the vault still
  fingerprints as the run's snapshot.
- STO-13's removal and STO-15's commit write the record of their own run (`given` with the new preserved facts) into the working DB;
  nothing adopts the vault's inputs afterwards. They, the history plan and an import wait for a batched run first.
- `WorkDaySummary` gains `start` and `end`; the open day is replaced by the day holding its opening stop's end (the time its key is named by; the start moves with answers on the previous day, review of the fixes).
- Items with an answer waiting are not open (Next to review, weekly counts).

## 8. Open questions

None for Kirill. Readings settled within his answer:
- Pending answers survive a reload and are applied at the next start, in the background.
- A batched run cut off (page closed) does not show D-56's memory notice; it shows "Applying
  your answers did not finish last time." with "Apply now". D-56 still holds: nothing reruns
  on its own at startup.
- "Export" in (b) means the IRS log's CSV and print. The vault export and backup hold the
  answers and do not wait.
- The Review page follows (3): it reloads with a notice.
- Setup changes keep today's immediate run (not answers; outside D-83).

Notes for the coordinator:
- The pipeline worker is a nested worker (started by the storage worker). Check support on
  the target browsers, iPhone Safari first; where it is missing, the fallback keeps today's
  blocking run. If support is poor, the page can start it instead and pass a MessagePort;
  the rest of the design is the same.
- Profile peak memory of a batched run on the 60-day history; put it in the PR.
- `planHistory` and the cleanup check parse cold again (0059 made them warm). They are rare;
  file a follow-up only if it shows.

## Steps for the implementer

1. src/storage/work.ts: split `writeWork` into `serializeWork` and `writeRows`; `inputs`,
   `applied`; `run_started.batch`. `PIPELINE_VERSION` 24.
2. src/worker/recompute.ts: the `{ given, answers }` builder, fingerprint with the TEMP
   counter, `pending`/`applied` in `readStatus`; `load` waits, drops, parses cold.
3. src/worker/compute.ts (parse cache moved here, `computeRun`) and
   src/worker/pipeline.worker.ts; the runner per vault connection (single-flight, "again",
   pull, write, failure, timer) next to `recompute`; `recompute` and `guarded` use it.
4. src/worker/queue.ts, road.ts: no run after a save; `answered`, `pending` on answers.
   src/worker/days.ts: `pending` on row answers.
5. src/worker/storage.worker.ts, protocol.ts, client.ts: `apply`, `status` events, startup
   trigger.
6. src/app: WorkDays.tsx, ReviewQueue.tsx, ItemAnswers.tsx, WorkDayList (row marks),
   Report.tsx, Log.tsx; the day-change helper.
7. Tests 1 to 12. docs/ARCHITECTURE.md: the pipeline worker in the layout table.

Untouched: src/core, the vault schema and migrations, every rule's output, STO-09, STO-13,
STO-15 logic (they only wait and record inputs), setup checks, ExportBanner.tsx, D-56 for
non-batched runs.

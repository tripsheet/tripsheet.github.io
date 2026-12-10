# 0020 — Storage: SQLite on OPFS, vault, working DB, raw sources

Issue #143. Roadmap phase 3, first item. Decisions read: D-12, D-13, D-15, D-21, D-31, D-47.
Rules: STO-01 to STO-04 (new). No processing rule changes; the Conventions line on answers
now points to STO-02. No question for Kirill (section 8).

## 1. Context

Nothing is stored yet. The pipeline runs only in tests and in `npm run golden`, on files read
from disk, with `NO_ANSWERS` (src/core/pipeline.ts:20). The only browser storage is the
golden review screen's answers in localStorage (src/storage/goldenAnswers.ts).

D-12 fixes three layers: raw sources as imported, a vault that is kept and migrated, and a
working DB that is rebuilt. D-13 fixes the engine: the official SQLite WASM build on OPFS with
the `opfs-sahpool` VFS, which needs no COOP/COEP headers. ARCHITECTURE.md (Data layers) adds
`PIPELINE_VERSION`, "Recompute from scratch", answers keyed to source facts and
`navigator.storage.persist()`.

What v1 did (from LEGACY_MAP.md and V1_TRACE.md; v1 could not be read in this session). A
server-side SQLite file with incremental re-import (T1.1), a separate database for expensive
data (T6.54), partial reprocessing that was not transactional (T6.72, T6.45) and a
`user_override` flag on computed rows (V1_TRACE.md:85). Tripsheet drops all of it: the working
DB is rebuilt whole, in one transaction, and answers live apart from computed rows.

Checked for this note: `@sqlite.org/sqlite-wasm` 3.55.0-build1 runs in Node 22 under the
repository's vitest (node environment): `sqlite3InitModule()` then
`new sqlite3.oo1.DB(':memory:')`, with BLOBs, JSON1, `PRAGMA user_version` and
`db.transaction()`. Init takes about 25 ms. The Node build has no `installOpfsSAHPoolVfs`, as
expected.

## 2. Goal and non-goals

Goal: data survives between visits; recompute rebuilds the working DB from raw sources and the
vault; answers survive recompute; one tab at a time; the app asks for persistent storage and
says whether it got it.

Non-goals: import screen (#146; this note only provides `addRawSource`), day view (#147),
review queue (#148; this note only provides `putAnswer`), vault export and import (#144), v1
import (#145), external-service cache tables (phase 4, a later migration). The golden review
screen keeps localStorage: its answers belong to a test tool, not to the vault, and moving
them would make that screen wait for the single-tab lock.

## 3. Rules

New family STO in docs/spec/RULES.md (exact text there). In short:

- **STO-01** Raw sources: stored as imported, one row per file, deduplicated by SHA-256, read in
  import order; a file the current parser rejects is left out of the run and listed.
- **STO-02** Answers: one row per answer, kind plus a key made of source facts (table in
  section 4); the same kind and key replaces; the pipeline gets them in save order.
- **STO-03** Working DB: rebuilt whole, in one transaction, when the stored pipeline version
  differs from `PIPELINE_VERSION` and on "Recompute from scratch"; a failed run keeps the
  previous one.
- **STO-04** Vault schema: `user_version`, append-only migrations, each in a transaction; a
  vault newer than the app is not opened.

Single tab and `persist()` are not processing rules; they go to ARCHITECTURE.md.

## 4. Data

### Files

Two database files in one `opfs-sahpool` pool (default name and directory):

- `/vault.sqlite3`: the vault **and** the raw sources. Both are kept, both are migrated by
  the same runner, and a full backup (#144) needs both.
- `/work.sqlite3`: the working DB. Disposable, no migrations.

Why two and not one: the work connection cannot touch the vault by construction, and
resetting it never rewrites the large vault file. Why not three: raw sources need nothing a
separate file gives. Why rows and not OPFS files: one mechanism (SQL, transactions), and the
sahpool directory may hold only its own files.

Pool capacity: `reserveMinimumCapacity(8)` (two databases, their journals, spare) and
`PRAGMA temp_store = MEMORY` on both connections, so SQLite never needs temp files in the pool.

### Vault, migration 1

```sql
CREATE TABLE raw_source (
  id          INTEGER PRIMARY KEY,
  kind        TEXT    NOT NULL CHECK (kind IN ('timeline', 'doordash', 'dashcam', 'sms')),
  file_name   TEXT    NOT NULL,
  sha256      TEXT    NOT NULL UNIQUE CHECK (length(sha256) = 64),
  imported_at INTEGER NOT NULL,            -- epoch ms UTC
  bytes       BLOB    NOT NULL
) STRICT;
CREATE TABLE answer (
  seq  INTEGER PRIMARY KEY AUTOINCREMENT,  -- save order; a replace gets a new, larger seq
  kind TEXT NOT NULL,
  key  TEXT NOT NULL,
  json TEXT NOT NULL,                      -- the core answer object as given
  UNIQUE (kind, key)
) STRICT;
CREATE TABLE setting (key TEXT PRIMARY KEY, json TEXT NOT NULL) STRICT;
```

- `sha256` is of the original bytes and is the file id the parsers get (SRC-05). For SMS,
  `bytes` is SRC-09's stored copy (`SmsFile.stored.text`) when other senders were dropped.
- API keys never go in `/vault.sqlite3`: it is exported and backed up (D-31).
- `setting` holds `timeZone` now (default `America/New_York`, Conventions). The tax-year
  settings (OUT-12, OUT-13) join it later as rows, with no migration.
- Schema version: `PRAGMA user_version` (0 = empty file).

### Answer kinds and keys

`kind` is a field name of `PipelineAnswers` (src/core/pipeline.ts:14), or `labels` and
`flexMarks` (the vault part of `PipelineInput.given`). `json` is the core object unchanged,
including `kept` (design 0019). `key` is the answer's source facts joined by `/`; numbers are
written with `String(n)`, times are epoch ms UTC.

| kind | core type | key |
| --- | --- | --- |
| categories | CategoryAnswer | start/end |
| drives | DriveAnswer | start/end |
| halts | HaltAnswer | start/end |
| stretches | StretchAnswer | start/end |
| gas | GasYes | start/end |
| flexMarks | TimeRange | start/end |
| clock | ClockAnswer | epoch/lat/lng (the fix, FixKey) |
| notHome | LatLng | lat/lng |
| venues | ManualVenue | store (VEN-07: one manual position per store; a moved venue replaces the old answer) |
| labels | PlaceLabel | id (made by the app when the user creates the label) |

No key holds a computed stop or trip ID or index. The rules already match answers to
recomputed items by these facts (CLS-13, SEG-12, VEH-03, DIST-09); storage only keeps them.
A new answer kind (VEH-03, DIST-09, VEH-09 when built) is a new line in this table, no
migration.

### Working DB

```sql
CREATE TABLE meta   (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;  -- pipeline_version, computed_at
CREATE TABLE item   (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL,
                     start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, json TEXT NOT NULL) STRICT;
CREATE TABLE output (name TEXT PRIMARY KEY, json TEXT NOT NULL) STRICT;
```

- `item`: one row per stop or trip of `PipelineResult.items`, in timeline order (`seq` from 0),
  so SEG-01 can be checked on the rows.
- `output`: one row per other field of `PipelineResult` (`timeline`, `home`, `sessions`,
  `blocks`, `dashcam`, `facts`, `offers`, `info`, `markers`) plus `rejected` (STO-01).
- Why JSON and not normalized tables: nobody reads them yet, and the working DB has no
  migrations, so #147 and #148 reshape it freely by bumping `PIPELINE_VERSION`.

### Code

```
src/core/pipeline.ts      + export const PIPELINE_VERSION = 1   (the only core change)
src/storage/vault.ts      VAULT_MIGRATIONS, migrateVault, addRawSource, readRawSources,
                          putAnswer, answerKey, readVaultInputs
src/storage/work.ts       writeWork (reset + write, one transaction), readWorkStatus
src/storage/opfs.ts       browser only: init SQLite, install sahpool, open both files
src/storage/persist.ts    requestPersistence() -> 'granted' | 'denied' | 'unsupported'
src/worker/recompute.ts   recompute(vault, work, now), startStorage(vault, work, now)
src/worker/protocol.ts    message types
src/worker/storage.worker.ts  entry: lock, open, startStorage, message loop
src/worker/client.ts      main thread: one worker per page, request/reply promises
src/app/StoragePanel.tsx  the status panel; App.tsx shows it on the home screen
```

Storage functions take the sqlite-wasm `Database` (the `oo1.DB` class) directly. No DB
interface of our own: tests use the same class in memory in Node, so an interface would have
one implementation. src/storage holds all SQL; src/worker parses raw sources with the core
parsers and calls `runPipeline`; src/core sees only plain objects.

Messages (main thread ↔ worker):

- worker → page, once or twice: `{ type: 'busy' }` (another tab), then
  `{ type: 'ready', status }` or `{ type: 'failed', error }`.
- page → worker: `{ id, type: 'status' | 'recompute' }`; reply
  `{ id, ok: true, status } | { id, ok: false, error }`.
- `status`: `{ vaultSchema, pipelineVersion, computedVersion, computedAt, rawSources, stops,
  trips, rejected }`.

## 5. Algorithm

**Startup, in the worker** (SQLite needs sync access handles, which exist only in workers):

1. Take the Web Lock `tripsheet-storage` with `ifAvailable`. If another tab holds it, post
   `busy`, then wait for the same lock without `ifAvailable`. The lock is held for the
   worker's life, so it is released exactly when the connection goes away.
2. `sqlite3InitModule()`, `installOpfsSAHPoolVfs({})`, `reserveMinimumCapacity(8)`, open both
   files. Any failure posts `failed` (the sahpool also refuses a second holder of its handles,
   a second guard behind the lock).
3. `startStorage`: `migrateVault`; read the work meta; if `pipeline_version` is missing or
   differs from `PIPELINE_VERSION` (differs, not "is lower": a rolled-back deploy recomputes
   too), `recompute`. Post `ready` with the status.
4. Messages are handled one at a time; SQLite calls are synchronous, so a recompute and a
   status request never interleave.

**migrateVault(db, migrations = VAULT_MIGRATIONS)**: v = `user_version`. If v > number of
migrations, throw "newer vault" and change nothing. For each i from v: in one transaction run
migration i and set `user_version = i + 1`. A throw rolls back that step only.

**recompute(vault, work, now)**:

1. Read raw sources ordered by `imported_at, id`; decode UTF-8; parse by `kind` with
   `parseTimeline`, `parseDoorDash`, `parseDashcam` or `readSmsFile`, file id = `sha256`.
   A rejected file goes to `rejected` as `{ sha256, fileName, reason }`, where the reason is
   the parser's fixed message; the rest are used.
2. Read answers ordered by `seq`, grouped by kind into `PipelineAnswers`, `labels`,
   `flexMarks`; read `timeZone`.
3. `runPipeline` in memory. If anything throws, stop here: the working DB is untouched and the
   error goes back to the panel.
4. One work transaction: drop every table listed in `sqlite_master`, create the work schema,
   insert items and outputs, write `pipeline_version` and `computed_at` last. A tab killed
   midway rolls back to the previous run.

Cost: one full pipeline run, the same as `npm run golden` on the same files; memory holds the
raw texts and the result once. Fine for weeks of data; a full year is checked on Kirill's
phone (Known limits already plans streaming parsing if needed).

**Persistence**, on the main thread (`persist()` exists only on `Window`): after `ready`, once
per page load, `navigator.storage.persisted()`, and if false `navigator.storage.persist()`.
A blocked second tab never asks.

**Panel** (home screen, text only, D-21):

- Persistent storage: "granted" / "not granted: the browser may delete Tripsheet's data when
  space runs low" / "not supported by this browser".
- Vault schema version, pipeline version (stored and current), raw source files, stops and
  trips, files that could not be read (when any), last computed (local time).
- Button "Recompute from scratch"; while it runs, "Recomputing…"; errors shown as text.
- "Last computed" surviving a reload is the visible proof that storage persists.

Messages:

- Second tab: "Tripsheet is already open in another tab or window. Its data can be used in one
  tab at a time. Close the other tab and this one opens by itself."
- Newer vault: "This data was saved by a newer version of Tripsheet. Reload the page to get
  the new version."
- No OPFS: "This browser cannot store Tripsheet's data. Use a current version of Chrome,
  Edge, Firefox or Safari."

**Build**: pin `@sqlite.org/sqlite-wasm` at `3.55.0-build1` exactly (its versions are
build-tagged, so a caret range would not pick up new releases anyway; updates are deliberate
and get a security review, D-08). `optimizeDeps.exclude: ['@sqlite.org/sqlite-wasm']` and
`worker: { format: 'es' }` in vite.config.ts; the worker is created with
`new Worker(new URL('../worker/storage.worker.ts', import.meta.url), { type: 'module' })`.
No COOP/COEP headers (D-13). CSP: no change expected. The WASM is compiled only inside the
worker, which the page's meta CSP does not bind (ARCHITECTURE.md, Security); the worker and
`sqlite3.wasm` are same-origin files, allowed by `worker-src 'self'` and `connect-src 'self'`.
If `npm run preview` shows a CSP violation, add `'wasm-unsafe-eval'` to `script-src` with a
reason comment, never `'unsafe-eval'`.

Typing: tsconfig keeps the DOM lib; the worker casts `self` to the two members it uses
(`postMessage`, `onmessage`) rather than adding the conflicting WebWorker lib.

## 6. Edge cases

- Second tab: `busy` message; when the first tab closes, the second opens without a reload.
- React StrictMode mounts twice in dev: the client is a module singleton, so one worker per
  page; otherwise the page would block itself.
- Same file imported twice: one row; its import order stays the first import's (STO-01).
- Empty vault: recompute runs on no files and writes an empty result with its version.
- A stored file the new parser rejects: left out, listed, panel shows the count.
- Vault newer than the app (an old cached page): refused, nothing written.
- Failed migration: the vault stays at the last good version; `failed` shows the error.
- Pipeline throws: previous working DB stays; the panel shows the error.
- Tab closed during recompute: the transaction rolls back; the next start sees the old
  version and recomputes if it is stale.
- Answer whose facts no longer match a trip: the core's existing items (CLS-13, VEH-03,
  DIST-09); storage never drops it.
- Persistence denied (Chrome without engagement) or prompted (Firefox): shown as is.
- Quota exceeded on a write: SQLite throws, the transaction rolls back, the error is shown
  (relevant from #146 on).

## 7. Test plan

Helper tests/helpers/memoryDb.ts: one `sqlite3InitModule()` per test file, a fresh
`new sqlite3.oo1.DB(':memory:')` per test. Fixtures: the existing synthetic
`SRC-01-valid-day.json` and `SRC-03-normal.csv` (as tests/core/pipeline.test.ts:7); no new
fixture files.

tests/storage/vault.test.ts:
- `STO-04 from empty`: `migrateVault` on an empty DB sets `user_version` to the number of
  migrations and creates `raw_source`, `answer`, `setting`; a second run changes nothing.
- `STO-04 failing step` (critical failure path): two toy migrations, the second invalid
  SQL; it throws, `user_version` is 1, nothing of step 2 exists.
- `STO-04 newer vault`: `user_version` above the list throws and changes nothing.
- `STO-01 dedupe`: the same SHA-256 twice stores one row.
- `STO-02 key`: the same kind and key replaces (one row, larger `seq`); a different key adds.

tests/worker/recompute.test.ts:
- `STO-02 answer survives recompute` (main path): store both fixture files, `timeZone`
  `UTC`; `startStorage` computes; take the first drive trip; `putAnswer('categories',
  { start, end, category: 'personal' })`; `recompute`: that trip is `personal`, confidence 1,
  evidence CLS-13. Then write an old `pipeline_version` into work meta and `startStorage`
  again: it recomputes (`computed_at` changes), the trip is still `personal`, the vault
  answer row is unchanged. SEG-01 (`checkTimeline`) holds on the item rows.
- `STO-03 reset drops everything`: a stray table and a wrong version in work; after
  `startStorage` the stray table is gone and the version is current.
- `STO-03 empty vault`: zero items, meta written.
- `STO-01 rejected file`: a `timeline` row holding invalid JSON is listed in `rejected`; the
  other files still run.
- Round trip: the stored items, parsed back, deep-equal `runPipeline`'s items (no value lost
  to JSON).

Not unit-tested (browser only), checked by hand in `npm run preview` on a phone and a
desktop: the panel appears; Recompute works; after a reload "last computed" is kept; a
second tab shows the message and opens when the first closes; the persistence line shows.
The build output contains the worker and `sqlite3.wasm`.

Golden impact: none. `npm run golden` does not read storage or `PIPELINE_VERSION`.

## 8. Open questions

None for Kirill. Nothing contradicts DECISIONS.md, and every user-visible part (status panel,
persistence line, second-tab message, Recompute button) is what issue #143 asks for. One
choice made here within the issue: the second tab waits and opens by itself when the first
closes, instead of asking for a reload.

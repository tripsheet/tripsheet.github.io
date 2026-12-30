# 0021 — Vault export and import, full backup and restore

Issue #144. Roadmap phase 3. Decisions read: D-08, D-12, D-15, D-21, D-31, D-47.
Rules: STO-05 to STO-08 (new); STO-03 gains "after an import or restore". VEH-06 unchanged.
Two questions for Kirill (section 8); the issue is labeled `needs-decision`.

## 1. Context

Design 0020 stores raw sources and the vault in `/vault.sqlite3` and the working DB in
`/work.sqlite3`, all inside one browser. ARCHITECTURE.md (Data layers, Known limits) already
promises a small vault JSON, a full backup zip of vault and raw sources, and an export reminder.
Today nothing leaves the browser, so a cleared browser or a new phone loses every answer.

What v1 did: a server-side SQLite file, so no export existed. Its odometer CSV import and export
(T8.2) is dropped: "the vault export round-trips readings" (LEGACY_MAP.md:221). v1 could not be
read in this session (no access); nothing here depends on its code.

## 2. Goal and non-goals

Goal: export the vault as one JSON file; make a full backup (zip of vault and raw sources);
import either one back, all or nothing; recompute after; remind the user to export.

Non-goals: sync or cloud; merging two vaults (Q1); v1 import (#145); compression of the
backup; backup reminders (the user keeps the original source files); vehicles and odometer
readings (not built; section 5 says how VEH-06 joins). API keys: nothing to exclude, because
they never enter `/vault.sqlite3` (D-31, design 0020), and the export is an allowlist of tables.

## 3. Rules

Exact text in docs/spec/RULES.md. In short:

- **STO-05** Vault export: one JSON file with the schema version and an allowlist of tables
  (`answer`, `setting`), rows as stored. No raw sources, no export state, no secrets.
- **STO-06** Vault import: untrusted file, strict checks; rows loaded into an in-memory DB built
  by the migrations up to the file's schema, then migrated forward; answers checked by kind, shape
  and recomputed key; one transaction; recompute after. Newer schema refused.
- **STO-07** Full backup: store-only zip of `vault.json`, `sources.json` and `sources/<sha256>`;
  restore checks CRC-32 and SHA-256, replaces raw sources and vault in one transaction, then
  recomputes.
- **STO-08** Export reminder: a change mark kept by triggers, last export time; due when changed
  and never exported or 7+ days since.
- **STO-03** also recomputes after an import or restore.
- **VEH-06** already says "a vault import is all or nothing"; STO-06 names where it runs.

## 4. Data

### Vault, migration 2 (not exported)

```sql
CREATE TABLE export_state (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  changed     INTEGER NOT NULL CHECK (changed IN (0, 1)),
  exported_at INTEGER                     -- epoch ms UTC; NULL = never
) STRICT;
INSERT INTO export_state SELECT 1, EXISTS (SELECT 1 FROM answer) OR EXISTS (SELECT 1 FROM setting), NULL;
-- for t in (answer, setting), for op in (INSERT, UPDATE, DELETE):
CREATE TRIGGER answer_changed_insert AFTER INSERT ON answer BEGIN UPDATE export_state SET changed = 1; END;
-- ... six triggers in all
```

Why triggers: every write path (putAnswer today, the review queue and vehicles later) marks
the change by construction. A table that joins the export allowlist gets its three triggers in
the same migration; a test checks that every allowlisted table has them.

Why a table and not `setting` rows: settings are exported, and the export state must not be.

### Vault JSON (STO-05)

```json
{ "format": "tripsheet-vault", "schema": 2, "exportedAt": 1765400000000,
  "tables": {
    "answer":  [ { "kind": "categories", "key": "1765..../1765....", "json": "{\"start\":...}" } ],
    "setting": [ { "key": "timeZone", "json": "\"America/New_York\"" } ] } }
```

- Rows are table rows: column name to stored value. `answer` is in `seq` order without `seq`
  (array order is save order); `setting` is in `key` order.
- Generic rows, not a per-kind format, so an old file is loaded by the old schema's own SQL
  and upgraded by the same migrations (no second upgrade mechanism).
- Allowlist in code: `EXPORTED_TABLES = [{ name: 'answer', orderBy: 'seq', omit: ['seq'] },
  { name: 'setting', orderBy: 'key', omit: [] }]`.

### Full backup zip (STO-07)

| Entry | Content |
| --- | --- |
| `vault.json` | the STO-05 export |
| `sources.json` | `{ "format": "tripsheet-sources", "sources": [ { "kind", "fileName", "sha256", "bytesSha256", "importedAt" } ] }`, import order; `sha256` is the file id (the original file's hash, SRC-05), `bytesSha256` the hash of the stored bytes (they differ for an SMS copy, SRC-09) |
| `sources/<sha256>` | the raw source's bytes as stored |

Store-only (method 0), ASCII names, DOS time fixed at 1980-01-01 (no clock; the same vault gives
the same bytes), no zip64. It opens in any zip tool. No dependency: CRC-32, writer and reader are
about 150 lines in src/storage/zip.ts, and a dependency would need its own security review (D-08).
Entry names use the SHA-256, never the untrusted file name.

### Answer shapes (STO-06), checked at the current schema

Own keys exactly as listed (`?` optional); times are integers (epoch ms), `start <= end`;
positions are `{lat, lng}` with lat in -90..90, lng in -180..180; strings have no length cap (the 16 MB file limit bounds them, so every exportable vault round-trips).

| kind | fields |
| --- | --- |
| categories | start, end, category in `CATEGORIES` (src/core/golden.ts) |
| drives | start, end, answer in own_car, taxi, other |
| halts | start, end, position, answer in traffic, stop |
| stretches | start, end, fileId (64 lowercase hex) |
| gas | start, end, position, placeId (string or null) |
| flexMarks | start, end |
| clock | epoch, lat, lng (numbers), offsetMs (integer or null) |
| notHome | lat, lng |
| venues | store (string), position |
| labels | id, kind (home, work, flex_station, other), name, center, radius (> 0), until? (integer) |

A new answer kind adds a line here and in design 0020's key table.

### Status and messages

`StorageStatus` gains `exportedAt: number | null` and `changedSinceExport: boolean`.

```ts
type StorageRequest = { id: number } & (
  | { type: 'recompute' } | { type: 'exportVault' } | { type: 'backup' }
  | { type: 'import'; bytes: ArrayBuffer });            // bytes transferred
type StorageReply =
  | { id: number; ok: true; status: StorageStatus; parts?: ArrayBuffer[] }   // parts transferred
  | { id: number; ok: false; error: string };
```

One `import` request: the worker tells a zip (`PK\x03\x04`) from JSON by the first bytes.

### Code

```
src/storage/vault.ts       + migration 2, readExportState, markExported
src/storage/vaultFile.ts   EXPORTED_TABLES, exportVault(vault, now) -> string,
                           loadVaultFile(sqlite3, text) -> temp DB at current schema (checked),
                           replaceVault(vault, temp, now), exportDue(changed, exportedAt, now)
src/storage/zip.ts         crc32, writeZip(entries) -> ArrayBuffer[], readZip(bytes) -> entries
src/storage/backup.ts      makeBackup(vault, now) -> ArrayBuffer[], checkBackup(sqlite3, bytes)
src/storage/opfs.ts        openDatabases also returns sqlite3 (for the temp DB)
src/worker/transfer.ts     importFile(vault, work, sqlite3, bytes, now): detect, check, apply, recompute
src/worker/storage.worker.ts  requests run through one promise chain (SHA-256 is async)
src/worker/protocol.ts, client.ts   new requests; client.importFile(file), exportVault(), backup()
src/app/StoragePanel.tsx   three buttons, last-export line, reminder; download and file pick
```

## 5. Algorithm

**Export vault** (worker): read `user_version`; for each allowlisted table select its columns
minus `omit`, ordered by `orderBy`; `JSON.stringify` the envelope with `exportedAt = now`.
The vault is marked exported only when the user says the file was saved (D-120, STO-08). Reply with the UTF-8 bytes as one part.
The page saves `tripsheet-vault-YYYY-MM-DD.json` (local date) through a Blob URL and an
`<a download>`, then revokes the URL.

**Backup** (worker): the same vault JSON, the manifest from `readRawSources` (import order),
each source's bytes; `writeZip` returns the headers and the data as separate parts, so the
bytes are not copied a second time. Refused if the total would pass 4 GiB (zip32). The page
saves `tripsheet-backup-YYYY-MM-DD.zip` from `new Blob(parts)`. Marked exported like the vault JSON.

**Import** (page): file picker (`.json,.zip`); refuse files over 4 GiB before reading; read
`file.arrayBuffer()`; send it. The page never parses the file.

**Import** (worker), all checks before any vault write:

1. Zip magic: go to restore. Otherwise vault JSON: at most 16 MB, strict UTF-8, `JSON.parse`.
2. Envelope: exactly `format`, `schema`, `exportedAt`, `tables`; `schema` integer. Above the
   app's: the newer-version message. Below 1: damaged.
3. Temp DB: `new sqlite3.oo1.DB(':memory:')`; `migrateVault(temp, VAULT_MIGRATIONS.slice(0, schema))`.
   `tables` must hold exactly the allowlisted tables that exist in temp; each row exactly the
   table's columns from `PRAGMA table_info` (minus `omit`), values string, finite number or null.
   Insert rows in order (column names come from the DB, never the file). STRICT, CHECK and
   UNIQUE constraints reject the rest (a duplicate kind and key fails here).
4. `migrateVault(temp)`: now at the current schema.
5. Semantic checks on temp rows: answer kind known; `JSON.parse(json)`; shape (section 4);
   `answerKey(kind, value) === key`. Setting key known (`timeZone`: a string that
   `Intl.DateTimeFormat` accepts). Unknown kind or setting key: the newer-version message
   (a newer app can add them without a migration, design 0020). VEH-06: see below.
6. One vault transaction: Q1 (a): if the vault has any answer or setting and the request has no `replace`, write
   nothing and reply with `confirm`; else delete answers and settings; insert temp's rows in `seq` order with `json` written as
   `JSON.stringify(value)`; `changed = 0, exported_at = now` (this browser now equals a file
   the user holds). Raw sources untouched.
7. `temp.close()` always. Then `recompute` (STO-03).

**Restore** (worker):

1. `readZip`: find the end record, read the central directory; every entry method 0, no
   encryption bit, sizes below 4 GiB, data inside the file; names exactly `vault.json`,
   `sources.json` and one `sources/<sha256>` per manifest row, no duplicates. CRC-32 of each
   entry must match. Entries are `subarray` views, not copies.
2. Manifest: strict shape; `kind` in STO-01's kinds; `fileName` a non-empty string;
   `sha256` 64 lowercase hex, unique; `bytesSha256` 64 lowercase hex; `importedAt` an integer >= 0.
3. `crypto.subtle.digest('SHA-256', bytes)` per source must equal its `bytesSha256`.
4. `vault.json` through import steps 1 to 5.
5. One vault transaction: Q1 (a): the same check, also over raw sources; else delete raw sources and insert them
   from the manifest in manifest order with their `importedAt` (STO-01's import order
   is kept); then import step 6.
6. Recompute. If it throws, the restored vault stays and the error is shown (the file was valid;
   a pipeline failure is not a damaged file), exactly as at startup.

**VEH-06 now.** The vault has no odometer table, so there is nothing to check and no hook is
built. The vehicles PR adds `odometer_reading` to the allowlist, and its VEH-06 check to step 5
with a test, so a reading that breaks monotonicity refuses the whole import.

**Messages** (fixed text, never the file's content; D-21, CLAUDE.md rule 7):

- "This file is not a Tripsheet vault export or backup."
- "This file was saved by a newer version of Tripsheet. Reload the page to get the new version."
- "This file is damaged or was changed (answer 12: its key does not match its contents).
  Nothing was imported." The parenthesis names table, row number and check only.
- "This backup was compressed by another program. Use the original backup file."
- "This file is larger than Tripsheet can import." (JSON over 16 MB, any file over 4 GiB)
- Confirmation (Q1 a, plain text, `window.confirm`): "This browser already holds Tripsheet data:
  N answers, M settings[, K files]. Importing replaces them with the file's: ... <changes
  wording> Replace?"

**Reminder (STO-08)**: `exportDue = changed && (exportedAt === null || now - exportedAt >= 7 days)`,
computed on the page from the status and `Date.now()`. Why 7 days: a week is the review period
(D-28), so at most a week of answers is at risk; why only when changed: no nagging over an
unchanged vault.

**Panel** (text only), added to the 0020 panel:

- "Vault last exported: never" or the local time, plus ", changed since" when changed.
- When due: "Your answers or settings changed since the last export. Export the vault to keep a
  copy." (`role="status"`), and the same text with an "Export vault" button as a banner at the top of
  the home screen while due (Q2 b).
- Buttons "Export vault", "Download full backup", "Import vault or backup"; while running,
  "Exporting…" or "Importing…"; errors as text.

**Worker order**: requests run one after another through a promise chain, so the async SHA-256
of a restore never interleaves with another request.

Cost: export reads a few hundred KB at most. Backup and restore hold all raw bytes once in
worker memory, like recompute already does (design 0020); a year of dashcam files (about nine
files of 63 MB, SOURCES.md) is a few hundred MB, checked on Kirill's phone.

## 6. Edge cases

- Empty vault: exports empty tables; round-trips.
- File at an older schema (schema 1, before `export_state`): loads through migration 1 only,
  then migration 2 runs on the temp DB. This is a real path today, tested.
- Same kind and key twice in a file: UNIQUE fails, damaged, nothing written.
- Key that does not match the answer (hand-edited file): damaged.
- `__proto__` or other unknown kind: newer-version message; never reaches the pipeline.
- Extra top-level field, extra column, missing column, wrong value type: damaged.
- Not UTF-8, truncated zip, CRC mismatch, SHA-256 mismatch, extra or missing entry: damaged.
- Zip re-made by an OS tool (deflate): the compressed message.
- A restored source the current parser rejects: restored anyway, listed by STO-01.
- Tab closed or quota exceeded during the transaction: rolls back; nothing changed.
- Recompute fails after a restore: vault kept, error shown, Recompute button stays.
- Export downloaded but the user cancels saving: the app asks "Was the file saved?" and only "Yes"
  marks the vault exported (D-120, issue #534; STO-08).
- Import into a vault with data: confirmed, then replaced (Q1 a); never merged.

## 7. Test plan

Synthetic data built in the tests (no new fixture files); sources from the existing
`SRC-01-valid-day.json` and `SRC-03-normal.csv`. Fixed `now`.

tests/storage/vaultFile.test.ts:
- `STO-05/06 round trip` (main path): answers of every kind plus `timeZone`; export, import into
  a fresh vault, export again: the same string; `readVaultInputs` equal.
- `STO-06 older schema`: a vault built with `VAULT_MIGRATIONS.slice(0, 1)` and one answer,
  exported at schema 1, imports into the current vault; the answer is there.
- `STO-06 newer schema`: refused with the newer message; vault unchanged.
- `STO-06 malformed` (critical failure path): a table of bad files (not JSON, wrong format, extra
  field, extra column, unknown kind, key mismatch, bad `json`, wrong category, duplicate key,
  over 16 MB); each throws its message and the vault's export and `export_state` are unchanged.
- `STO-06 non-empty vault`: needsConfirm and unchanged; with `replace` the vault equals the file.
- `STO-08`: `putAnswer` sets the mark; "Yes" after an export clears it and sets the time (D-120); import clears it;
  every allowlisted table has insert, update and delete triggers; `exportDue` at 6 and 7 days,
  never exported, unchanged.

tests/storage/zip.test.ts: CRC-32 of `123456789` is `cbf43926`; write then read gives the same
entries; a method-8 entry, a bad CRC and a truncated file are refused.

tests/worker/transfer.test.ts:
- `STO-07 restore` (main path): two sources and an answer; backup; restore into a fresh vault and
  work DB: raw source rows equal (kind, name, SHA-256, import time, bytes), answers equal,
  recomputed items equal the original items, SEG-01 (`checkTimeline`) holds.
- `STO-07 SHA-256 mismatch` (critical): a manifest SHA-256 changed; refused, vault and work unchanged.

By hand in `npm run preview`, phone and desktop: export, backup and import work; the backup opens
in the OS zip tool; the reminder line appears and clears after "Yes" (D-120); no CSP violation.

Golden impact: none. Security review of the PR (D-08: storage and file input).

## 8. Open questions

**Q1. Importing into a browser that already has data** (STO-06, STO-07; user-visible: data can
be lost). Answered 2026-12-10: (a).
- (a) Replace: after a confirmation that says what will be replaced (counts of answers and
  files, and whether this browser changed since its last export), the file replaces everything.
- (b) Merge: the file's answers are added; for the same answer the file wins (or this browser
  wins); raw sources merged by SHA-256.
- (c) Offer both.

Recommendation: (a). "Restore" means the data comes back as it was; two merged histories can
mix answers in a way nobody chose, and save order ("latest wins", STO-02) loses meaning across
two devices.

**Q2. Where the export reminder shows** (STO-08). Answered 2026-12-10: (b). When is settled here (changed, and 7 days or
never exported; Kirill may change the 7).
- (a) Only the line in the storage panel.
- (b) Also a banner at the top of the home screen with an "Export vault" button, until exported.
- (c) A banner on every screen.

Recommendation: (b): seen without hunting for it, quiet once exported.

Affected parts: STO-06 and STO-07 (non-empty vault), STO-08 (placement), StoragePanel.tsx.

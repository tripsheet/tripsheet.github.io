# 0031 — Compressed raw sources

Issue #179 (feature). Decision D-58 (Kirill, 2026-12-12, both as recommended). Decisions read:
D-12, D-13, D-45, D-48, D-49, D-53, D-54, D-55, D-56. Rules changed: STO-01, STO-03, STO-07,
STO-11, SRC-09, SRC-11. New rule: STO-12. Vault schema goes from 2 to 3. `PIPELINE_VERSION` does
not change. No new dependency, no new host.

## 1. Context

Raw sources are stored as plain bytes in the vault's `raw_source.bytes` (src/storage/vault.ts:15-22).
Dashcam files are about 60 MB per two months, so three years come to about a gigabyte in the
browser, and full backups (STO-07) grow the same way. The files are repetitive text: a synthetic
dashcam file went from 54 MB to 8.5 MB with gzip.

Today:

- Import stores the file (or SRC-09's or SRC-11's copy) with `addRawSource`
  (src/worker/import.ts:150). SRC-11's version-1 upgrade rewrites it with `replaceRawSourceBytes`
  (import.ts:153-163); STO-09's trim does the same (src/worker/recompute.ts:131-158).
- Recompute reads rows one at a time (`forEachRawSource`, vault.ts:85-97) and decodes each with a
  fatal `TextDecoder` (recompute.ts:67-75). The whole thing is synchronous.
- STO-03 records each source as `sha256:length(bytes)` (recompute.ts:57, 89).
- A backup loads every row, hashes each (`bytesSha256`) and zips them stored, uncompressed
  (src/storage/backup.ts:25-38). Restore checks each entry's SHA-256 against `bytesSha256`
  (backup.ts:72-74).

v1 kept uploaded files on a server as they were; a code search of v1 for `gzip` and `compress`
finds nothing, and no v1 stage or test covers storage size. LEGACY_MAP.md does not change.

Node 22 (the test runtime, vitest `environment: 'node'`) has `CompressionStream`,
`DecompressionStream` and `TextDecoderStream` as globals, as every current browser does. A truncated
gzip stream rejects with a `TypeError` (checked).

## 2. Goal and non-goals

**Goal.**

1. Every raw source row holds its stored bytes gzip-compressed. Lossless: they decompress to
   exactly what STO-01 stores today, so D-12 holds.
2. Rows stored before this change are compressed once at startup, safely (D-58 (1)).
3. A full backup holds the compressed bytes and still proves every entry (D-58 (2)).
4. Browser storage actually shrinks: the vault file gives back the freed space.

**Non-goals.** No change to what is stored (which bytes, copies, cutoffs), to file ids (SRC-05),
to parsing or to any pipeline output. No compression of the vault export (STO-05, small) or the
working DB. No zip compression (entries stay method 0). No other codec, no level setting.

## 3. Rules

**STO-12 (new).** Compressed raw sources (D-58; issue #179).

> Every raw source row has an `encoding`, `none` or `gzip`, and a `size`, the byte length of its
> stored bytes uncompressed. Stored bytes are what STO-01 stores; a `gzip` row holds them
> compressed by the browser's gzip `CompressionStream`. Every write of stored bytes (import,
> SRC-11's upgrade, STO-09's trim, the restore of an older backup, the migration below) writes a
> `gzip` row, and only after the compressed bytes were decompressed again and matched the input
> byte for byte; a mismatch stores nothing. Recompute and every other reader decompress a row as a
> stream into the text its parser gets (UTF-8, fatal); a row that does not decompress is left out
> of the run and listed (STO-01) with "The stored copy of this file is damaged and cannot be read."
> Migration (D-58 (1)): vault schema 3 adds the two columns (existing rows `none`, `size` their
> length). At startup, after STO-04 and unless STO-11's mark is there, every `none` row is
> compressed, in import order, each in its own transaction; a tab killed in the middle leaves each
> row whole, either `none` or `gzip`, both valid, and the next start goes on. The pass runs under
> STO-11's run mark. While it runs, the storage panel shows "Compressing stored files: n of m".
> After it, when free pages are at least half of the vault file and at least 32 MiB, the vault is
> vacuumed so the browser gets the space back (whatever freed it).

**STO-01 (changed).** "the bytes as imported" becomes "the bytes as imported, kept compressed
(STO-12)". "Raw sources are never edited or cut again" gains: "compressing a row (STO-12) is not an
edit: its bytes decompress to the same stored bytes".

**STO-03 (changed).** "each with its stored byte length" becomes "each with its stored byte length
(STO-12's `size`, uncompressed, so compressing a row changes nothing here)".

**STO-07 (changed).** Backup and restore:

> `sources.json` is `{"format": "tripsheet-sources", "encoding": "gzip", "sources": [...]}` and
> each `sources/<sha256>` entry holds the row's gzip bytes (D-58 (2)); a `none` row is compressed
> for the backup (STO-12). `bytesSha256` stays the SHA-256 of the stored bytes uncompressed. Making
> a backup decompresses each row as a stream, one at a time, to compute it; a row that does not
> decompress stops the backup with "The stored copy of <file name> is damaged; no backup was
> made." Restore accepts the manifest with `"encoding": "gzip"` (entries compressed) or without it
> (a backup made before design 0031: entries uncompressed). Each entry must give bytes, after
> decompression for a gzip backup, whose SHA-256 is its `bytesSha256`; a gzip entry that does not
> decompress, or passes 512 MiB decompressed (the entries of one backup together: 2 GiB), is refused. For a DoorDash or dashcam file, which is
> stored as the file itself, `bytesSha256` must equal `sha256`, so the entry provably gives back
> the original file (SRC-05); an SMS or Timeline copy is proven against its `bytesSha256` (SRC-09,
> SRC-11). Every restored row is stored `gzip`: entries of an older backup are compressed during
> the checks, before the one transaction.

**STO-11 (changed).** "reads the raw sources one at a time and keeps only the parsed result of
each, not its bytes" gains "(a row's compressed bytes are decompressed as a stream into its text;
neither is kept once parsed, STO-12)". Its mark also covers STO-12's startup pass and vacuum.

**SRC-09 (changed).** "Stored raw source: the file as imported ..." gains "(kept compressed,
STO-12)".

**SRC-11 (changed).** "and stored as a compact copy" gains "(kept compressed, STO-12)".

## 4. Data

Vault migration 3 (appended to `VAULT_MIGRATIONS`, STO-04):

```sql
ALTER TABLE raw_source ADD COLUMN encoding TEXT NOT NULL DEFAULT 'none'
  CHECK (encoding IN ('none', 'gzip'));
ALTER TABLE raw_source ADD COLUMN size INTEGER NOT NULL DEFAULT 0;
UPDATE raw_source SET size = length(bytes);
```

- `RawSource` gains `encoding: 'none' | 'gzip'` and `size: number`. `bytes` is the row as stored
  (compressed for `gzip`).
- `addRawSource` takes `encoding` and `size`; both default to `none` and `bytes.length`, so tests
  that insert plain rows keep working. `replaceRawSourceBytes` and `supersedeRawSources` write
  `bytes`, `encoding = 'gzip'` and `size` together.
- STO-03's record becomes `sha256:size` (recompute.ts:89 reads `size`, not `length(bytes)`).
  Migration 3 sets `size` to today's length, so no working DB turns stale on update.
- Backup manifest: one new top-level key, `"encoding": "gzip"`. The five fields per source are
  unchanged. Entry names are unchanged.
- Vault export (STO-05): unchanged; it never held raw sources.
- Nothing in src/core changes.

One new module, src/storage/gzip.ts (worker-side, Web APIs only, runs in Node):

- `pack(bytes): Promise<Uint8Array>` — gzip through `CompressionStream`, then decompress the result
  as a stream and compare each chunk with `bytes` at its offset, and the total length. Throws on any
  difference.
- `unpackText(row): Promise<string>` — `none`: today's fatal decode. `gzip`: 16 KiB slices pulled into `DecompressionStream`
  (not `Blob.stream()`), each chunk counted against `row.size` before it is decoded (fatal UTF-8), the parts joined; more than
  `size`, or a different total, is an error.
- `unpackDigest(gz, cap): Promise<{ sha256; size }>` — decompress as a stream into the incremental
  `Sha256` (src/storage/sha256.ts), counting bytes, stopping past `cap`. Nothing is kept.

## 5. Algorithm

**Import** (addSource). As today up to the parse. Then, only when the id is not stored yet (or for
the SRC-11 upgrade), `pack(stored)` and store the row as `gzip` with `size = stored.length`. A
throw from `pack` refuses the file with the existing "could not be read" text; nothing is stored.
The upgrade reads the old copy with `unpackText`.

**Recompute** (STO-03, STO-09). `load` lists rows without bytes (id, kind, name, file id, time, size,
encoding), then for each: read its bytes by id, `unpackText`, parse, drop both. Reading by id keeps
no SQLite statement open across an `await`. A decompress or UTF-8 failure lists the file as
rejected (STO-01). STO-09's trim reads the candidate with `unpackText` and packs its
positions-only copy before the vault transaction. So `recompute`, `recomputeAfterImport`,
`startStorage`, `finishImport`, `applyAnswer` and `importFile` become async; the worker already
runs requests one after another (storage.worker.ts:113-117).

Memory per file: the compressed bytes (about a sixth) plus the text, with one join of the text's
parts at the end. Today it is the uncompressed bytes plus the text. The uncompressed bytes are
never built whole on read.

**Startup** (startStorage):

1. `migrateVault` (adds the columns once).
2. If STO-11's mark is there: stop, as today.
3. If any row is `none`: set the mark; for each such id in import order: read the row, `pack`,
   `UPDATE raw_source SET bytes = ?, encoding = 'gzip' WHERE id = ? AND encoding = 'none'`
   (autocommit, one row per transaction); post `{ type: 'migrating', done, total }`. A row whose
   `pack` throws stays `none` and the pass goes on. Clear the mark.
4. If `PRAGMA freelist_count` ≥ half of `page_count` and the free pages are ≥ 32 MiB: `VACUUM`
   under the mark. The sahpool VFS truncates the file, so OPFS usage falls.
5. STO-03's check and recompute, as today.

Crash-safety: each row update and the vacuum are atomic in SQLite's journal. A killed tab leaves a
mix of `none` and `gzip` rows, both read correctly, and STO-11's mark, so the next start skips the pass, the vacuum and the
recompute and shows STO-11's notice; the pass goes on at the first start after "Recompute from scratch". A file that is too big
to compress can therefore never lock the app out. The vacuum runs only in a start whose pass compressed at least one row, and is
best effort: a vacuum that throws is skipped and the STO-03 check goes on.

Memory of the pass: one row's bytes plus its compressed copy at a time. That is less than
recompute needs for the same file (bytes plus text). Vacuum with `temp_store = MEMORY` builds its
copy in memory: the live data, now compressed.

**Backup.** For each row in import order: read it, `pack` it if `none`, `unpackDigest` for
`bytesSha256` (a failure stops the backup with the damaged-row message). Zip parts hold only the
compressed bytes, so the worker's memory and the file are several times smaller.

**Restore.** `checkBackup` as today, plus: the manifest has exactly `{format, sources}` or exactly
`{format, encoding: "gzip", sources}`; DoorDash and dashcam need `bytesSha256 = sha256`. Gzip
entries: `unpackDigest(entry, min(512 MiB, what is left of 2 GiB))` must give `bytesSha256`; a plain entry of an older backup is refused past the same limits before it is hashed and packed; the size it counts becomes the
row's `size`. Older entries: SHA-256 as today, then `pack`. Then the one transaction as today, all
rows `gzip`. Restore never holds more decompressed bytes than one chunk.

Time: gzip and gunzip are native and fast; the pack check roughly doubles the write time of an
import. The first start after the update does the whole vault once.

## 6. Edge cases

- Tab killed between two rows of the pass: rows stay valid, a mix of `none` and `gzip`; STO-11's mark is left, so the next start
  shows STO-11's notice and does not repeat the pass, and the pass resumes at the first start after "Recompute from scratch" (test).
- Tab killed while packing a huge row: STO-11 mark; next start skips the pass with the notice;
  "Recompute from scratch" clears the mark and the start after it tries again.
- A row whose `pack` check fails: stays `none`, read as today; retried each start.
- Same file imported twice: no `pack` for the duplicate (STO-01 ignores it anyway).
- SRC-11 version-1 upgrade of a `gzip` row, and of a `none` row from before the pass: both read
  through `unpackText`; the upgraded copy is written `gzip`.
- STO-09 trim of a `gzip` row: the record's byte length is the trimmed copy's `size`.
- Corrupted `gzip` row in the vault: recompute lists it as rejected; backup refuses with its name.
- Crafted backup: a gzip bomb stops at 512 MiB per entry and 2 GiB per backup, while it inflates (not the import limit of 128 MiB:
  SRC-11's upgrade joins an old copy's segments with a new read's positions, so a row can pass 128 MiB); a truncated gzip is refused; a DoorDash entry with
  `bytesSha256 ≠ sha256` is refused; `"encoding"` with any other value, or extra keys, is refused.
- Backup made before this change: restores, its entries compressed during the checks.
- Backup made by this version opened by an older tab: its manifest has three keys, so the older
  check refuses it as damaged; nothing changes. GitHub Pages serves the new version on reload.
- Gzip bytes differ between browsers: nothing depends on them; every hash is of the uncompressed
  bytes.
- Empty stored bytes: gzip of zero bytes is valid; `size` 0.

## 7. Test plan

Synthetic data only, made in the tests (tests/fixtures/synthetic/ holds no new file; a repetitive
dashcam text is built in code).

Main path:

- `tests/storage/gzip.test.ts`: `pack` then `unpackText` gives the input (ASCII and multi-byte
  UTF-8); `unpackDigest` gives the input's SHA-256 and length; a repetitive dashcam text packs to
  well under a quarter of its size.
- `tests/worker/import.test.ts`: an imported file is a `gzip` row with `size` its stored length;
  `unpackText` gives the stored text; STO-03's record is `sha256:size`. The SRC-11 upgrade and
  STO-09 trim tests read through `unpackText`.
- `tests/worker/recompute.test.ts`: a vault with one `none` and one `gzip` row of the same files
  computes the same result as two `none` rows.
- Startup pass: a schema-2 vault with plain rows → after `startStorage` every row is `gzip`, the
  texts are unchanged, no recompute ran because of it (`computedAt` kept), migrating events counted.
- `tests/worker/transfer.test.ts`: backup → restore round trip gives the same rows and texts; the
  manifest has `"encoding": "gzip"`; the zip is smaller than the texts.
- A backup in the old format (built in the test with plain entries) restores and its rows are
  `gzip`.

Critical failure path:

- Pass interrupted: compress only the first of two rows (fake a throw on the second), start again
  → both `gzip`, texts unchanged.
- STO-11 mark present at startup → no row is compressed.
- Restore refuses: a truncated gzip entry, a gzip entry whose content was changed (SHA-256), a
  DoorDash entry with `bytesSha256 ≠ sha256`, a bomb past the cap (cap passed small in the test),
  an unknown `encoding`. In each case the vault is unchanged.
- A damaged `gzip` row in the vault: recompute lists it as rejected with the fixed text; backup
  refuses with the file's name.

Golden impact: none. Pipeline output is byte-identical; `PIPELINE_VERSION` stays.

## 8. Open questions

None that block. Kirill decided both questions of the issue (D-58). Consequences he may notice,
which follow from those answers:

- The first start after the update takes longer, once, with "Compressing stored files: n of m".
- Unzipping a new backup gives gzip files, not the original exports (`gunzip` opens them); the
  originals stay with the user, as agreed.
- If that first start is killed by memory, it shows STO-11's existing notice, whose wording says
  "recompute"; it is not changed for this rare case.

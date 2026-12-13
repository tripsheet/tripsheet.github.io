# 0042 — Import source files from archives (zip, tar, tgz, gz)

Issue #214 (feature). Decisions read: D-08, D-12, D-53, D-58; D-65 (new, proposed). Rules: SRC-12
(new), SRC-10 and STO-10 (changed). No schema change, no new dependency, no new host.
Open questions: Q1 (listing of skipped files), Q2 (512 MiB per file inside an archive), section 8.

## 1. Context

Kirill: "Import files" should take source files packed in archives (zip, tgz), not only unpacked.
DoorDash's data download, for example, is a zip with many CSVs, a README and more.

Today SRC-10 refuses every zip with a pointer to "Import vault or backup" (`isZip`, `MSG_VAULT`,
src/worker/import.ts:21, 46, 67, 129). Gzip and tar are refused as not UTF-8 or not recognized.
src/storage/zip.ts reads only Tripsheet's own store-only backups (STO-07); it stays as it is.

v1 (`gtldd-parse`) was not reachable in this session, so its behavior is not cited. No LEGACY_MAP
row changes.

## 2. Goal and non-goals

Goal: a source file inside an archive imports exactly as if it was picked on its own: same
checks, same file id, same stored row, same results.

Non-goals: archives inside archives; zip64, split, encrypted zips; compression methods other than
stored and deflate; bzip2, xz, 7z, rar; storing the archive; restoring a backup from inside
another archive.

## 3. Rules

**SRC-12 (new).** Archives. Exact text in docs/spec/RULES.md. In short: recognized by magic bytes;
a Tripsheet backup zip keeps the pointer; the archive is listed and checked first, then each
regular file is imported through SRC-10 under the name `<archive>/<path>`; one level only; fixed
limits and messages; unrecognized entries are counted, not listed.

**SRC-10 (changed).** The archive check comes first, before the 128 MiB branch. A zip gets the
pointer only when it is a backup. The zip test leaves the large-file branch.

**STO-10 (changed).** One picked archive may give several lines; progress names the entry.

## 4. Data

No vault or working DB change. An entry is stored as any file (STO-01): its own SHA-256, kind and
bytes; `fileName` is `<archive name>/<path inside>`. Entries of one archive share one import time;
their order is archive order (rows are read `ORDER BY imported_at, id`,
src/storage/vault.ts:113).

Code (not core; src/core is untouched):

- `src/storage/archive.ts` (new). `listArchive(file, limits)` returns the entries or a whole-archive
  refusal; each entry is `{ path, size, stream(), arrayBuffer() }` or `{ path, refused }`.
  Limits are a parameter, so tests use small ones.
- `addSource` takes `Pick<Blob, 'size' | 'stream' | 'arrayBuffer'>` instead of `Blob`. A picked
  File and an archive entry are its two uses. An entry is never copied into a Blob: a 300 MB
  Timeline file inside a zip streams through SRC-11 as a picked one does.
- `src/worker/import.ts`: `importPicked` reads the first 512 bytes and sends an archive to
  `addArchive`, anything else to `addSource`. `readLarge` loses its zip test (now done before).
- Protocol: the `addSource` reply carries `sources: SourceResult[]`. `SourceResult` gains
  `{ fileName, outcome: 'skipped', count }` (the per-archive line). The `progress` event gains an
  optional `entry: { index, name }`.

## 5. Algorithm

**Recognize** (first 512 bytes of the picked file, never the name):

- `PK 03 04` or `PK 05 06`: zip.
- `1f 8b`: gzip.
- `ustar` followed by NUL or by two spaces and NUL at offset 257, with a valid header checksum:
  tar. The NUL rules out text that happens to hold "ustar" there (e.g. "Custard").
- Anything else: SRC-10 as today.

**List and check the whole archive first** (nothing is stored before this passes):

- Zip: find the end record in the last 64 KiB + 22 bytes (`Blob.slice`), read the central
  directory. Disk numbers not 0: split. A zip64 end record or locator: zip64. Root entries
  `vault.json` and `sources.json` both present: a backup, answer `MSG_VAULT`, stop. Names ending
  in `/` are folders, skipped. Per entry: encrypted (flag bit 0) or a method other than 0 or 8 or
  a size of `0xFFFFFFFF` is that entry's refusal.
- Tar: walk the 512-byte headers via `Blob.slice`; check each header's checksum. Regular files
  are type `0`, `7` or NUL; a pax `x` header's `path` and a GNU `L` header give the next file's long
  name; ustar `prefix` is joined to `name`. Every other type is skipped.
- Gzip: one pass through `DecompressionStream('gzip')`, which checks the CRC and length. Count
  the bytes; read the first 512 decompressed bytes: tar magic means tar.gz (walk the headers in
  the same pass), else a gzip of one file, listed under the archive's own name.
- Limits, checked while counting: at most 10 000 entries; at most 512 MiB per entry; at most 2 GiB
  of entry data per archive. A tar.gz or gzip is stopped while inflating.

**Import each regular entry, in archive order:**

1. Its first bytes say archive (any magic above): refused, archive inside an archive.
2. Otherwise `addSource(vault, "<archive>/<path>", entry, now)`: SRC-10 decides kind, size branch
   (over 128 MiB: SRC-11's stream), parser checks, cutoff, STO-01 storing.
3. The entry stream counts bytes and computes CRC-32 (zip). Too many bytes, a wrong total, a wrong
   CRC or a deflate error makes the stream fail with a fixed `ImportError` before it ends, so
   nothing of that entry is stored. A zip entry is `slice` of its data, through
   `DecompressionStream('deflate-raw')` for method 8, fed in 16 KiB slices as STO-12 does.
   A tar.gz entry is read in a second gzip pass (pass one only checked it).
4. Cancelling an entry (SRC-10 stops early) does not cancel the archive: the reader skips to the
   next entry.

Refusals that mean "not a source" (not UTF-8, not recognized) are counted, not listed. "Too
large" is listed: SRC-10 gives the same text to a Timeline export over its limits, which must not
be hidden. A `vault` JSON entry is listed with `MSG_VAULT`.

**Lines per archive:** each listed entry one line, then `<archive>: <n> other files were not
recognized and were skipped` when n > 0. With no listed entry at all, one refusal: "No Timeline,
DoorDash, dashcam or text-message file was found in this archive. Nothing was stored."

Cost: zip reads each entry once; tar.gz decompresses twice (check pass, import pass). At most
2 GiB per pass, bounded.

Why the check pass: gzip's CRC is at the end of the whole stream. Without it, a damaged tgz could
store an early entry with a flipped digit before the damage is found.

## 6. Edge cases

- Same file inside a zip and unpacked: same SHA-256, so the second is "already imported" and the
  row keeps the first name.
- Same entry twice in one zip: the second is "already imported".
- macOS zips: `__MACOSX/._*` entries are not UTF-8 or not recognized: counted as other files.
- Zip with a data descriptor (flag bit 3): sizes come from the central directory.
- Zip names: UTF-8 when flag bit 11 is set, else read as Latin-1. Names are text only (rule 7).
- Empty zip (`PK 05 06` only): the "no file found" refusal.
- A backup zip inside a tgz: archive inside an archive (restore takes the zip itself).
- Multi-member gzip: browsers may differ (Node reads every member). Both passes use the same
  decompressor, so the check and the import always agree.
- Name longer than 1024 characters: first 500 and last 500 characters joined by `...`.
- Overlapping zip entries (a known bomb shape): bounded by the 2 GiB total.
- A picked file over 4 GiB that is a zip: refused as zip64 (no 32-bit directory can reach it).

Fixed messages (every one ends "Nothing was stored."):

- Archive: "Tripsheet cannot read this archive (<what>). Unpack it and import the files inside.",
  `<what>` one of: damaged, a zip64 archive, a split archive, more than 10 000 files, more than
  2 GiB unpacked.
- Entry: "This is an archive inside the archive. Unpack it and import the files inside."; "This file is compressed with a method Tripsheet cannot read. Unpack the archive and
  import the file itself."; "This file is password-protected. Unpack the archive and import the
  file itself."; "This file is damaged inside the archive."; "This file is larger than Tripsheet
  reads from an archive (512 MiB). Unpack the archive and import the file itself."

## 7. Test plan

All archives are built inside the tests (no binary fixtures): `writeZip` for stored entries;
handmade headers plus `CompressionStream('deflate-raw')` for deflate; tar headers by hand;
`CompressionStream('gzip')` for gz. Contents reuse tests/fixtures/synthetic/SRC-03-normal.csv,
SRC-01-valid-day.json and DIST-10-dashcam.json.

tests/storage/archive.test.ts:
- zip stored + deflate, tar, tar.gz, gz: each yields the original bytes and paths.
- pax `path`, GNU `L`, ustar prefix; a folder and a symlink are skipped.
- wrong CRC, method 12, encrypted: that entry refused, the others read.
- zip64 end record, split zip, more entries than the limit: whole archive refused.
- Bomb: a deflate entry declaring 1 KiB that inflates to more stops at the limit (small test
  limits).
- tar.gz with its last byte changed: refused in the check pass.

tests/worker/import.test.ts:
- Main path: zip with the DoorDash CSV, a README.html and an image: one "added" line named
  `x.zip/orders.csv` and "2 other files were not recognized"; importing the CSV unpacked after
  is "already imported".
- Critical failure: a damaged tar.gz holding a valid CSV stores nothing.
- Backup zip: `MSG_VAULT`; empty zip and an archive of images: the "no file found" refusal.
- Nested zip inside a zip: refused, listed.
- A Timeline entry over the (test) large limit goes through SRC-11's stream.

Golden impact: none. The same bytes give the same ids and results.

## 8. Open questions

**Q1. How to list files inside an archive that are not sources?** A DoorDash download holds many
CSVs and a README.
- (a) One summary line per archive: "<n> other files were not recognized and were skipped".
- (b) Every skipped file on its own line, with its reason.

Recommendation: (a). The list stays short on a phone, and nothing that counts toward a deduction
is hidden: every recognized or refused source still gets its own line. Built with (a); a switch to
(b) touches only the lines in the import panel. Affects SRC-12, STO-10.

**Q2. 512 MiB per file inside an archive.** A Timeline export picked on its own has no size limit
(D-53 (2)). Inside an archive the limit stops decompression bombs; a bigger file is refused with a
message to unpack it and import it directly. Recommendation: keep 512 MiB (the same limit as a
backup entry, STO-07). Affects SRC-12.

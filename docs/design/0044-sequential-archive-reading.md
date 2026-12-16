# 0044 — Read archives in one sequential pass

Issue #221 (bug, P2). Decisions read: D-08, D-65. Rules: SRC-12 and STO-10 (changed). No schema
change, no new dependency, no new host. Open questions: none (Kirill approved both parts in chat,
2026-12-16).

## 1. Context

On Android Chrome an archive imports in minutes (about 4 minutes per zipped dashcam file, about 5
for a zipped Timeline export); the same files unpacked import fast. While a dashcam file inside an
archive is read, the import shows only `Storing ...`.

Cause: src/storage/archive.ts reads the picked file through many small random-access reads,
`Blob.slice(at, at + 16 KiB).arrayBuffer()`, awaited one after another: `sliced` (line 80, every
zip entry and every gzip pass), `blobBytes` (line 275, both tar passes) and the local header slice
in `zipEntries` (line 492). A picked file on Android is usually a content URI that cannot seek, so
each slice may read from the start of the file: the cost grows with the square of the size. A
plain file is read with one `arrayBuffer()` or one `stream()`. On desktop (synthetic data) the
archive costs about 1 s per 60 MB, so the fix must be checked on a phone.

Progress: `importPicked` (src/worker/import.ts:246) passes `onProgress` only to SRC-11's stream,
so only an entry over 128 MiB shows a percentage.

v1 has no archive import (design 0042), so there is nothing to cite. No LEGACY_MAP row changes.

## 2. Goal and non-goals

Goal: an archive reads in about the time of its unpacked files, with a percentage for every
archive.

Non-goals: dropping the check pass of a gzip or tar (SRC-12 checks the whole archive before
storing anything); any change to entries, names, file ids, refusals, messages or limits, apart
from the two zip cases in section 6.

## 3. Rules

**SRC-12 (changed).** Every pass over an archive's bytes is one sequential read of the file. The
only reads at an offset are the first 512 bytes and a zip's end record and central directory. A
zip's entries are read in the order of their local headers in the file; that is "archive order"
for a zip (normally the central directory's order). A zip entry whose local header starts before
the end of the previous entry's data is refused on its own as damaged. An entry the import stops
reading early is skipped to its end without being decompressed.

**STO-10 (changed).** For an archive, progress is the share of the archive's own bytes read so far
in the current pass: "Checking <label>, N%" in the check pass of a tar, gzip or tar.gz, "Reading
<label>, N%" in the pass that imports. Once an entry's bytes are read, "Storing <label>, file i:
<name>" while it is checked and stored. Inside an archive, SRC-11's percentage of an entry is not
shown. Plain files as today.

## 4. Data

No vault, working DB or core change. Code:

- `src/storage/archive.ts`. `sliced` and `blobBytes` go. A new `fileStream(file, onRead)` reads
  `file.stream()` once and re-cuts each chunk into pieces of at most 16 KiB (`subarray`, no copy),
  counting the bytes it hands on. Every pass reads it through the existing `streamBytes`, so tar,
  tar.gz, gzip and zip share one reader. `listArchive` gains an optional
  `onProgress(read, size, checking)`; its `file` needs only `size`, `slice` and `stream`.
- `src/worker/protocol.ts`: the `progress` event gains `checking?: true` (the smallest change:
  the client knows which pass from one flag).
- `src/worker/import.ts`: `importPicked` passes `onProgress` to `listArchive`, not to `addSource`
  for entries; it sends `entry` when the entry's bytes are all read (its stream ends or its
  `arrayBuffer()` resolves), not before. The index still counts every entry, so a refused entry
  leaves a gap in the shown numbers, never a wrong name.
- `src/worker/storage.worker.ts` forwards `checking`. `src/worker/client.ts`: progress text uses
  the picked file's label only (`Checking` or `Reading`); `entry` shows `Storing <label>, file i:
  <name>`. The `reading` variable goes.

## 5. Algorithm

**Recognize** (unchanged): `file.slice(0, 512)`.

**Zip.** The end record and the central directory are read as today (one slice of the tail, one
of the directory); the backup test, the entry limit and the per-entry refusals from the directory
(encrypted, method, zip64 marker) are unchanged. Then one pass over `fileStream(file)`:

1. Sort the files by local-header offset (stable; a zip64 marker `0xFFFFFFFF` sorts last). Keep a
   cursor: the position in the stream, starting at 0.
2. A file refused by the directory is yielded at once; nothing is read for it.
3. Its offset is before the cursor: refused, `MSG_ENTRY_DAMAGED`, nothing read.
4. Else skip to its offset, read the 30-byte local header, then its name and extra field. Wrong
   signature, data past the end of the file, or stored with sizes that differ: refused, damaged.
5. Its data is a counted range of `csize` bytes on the stream. Method 8 sends the range through
   `DecompressionStream('deflate-raw')`. Count, CRC-32 and the "more than declared" stop are as
   today.
6. After the entry is yielded and the import is done with it, the drain skips what is left of
   the range, unread and undecompressed. Cancelling the entry's reader must not end the range;
   the drain owns it. The cursor is now the end of the data.

Bytes between entries (data descriptors, gaps) are skipped. The directory and the tail are never
streamed, so a zip's percentage stops just short of 100.

**Tar.** Check pass and import pass each read `fileStream(file)` through `streamBytes`; `skip`
reads and drops bytes. The drain reads the rest of the entry's bytes, as for a tar.gz today.

**Gzip and tar.gz.** As today, with `fileStream(file)` in place of `sliced(file)` in both passes.

**Progress.** `fileStream` reports `(read, file.size, checking)` each time the whole percent
changes, as `readLarge` does (src/worker/import.ts:87).

Cost: each pass reads the file once, in order. Zip: one pass plus two tail slices. Tar, gzip,
tar.gz: two passes. On a content URI the tail slices may each read the file once: still linear.

## 6. Edge cases

- Central directory in a different order from the file: entries come in file order (new order,
  same entries).
- Two directory records with one local header, or overlapping entries (a known bomb shape): the
  first in file order is read, the later one refused as damaged. Before, both were read, and an
  exact duplicate was "already imported". No zip tool writes this.
- Data descriptor (flag bit 3): sizes from the directory, the descriptor is skipped as a gap.
- Zip with bytes before the first entry (self-extracting): skipped.
- A reader that stops early (nested archive, too large, not `{`, damaged entry): the drain skips
  the rest of the range; the archive goes on (test at tests/storage/archive.test.ts:98).
- Refused entries never get the `Storing` step; their number is skipped in the progress text.
- Tar end blocks and anything after them are not read: the percentage stops just short of 100.

## 7. Test plan

Archives are built in the tests as in design 0042 (tests/helpers/archives.ts).

tests/storage/archive.test.ts (existing tests stay as they are; they use in-memory Blobs):
- Sequential (main path): a counting wrapper around a Blob (`size`, `slice` recorded, `stream`
  counted). A zip of about 1 MB with three entries: `stream()` is called once for the entries,
  and every slice is either `[0, 512)` or starts at or after the tail or the central directory;
  at most three slices. A tar and a tar.gz: `stream()` twice, one slice (the head). The old code
  makes about 64 slices here, so the test fails before the fix.
- File order: a zip whose directory lists its two entries in reverse gives them in file order.
- Critical failure: a zip whose second directory record points at the first local header gives
  the first entry and refuses the second as `MSG_ENTRY_DAMAGED`; an entry after it still reads.

tests/worker/import.test.ts:
- Progress: a tar.gz with a CSV: every `checking` call comes before every reading call, `read`
  never goes down within a pass, the last checking call has `read === size`, and `size` is always
  the archive's size.
- A zip with a Timeline entry over the (test) size limit and a CSV: every progress call has the
  archive's size (no SRC-11 call for the entry), and `entry` for each comes after the progress
  calls of its bytes.

Golden impact: none. The same entries give the same ids and results. Acceptance on a phone:
Kirill imports his archives on Android Chrome and sees them take about the time of the unpacked
files.

## 8. Open questions

None.

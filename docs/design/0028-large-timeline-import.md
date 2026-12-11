# 0028 — Large Timeline import: stream, compact copy, history cutoff

Issue #172 (bug, P1). Decision D-53 (new; amends D-12 and STO-01 for Timeline, as D-45 did for
texts). Decisions read: D-11, D-12, D-25, D-45, D-48, D-49. Rules: SRC-11 (new); SRC-01, SRC-05,
SRC-10, STO-01, STO-07, STO-10 (changed). No `PIPELINE_VERSION` change. No new dependency, no new
host. Open questions: one for later, not blocking (section 8).

## 1. Context

A typical two-year Timeline export is a few hundred MB; long-time Google users have several GB,
and Google exports the whole history at once. The import refuses any file over 128 MiB
(SRC-10, `MAX_SOURCE_BYTES` in src/storage/importError.ts:10). Raising the cap does not help,
because the file is held whole several times:

- the page reads it with `File.arrayBuffer` (src/worker/client.ts:135) and the worker hashes it in
  one piece (`digestHex`, src/storage/backup.ts:16; Web Crypto has no streaming SHA-256);
- it is decoded to one string and `JSON.parse`d whole (src/worker/import.ts:43,
  src/core/timeline.ts:107);
- it is stored as one SQLite blob, re-parsed at every recompute (src/worker/recompute.ts:59-66)
  and zipped by every backup (src/storage/backup.ts:25).

The parser reads only `semanticSegments` and a few fields of each segment
(src/core/timeline.ts:117-160). `rawSignals` and `userLocationProfile` are never read.

What v1 did. v1 could not be read in this session (no access to `gtldd-parse`); references come
from docs/spec/V1_TRACE.md and LEGACY_MAP.md. v1 streamed `semanticSegments` with ijson
(parser/google_timeline.py:25-95 `stream_segments`; V1_TRACE.md SRC-01; LEGACY_MAP.md stage 2 and
"Streaming JSON parsing (ijson)"). It kept no raw file and had no cutoff. Its tests pin warnings,
not streaming: `test_parser::test_unrecognized_segment_type_yields_warning`,
`::test_missing_start_time_yields_warning_not_keyerror` (both still hold through SRC-01).

Precedent in v2: SRC-09 stores a reduced copy of the texts file with the file id = SHA-256 of the
original bytes (src/core/sms.ts:108-110, src/worker/import.ts:48); a backup already carries
`bytesSha256` apart from `sha256` for that reason (src/storage/backup.ts:28).

## 2. Goal and non-goals

Goal: a Timeline export of any size imports on a phone. It is read once as a stream; what is
stored is a small copy that parses to exactly the same facts, with the same origins, for the
segments it keeps.

Non-goals: `rawSignals` (#173 decides; keeping them later means re-importing the original once);
streaming for DoorDash, dashcam and texts files (small; they keep today's path and cap);
re-cutting files already stored; a cutoff for other kinds; a faster recompute beyond what the
smaller copy gives.

Money impact: none inside the kept window (same parse). Segments before the cutoff are not stored,
so their trips leave the log; that is Kirill's decision (D-53).

## 3. Rules

Exact text in docs/spec/RULES.md. In short:

- **SRC-11 (new)** The compact copy and the cutoff. Kept: per segment `startTime`, `endTime`,
  the read fields of `visit`, `activity`, and every `timelinePath` element's `point` and `time`;
  plus each kept segment's index in the original. Cutoff year = year of (import local date minus
  6 months) minus 2; a segment is left out when its end time parses and is before local midnight
  of January 1 of that year (vault time zone). A crossing segment is kept whole. A file whose every
  segment is left out is refused. The reader is strict: it rejects whatever `JSON.parse` rejects.
- **SRC-10 (changed)** Over 128 MiB, only a Timeline export is accepted, read as a stream. The
  compact copy must fit 128 MiB and one segment 16 MiB (technical limits).
- **SRC-01 (changed)** Also reads the compact copy, taking each segment's index from it.
- **SRC-05 (changed)** The Timeline segment index is the index in the original file.
- **STO-01 (changed)** Timeline stores SRC-11's copy; stored files are never cut again.
- **STO-07 (changed)** `bytesSha256` differs from `sha256` for a Timeline copy too.
- **STO-10 (changed)** The share read is shown while a large file streams; the file's line names the
  cutoff date and how many segments it left out.

## 4. Data

No vault migration. No working DB change.

**Raw source row** (vault, `raw_source`): unchanged columns. For `kind = 'timeline'` added from
now on, `bytes` is the compact copy; `sha256` is of the original file. Rows stored before this
change hold the full file and stay as they are (section 5, Existing files).

**Compact copy** (UTF-8 JSON, no whitespace):

```json
{"format":"tripsheet-timeline","version":1,"segmentIndex":[0,1,5],"semanticSegments":[...]}
```

`segmentIndex[k]` is the original index of `semanticSegments[k]`. Each segment is projected to the
read fields:

```
startTime, endTime
visit.topCandidate.placeLocation.latLng, visit.topCandidate.semanticType, visit.topCandidate.placeId
activity.start.latLng, activity.end.latLng, activity.distanceMeters, activity.topCandidate.type
timelinePath[*].point, timelinePath[*].time
```

Projection, chosen so SRC-01 reads the same thing:

- a leaf is kept when it is a string or a number, else left out (SRC-01 reads a non-string or
  non-number as missing);
- an inner object (`topCandidate`, `placeLocation`, `start`, `end`) is kept with its read children
  only; any other value there is left out (`pick` gives `undefined` either way);
- `visit`, `activity`, `timelinePath`: `null` is left out; an object (`visit`, `activity`) or an
  array (`timelinePath`) is projected; any other value becomes `0`, so the kind test and the
  warning stay the same;
- every `timelinePath` element is kept, an element that is not an object as `0`, so point indexes
  stay;
- a segment that is not an object becomes `0` (same "not an object" warning).

**Core types** (src/core/timelineCompact.ts):

```ts
export type CompactResult =
  | { ok: true; text: string; kept: number; dropped: number }
  | { ok: false; code: 'TL_NOT_JSON' | 'TL_NO_SEGMENTS' | 'TL_ALL_OLD' | 'TL_TOO_LARGE' };
export interface TimelineCompactor { push(chunk: string): boolean; /* false once the read has failed: stop feeding */ end(): CompactResult }
export function createTimelineCompactor(cutoffMs: number, limits?: { output: number; segment: number }): TimelineCompactor;
export function timelineKeepFrom(nowMs: number, timeZone: string): { date: string; ms: number };
```

`WarningCode` in src/core/timeline.ts gains `TL_BAD_COPY`. `SourceResult` (src/worker/protocol.ts)
`added | already` gains `keptFrom: string | null` (the cutoff's local date, Timeline only);
`dropped` also carries SRC-11's count of left-out segments for Timeline.

## 5. Algorithm

**Cutoff** (`timelineKeepFrom`, pure, Intl only). Local year `y` and month `m` of `now` in the vault
time zone. Year `Y = m >= 7 ? y : y - 1` (minus 6 months; the day does not matter). Cutoff year
`C = Y - 2`. `ms` = the instant of local midnight, January 1 of `C`: start from `Date.UTC(C, 0, 1)`,
subtract the zone's offset at that instant, and correct once with the offset at the result.
December 2026 and March 2027 give `2024-01-01`; July 2027 gives `2025-01-01`.

**Reader** (`createTimelineCompactor`, pure, fed decoded text chunks of any size):

1. A validating JSON scanner, one character at a time, with a container stack and the usual
   expect-value / expect-key / expect-colon / expect-comma states. Strings, numbers and literals
   may span chunks (keep the partial token). It enforces RFC 8259 exactly as `JSON.parse` does: no
   comments, no trailing commas, no leading zeros, no raw control characters in strings, only
   valid escapes, one top-level value followed only by whitespace. The first error ends the read
   with `TL_NOT_JSON`.
2. Top-level keys are decoded (by `JSON.parse` of the key's raw text, so `"semanticSegments"`
   counts) and compared with `semanticSegments`. When that key's value is an array, each element's
   raw text is captured (across chunks) and given to `JSON.parse` once it ends: value semantics
   (numbers, escapes, duplicate keys) are exactly `JSON.parse`'s. A repeated top-level
   `semanticSegments` resets what was kept: the last one wins, as in `JSON.parse`.
3. Per element `i`: `end = parseTime(seg.endTime)` (the SRC-01 function, exported). Left out when
   `end !== null && end < cutoffMs`; else projected (section 4), serialized with `JSON.stringify`
   and kept with `i`. Counting `kept` and `dropped`.
4. Limits: a captured element over `limits.segment` (16 MiB) or kept text over `limits.output`
   (128 MiB) ends the read with `TL_TOO_LARGE`.
5. `end()`: scanner not finished → `TL_NOT_JSON`. Top level not an object, or no
   `semanticSegments` array → `TL_NO_SEGMENTS`. `kept = 0` and `dropped > 0` → `TL_ALL_OLD`. Else
   the copy's text.

Memory: one input chunk, one segment's raw text, and the kept output (at most 128 MiB). Time:
linear in the file. A rough guide is tens of MB per second on a phone, so a 1 GB file takes about a
minute, with progress shown.

**Parser** (`parseTimeline`, SRC-01). After `JSON.parse`, when the top level has
`format === 'tripsheet-timeline'`: require `version === 1` and `segmentIndex` an array with one
safe non-negative integer per segment, strictly increasing; else reject `TL_BAD_COPY` ("The stored
Timeline copy is damaged."). Then the same loop, with `segment = segmentIndex[i]` in every origin
and warning text. Without the marker, nothing changes.

**Import** (`addSource`, worker). It now takes the `File` (a `Blob`), not its bytes:

1. `file.size <= maxBytes` (128 MiB): today's path (`arrayBuffer`, zip test, UTF-8, `sniffKind`).
   Kind `timeline`: `sha256 = digestHex(bytes)`; one compactor, `push(text)`, `end()`.
2. `file.size > maxBytes`: read the first 4 bytes; zip → vault hint. Then `file.stream()`: every
   chunk goes to `Sha256.update`, to `TextDecoder('utf-8', { fatal: true }).decode(chunk, { stream:
   true })`, and the text to the compactor. If the first non-space character is not `{`, stop at
   once: `MSG_TOO_LARGE`. Decoder error → `MSG_NOT_UTF8`. After each chunk, post progress when the
   whole percent changes. At the end, `TL_NO_SEGMENTS` here means "not a Timeline": `MSG_TOO_LARGE`.
3. Compactor result: `TL_NOT_JSON`, `TL_NO_SEGMENTS` → the parser's fixed texts, as today;
   `TL_ALL_OLD` → "Timeline export: every part of this file is older than <date>, which Tripsheet
   does not keep. Nothing was stored."; `TL_TOO_LARGE` → `MSG_TOO_LARGE`.
4. `parseSource('timeline', sha256, copy)`: the same check recompute makes (SRC-10). Store the copy's
   bytes with `sha256` of the original. `already` when that id is stored (the stored copy is not
   touched, whatever today's cutoff).

**Existing files.** Full Timeline files stored before this change (each under 128 MiB) stay valid:
the parser reads them as before. No migration, no re-cut. They leave storage only through STO-09.

**Re-import and supersede.** The cutoff only decides what a new file stores; it never removes
stored data.
- The same file again, on any later date: same id, `already`, the first copy stays. Re-importing
  never loses or adds data.
- A newer export whose cutoff is later than an older stored file's: the older file still owns the
  older years (SRC-07: time covered by one file only is taken from it), so STO-09 keeps it. Nothing
  in STO-09 changes.

### Implementation plan

| File | Change |
| --- | --- |
| src/core/timelineCompact.ts (new) | `timelineKeepFrom`, `createTimelineCompactor` (scanner, capture, projection, cutoff). Rule comments: SRC-11, SRC-01. |
| src/core/timeline.ts | Export `parseTime`. `TL_BAD_COPY`; read `format`/`segmentIndex` (SRC-01, SRC-05). |
| src/storage/sha256.ts (new) | `class Sha256 { update(bytes: Uint8Array): void; hex(): string }`, FIPS 180-4, about 80 lines. |
| src/storage/importError.ts | Comment: the cap is the whole-read limit and the copy limit. Add `MAX_SEGMENT_CHARS = 16 MiB`. |
| src/worker/import.ts | `addSource(vault, fileName, file: Blob, now, maxBytes = MAX_SOURCE_BYTES, onProgress?)`; the stream path; cutoff from `readVaultInputs(vault).timeZone`; `keptFrom`, `dropped`. |
| src/worker/protocol.ts | `addSource` carries `file: Blob`; `WorkerEvent` gains `{ type: 'progress'; id; read; size }`; `SourceResult.keptFrom`. |
| src/worker/storage.worker.ts | Check `req.file instanceof Blob`; pass a callback that posts `progress`. |
| src/worker/client.ts | `importSources` posts the `File` (no page-side read, no page-side cap); progress text "Reading 1 of 3: name, 45%". |
| src/app/ImportPanel.tsx | Timeline line: "History before <date> was left out (<n> entries)" when `dropped > 0`. |
| scripts/golden.mjs | For each golden Timeline file: compact with no cutoff and assert the parse is deep-equal; print counts only. |

No dependency. A streaming JSON library would still need the projection, the cutoff and the
index bookkeeping, and adds supply-chain surface for the security audit. The scanner is about 200
lines; values go through `JSON.parse`, so the only hand-written part is the grammar check, which
the strictness tests pin. SHA-256 by hand: small, pinned by known vectors and by Web Crypto in
tests. `@noble/hashes` would be the fallback if review prefers a vetted one.

## 6. Edge cases

- Segment ending 1 ms before the cutoff: left out. Ending exactly at it: kept.
- Segment crossing the cutoff, including a `timelinePath` window: kept whole, every point.
- End time missing or invalid: kept, so SRC-01 skips it with the same warning and index.
- Valid end before the cutoff but bad start: left out (no warning for it).
- Every segment old: refused, nothing stored. Empty `semanticSegments`: stored with `TL_NO_VISITS`,
  as today.
- Duplicate points (SRC-01) and outliers (DIST-10) near the cutoff: the copy parses as the original
  without the left-out segments; a point duplicated in a left-out window keeps the kept copy's
  origin. The equality tests use the restricted original as the reference.
- Escaped top-level key, repeated `semanticSegments`, BOM: as `JSON.parse` (the decoder drops the
  BOM, as today).
- Truncated file (`SRC-10-truncated.json`): `TL_NOT_JSON`, same message as today.
- Large file that is a zip: vault hint. Large CSV, dashcam or `.sms`: too large, as today; a large
  JSON object without `semanticSegments` is read to the end first, then refused as too large.
- A compact copy imported by hand as a file (only reachable by unzipping a backup): read as a new
  Timeline file; its `format` key is ignored and its id is the copy's hash. Harmless.
- Restore of a backup with a damaged copy: the hash check catches changed bytes; a crafted but
  well-hashed copy with bad `segmentIndex` is rejected by the parser and listed (STO-01).
- Time zone changed after import: the stored copy keeps the cutoff it got.
- DoorDash orders before the cutoff: listed as outside the location data (EVT-01, D-39), as today.

## 7. Test plan

Fixtures (synthetic, invented coordinates near `10°, 20°` like the others):
`SRC-11-cutoff.json` (America/New_York; segments ending 2023-12-31T23:59:59.999 local, exactly
2024-01-01T00:00 local, one visit and one path window crossing it, one bad `endTime` in 2022, one
non-object segment, extra fields `probability`, `rawSignals`, `userLocationProfile`, duplicate
points across two path windows); `SRC-11-cutoff-later.json` (the same plus later segments, for
STO-09).

tests/core/timelineCompact.test.ts:
- **Regression, main path**: every synthetic fixture whose top level holds `semanticSegments`
  (`import.meta.glob`), compacted with `cutoffMs = -Infinity`: `parseTimeline(id, copy)` deep-equals
  `parseTimeline(id, original)`: visits, activities, points, dropped points, duplicate count,
  warnings with origins.
- **Cutoff boundary**: `SRC-11-cutoff.json` with `timelineKeepFrom(Dec 15 2026, New_York)`: the
  kept indexes are exactly the expected set; the parse equals the original's parse with the
  left-out segments removed and origins mapped back through `segmentIndex`.
- `timelineKeepFrom`: Dec 15 2026 and Mar 10 2027 → `2024-01-01`; Jun 30 2027 23:59 New York →
  2024; Jul 1 2027 00:00 New York (04:00 UTC) → 2025; `ms` = `Date.UTC(2024, 0, 1, 5)` in New York,
  `Date.UTC(2024, 0, 1)` in UTC.
- **Chunks**: the same input in chunks of 1, 2, 3, 7, 64 characters and whole gives the same text.
- **Strictness, critical failure path**: a table of invalid texts (trailing comma, comment, `01`,
  `.5`, `1.`, `-`, `NaN`, single quotes, raw tab in a string, `\x` escape, short `\u12`, unclosed
  string, two top-level values, truncated) → `TL_NOT_JSON`, and `JSON.parse` throws on each. Valid
  oddities (escaped key, repeated key, `\/`, `😀`, `-0`, `1E+2`) → same parse as the
  original.
- Shapes: top-level array or `"semanticSegments": {}` → `TL_NO_SEGMENTS`; all old → `TL_ALL_OLD`;
  limits passed small → `TL_TOO_LARGE`; the copy holds no `rawSignals` or `probability` text.
- Parser: copies with `version: 2`, `segmentIndex` too short, decreasing, or `1.5` → `TL_BAD_COPY`.

tests/storage/sha256.test.ts: `"abc"` and the empty string against FIPS vectors; lengths 0 to 200
and a 3 MiB deterministic buffer in uneven chunks equal `digestHex`.

tests/worker/import.test.ts (vault time zone UTC):
- Main path updated: the Timeline row stores the copy; `sha256` = `digestHex(original)`; `keptFrom`
  set, `dropped` 0 for 2026 fixtures with `now` = 1000.
- Stream path: the same fixture with `maxBytes` = 10 is `added` through the stream, and its row
  (bytes, `sha256`) equals the whole-read import in a fresh vault.
- Re-import of the same original at a later `now` with a later cutoff → `already`; row unchanged.
- All-old file → refused with the cutoff text; nothing stored.
- `maxBytes` = 10: a CSV → `MSG_TOO_LARGE`; zip bytes → vault hint; invalid UTF-8 → not UTF-8.
- Existing files: a full `SRC-01-valid-day.json` row added with `addRawSource`, then
  `recompute`: same result as before. A vault holding one full and one compact copy of different
  fixtures recomputes to the same result as two full rows.
- STO-09: `SRC-11-cutoff.json` imported with `now` in June 2025 (keeps from 2023), then
  `SRC-11-cutoff-later.json` with `now` in December 2026 (keeps from 2024): `replaced` is empty
  and the December 2023 visit is still in the result.
- Backup round trip with a compact Timeline row: `bytesSha256` differs from `sha256`; restore
  accepts it and recomputes the same result.

Golden impact: none in numbers. Golden runs parse the original files; the new golden.mjs step
checks on real data that the no-cutoff copy parses identically. Checked by hand on a phone:
A typical two-year export imports, progress moves, the page stays responsive.

## 8. Open questions

None blocking; every option below leaves this design correct.

- **For later (Q1).** Stored files are never cut, so years before the window stay as long as some
  stored file holds them (an older export, kept by STO-09). Should Tripsheet ever remove history
  older than the window from storage (for example when a year leaves it)? Options: (a) never;
  (b) offer a button in the storage panel; (c) remove automatically at import. Recommendation: (a)
  for now. Storage per year is small once compacted, and a tax year can be examined for longer than
  three years in some cases, so removing evidence on its own is the riskier choice.

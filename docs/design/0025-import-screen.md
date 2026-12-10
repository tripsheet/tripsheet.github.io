# 0025 — Import screen

Issue #146 (and the import part of #120). Roadmap phase 3. Decisions read: D-12, D-21, D-25,
D-39, D-45, D-48, D-49. Rules: SRC-10 and STO-10 (new); STO-01 and STO-03 changed. No core
change, no `PIPELINE_VERSION` change. No open question (section 8).

## 1. Context

The worker can store a raw source (`addRawSource`, src/storage/vault.ts:66) and recompute after an
import (`recomputeAfterImport`, src/worker/recompute.ts:69, STO-09). Nothing lets the user pick
Timeline, DoorDash, dashcam or `.sms` files yet. The storage panel only counts files the parser
rejected; issue #146's comment asks to list each one with its reason.

What v1 did. v1 could not be read in this session (no access to `gtldd-parse`); references come
from docs/spec/LEGACY_MAP.md and V1_TRACE.md. v1 imported through a Flask API with progress over
SSE (LEGACY_MAP.md, Concepts: "Flask API and import progress over SSE"), one import at a time
(T3.8), with warnings on empty files (T4.9) and a re-import of the same file as a no-op
(`test_incremental_import::test_reimport_same_file_is_noop`, cited in design 0022). It never kept
raw files. Here the worker replaces the server, the page shows progress per file, STO-01's
SHA-256 makes a re-import a no-op, and SRC-07 handles overlap.

## 2. Goal and non-goals

Goal: the user picks any number of files at once; each is recognized by its content, checked by
its parser, and stored as imported; then the pipeline runs once in the worker, and the screen shows
a summary. A bad file never blocks the others.

Non-goals: day view, review queue, settings screen (time zone stays the vault default until a
settings screen exists), streaming parsing, drag and drop, a summary that survives a reload.

## 3. Rules

Exact text in docs/spec/RULES.md. In short:

- **SRC-10 (new)** Recognizing a file. By content, never by name: first line `$V` + digits →
  dashcam; a JSON object holding `"semanticSegments"` → Timeline, else `"listSms"` → texts; a
  first line holding `ACTUAL_PICKUP_TIME` → DoorDash; a vault export or backup gets a pointer to
  "Import vault or backup". Then that kind's parser must accept it. A file
  that is too large, not UTF-8, not recognized, or refused by its parser is **not stored** and is
  listed with a fixed message.
- **STO-10 (new)** One import action: files stored one by one in the order the browser lists them;
  one failure does not touch the others; then one STO-09 run; then the summary.
- **STO-01 (changed)** A file refused at import is not stored (SRC-10). The "stored file the
  current parser rejects" clause stays, for files a later parser version refuses.
- **STO-03 (changed)** The working DB records which raw sources it was computed from. At startup,
  a mismatch with the vault triggers a recompute, like a version change.

Why a broken file is not stored. D-12 keeps the files the user imported; a file Tripsheet cannot
read was never imported in any useful sense. Stored, it would stay forever: nothing removes a
rejected row (STO-09 never picks one), and there is no delete button. STO-06 already sets the
pattern: check fully, then write. The user still has the file and can import it again after a fix.

## 4. Data

No vault migration. One new meta row in the working DB.

**Working DB `meta`**: new key `sources`, the stored files' SHA-256s in import order joined by
`,`. Written by `writeWork` with the files that run read (for STO-09's proof run: without the
removed files). A missing row counts as a mismatch. No version bump: the tables do not change.

**Protocol** (src/worker/protocol.ts), two new requests:

```ts
| { type: 'addSource'; fileName: string; bytes: ArrayBuffer }   // bytes transferred
| { type: 'finishImport' }
```

Replies: `{ id, ok: true, status, source: SourceResult }` and
`{ id, ok: true, status, summary: ImportSummary }`; errors as today
(`{ id, ok: false, error, status? }`).

```ts
type SourceResult =
  | { fileName: string; outcome: 'added' | 'already'; kind: SourceKind;
      warnings: string[];      // first 5 parser warning texts (fixed texts, no file content)
      moreWarnings: number;    // how many more
      dropped: number }        // SRC-09: messages of other senders left out; 0 for other kinds
  | { fileName: string; outcome: 'refused'; reason: string };

interface ImportSummary {
  timeZone: string;                                   // vault setting (Conventions)
  stored: Record<SourceKind, number>;                 // raw sources now stored, per kind
  range: { first: string; last: string } | null;      // local dates of the first and last item
  stops: number; trips: number; orders: number;
  outsideData: { orders: number; days: string[] };    // D-39, EVT-01
  dashcam: RetentionCheck;                            // SRC-08: remind, newestFix, daysWithoutDashcam
  newestDashcamDay: string | null;                    // local date of dashcam.newestFix
  rejected: RejectedSource[];                         // STO-01: stored files the parser rejects
  replaced: ReplacedSource[];                         // STO-09; [] when no recompute ran
}
```

**Code** (all outside src/core):

```
src/worker/recompute.ts   parseSource(kind, sha256, text) (decoded text) taken out of load(), used by load() and
                          the import (one parse path, so a file accepted at import is accepted at
                          recompute); writeWork gets `sources`; startStorage also checks them;
                          isStale(vault, work)
src/storage/work.ts       writeWork(..., sources); readComputedSources(work)
src/storage/backup.ts     digestHex exported (SHA-256 of the original bytes)
src/worker/import.ts      sniffKind(text), addSource(vault, name, bytes, now, maxBytes),
                          finishImport(vault, work, now), importSummary(vault, work, now, replaced)
src/worker/storage.worker.ts  two new cases
src/worker/client.ts      importSources(files, onProgress)
src/app/ImportPanel.tsx   the section; StoragePanel renders it in its ready branch
```

## 5. Algorithm

**Page, `importSources(files, onProgress)`.** `<input type="file" multiple>` with no `accept`
filter: `.sms` and `GPSData….txt` have no standard type, and Android pickers grey out files that
do not match. For each file, in the browser's order: report "Storing 2 of 5: name"; if
`file.size` is over the cap, record a refusal without reading; else read the bytes and send
`addSource`. A thrown error (worker error, quota) becomes that file's refusal with the error text,
and the loop goes on. Then report "Computing stops, trips and categories…" and send
`finishImport`. The page sends one request at a time, so the worker holds one file's bytes at
a time while storing.

**Worker, `addSource`** (SRC-10, STO-01, SRC-09):

1. `bytes.length` over `MAX_SOURCE_BYTES` (128 MiB, in src/storage/importError.ts) → refused, `MSG_TOO_LARGE`. The cap keeps the
   decoded text under the engine's string limit with margin; dashcam files are about 63 MB.
2. Zip signature (`PK\x03\x04`) → refused with the vault hint (a backup is binary, so this comes
   before decoding).
3. Decode as `load()` does (UTF-8, fatal; the BOM is dropped) → else refused, "not valid UTF-8".
4. `sniffKind(text)`, cheap substring tests only, in this order:
   first line `/^\$V\d+$/` → `dashcam`; first non-space character `{` and the text holds
   `"semanticSegments"` → `timeline`, else `"listSms"` → `sms`, else `"tripsheet-vault"` →
   refused with the vault hint, else unknown; the first line holds `ACTUAL_PICKUP_TIME` →
   `doordash`; anything else → unknown. A quoted key can match only a real key or a whole string
   value: inside JSON strings quotes are escaped.
5. `parseSource(kind, …)`. Refused → "Timeline export: <parser message> Nothing was stored."
   (the parser messages are fixed texts).
6. `sha256` = SHA-256 of the original bytes (SRC-05). Stored bytes: the original, or for SMS the
   copy `stored.text` when `dropped > 0` (SRC-09).
7. File name: as given; an empty name becomes `unnamed file` (STO-07's manifest needs a
   non-empty one). `imported_at` = now.
8. `addRawSource` → `added`, or `already` when the SHA-256 was stored before.

**Worker, `finishImport`** (STO-10):

1. If the vault's sources differ from the working DB's `sources`, run `recomputeAfterImport`
   (STO-09); keep its `replaced`. Otherwise run nothing: the action added no file, and STO-09
   runs only after an import that added files.
2. If that run throws: it is reported as `RecomputeAfterImportError` (error and status). The files stay stored; the previous
   working DB stays (STO-03). Page text: "Your files are stored, but computing failed: <error>.
   The earlier results are kept."
3. `importSummary` reads the working DB and the vault:
   - `stored`: count of raw sources per kind; `timeZone`: the vault setting.
   - `stops`, `trips`: `readWorkStatus`. `range`: min `start_ms` and max `end_ms` of `item`, as
     local dates in `timeZone`; null with no items.
   - `orders`: distinct order ids over the events of every stop and `timeline.unattached`. Every
     event is either on a stop or unattached (EVT-01), so this counts every order.
   - `outsideData`: distinct orders with an unattached event, and the local dates of those events.
   - `dashcam`: `checkDashcamRetention(dashcam, facts.activities, now, timeZone)`; `now` is
     the worker's clock, read outside core as every handler already does.
   - `rejected`: the `rejected` output row.

**Startup** (STO-03): `startStorage` recomputes when the version differs **or** the sources
differ. This closes the window design 0022 left to this issue: a tab closed between two
`addSource` calls leaves files stored and a stale working DB; the next start fixes it with a
plain recompute (STO-09 waits for the next import).

**Screen** (text only, D-21, CLAUDE.md rule 7). Section "Import files" with one button. While
running: the progress line; every other storage button is disabled (shared `running` state).
After: per file, "name: added (Timeline)", "already imported", or "not imported: reason", the
first warnings, and for SMS "N messages from other senders were left out". Then the summary:

- Stored files per kind; dates first to last; stops, trips, orders.
- "Replaced by newer files: …" (STO-09), when any.
- "Files that could not be read: name — reason" (STO-01), when any: a rejected file may mean
  missing miles.
- "N orders on these days have no location data, so no trip carries their miles: …" (D-39).
- "Days with Timeline drives but no dashcam file: …" (SRC-08).
- When `remind`: "Your newest dashcam data is from <date>. The camera keeps only its two newest
  files: copy them to this device at least once a month." (SRC-08)

Cost: per file one substring scan, one parse, one hash, all O(file size); then one recompute as
today (plus STO-09's proof run when it has candidates). The summary parses the `facts` output once.

## 6. Edge cases

- Same file twice, in one action or two: one row, `already` (STO-01, `INSERT OR IGNORE`).
  An action of only duplicates runs no recompute.
- A newer, overlapping Timeline export: stored; SRC-07 (D-25) decides; STO-09 may replace the
  older one, and the summary says so.
- A truncated Timeline download (`{"semanticSegments": [ …` cut off): recognized as Timeline,
  refused with "not valid JSON", not stored; the other files of the action are stored.
- `$V01` dashcam file: recognized as dashcam, refused with the parser's "not a 70mai GPS file".
- Accepted with warnings (no delivered orders, no visits, no fixes, skipped rows): stored, warnings
  shown (T4.9).
- SMS with other senders: the copy is stored, the dropped count shown; re-importing the same
  original is recognized by the original's SHA-256 (SRC-09).
- iPhone Timeline (a JSON array), a vault JSON, a backup zip, a photo, an empty file: refused with
  the unknown or vault-hint message.
- File over 128 MiB: refused on the page before reading, and again in the worker.
- Tab closed mid-action: stored files stay; startup recomputes (STO-03).
- Recompute fails: files stay, error shown, previous results kept; the next start or import retries.
- Order inside one action: the browser's order, with increasing `imported_at`. It matters only
  where SRC-07 falls back to "latest import" (agreeing files give the same result) and for which
  file STO-09 may prune.
- No dashcam data: no reminder, no day list (`checkDashcamRetention` returns empty).

## 7. Test plan

tests/worker/import.test.ts, Node, in-memory databases (tests/helpers/memoryDb.ts), vault
`timeZone` = `UTC`:

- **Main path**: one action with `SRC-01-valid-day.json`, `SRC-03-normal.csv`,
  `SRC-06-lines.txt`, `SRC-09-sms-file.sms`, each under a misleading name (for example
  `a.txt`): all `added` with the right kind; SMS `dropped` = 1 and the stored bytes are the copy
  while `sha256` is of the original. `finishImport`: `stored` per kind, `stops` and `trips` equal
  the item rows, `orders` equals `mergeDoorDash` on the CSV, `range` matches the fixture's dates,
  SEG-01 (`checkTimeline`) holds on the rows.
- **Critical failure path**: an action with `SRC-10-truncated.json`, `SRC-10-unknown.txt`,
  `SRC-06-rejected.txt` and `SRC-03-normal.csv`: three `refused` with their fixed messages, one
  raw source stored, the summary computed from it.
- Re-import: the same CSV again → `already`, one row, `computed_at` unchanged.
- Recognition: a vault export (from `exportVault`) and the four zip signature bytes → the vault
  hint; invalid UTF-8 bytes → refused; a size cap of 10 bytes passed in → `MSG_TOO_LARGE`.
- STO-09: `STO-09-week-a.json` in one action, `STO-09-week-b.json` in the next → `replaced`
  lists week-a.
- D-39: `SRC-03-normal.csv` alone → every order in `outsideData`, its days listed.
- SRC-08: `SRC-08-retention.json` expanded by tests/helpers/dashcamScenario.ts, with its
  Timeline: `now` 31 days after the newest fix → `remind`, and the expected days listed.
- STO-03 startup: `addRawSource` without a recompute, then `startStorage` recomputes
  (`computed_at` changes); a second `startStorage` does not.

New synthetic fixtures: `SRC-10-truncated.json` (a Timeline cut mid-segment),
`SRC-10-unknown.txt` (a line of invented text). A test of `ImportPanel` text is not needed beyond
the existing pattern; checked by hand in `npm run preview` on a phone: progress shows, the page
stays responsive during a large dashcam file, the summary reads as text.

Golden impact: none. No core rule changes; `npm run golden` reads no storage.

## 8. Open questions

None for Kirill. Every visible part is what issue #146, #120 and the decisions already settle:
the summary items are named in the issue, SRC-08, D-39, STO-01 and STO-09. Choices made within the
issue: a file the parser refuses is not stored (section 3), files of one action keep the
browser's order, and the 128 MiB cap is a technical limit, not a product rule.

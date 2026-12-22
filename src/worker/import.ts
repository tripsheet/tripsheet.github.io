// One import action on the worker's databases (design 0025; SRC-10, STO-10). No browser APIs beyond Web Crypto
// and Intl, so Node tests run it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { checkDashcamRetention, type DashcamSummary } from '../core/dashcam';
import { before } from '../core/cleanup';
import { cutSource, VOTE_WINDOW_MS } from '../core/history';
import { TL_TEXT, type Activity, type DayRange } from '../core/timeline';
import { createTimelineCompactor, earliestKept, timelineKeepFrom, upgradeCopy, type CompactResult } from '../core/timelineCompact';
import { digestHex } from '../storage/backup';
import { listArchive, type ArchiveEntry, type ArchiveFile, type ArchiveProgress } from '../storage/archive';
import { ImportError, MAX_SEGMENT_CHARS, MAX_SOURCE_BYTES, MSG_TOO_LARGE } from '../storage/importError';
import { pack, unpackText } from '../storage/gzip';
import { Sha256 } from '../storage/sha256';
import { addRawSource, cutoffMs, readRawSource, readVaultInputs, refillRawSource, replaceRawSourceBytes, type SourceKind } from '../storage/vault';
import { readWorkStatus, type RejectedSource } from '../storage/work';
import type { ImportSummary, SourceResult } from './protocol';
import { isStale, parseSource, readStatus, recomputeAfterImport, type ReplacedSource } from './recompute';
import { RecomputeAfterImportError } from './transfer';

const MAX_WARNINGS = 5;
/** SRC-11: how a version-1 Timeline copy starts (made before D-54, without raw positions). */
const V1_COPY_HEAD = '{"format":"tripsheet-timeline","version":1,';

const MSG_VAULT = 'This is a Tripsheet vault export or backup. Use "Import vault or backup" in the Storage section. Nothing was stored.';
const MSG_NOT_UTF8 = 'The file is not valid UTF-8 text. Nothing was stored.';
const MSG_UNKNOWN = 'Tripsheet does not recognize this file. It reads Google Timeline exports (JSON), DoorDash order exports (CSV), 70mai dashcam GPS files, DoorDash text-message exports (.sms), American Express card statements (CSV) and Google Pay activity (Google Takeout, HTML). Nothing was stored.';
const MSG_NOT_UPGRADED = 'Raw positions could not be added; the earlier copy is kept.';
/** STO-13 (f): a file with nothing at or after the history cutoff is not stored. */
const msgOlderThanCutoff = (date: string): string => `Every part of this file is older than your history cutoff, ${date}. Nothing was stored.`;
const MSG_UNREADABLE = 'The file could not be read. Nothing was stored.';
const KIND_NAME: Record<SourceKind, string> = { timeline: 'Timeline export', doordash: 'DoorDash export', dashcam: 'Dashcam file', sms: 'Text-message export', card: 'Card statement', gpay: 'Google Pay activity' };

/** SRC-10: by content, never by file name; cheap substring tests only. `vault` is an export of this app. */
export function sniffKind(text: string): SourceKind | 'vault' | null {
  const nl = text.indexOf('\n');
  const first = (nl < 0 ? text : text.slice(0, nl)).replace(/\r$/, '');
  if (/^\$V\d+$/.test(first)) return 'dashcam';
  // A quoted key can match only a real key or a whole string value: inside JSON strings quotes are escaped.
  if (/^\s*\{/.test(text.slice(0, 1024))) {
    if (text.includes('"semanticSegments"')) return 'timeline';
    if (text.includes('"listSms"')) return 'sms';
    return text.includes('"tripsheet-vault"') ? 'vault' : null;
  }
  if (first.includes('ACTUAL_PICKUP_TIME')) return 'doordash';
  if (first.includes('Appears On Your Statement As') && first.includes('Category')) return 'card'; // SRC-13
  // SRC-14: an HTML page holding an entry titled Google Pay (My Activity).
  return /^\s*<html/i.test(text.slice(0, 1024)) && />\s*Google Pay\s*</.test(text) ? 'gpay' : null;
}

/** One file's outcome: every SourceResult but an archive's count of skipped files. */
export type FileResult = Exclude<SourceResult, { outcome: 'skipped' }>;
const refused = (fileName: string, reason: string): FileResult => ({ fileName, outcome: 'refused', reason });

/** SRC-11: a compactor result that is not a copy, as the refusal text (the stream's "no list" is handled by the caller). */
function compactFailure(code: Extract<CompactResult, { ok: false }>['code'], date: string, byCutoff = false): string {
  switch (code) {
    case 'TL_NOT_JSON': return `${KIND_NAME.timeline}: ${TL_TEXT.notJson} Nothing was stored.`;
    case 'TL_NO_SEGMENTS': return `${KIND_NAME.timeline}: ${TL_TEXT.noSegments} Nothing was stored.`;
    case 'TL_ALL_OLD': return byCutoff ? msgOlderThanCutoff(date) : `${KIND_NAME.timeline}: every part of this file is older than ${date}, which Tripsheet does not keep. Nothing was stored.`;
    case 'TL_TOO_LARGE': return MSG_TOO_LARGE;
  }
}

type Streamed = { refused: string } | { sha256: string; result: CompactResult };

/**
 * SRC-10, SRC-11: a file over `maxBytes` can only be a Timeline export. One pass over the stream: the hash of the
 * original bytes, the UTF-8 decoding and the compact reader. A file that does not start with `{` is refused at once.
 */
async function readLarge(file: PickedFile, cutoffMs: number, onProgress: ((read: number, size: number) => void) | undefined): Promise<Streamed> {
  const hash = new Sha256();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const compactor = createTimelineCompactor(cutoffMs, { output: MAX_SOURCE_BYTES, segment: MAX_SEGMENT_CHARS });
  const reader = file.stream().getReader();
  let read = 0, percent = -1, first = false, going = true;
  try {
    while (going) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      read += value.length;
      const text = decoder.decode(value, { stream: true });
      if (!first) {
        const at = text.search(/[^ \t\n\r]/);
        if (at >= 0) {
          if (text[at] !== '{') return { refused: MSG_TOO_LARGE };
          first = true;
        }
      }
      going = compactor.push(text);
      const p = Math.floor((read / file.size) * 100);
      if (p !== percent) { percent = p; onProgress?.(read, file.size); }
    }
    if (going) compactor.push(decoder.decode()); // an incomplete last character throws
  } catch (e) {
    if (e instanceof ImportError) return { refused: e.message }; // SRC-12: a damaged file inside an archive (a fixed text)
    if (e instanceof TypeError) return { refused: MSG_NOT_UTF8 }; // fatal decoding
    return { refused: MSG_UNREADABLE };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const result = compactor.end();
  // Here a file with no segment list is not a Timeline export, only a large file.
  if (!result.ok && (result.code === 'TL_NO_SEGMENTS' || !first)) return { refused: MSG_TOO_LARGE };
  return { sha256: hash.hex(), result };
}

/** What SRC-10 reads of a file: a picked File, or a file inside an archive (SRC-12), streamed and never copied whole first. */
export type PickedFile = Pick<Blob, 'size' | 'stream' | 'arrayBuffer'> | ArchiveFile;

/** What an accepted file hands to the parser and the vault. */
interface Prepared {
  kind: SourceKind; sha256: string; text: string; stored: Uint8Array; dropped: number; keptFrom: string | null; positions: number;
  /** STO-13 (f): the earliest time this read keeps (epoch ms); a refill is only for a read that starts earlier than the row holds. */
  from: number;
  /** STO-13 (f): the history cutoff K (local midnight, epoch ms) and its date, or null when none is set. */
  cutoff: { ms: number; date: string } | null;
}

/** SRC-11: a Timeline file whose id is stored is "already imported" even when today's cutoff would leave out all of it. */
interface Already { already: true; keptFrom: string }
const isStored = (vault: Database, sha256: string): boolean => vault.selectValue('SELECT 1 FROM raw_source WHERE sha256 = ?', [sha256]) !== undefined;

/** SRC-10, SRC-11: recognize the file and read it; a string is the refusal text. */
async function prepare(vault: Database, file: PickedFile, now: number, maxBytes: number, onProgress: ((read: number, size: number) => void) | undefined): Promise<Prepared | Already | string> {
  // SRC-11: the cutoff of this import, in the vault's time zone; STO-13 (f): from the later of the window and the history cutoff.
  const inputs = readVaultInputs(vault);
  const window = timelineKeepFrom(now, inputs.timeZone);
  const k = cutoffMs(inputs);
  const cutoff = k === null ? null : { ms: k, date: inputs.cutoff!.date };
  const byCutoff = cutoff !== null && cutoff.ms > window.ms;
  const cut = byCutoff ? cutoff : window;
  const limits = { output: MAX_SOURCE_BYTES, segment: MAX_SEGMENT_CHARS };
  if (file.size > maxBytes) {
    const s = await readLarge(file, cut.ms, onProgress);
    if ('refused' in s) return s.refused;
    if (!s.result.ok) return s.result.code === 'TL_ALL_OLD' && isStored(vault, s.sha256) ? { already: true, keptFrom: cut.date } : compactFailure(s.result.code, cut.date, byCutoff);
    return { kind: 'timeline', sha256: s.sha256, text: s.result.text, stored: new TextEncoder().encode(s.result.text), dropped: s.result.dropped, keptFrom: cut.date, positions: s.result.positions, cutoff, from: cut.ms };
  }
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(await file.arrayBuffer()); } catch (e) {
    if (e instanceof ImportError) return e.message; // SRC-12: a damaged file inside an archive (a fixed text)
    throw e;
  }
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return MSG_NOT_UTF8; }
  const kind = sniffKind(text);
  if (kind === 'vault') return MSG_VAULT;
  if (kind === null) return MSG_UNKNOWN;
  const sha256 = await digestHex(bytes); // SRC-05: of the original bytes
  if (kind !== 'timeline') return { kind, sha256, text, stored: bytes, dropped: 0, keptFrom: null, positions: 0, cutoff, from: cutoff?.ms ?? 0 };
  // SRC-11: stored as the compact copy; the id stays the original's hash.
  const compactor = createTimelineCompactor(cut.ms, limits);
  compactor.push(text);
  const c = compactor.end();
  if (!c.ok) return c.code === 'TL_ALL_OLD' && isStored(vault, sha256) ? { already: true, keptFrom: cut.date } : compactFailure(c.code, cut.date, byCutoff);
  return { kind, sha256, text: c.text, stored: new TextEncoder().encode(c.text), dropped: c.dropped, keptFrom: cut.date, positions: c.positions, cutoff, from: cut.ms };
}

/**
 * SRC-10, STO-01, SRC-09, SRC-11: recognize, check with the kind's parser, and only then store. A refused file is not
 * stored. `onProgress(read, size)` is called while a large file streams.
 */
export async function addSource(
  vault: Database, fileName: string, file: PickedFile, now: number, maxBytes = MAX_SOURCE_BYTES,
  onProgress?: (read: number, size: number) => void,
): Promise<FileResult> {
  const p = await prepare(vault, file, now, maxBytes, onProgress);
  if (typeof p === 'string') return refused(fileName, p);
  if ('already' in p) return { fileName: fileName === '' ? 'unnamed file' : fileName, outcome: 'already', kind: 'timeline', warnings: [], moreWarnings: 0, dropped: 0, keptFrom: p.keptFrom };
  const { kind, sha256 } = p;
  const r = readChecked(kind, sha256, p.text);
  if (typeof r === 'string') return refused(fileName, r);
  // SRC-09: the copy without other senders when messages were left out.
  let stored = r.storedText === null ? p.stored : new TextEncoder().encode(r.storedText);
  let cutBefore: number | null = p.kind === 'timeline' && p.cutoff !== null && p.keptFrom === p.cutoff.date ? p.cutoff.ms : null; // STO-13: the seam this copy was cut at
  let keptFrom = p.keptFrom;
  // STO-13 (f): DoorDash, texts, card statements and Google Pay are cut at the history cutoff at import (a Timeline copy was, by the compactor; dashcam files after the run).
  if (p.cutoff !== null && (kind === 'doordash' || kind === 'sms' || kind === 'card' || kind === 'gpay')) {
    const out = cutSource(kind, sha256, r.storedText ?? p.text, before(p.cutoff.ms));
    if (out.kind === 'remove') return refused(fileName, msgOlderThanCutoff(p.cutoff.date));
    if (out.kind === 'cut' && typeof readChecked(kind, sha256, out.text) !== 'string') { stored = new TextEncoder().encode(out.text); cutBefore = p.cutoff.ms; keptFrom = p.cutoff.date; }
  }
  const name = fileName === '' ? 'unnamed file' : fileName; // STO-07: the manifest needs a non-empty name
  // STO-12: a new file is stored gzip, packed only when its id is not stored yet; a failed pack stores nothing.
  let added = false;
  if (!isStored(vault, sha256)) {
    let gz: Uint8Array;
    try { gz = await pack(stored); } catch { return refused(fileName, MSG_UNREADABLE); }
    added = addRawSource(vault, { kind, fileName: name, sha256, importedAt: now, bytes: gz, encoding: 'gzip', size: stored.length, cutBefore });
  } else {
    // STO-13 (f): a stored row a removal cut is refilled in place from this read when the cutoff now allows earlier data (none, or before the
    // row's seam); it keeps its id, name, import time and order. For Timeline, SRC-11's window still applies, so old years never come back.
    const seam = vault.selectValue('SELECT cut_before FROM raw_source WHERE sha256 = ?', [sha256]) as number | null | undefined;
    // STO-15 (D-74 (1)): a row a range removal cut is refilled by any new read, so the removed dates come back.
    const ranged = vault.selectValue('SELECT cut_ranges IS NOT NULL FROM raw_source WHERE sha256 = ?', [sha256]) === 1;
    // A refill never stores less than the row holds: the new read must start earlier than the row's own start (a Timeline copy
    // holds from its seam minus SRC-06 c's vote window; the others from the seam).
    const held = typeof seam === 'number' ? (kind === 'timeline' ? seam - VOTE_WINDOW_MS : seam) : null;
    // STO-15 (D-74 (1)): for Timeline the new read must also start no later than the row's own earliest kept data (`held` when it has a
    // seam, else the stored copy's earliest segment or position), or SRC-11's window of today would drop older data the row holds.
    let rangedRefill = ranged;
    if (ranged && kind === 'timeline') {
      let from: number | null = held;
      if (from === null) {
        const old = readRawSource(vault, sha256);
        try { from = old === null ? null : earliestKept(await unpackText(old)); } catch { from = null; }
      }
      rangedRefill = from === null || p.from <= from;
    }
    if (rangedRefill || (held !== null && p.from < held)) {
      let gz: Uint8Array;
      try { gz = await pack(stored); } catch { return refused(fileName, MSG_UNREADABLE); }
      refillRawSource(vault, sha256, gz, stored.length, cutBefore);
      return { fileName: name, outcome: 'refilled', kind, warnings: r.warnings.slice(0, MAX_WARNINGS), moreWarnings: Math.max(0, r.warnings.length - MAX_WARNINGS), dropped: kind === 'timeline' ? p.dropped : r.dropped, keptFrom };
    }
  }
  if (!added && kind === 'timeline' && p.positions > 0) {
    // SRC-11, STO-01 (D-54): a stored version-1 copy gets the raw positions of this read, in place; nothing else changes.
    // STO-12: the earlier copy is read through unpackText, whether it is `gzip` or a `none` row from before the startup pass.
    const old = readRawSource(vault, sha256);
    let oldText = '';
    try { if (old !== null) oldText = await unpackText(old); } catch { /* unreadable: not a version-1 copy; nothing changes */ }
    if (oldText.startsWith(V1_COPY_HEAD)) {
      // The earlier copy stays in use when the upgrade fails: the file counts as already imported, with a fixed notice (never the error's text).
      const keep: FileResult = { fileName: name, outcome: 'already', kind: 'timeline', warnings: [MSG_NOT_UPGRADED], moreWarnings: 0, dropped: 0, keptFrom: null };
      let upgraded: string;
      // The parse of the fresh text is out of scope here; the upgraded text is parsed once, whole (the stored copy is
      // not re-validated otherwise, so a cheaper check would trust it blindly).
      try { upgraded = upgradeCopy(oldText, p.text); } catch { return keep; }
      if (typeof readChecked(kind, sha256, upgraded) === 'string') return keep;
      try {
        const bytes = new TextEncoder().encode(upgraded);
        replaceRawSourceBytes(vault, sha256, await pack(bytes), bytes.length);
      } catch { return keep; }
      return { fileName: name, outcome: 'updated', kind: 'timeline', warnings: [], moreWarnings: 0, dropped: 0, keptFrom: null, positions: p.positions };
    }
  }
  return {
    fileName: name, outcome: added ? 'added' : 'already', kind,
    warnings: r.warnings.slice(0, MAX_WARNINGS), moreWarnings: Math.max(0, r.warnings.length - MAX_WARNINGS),
    // Nothing new was stored: the cutoff's counts would describe a file that is not this copy.
    dropped: !added ? 0 : kind === 'timeline' ? p.dropped : r.dropped, keptFrom: added ? keptFrom : null,
  };
}

/** SRC-12: refusals that mean "not a source file"; inside an archive they are counted, not listed (D-65, Q1). */
const NOT_A_SOURCE = new Set([MSG_NOT_UTF8, MSG_UNKNOWN]);
const MSG_STOPPED = 'The rest of this archive could not be read. The files listed before this line were imported as shown.';
const MSG_NOTHING_FOUND = 'No Timeline, DoorDash, dashcam, text-message, card statement or Google Pay file was found in this archive. Nothing was stored.';

/** SRC-12: `<archive>/<path inside>`, kept within 1024 characters (its first and last 500 joined by `...`). */
export function entryName(archive: string, path: string): string {
  const name = [...`${archive === '' ? 'unnamed file' : archive}/${path}`]; // characters, so a pair is never split
  return name.length <= 1024 ? name.join('') : `${name.slice(0, 500).join('')}...${name.slice(-500).join('')}`;
}

/** STO-10: `done` is called once the file's bytes are all read, before it is checked and stored. */
function announced(f: ArchiveFile, done: () => void): ArchiveFile {
  return {
    size: f.size,
    async arrayBuffer() { const b = await f.arrayBuffer(); done(); return b; },
    stream() {
      const r = f.stream().getReader();
      return new ReadableStream<Uint8Array>({
        async pull(c) { const x = await r.read(); if (x.done) { done(); c.close(); } else c.enqueue(x.value); },
        async cancel(reason) { await r.cancel(reason); },
      }, { highWaterMark: 0 });
    },
  };
}

/**
 * SRC-10, SRC-12, STO-10: one picked file: an archive gives a line per entry and one count of the files that are not
 * sources; any other file is SRC-10's. Entries share the import time `now` and keep archive order (STO-01).
 * `onProgress` gets the share read of a large file or, for an archive, of the archive itself (design 0044);
 * `onEntry(index, name)` is called once each file inside an archive is read, while it is checked and stored.
 */
export async function importPicked(
  vault: Database, fileName: string, file: Blob, now: number, maxBytes = MAX_SOURCE_BYTES,
  onProgress?: ArchiveProgress, onEntry?: (index: number, name: string) => void,
): Promise<SourceResult[]> {
  const list = await listArchive(file, fileName, undefined, onProgress);
  if (list === null) return [await addSource(vault, fileName, file, now, maxBytes, onProgress && ((read, size) => onProgress(read, size, false)))];
  if (list.kind === 'backup') return [refused(fileName, MSG_VAULT)];
  if (list.kind === 'refused') return [refused(fileName, list.reason)];
  const out: SourceResult[] = [];
  let skipped = 0, index = 0;
  const entries = list.entries();
  for (;;) {
    // Only reading the archive is caught here; a storage error from addSource reaches the caller as for a picked file.
    let step: IteratorResult<ArchiveEntry>;
    try { step = await entries.next(); } catch (e) {
      // The check passed, so this is the browser failing on a second read; the entries before it stand.
      const first = out.length === 0 && skipped === 0;
      out.push(refused(fileName, !first ? MSG_STOPPED : e instanceof ImportError ? e.message : MSG_UNREADABLE));
      break;
    }
    if (step.done) break;
    const e = step.value;
    // A gzip of one file is listed under the archive's own name.
    const name = list.single ? (fileName === '' ? 'unnamed file' : fileName) : entryName(fileName, e.path);
    const i = ++index;
    // STO-10: inside an archive the archive's own progress is shown, never SRC-11's share of the entry.
    const r = 'refused' in e ? refused(name, e.refused) : await addSource(vault, name, announced(e.file, () => onEntry?.(i, name)), now, maxBytes);
    if (r.outcome === 'refused' && NOT_A_SOURCE.has(r.reason)) skipped++;
    else out.push(r);
  }
  if (out.length === 0) return [refused(fileName, MSG_NOTHING_FOUND)];
  if (skipped > 0) out.push({ fileName, outcome: 'skipped', count: skipped });
  return out;
}

/**
 * SRC-10: check a file with its kind's parser and keep only what the import needs, so the parsed file (the largest
 * object of an import) is released as soon as this returns. A string is the refusal text.
 */
function readChecked(kind: SourceKind, sha256: string, text: string): { warnings: string[]; dropped: number; storedText: string | null } | string {
  let r: ReturnType<typeof parseSource>;
  try { r = parseSource(kind, sha256, text); } catch { return MSG_UNREADABLE; } // a thrown error may quote the file
  if (!r.ok) return `${KIND_NAME[kind]}: ${r.reason} Nothing was stored.`;
  return { warnings: r.warnings, dropped: r.dropped, storedText: r.storedText };
}

/** STO-10: one STO-09 run when the vault's files differ from the working DB's, then the summary. */
export async function finishImport(vault: Database, work: Database, now: number): Promise<ImportSummary> {
  let replaced: ReplacedSource[] = [], trimmed: ReplacedSource[] = [];
  let cutAtCutoff: ImportSummary['cutAtCutoff'] = { cut: [], removed: [] };
  if (isStale(vault, work)) {
    try {
      ({ replaced, trimmed, cutAtCutoff } = await recomputeAfterImport(vault, work, now));
    } catch (e) {
      throw new RecomputeAfterImportError(e instanceof Error ? e.message : String(e), readStatus(vault, work));
    }
  }
  return importSummary(vault, work, now, replaced, trimmed, cutAtCutoff);
}

function readOutput<T>(work: Database, name: string): T | undefined {
  const j = work.selectValue('SELECT json FROM output WHERE name = ?', [name]) as string | undefined;
  return j === undefined ? undefined : (JSON.parse(j) as T);
}

/** STO-10: read from the working DB and the vault; every number is ours, nothing is the file's text. */
export function importSummary(vault: Database, work: Database, now: number, replaced: ReplacedSource[], trimmed: ReplacedSource[], cutAtCutoff: ImportSummary['cutAtCutoff'] = { cut: [], removed: [] }): ImportSummary {
  const { timeZone } = readVaultInputs(vault);
  const format = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const day = (ms: number): string => {
    const part = (type: string): string => format.formatToParts(ms).find((x) => x.type === type)!.value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  };
  const stored: Record<SourceKind, number> = { timeline: 0, doordash: 0, dashcam: 0, sms: 0, card: 0, gpay: 0 };
  for (const r of vault.selectObjects('SELECT kind, count(*) AS n FROM raw_source GROUP BY kind')) stored[r.kind as SourceKind] = r.n as number;
  const { stops, trips } = readWorkStatus(work);
  const span = work.selectObject('SELECT min(start_ms) AS first, max(end_ms) AS last FROM item');
  const range = span && span.first !== null ? { first: day(span.first as number), last: day(span.last as number) } : null;
  // EVT-01: every event is on a stop or unattached, so together they hold every order.
  const orders = new Set<string>();
  for (const j of work.selectValues("SELECT json FROM item WHERE kind = 'stop'")) {
    for (const e of (JSON.parse(j as string) as { events: { order: string }[] }).events) orders.add(e.order);
  }
  const unattached = readOutput<{ unattached: { time: number; order: string }[] }>(work, 'timeline')?.unattached ?? [];
  for (const e of unattached) orders.add(e.order);
  const days = [...new Set(unattached.map((e) => day(e.time)))].sort();
  const facts = readOutput<{ activities: Activity[] }>(work, 'facts');
  const dashcam = readOutput<DashcamSummary>(work, 'dashcam');
  const retention = dashcam ? checkDashcamRetention(dashcam, facts?.activities ?? [], now, timeZone) : { remind: false, newestFix: null, daysWithoutDashcam: [] };
  return {
    timeZone, stored, range, stops, trips, orders: orders.size,
    outsideData: { orders: new Set(unattached.map((e) => e.order)).size, days },
    dashcam: retention,
    newestDashcamDay: retention.newestFix === null ? null : day(retention.newestFix),
    positionDays: readOutput<DayRange[]>(work, 'positionDays') ?? null,
    rejected: readOutput<RejectedSource[]>(work, 'rejected') ?? [],
    replaced, trimmed, cutAtCutoff,
  };
}

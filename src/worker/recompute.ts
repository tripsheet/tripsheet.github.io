// Recompute from raw sources and the vault (design 0020; STO-01 to STO-03). Pure of the browser, so Node tests run it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { parseDashcam, type DashcamFile } from '../core/dashcam';
import { before } from '../core/cleanup';
import { cutDashcamText } from '../core/history';
import { parseDoorDash, type DoorDashFile } from '../core/doordash';
import { PIPELINE_VERSION, runPipeline, type PipelineAnswers, type PipelineInput, type PipelineResult } from '../core/pipeline';
import { sameOutcome, supersededCandidates, type SourceFiles } from '../core/supersede';
import { readSmsFile, type SmsFile } from '../core/sms';
import { parseTimeline, type TimelineFile } from '../core/timeline';
import { positionsOnlyCopy } from '../core/timelineCompact';
import { pack, unpackText } from '../storage/gzip';
import { answerKey, cutoffMs, deleteAnswer, listRawSources, migrateVault, readExportState, readRawSource, readRawSourceById, refillRawSource, supersedeRawSources, readVaultInputs, type RawSourceInfo, type SourceKind } from '../storage/vault';
import { endRun, readComputedSources, readComputedVersion, readWorkStatus, runCutOff, startRun, writeWork, type RejectedSource } from '../storage/work';
import { buildRoadPlans, buildTracks } from './days';
import type { StorageStatus } from './protocol';

export function readStatus(vault: Database, work: Database): StorageStatus {
  const exp = readExportState(vault);
  return {
    exportedAt: exp.exportedAt, changedSinceExport: exp.changed,
    vaultSchema: vault.selectValue('PRAGMA user_version') as number,
    pipelineVersion: PIPELINE_VERSION,
    rawSources: vault.selectValue('SELECT count(*) FROM raw_source') as number,
    runCutOff: runCutOff(work),
    ...readWorkStatus(work),
  };
}

export interface Loaded {
  files: SourceFiles; rejected: RejectedSource[]; stored: Map<string, StoredSource>; sources: string[];
  given: PipelineInput['given']; answers: PipelineAnswers;
}

/** One parsed raw source, tagged by kind. */
export type ParsedFile =
  | { kind: 'timeline'; file: TimelineFile } | { kind: 'doordash'; file: DoorDashFile }
  | { kind: 'dashcam'; file: DashcamFile } | { kind: 'sms'; file: SmsFile };
export type SourceParse =
  | { ok: true; parsed: ParsedFile; warnings: string[]; dropped: number; storedText: string | null }
  | { ok: false; reason: string };

/**
 * SRC-10, STO-01: the one parse path of recompute and import, so a file accepted at import is accepted at
 * recompute. `warnings` are the parser's fixed texts; `storedText` is SRC-09's copy when messages were left out.
 */
export function parseSource(kind: SourceKind, sha256: string, text: string): SourceParse {
  switch (kind) {
    case 'timeline': { const r = parseTimeline(sha256, text); return r.ok ? { ok: true, parsed: { kind, file: r.file }, warnings: r.file.warnings.map((w) => w.text), dropped: 0, storedText: null } : { ok: false, reason: r.warning.text }; }
    case 'doordash': { const r = parseDoorDash(sha256, text); return r.ok ? { ok: true, parsed: { kind, file: r.file }, warnings: r.file.warnings.map((w) => w.text), dropped: 0, storedText: null } : { ok: false, reason: r.warning.text }; }
    case 'dashcam': { const r = parseDashcam(sha256, text); return r.ok ? { ok: true, parsed: { kind, file: r.file }, warnings: r.file.warnings.map((w) => w.text), dropped: 0, storedText: null } : { ok: false, reason: r.warning.text }; }
    case 'sms': { const r = readSmsFile(text, sha256); return r.ok ? { ok: true, parsed: { kind, file: r.file }, warnings: [], dropped: r.file.stored.dropped, storedText: r.file.stored.dropped > 0 ? r.file.stored.text : null } : { ok: false, reason: r.error }; }
  }
}

/** A raw source without its bytes: load keeps only this, so a file's bytes are dropped once parsed (issue #166). */
export type StoredSource = RawSourceInfo;

/** STO-03, STO-12: a raw source as the working DB records it, `sha256:size` (uncompressed), so SRC-11's position upgrade (same id, more bytes) counts as a change and compressing a row does not. */
export const sourceRecord = (s: { sha256: string; size: number }): string => `${s.sha256}:${s.size}`;

/** STO-12: the fixed text for a compressed row that does not decompress to UTF-8 text. */
export const MSG_DAMAGED = 'The stored copy of this file is damaged and cannot be read.';

/** What one raw source gave: its parsed file, or the fixed reason it was left out (STO-01). */
type Outcome = { ok: true; parsed: ParsedFile } | { ok: false; reason: string };

/**
 * STO-11 (design 0059): the parse results kept between runs of one vault connection. `generation` is the value of the write
 * counter they were made under; any write of a raw source row changes the counter and empties the cache before the next use.
 */
interface ParseCache { generation: number; byId: Map<number, Outcome> }
const caches = new WeakMap<Database, ParseCache>();

/** STO-11: TEMP triggers add 1 to a counter at every insert, update and delete of a raw source row, by any path (the way STO-08's triggers catch every answer write). */
const COUNTER_TRIGGERS = ['insert', 'update', 'delete'] as const;
function writeCounter(vault: Database): { generation: number; fresh: boolean } {
  const have = vault.selectValue("SELECT count(*) FROM sqlite_temp_master WHERE name IN ('parse_gen', 'parse_gen_insert', 'parse_gen_update', 'parse_gen_delete')") as number;
  let fresh = false;
  if (have !== 4) { // the counter or a trigger is missing: no cached result can be trusted
    fresh = true;
    vault.exec('CREATE TEMP TABLE IF NOT EXISTS parse_gen (n INTEGER NOT NULL) STRICT');
    if (vault.selectValue('SELECT count(*) FROM temp.parse_gen') === 0) vault.exec('INSERT INTO temp.parse_gen (n) VALUES (0)');
    for (const op of COUNTER_TRIGGERS) {
      const on = op === 'delete' ? 'DELETE' : op === 'insert' ? 'INSERT' : 'UPDATE';
      vault.exec(`CREATE TEMP TRIGGER IF NOT EXISTS parse_gen_${op} AFTER ${on} ON main.raw_source BEGIN UPDATE temp.parse_gen SET n = n + 1; END`);
    }
    vault.exec('UPDATE temp.parse_gen SET n = n + 1');
  }
  return { generation: vault.selectValue('SELECT n FROM temp.parse_gen') as number, fresh };
}

/**
 * STO-01, STO-02, STO-11, STO-12: read every raw source (import order, one at a time) and the vault. The rows are listed
 * without bytes and read by id, so no SQLite statement is open across an await; a row's bytes and text are dropped once parsed.
 * STO-11 (design 0059): a row's outcome is kept for the next run while no raw source row was written; the file arrays are built
 * fresh in every call, so a caller that replaces or filters them never touches the cache.
 */
export async function load(vault: Database): Promise<Loaded> {
  const timeline: TimelineFile[] = [];
  const doordash: DoorDashFile[] = [];
  const dashcam: DashcamFile[] = [];
  const sms: SmsFile[] = [];
  const rejected: RejectedSource[] = [];
  const stored = new Map<string, StoredSource>();
  const { generation, fresh } = writeCounter(vault);
  let cache = caches.get(vault);
  if (cache === undefined || fresh || cache.generation !== generation) {
    cache?.byId.clear(); // before any new parse, so memory never holds old and new results together
    cache = { generation, byId: new Map() };
    caches.set(vault, cache);
  }
  // STO-01: import order; the file id is the SHA-256 (SRC-05); a rejected file is left out and listed.
  for (const src of listRawSources(vault)) {
    stored.set(src.sha256, src);
    let outcome: Outcome | null | undefined = cache.byId.get(src.id);
    if (outcome === undefined) {
      outcome = await readOutcome(vault, src);
      // A row that is gone is never cached; a result is kept only if nothing was written while it was being read.
      if (outcome !== null && (vault.selectValue('SELECT n FROM temp.parse_gen') as number) === generation && caches.get(vault) === cache) cache.byId.set(src.id, outcome);
    }
    if (outcome === null) { rejected.push({ sha256: src.sha256, fileName: src.fileName, reason: reasonGone(src) }); continue; }
    if (!outcome.ok) { rejected.push({ sha256: src.sha256, fileName: src.fileName, reason: outcome.reason }); continue; }
    switch (outcome.parsed.kind) {
      case 'timeline': timeline.push(outcome.parsed.file); break;
      case 'doordash': doordash.push(outcome.parsed.file); break;
      case 'dashcam': dashcam.push(outcome.parsed.file); break;
      case 'sms': sms.push(outcome.parsed.file); break;
    }
  }
  // STO-02: answers in save order.
  const { answers, labels, flexMarks, timeZone, vehicles, preserved } = readVaultInputs(vault);
  return { files: { timeline, doordash, dashcam, sms }, rejected, stored, sources: [...stored.values()].map(sourceRecord), given: { timeZone, labels, flexMarks, vehicles, preserved }, answers };
}

const reasonGone = (src: StoredSource): string => (src.encoding === 'gzip' ? MSG_DAMAGED : 'The file is not valid UTF-8 text.');

/** One row read, unpacked and parsed; null when the row is gone (a row that vanished between the list and the read counts as unreadable, as before). */
async function readOutcome(vault: Database, src: StoredSource): Promise<Outcome | null> {
  const row = readRawSourceById(vault, src.id);
  if (row === null) return null;
  let text: string;
  try { text = await unpackText(row); } catch { return { ok: false, reason: reasonGone(src) }; }
  const r = parseSource(src.kind, src.sha256, text);
  return r.ok ? { ok: true, parsed: r.parsed } : { ok: false, reason: r.reason };
}

/** STO-03, STO-12: the vault's raw sources in import order, as the working DB records them (`size` is uncompressed). */
const vaultSources = (vault: Database): string => vault.selectValues("SELECT sha256 || ':' || size FROM raw_source ORDER BY imported_at, id").join(',');

/** STO-03, STO-10: the working DB was computed from other raw sources than the vault holds now (a missing record counts). */
export const isStale = (vault: Database, work: Database): boolean => readComputedSources(work) !== vaultSources(vault);

/** STO-03: read every raw source and the vault, run the pipeline, then replace the working DB in one transaction. */
export function recompute(vault: Database, work: Database, now: number): Promise<StorageStatus> {
  return guarded(work, now, () => runRecompute(vault, work, now));
}

/** STO-11: every run is marked before it starts and unmarked when it ends, by writeWork or by a throw. */
export async function guarded<T>(work: Database, now: number, run: () => Promise<T>): Promise<T> {
  startRun(work, now);
  try { return await run(); } finally {
    try { endRun(work); } catch { /* the mark stays: the next start will not repeat the run */ }
  }
}

async function runRecompute(vault: Database, work: Database, now: number): Promise<StorageStatus> {
  const l = await load(vault);
  const result = runPipeline({ ...l.files, given: l.given, answers: l.answers });
  writeWork(work, result, l.rejected, PIPELINE_VERSION, now, l.sources, buildTracks(result), buildRoadPlans(result));
  dropObsoleteRoads(vault, result);
  return readStatus(vault, work);
}

/**
 * DIST-09, D-47 (4): delete the road answers whose every overlapping drive trip the dashcam now covers. They already change
 * nothing; a failed delete is retried by the next run.
 */
function dropObsoleteRoads(vault: Database, result: PipelineResult): void {
  if (result.obsoleteRoads.length === 0) return;
  try { vault.transaction(() => { for (const a of result.obsoleteRoads) deleteAnswer(vault, 'roads', answerKey('roads', a)); }); } catch { /* kept until the next run */ }
}

export interface ReplacedSource { kind: SourceKind; fileName: string; importedAt: number }

/**
 * STO-03, STO-09: the recompute after an import action added its files. Older files that the proof shows add nothing
 * are removed, and Timeline files that add only raw positions are cut to them (D-55; design 0030). The working DB is
 * written first (origins then point only at stored files), then the vault.
 */
export interface AfterImport { status: StorageStatus; replaced: ReplacedSource[]; trimmed: ReplacedSource[]; cutAtCutoff: { cut: ReplacedSource[]; removed: ReplacedSource[] } }
export function recomputeAfterImport(vault: Database, work: Database, now: number): Promise<AfterImport> {
  return guarded(work, now, () => runAfterImport(vault, work, now));
}

async function runAfterImport(vault: Database, work: Database, now: number): Promise<AfterImport> {
  const l = await load(vault);
  let input: PipelineInput = { ...l.files, given: l.given, answers: l.answers };
  let full = runPipeline(input);
  // STO-13 (f): with a history cutoff, a dashcam file new in this import (its corrected time is known only now) is cut at it, and the run
  // repeats once before STO-09 picks its candidates. The vault rows change only together with STO-09's writes, after the runs succeeded.
  const cutAtCutoff: AfterImport['cutAtCutoff'] = { cut: [], removed: [] };
  const cutoffCuts = new Map<string, { gz: Uint8Array; size: number; file: DashcamFile }>();
  const cutoffGone = new Set<string>();
  const k = cutoffMs(readVaultInputs(vault));
  const computed = readComputedSources(work);
  if (k !== null && computed !== null) { // without the list of the last run no file can be told from a new one: none is cut
    const known = new Set(computed.split(',').map((r) => r.split(':')[0]!));
    const noted: Record<string, ReplacedSource> = {};
    for (const src of l.stored.values()) {
      if (src.kind !== 'dashcam' || known.has(src.sha256)) continue;
      try {
        const row = readRawSourceById(vault, src.id);
        if (row === null) continue;
        const text = await unpackText(row);
        const parsed = parseDashcam(src.sha256, text);
        if (!parsed.ok) continue;
        const out = cutDashcamText(text, before(k), src.sha256, parsed.file, full.dashcam);
        noted[src.sha256] = { kind: src.kind, fileName: src.fileName, importedAt: src.importedAt };
        if (out.kind === 'remove') { cutoffGone.add(src.sha256); cutAtCutoff.removed.push(noted[src.sha256]!); }
        else if (out.kind === 'cut') {
          const again = parseDashcam(src.sha256, out.text);
          if (!again.ok) continue;
          const bytes = new TextEncoder().encode(out.text);
          cutoffCuts.set(src.sha256, { gz: await pack(bytes), size: bytes.length, file: again.file });
          cutAtCutoff.cut.push(noted[src.sha256]!);
        }
      } catch { /* STO-13: a file that cannot be cut stays whole */ }
    }
    if (cutoffCuts.size + cutoffGone.size > 0) {
      l.files.dashcam = l.files.dashcam.filter((f) => !cutoffGone.has(f.fileId)).map((f) => cutoffCuts.get(f.fileId)?.file ?? f);
      input = { ...l.files, given: l.given, answers: l.answers };
      full = runPipeline(input);
    }
  }
  /** The working DB's source records after the cutoff's cuts and STO-09's removals and trims. */
  const recordsOf = (removed: ReadonlySet<string>, trimmed: ReadonlyMap<string, { size: number }>): string[] =>
    [...l.stored.values()].filter((s) => !removed.has(s.sha256) && !cutoffGone.has(s.sha256))
      .map((s) => sourceRecord(trimmed.has(s.sha256) ? { sha256: s.sha256, size: trimmed.get(s.sha256)!.size } : cutoffCuts.has(s.sha256) ? { sha256: s.sha256, size: cutoffCuts.get(s.sha256)!.size } : s));
  const atCutoff = { removed: [...cutoffGone], cut: [...cutoffCuts].map(([sha256, c]) => ({ sha256, bytes: c.gz, size: c.size, cutBefore: k! })) };
  const { remove, trim } = supersededCandidates(l.files, full);
  // STO-09: each trim candidate's positions-only copy; one that is not cut or does not parse leaves its file whole.
  // STO-12: the stored copy is read through unpackText and the cut copy is packed before the vault transaction.
  const cut = new Map<string, { gz: Uint8Array; size: number; file: TimelineFile }>();
  for (const id of trim) {
    try {
      const row = readRawSource(vault, id);
      if (row === null) continue;
      const text = positionsOnlyCopy(await unpackText(row));
      if (text === null) continue;
      const r = parseTimeline(id, text);
      if (!r.ok) continue;
      const bytes = new TextEncoder().encode(text);
      cut.set(id, { gz: await pack(bytes), size: bytes.length, file: r.file });
    } catch { /* STO-09: a file that cannot be read or packed stays whole */ }
  }
  let proof: PipelineResult | null = null;
  if (remove.size > 0 || cut.size > 0) {
    try {
      const keep = <T extends { fileId: string }>(fs: readonly T[]): T[] => fs.filter((f) => !remove.has(f.fileId));
      const { timeline, doordash, dashcam, sms } = l.files;
      const r = runPipeline({ ...input, timeline: keep(timeline).map((f) => cut.get(f.fileId)?.file ?? f), doordash: keep(doordash), dashcam: keep(dashcam), sms: keep(sms) });
      if (sameOutcome(full, r)) proof = r;
    } catch { /* STO-09: a failed proof run keeps every file */ }
  }
  if (proof === null) {
    writeWork(work, full, l.rejected, PIPELINE_VERSION, now, recordsOf(new Set(), new Map()), buildTracks(full), buildRoadPlans(full));
    try { supersedeRawSources(vault, [], [], atCutoff); } catch { return { status: readStatus(vault, work), replaced: [], trimmed: [], cutAtCutoff: { cut: [], removed: [] } }; }
    return { status: readStatus(vault, work), replaced: [], trimmed: [], cutAtCutoff };
  }
  // STO-03: without the removed files and with the trimmed files' new byte lengths.
  const records = recordsOf(remove, cut);
  writeWork(work, proof, l.rejected, PIPELINE_VERSION, now, records, buildTracks(proof), buildRoadPlans(proof));
  const byTime = (ids: Iterable<string>): StoredSource[] => [...ids].map((id) => l.stored.get(id)!).sort((a, b) => a.importedAt - b.importedAt || a.id - b.id);
  const summary = (r: StoredSource): ReplacedSource => ({ kind: r.kind, fileName: r.fileName, importedAt: r.importedAt });
  const replaced = byTime(remove), trimmed = byTime(cut.keys());
  // STO-09: the working DB already holds the same outcome; a failed transaction leaves the files for the next import.
  try { supersedeRawSources(vault, replaced.map((r) => r.sha256), trimmed.map((r) => ({ sha256: r.sha256, bytes: cut.get(r.sha256)!.gz, size: cut.get(r.sha256)!.size })), atCutoff); } catch { return { status: readStatus(vault, work), replaced: [], trimmed: [], cutAtCutoff: { cut: [], removed: [] } }; }
  return { status: readStatus(vault, work), replaced: replaced.map(summary), trimmed: trimmed.map(summary), cutAtCutoff };
}

/** STO-12: free pages at least half of the vault file and at least this many bytes: the vault is vacuumed. */
const VACUUM_MIN_FREE_BYTES = 32 * 1024 * 1024;

/**
 * STO-12 (D-58 (1)): compress every `none` row, in import order, each in its own transaction (one autocommit UPDATE), so a
 * killed tab leaves every row whole, either `none` or `gzip`. A row whose pack fails stays `none`. `onProgress(done, total)`
 * is called before the first row and after each. Runs under STO-11's run mark, set by the caller. Returns how many rows it compressed.
 */
async function compressStored(vault: Database, onProgress: ((done: number, total: number) => void) | undefined): Promise<number> {
  const ids = vault.selectValues("SELECT id FROM raw_source WHERE encoding = 'none' ORDER BY imported_at, id") as number[];
  onProgress?.(0, ids.length);
  let compressed = 0;
  for (const [i, id] of ids.entries()) {
    const row = readRawSourceById(vault, id);
    if (row !== null && row.encoding === 'none') {
      try {
        const gz = await pack(row.bytes);
        vault.exec({ sql: "UPDATE raw_source SET bytes = ?, encoding = 'gzip' WHERE id = ? AND encoding = 'none'", bind: [gz, id] });
        compressed++;
      } catch { /* STO-12: the row stays plain, readable as before; the next start tries again */ }
    }
    onProgress?.(i + 1, ids.length);
  }
  return compressed;
}

/** STO-12: whether the free pages are at least half of the vault file and at least 32 MiB. */
export function needsVacuum(vault: Database, minFreeBytes = VACUUM_MIN_FREE_BYTES): boolean {
  const free = vault.selectValue('PRAGMA freelist_count') as number;
  const pages = vault.selectValue('PRAGMA page_count') as number;
  const pageSize = vault.selectValue('PRAGMA page_size') as number;
  return free * 2 >= pages && free * pageSize >= minFreeBytes;
}

/**
 * Startup: migrate the vault (STO-04); if the previous run was cut off (a tab killed during a recompute, the pass or the vacuum), open
 * without recomputing, compressing or vacuuming (STO-11, `runCutOff` in the status; "Recompute from scratch" clears it); else compress the stored files and vacuum (STO-12, under STO-11's mark), then recompute when the stored pipeline
 * version is missing or differs, or the sources differ (STO-03). Compressing changes no `size`, so it never makes the working DB stale.
 */
export async function startStorage(
  vault: Database, work: Database, now: number, onMigrating?: (done: number, total: number) => void, vacuumMinBytes = VACUUM_MIN_FREE_BYTES,
): Promise<StorageStatus> {
  migrateVault(vault);
  if (runCutOff(work)) return readStatus(vault, work);
  let compressed = 0;
  if (vault.selectValue("SELECT count(*) FROM raw_source WHERE encoding = 'none'") as number > 0) compressed = await guarded(work, now, () => compressStored(vault, onMigrating));
  // STO-12: best effort, and only in a start whose pass compressed a row: a vacuum that kills the tab leaves STO-11's mark, so it is not retried
  // at every start, and one that throws never blocks the STO-03 check below.
  if (compressed > 0 && needsVacuum(vault, vacuumMinBytes)) {
    try { await guarded(work, now, async () => { vault.exec('VACUUM'); }); } catch { /* the vault keeps its size; nothing else is affected */ }
  }
  const stored = readComputedVersion(work);
  // STO-03: also when the recorded raw sources differ from the vault's (an import cut off between two files).
  if (stored === null || stored !== PIPELINE_VERSION || isStale(vault, work)) return recompute(vault, work, now);
  return readStatus(vault, work);
}

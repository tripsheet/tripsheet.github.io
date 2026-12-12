// Recompute from raw sources and the vault (design 0020; STO-01 to STO-03). Pure of the browser, so Node tests run it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { parseDashcam, type DashcamFile } from '../core/dashcam';
import { parseDoorDash, type DoorDashFile } from '../core/doordash';
import { PIPELINE_VERSION, runPipeline, type PipelineAnswers, type PipelineInput, type PipelineResult } from '../core/pipeline';
import { sameOutcome, supersededCandidates, type SourceFiles } from '../core/supersede';
import { readSmsFile, type SmsFile } from '../core/sms';
import { parseTimeline, type TimelineFile } from '../core/timeline';
import { positionsOnlyCopy } from '../core/timelineCompact';
import { forEachRawSource, migrateVault, readExportState, readRawSourceBytes, supersedeRawSources, readVaultInputs, type RawSource, type SourceKind } from '../storage/vault';
import { endRun, readComputedSources, readComputedVersion, readWorkStatus, runCutOff, startRun, writeWork, type RejectedSource } from '../storage/work';
import { buildTracks } from './days';
import type { StorageStatus } from './protocol';

export function readStatus(vault: Database, work: Database): StorageStatus {
  const exp = readExportState(vault);
  return {
    exportedAt: exp.exportedAt, changedSinceExport: exp.changed,
    vaultSchema: vault.selectValue('PRAGMA user_version') as number,
    pipelineVersion: PIPELINE_VERSION,
    rawSources: vault.selectValue('SELECT count(*) FROM raw_source') as number,
    ...readWorkStatus(work),
  };
}

interface Loaded {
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
type StoredSource = Omit<RawSource, 'bytes'> & { byteLength: number };

/** STO-03: a raw source as the working DB records it, `sha256:byteLength`, so SRC-11's position upgrade (same id, more bytes) counts as a change. */
const sourceRecord = (s: { sha256: string; byteLength: number }): string => `${s.sha256}:${s.byteLength}`;

/** STO-01, STO-02: read every raw source (import order, one at a time) and the vault. */
function load(vault: Database): Loaded {
  const timeline: TimelineFile[] = [];
  const doordash: DoorDashFile[] = [];
  const dashcam: DashcamFile[] = [];
  const sms: SmsFile[] = [];
  const rejected: RejectedSource[] = [];
  const stored = new Map<string, StoredSource>();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  // STO-01: import order; the file id is the SHA-256 (SRC-05); a rejected file is left out and listed.
  forEachRawSource(vault, ({ bytes, ...src }) => {
    stored.set(src.sha256, { ...src, byteLength: bytes.length });
    const reject = (reason: string): void => { rejected.push({ sha256: src.sha256, fileName: src.fileName, reason }); };
    let text: string;
    try { text = decoder.decode(bytes); } catch { reject('The file is not valid UTF-8 text.'); return; }
    const r = parseSource(src.kind, src.sha256, text);
    if (!r.ok) { reject(r.reason); return; }
    switch (r.parsed.kind) {
      case 'timeline': timeline.push(r.parsed.file); break;
      case 'doordash': doordash.push(r.parsed.file); break;
      case 'dashcam': dashcam.push(r.parsed.file); break;
      case 'sms': sms.push(r.parsed.file); break;
    }
  });
  // STO-02: answers in save order.
  const { answers, labels, flexMarks, timeZone } = readVaultInputs(vault);
  return { files: { timeline, doordash, dashcam, sms }, rejected, stored, sources: [...stored.values()].map(sourceRecord), given: { timeZone, labels, flexMarks }, answers };
}

/** STO-03: the vault's raw sources in import order, as the working DB records them. */
const vaultSources = (vault: Database): string => vault.selectValues("SELECT sha256 || ':' || length(bytes) FROM raw_source ORDER BY imported_at, id").join(',');

/** STO-03, STO-10: the working DB was computed from other raw sources than the vault holds now (a missing record counts). */
export const isStale = (vault: Database, work: Database): boolean => readComputedSources(work) !== vaultSources(vault);

/** STO-03: read every raw source and the vault, run the pipeline, then replace the working DB in one transaction. */
export function recompute(vault: Database, work: Database, now: number): StorageStatus {
  return guarded(work, now, () => runRecompute(vault, work, now));
}

/** STO-11: every run is marked before it starts and unmarked when it ends, by writeWork or by a throw. */
function guarded<T>(work: Database, now: number, run: () => T): T {
  startRun(work, now);
  try { return run(); } finally { endRun(work); }
}

function runRecompute(vault: Database, work: Database, now: number): StorageStatus {
  const l = load(vault);
  const result = runPipeline({ ...l.files, given: l.given, answers: l.answers });
  writeWork(work, result, l.rejected, PIPELINE_VERSION, now, l.sources, buildTracks(result));
  return readStatus(vault, work);
}

export interface ReplacedSource { kind: SourceKind; fileName: string; importedAt: number }

/**
 * STO-03, STO-09: the recompute after an import action added its files. Older files that the proof shows add nothing
 * are removed, and Timeline files that add only raw positions are cut to them (D-55; design 0030). The working DB is
 * written first (origins then point only at stored files), then the vault.
 */
export function recomputeAfterImport(vault: Database, work: Database, now: number): { status: StorageStatus; replaced: ReplacedSource[]; trimmed: ReplacedSource[] } {
  return guarded(work, now, () => runAfterImport(vault, work, now));
}

function runAfterImport(vault: Database, work: Database, now: number): { status: StorageStatus; replaced: ReplacedSource[]; trimmed: ReplacedSource[] } {
  const l = load(vault);
  const input: PipelineInput = { ...l.files, given: l.given, answers: l.answers };
  const full = runPipeline(input);
  const { remove, trim } = supersededCandidates(l.files, full);
  // STO-09: each trim candidate's positions-only copy; one that is not cut or does not parse leaves its file whole.
  const cut = new Map<string, { bytes: Uint8Array; file: TimelineFile }>();
  for (const id of trim) {
    const text = positionsOnlyCopy(new TextDecoder().decode(readRawSourceBytes(vault, id)!));
    if (text === null) continue;
    const r = parseTimeline(id, text);
    if (r.ok) cut.set(id, { bytes: new TextEncoder().encode(text), file: r.file });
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
    writeWork(work, full, l.rejected, PIPELINE_VERSION, now, l.sources, buildTracks(full));
    return { status: readStatus(vault, work), replaced: [], trimmed: [] };
  }
  // STO-03: without the removed files and with the trimmed files' new byte lengths.
  const records = [...l.stored.values()].filter((s) => !remove.has(s.sha256)).map((s) => sourceRecord(cut.has(s.sha256) ? { sha256: s.sha256, byteLength: cut.get(s.sha256)!.bytes.length } : s));
  writeWork(work, proof, l.rejected, PIPELINE_VERSION, now, records, buildTracks(proof));
  const byTime = (ids: Iterable<string>): StoredSource[] => [...ids].map((id) => l.stored.get(id)!).sort((a, b) => a.importedAt - b.importedAt || a.id - b.id);
  const summary = (r: StoredSource): ReplacedSource => ({ kind: r.kind, fileName: r.fileName, importedAt: r.importedAt });
  const replaced = byTime(remove), trimmed = byTime(cut.keys());
  // STO-09: the working DB already holds the same outcome; a failed transaction leaves the files for the next import.
  try { supersedeRawSources(vault, replaced.map((r) => r.sha256), trimmed.map((r) => ({ sha256: r.sha256, bytes: cut.get(r.sha256)!.bytes }))); } catch { return { status: readStatus(vault, work), replaced: [], trimmed: [] }; }
  return { status: readStatus(vault, work), replaced: replaced.map(summary), trimmed: trimmed.map(summary) };
}

/** STO-11: the startup error when the previous run was cut off; the panel prefixes "Computing at startup failed: ". */
export const MSG_RUN_CUT_OFF = 'The last recompute did not finish, perhaps because the device ran out of memory, so it was not started again. Your data is safe: export the vault or make a backup, then press "Recompute from scratch" to try again.';

/**
 * Startup: migrate the vault (STO-04); if the previous run was cut off, throw without recomputing (STO-11); else
 * recompute when the stored pipeline version is missing or differs, or the sources differ (STO-03).
 */
export function startStorage(vault: Database, work: Database, now: number): StorageStatus {
  migrateVault(vault);
  if (runCutOff(work)) throw new Error(MSG_RUN_CUT_OFF);
  const stored = readComputedVersion(work);
  // STO-03: also when the recorded raw sources differ from the vault's (an import cut off between two files).
  if (stored === null || stored !== PIPELINE_VERSION || isStale(vault, work)) return recompute(vault, work, now);
  return readStatus(vault, work);
}

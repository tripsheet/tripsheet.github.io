// Recompute from raw sources and the vault (design 0020; STO-01 to STO-03). Pure of the browser, so Node tests run it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { parseDashcam, type DashcamFile } from '../core/dashcam';
import { parseDoorDash, type DoorDashFile } from '../core/doordash';
import { PIPELINE_VERSION, runPipeline, type PipelineAnswers, type PipelineInput, type PipelineResult } from '../core/pipeline';
import { sameOutcome, supersededCandidates, type SourceFiles } from '../core/supersede';
import { readSmsFile, type SmsFile } from '../core/sms';
import { parseTimeline, type TimelineFile } from '../core/timeline';
import { deleteRawSources, migrateVault, readExportState, readRawSources, readVaultInputs, type RawSource, type SourceKind } from '../storage/vault';
import { readComputedVersion, readWorkStatus, writeWork, type RejectedSource } from '../storage/work';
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
  files: SourceFiles; rejected: RejectedSource[]; stored: Map<string, RawSource>;
  given: PipelineInput['given']; answers: PipelineAnswers;
}

/** STO-01, STO-02: read every raw source (import order) and the vault. */
function load(vault: Database): Loaded {
  const timeline: TimelineFile[] = [];
  const doordash: DoorDashFile[] = [];
  const dashcam: DashcamFile[] = [];
  const sms: SmsFile[] = [];
  const rejected: RejectedSource[] = [];
  const stored = new Map<string, RawSource>();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  // STO-01: import order; the file id is the SHA-256 (SRC-05); a rejected file is left out and listed.
  for (const src of readRawSources(vault)) {
    stored.set(src.sha256, src);
    const reject = (reason: string): void => { rejected.push({ sha256: src.sha256, fileName: src.fileName, reason }); };
    let text: string;
    try { text = decoder.decode(src.bytes); } catch { reject('The file is not valid UTF-8 text.'); continue; }
    switch (src.kind) {
      case 'timeline': { const r = parseTimeline(src.sha256, text); if (r.ok) timeline.push(r.file); else reject(r.warning.text); break; }
      case 'doordash': { const r = parseDoorDash(src.sha256, text); if (r.ok) doordash.push(r.file); else reject(r.warning.text); break; }
      case 'dashcam': { const r = parseDashcam(src.sha256, text); if (r.ok) dashcam.push(r.file); else reject(r.warning.text); break; }
      case 'sms': { const r = readSmsFile(text, src.sha256); if (r.ok) sms.push(r.file); else reject(r.error); break; }
    }
  }
  // STO-02: answers in save order.
  const { answers, labels, flexMarks, timeZone } = readVaultInputs(vault);
  return { files: { timeline, doordash, dashcam, sms }, rejected, stored, given: { timeZone, labels, flexMarks }, answers };
}

/** STO-03: read every raw source and the vault, run the pipeline, then replace the working DB in one transaction. */
export function recompute(vault: Database, work: Database, now: number): StorageStatus {
  const l = load(vault);
  const result = runPipeline({ ...l.files, given: l.given, answers: l.answers });
  writeWork(work, result, l.rejected, PIPELINE_VERSION, now);
  return readStatus(vault, work);
}

export interface ReplacedSource { kind: SourceKind; fileName: string; importedAt: number }

/**
 * STO-03, STO-09: the recompute after an import action added its files. Older files that the proof shows add nothing
 * are removed. The working DB is written first (origins then point only at stored files), then the vault.
 */
export function recomputeAfterImport(vault: Database, work: Database, now: number): { status: StorageStatus; replaced: ReplacedSource[] } {
  const l = load(vault);
  const input: PipelineInput = { ...l.files, given: l.given, answers: l.answers };
  const full = runPipeline(input);
  const candidates = supersededCandidates(l.files, full);
  let without: PipelineResult | null = null;
  if (candidates.size > 0) {
    try {
      const keep = <T extends { fileId: string }>(fs: readonly T[]): T[] => fs.filter((f) => !candidates.has(f.fileId));
      const { timeline, doordash, dashcam, sms } = l.files;
      const r = runPipeline({ ...input, timeline: keep(timeline), doordash: keep(doordash), dashcam: keep(dashcam), sms: keep(sms) });
      if (sameOutcome(full, r)) without = r;
    } catch { /* STO-09: a failed proof run keeps every file */ }
  }
  if (without === null) {
    writeWork(work, full, l.rejected, PIPELINE_VERSION, now);
    return { status: readStatus(vault, work), replaced: [] };
  }
  writeWork(work, without, l.rejected, PIPELINE_VERSION, now);
  const replaced = [...candidates].map((id) => l.stored.get(id)!).sort((a, b) => a.importedAt - b.importedAt || a.id - b.id);
  // STO-09: the working DB already holds the same outcome; a failed delete leaves the files for the next import.
  try { deleteRawSources(vault, replaced.map((r) => r.sha256)); } catch { return { status: readStatus(vault, work), replaced: [] }; }
  return { status: readStatus(vault, work), replaced: replaced.map((r) => ({ kind: r.kind, fileName: r.fileName, importedAt: r.importedAt })) };
}

/** Startup: migrate the vault (STO-04), then recompute when the stored pipeline version is missing or differs (STO-03). */
export function startStorage(vault: Database, work: Database, now: number): StorageStatus {
  migrateVault(vault);
  const stored = readComputedVersion(work);
  if (stored === null || stored !== PIPELINE_VERSION) return recompute(vault, work, now);
  return readStatus(vault, work);
}

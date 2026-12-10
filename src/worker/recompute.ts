// Recompute from raw sources and the vault (design 0020; STO-01 to STO-03). Pure of the browser, so Node tests run it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { parseDashcam, type DashcamFile } from '../core/dashcam';
import { parseDoorDash, type DoorDashFile } from '../core/doordash';
import { PIPELINE_VERSION, runPipeline } from '../core/pipeline';
import { readSmsFile, type SmsFile } from '../core/sms';
import { parseTimeline, type TimelineFile } from '../core/timeline';
import { migrateVault, readExportState, readRawSources, readVaultInputs } from '../storage/vault';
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

/** STO-03: read every raw source and the vault, run the pipeline, then replace the working DB in one transaction. */
export function recompute(vault: Database, work: Database, now: number): StorageStatus {
  const timeline: TimelineFile[] = [];
  const doordash: DoorDashFile[] = [];
  const dashcam: DashcamFile[] = [];
  const sms: SmsFile[] = [];
  const rejected: RejectedSource[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  // STO-01: import order; the file id is the SHA-256 (SRC-05); a rejected file is left out and listed.
  for (const src of readRawSources(vault)) {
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
  const result = runPipeline({ timeline, doordash, dashcam, sms, given: { timeZone, labels, flexMarks }, answers });
  writeWork(work, result, rejected, PIPELINE_VERSION, now);
  return readStatus(vault, work);
}

/** Startup: migrate the vault (STO-04), then recompute when the stored pipeline version is missing or differs (STO-03). */
export function startStorage(vault: Database, work: Database, now: number): StorageStatus {
  migrateVault(vault);
  const stored = readComputedVersion(work);
  if (stored === null || stored !== PIPELINE_VERSION) return recompute(vault, work, now);
  return readStatus(vault, work);
}

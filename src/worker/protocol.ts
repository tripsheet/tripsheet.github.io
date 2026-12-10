// Messages between the page and the storage worker (design 0020). Plain objects only.
import type { RetentionCheck } from '../core/dashcam';
import type { SourceKind } from '../storage/vault';
import type { RejectedSource } from '../storage/work';
import type { ImportConfirm } from '../storage/vaultFile';
import type { ReplacedSource } from './recompute';

export interface StorageStatus {
  vaultSchema: number;
  /** The version this app computes with. */
  pipelineVersion: number;
  /** The version of the stored working DB; null before the first run. */
  computedVersion: number | null;
  computedAt: number | null;
  rawSources: number;
  stops: number;
  trips: number;
  /** STO-01: stored files the current parser rejected. */
  rejected: number;
  /** STO-08: when the vault was last exported, backed up, imported or restored; null = never. */
  exportedAt: number | null;
  /** STO-08: an allowlisted table changed since then. */
  changedSinceExport: boolean;
}

export type WorkerEvent =
  | { type: 'busy' }
  /** `error`: the startup recompute failed; storage is open, the previous working DB stays (STO-03). */
  | { type: 'ready'; status: StorageStatus; error?: string }
  | { type: 'failed'; error: string };

export type StorageRequest = { id: number } & (
  | { type: 'recompute' } | { type: 'exportVault' } | { type: 'backup' }
  | { type: 'import'; bytes: ArrayBuffer; replace: boolean } // bytes transferred
  /** SRC-10, STO-10: one file of an import action; bytes transferred. */
  | { type: 'addSource'; fileName: string; bytes: ArrayBuffer }
  | { type: 'finishImport' });

/** STO-10: the outcome of one file. `warnings` are the parser's fixed texts (the first five). */
export type SourceResult =
  | { fileName: string; outcome: 'added' | 'already'; kind: SourceKind; warnings: string[]; moreWarnings: number; dropped: number }
  | { fileName: string; outcome: 'refused'; reason: string };

/** STO-10: information only, read from the working DB and the vault. */
export interface ImportSummary {
  timeZone: string;
  stored: Record<SourceKind, number>;
  range: { first: string; last: string } | null;
  stops: number; trips: number; orders: number;
  outsideData: { orders: number; days: string[] };
  dashcam: RetentionCheck;
  newestDashcamDay: string | null;                    // local date of dashcam.newestFix
  rejected: RejectedSource[];
  replaced: ReplacedSource[];
}
export type StorageReply =
  /** `parts`: a file to save, transferred. */
  | { id: number; ok: true; status: StorageStatus; parts?: ArrayBuffer[] }
  /** An import that would replace data and was not confirmed: nothing was written (STO-06). */
  | { id: number; ok: true; status: StorageStatus; confirm: ImportConfirm }
  | { id: number; ok: true; status: StorageStatus; source: SourceResult }
  | { id: number; ok: true; status: StorageStatus; summary: ImportSummary }
  /** `status`: the state after a failure that kept a change (STO-07: restored, but recompute failed). */
  | { id: number; ok: false; error: string; status?: StorageStatus };

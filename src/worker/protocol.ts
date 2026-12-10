// Messages between the page and the storage worker (design 0020). Plain objects only.
import type { ImportConfirm } from '../storage/vaultFile';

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
  | { type: 'import'; bytes: ArrayBuffer; replace: boolean }); // bytes transferred
export type StorageReply =
  /** `parts`: a file to save, transferred. */
  | { id: number; ok: true; status: StorageStatus; parts?: ArrayBuffer[] }
  /** An import that would replace data and was not confirmed: nothing was written (STO-06). */
  | { id: number; ok: true; status: StorageStatus; confirm: ImportConfirm }
  /** `status`: the state after a failure that kept a change (STO-07: restored, but recompute failed). */
  | { id: number; ok: false; error: string; status?: StorageStatus };

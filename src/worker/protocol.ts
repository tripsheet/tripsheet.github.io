// Messages between the page and the storage worker (design 0020). Plain objects only.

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
}

export type WorkerEvent =
  | { type: 'busy' }
  | { type: 'ready'; status: StorageStatus }
  | { type: 'failed'; error: string };

export interface StorageRequest { id: number; type: 'status' | 'recompute' }
export type StorageReply = { id: number; ok: true; status: StorageStatus } | { id: number; ok: false; error: string };

// Main-thread side of the storage worker: one worker per page (design 0020).
import { MSG_TOO_LARGE } from '../storage/importError';
import { MAX_ZIP_BYTES } from '../storage/zip';
import type { StorageReply, StorageRequest, StorageStatus, WorkerEvent } from './protocol';

export type StorageState =
  | { kind: 'starting' }
  | { kind: 'busy' }
  | { kind: 'ready'; status: StorageStatus; error?: string }
  | { kind: 'failed'; error: string };

type Listener = (s: StorageState) => void;

let worker: Worker | null = null;
let state: StorageState = { kind: 'starting' };
let nextId = 1;
const listeners = new Set<Listener>();
export interface TransferResult { status: StorageStatus; parts?: ArrayBuffer[] }
const pending = new Map<number, { resolve: (r: TransferResult) => void; reject: (e: Error) => void }>();

const set = (s: StorageState): void => { state = s; listeners.forEach((l) => l(s)); };

function start(): void {
  if (worker) return;
  worker = new Worker(new URL('./storage.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (e: MessageEvent<WorkerEvent | StorageReply>) => {
    const m = e.data;
    if ('type' in m) {
      if (m.type === 'busy') set({ kind: 'busy' });
      else if (m.type === 'ready') set(m.error === undefined ? { kind: 'ready', status: m.status } : { kind: 'ready', status: m.status, error: m.error });
      else set({ kind: 'failed', error: m.error });
      return;
    }
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (!p) return;
    if (state.kind === 'ready' && m.status) set({ kind: 'ready', status: m.status });
    if (m.ok) p.resolve(m.parts ? { status: m.status, parts: m.parts } : { status: m.status });
    else p.reject(new Error(m.error));
  };
  worker.onerror = (e) => {
    const error = e.message || 'The storage worker stopped.';
    for (const p of pending.values()) p.reject(new Error(error));
    pending.clear();
    set({ kind: 'failed', error });
  };
}

/** Subscribes to state changes; starts the worker on first use. Returns the unsubscribe function. */
export function watchStorage(l: Listener): () => void {
  start();
  listeners.add(l);
  l(state);
  return () => { listeners.delete(l); };
}

type Body<T> = T extends unknown ? Omit<T, 'id'> : never;
function request(req: Body<StorageRequest>, transfer: Transferable[] = []): Promise<TransferResult> {
  if (!worker) return Promise.reject(new Error('Storage is not started.'));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker!.postMessage({ id, ...req } as StorageRequest, transfer);
  });
}

export const recomputeFromScratch = (): Promise<StorageStatus> => request({ type: 'recompute' }).then((r) => r.status);
/** STO-05: the vault JSON to save. */
export const exportVault = (): Promise<ArrayBuffer[]> => request({ type: 'exportVault' }).then((r) => r.parts ?? []);
/** STO-07: the full backup zip to save. */
export const backup = (): Promise<ArrayBuffer[]> => request({ type: 'backup' }).then((r) => r.parts ?? []);
/** STO-06, STO-07: the page never parses the file; the worker checks it. */
export async function importFile(file: File): Promise<StorageStatus> {
  if (file.size > MAX_ZIP_BYTES) throw new Error(MSG_TOO_LARGE);
  const bytes = await file.arrayBuffer();
  return (await request({ type: 'import', bytes }, [bytes])).status;
}

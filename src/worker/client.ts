// Main-thread side of the storage worker: one worker per page (design 0020).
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
const pending = new Map<number, { resolve: (s: StorageStatus) => void; reject: (e: Error) => void }>();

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
    if (m.ok) { p.resolve(m.status); if (state.kind === 'ready') set({ kind: 'ready', status: m.status }); }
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

function request(type: StorageRequest['type']): Promise<StorageStatus> {
  if (!worker) return Promise.reject(new Error('Storage is not started.'));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker!.postMessage({ id, type } satisfies StorageRequest);
  });
}

export const recomputeFromScratch = (): Promise<StorageStatus> => request('recompute');

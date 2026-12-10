// The storage worker (design 0020): SQLite needs synchronous OPFS handles, which exist only in workers.
import { openDatabases } from '../storage/opfs';
import type { StorageReply, StorageRequest, WorkerEvent } from './protocol';
import { readStatus, recompute, startStorage } from './recompute';

// The DOM lib stays in tsconfig, so name the two members of the worker scope this file uses.
const scope = self as unknown as {
  postMessage(m: WorkerEvent | StorageReply): void;
  onmessage: ((e: MessageEvent<StorageRequest>) => void) | null;
};
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function main(): Promise<void> {
  if (!('locks' in navigator) || !navigator.storage?.getDirectory) {
    scope.postMessage({ type: 'failed', error: "This browser cannot store Tripsheet's data. Use a current version of Chrome, Edge, Firefox or Safari." });
    return;
  }
  // One tab at a time: the lock is held for the worker's life, so it goes away with the connection.
  await new Promise<void>((acquired) => {
    void navigator.locks.request('tripsheet-storage', { ifAvailable: true }, async (lock) => {
      if (lock) { acquired(); await new Promise<never>(() => {}); return; }
      scope.postMessage({ type: 'busy' });
      await navigator.locks.request('tripsheet-storage', async () => { acquired(); await new Promise<never>(() => {}); });
    });
  });
  let dbs;
  try {
    dbs = await openDatabases();
  } catch (e) {
    scope.postMessage({ type: 'failed', error: `This browser cannot store Tripsheet's data. Use a current version of Chrome, Edge, Firefox or Safari. (${message(e)})` });
    return;
  }
  const { vault, work } = dbs;
  try {
    scope.postMessage({ type: 'ready', status: startStorage(vault, work, Date.now()) });
  } catch (e) {
    scope.postMessage({ type: 'failed', error: message(e) });
    return;
  }
  // SQLite calls are synchronous, so requests are handled one at a time.
  scope.onmessage = (ev) => {
    const { id, type } = ev.data;
    try {
      scope.postMessage({ id, ok: true, status: type === 'recompute' ? recompute(vault, work, Date.now()) : readStatus(vault, work) });
    } catch (e) {
      scope.postMessage({ id, ok: false, error: message(e) });
    }
  };
}

void main();

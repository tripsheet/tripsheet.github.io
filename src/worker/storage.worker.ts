// The storage worker (design 0020): SQLite needs synchronous OPFS handles, which exist only in workers.
import { openDatabases } from '../storage/opfs';
import { migrateVault } from '../storage/vault';
import type { StorageReply, StorageRequest, WorkerEvent } from './protocol';
import { computerOf, readStatus, recompute, runState, setComputer, startStorage, waitForBatch } from './recompute';
import { Batcher } from './batch';
import { createWorkerComputer, type WorkerLike } from './pipelineClient';
import { readRawSourceById, removeRoadMap } from '../storage/vault';
import { runCutOff } from '../storage/work';
import { makeBackup } from '../storage/backup';
import { exportVault } from '../storage/vaultFile';
import { RecomputeAfterImportError, confirmSaved, importFile, madeFile } from './transfer';
import { finishImport, importPicked } from './import';
import { readWorkDay, readWorkDays } from './days';
import { applyAnswer, readQueue } from './queue';
import { applySetup, readSetup } from './setup';
import { readLog, readReport, readTrace } from './report';
import { checkCleanup, readAction, readCleanupMenu, runCleanup } from './cleanup';
import { runServiceCall } from './service';
import { acceptRoad, clearServiceCache, readRoad } from './road';
import { readMapPage, storeRoadMap } from './mapPage';
import { planHistory, removeHistory, resetHistory } from './history';

// The DOM lib stays in tsconfig, so name the two members of the worker scope this file uses.
const scope = self as unknown as {
  postMessage(m: WorkerEvent | StorageReply, transfer?: Transferable[]): void;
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
    scope.postMessage({ type: 'failed', error: `Storage could not be opened: ${message(e)}` });
    return;
  }
  const { sqlite3, vault, work } = dbs;
  // STO-04: migrate first; a vault that cannot be opened (newer, or a failed step) stops here.
  try {
    migrateVault(vault);
  } catch (e) {
    scope.postMessage({ type: 'failed', error: message(e) });
    return;
  }
  // STO-07: SHA-256 is async, so requests run one after another through one promise chain.
  let chain: Promise<void> = Promise.resolve();
  runState(vault, work);
  // STO-16 (c): the pipeline worker computes the runs; where a worker cannot start one, the same code runs here (blocking, as before design 0060).
  // A pull is answered at once, outside the request queue: one synchronous read of one row.
  const pull = async (id: number) => readRawSourceById(vault, id);
  if (typeof Worker !== 'undefined') setComputer(vault, createWorkerComputer(() => new Worker(new URL('./pipeline.worker.ts', import.meta.url), { type: 'module' }) as unknown as WorkerLike, pull));
  const batcher = new Batcher(vault, work, {
    now: Date.now,
    enqueue: (f) => { chain = chain.then(f).catch(() => { /* a start that throws is reported through the status */ }); },
    onStatus: (status) => scope.postMessage({ type: 'status', status }),
  });
  // STO-03: if only the startup recompute fails, storage still opens, so the panel keeps its Recompute button.
  const markFound = runCutOff(work);
  let startupFailed = false;
  try {
    scope.postMessage({ type: 'ready', status: await startStorage(vault, work, Date.now(), (done, total) => scope.postMessage({ type: 'migrating', done, total })) });
  } catch (e) {
    startupFailed = true;
    scope.postMessage({ type: 'ready', status: readStatus(vault, work), error: message(e) });
  }
  // STO-16 (b): answers left pending (the page was closed before the timer) are applied right after storage opens, unless a run mark was found (STO-11).
  if (!markFound && !startupFailed) void batcher.request();
  const handle = async (req: StorageRequest): Promise<void> => {
    const { id } = req;
    try {
      const now = Date.now();
      switch (req.type) {
        case 'recompute':
          scope.postMessage({ id, ok: true, status: await recompute(vault, work, now) });
          break;
        case 'apply': // STO-16 (b): replies at once; the run goes on in the background
          void batcher.request(req.explicit === true);
          scope.postMessage({ id, ok: true, status: readStatus(vault, work) });
          break;
        case 'exportVault': {
          const bytes = new TextEncoder().encode(exportVault(vault, now));
          const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), parts: [buf], file: await madeFile(vault, now) }, [buf]);
          break;
        }
        case 'backup': {
          const file = await madeFile(vault, now);
          const parts = (await makeBackup(vault, now)).map((p) => (p.byteOffset === 0 && p.byteLength === p.buffer.byteLength ? p.buffer : p.slice().buffer) as ArrayBuffer);
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), parts, file }, parts);
          break;
        }
        case 'fileSaved':
          await confirmSaved(vault, req.file);
          scope.postMessage({ id, ok: true, status: readStatus(vault, work) });
          break;
        case 'import': {
          if (!(req.bytes instanceof ArrayBuffer)) throw new Error('This file is not a Tripsheet vault export or backup.');
          const r = await importFile(vault, work, sqlite3, new Uint8Array(req.bytes), now, req.replace === true);
          scope.postMessage('confirm' in r ? { id, ok: true, status: readStatus(vault, work), confirm: r.confirm } : { id, ok: true, status: r.status });
          break;
        }
        case 'addSource': {
          await waitForBatch(work); // STO-11, STO-16: a batched run in flight lands first, and the pipeline worker's kept results go before this file is parsed
          computerOf(vault).drop();
          if (!(req.file instanceof Blob) || typeof req.fileName !== 'string' || req.fileName.length > 1024) throw new Error('This is not a file.');
          const sources = await importPicked(vault, req.fileName, req.file, now, undefined,
            (read, size, checking) => scope.postMessage({ type: 'progress', id, read, size, ...(checking ? { checking: true } : {}) }),
            (index, name) => scope.postMessage({ type: 'entry', id, index, name }));
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), sources });
          break;
        }
        case 'finishImport': {
          const summary = await finishImport(vault, work, now);
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), summary });
          break;
        }
        case 'workDays':
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), days: readWorkDays(vault, work) });
          break;
        case 'workDay': {
          const ok = [req.computedAt, req.first, req.last].every((n) => Number.isSafeInteger(n)) && req.first >= 0 && req.last >= req.first;
          if (!ok) throw new Error('Not a work day.');
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), day: readWorkDay(vault, work, req) });
          break;
        }
        case 'queue':
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), queue: readQueue(vault, work) });
          break;
        case 'answer': {
          const status = await applyAnswer(vault, work, now, () => crypto.randomUUID(), req);
          batcher.saved(); // STO-16 (b): each save restarts the timer
          scope.postMessage({ id, ok: true, status });
          break;
        }
        case 'setup':
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), setup: readSetup(vault, work) });
          break;
        case 'report':
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), report: readReport(vault, work) });
          break;
        case 'reportTrace': {
          if (![req.computedAt, req.offset].every((n) => Number.isSafeInteger(n)) || req.offset < 0 || typeof req.figure !== 'string' || req.figure.length > 1024) throw new Error('Not a figure.');
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), trace: readTrace(vault, work, req) });
          break;
        }
        case 'log':
          if (!Number.isSafeInteger(req.year)) throw new Error('Not a year.');
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), log: readLog(vault, work, req.year) });
          break;
        case 'planHistory':
          { const plan = await planHistory(vault, work, now); scope.postMessage({ id, ok: true, status: readStatus(vault, work), plan }); }
          break;
        case 'removeHistory': {
          if (!Number.isSafeInteger(req.year)) throw new Error('Not a year.');
          const history = await removeHistory(vault, work, now, req.year);
          scope.postMessage({ id, ok: true, status: history.status, history });
          break;
        }
        case 'resetHistoryCutoff':
          scope.postMessage({ id, ok: true, status: await resetHistory(vault, work, now) });
          break;
        case 'cleanupMenu':
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), menu: readCleanupMenu(vault, work) });
          break;
        case 'checkCleanup': case 'runCleanup': {
          const action = readAction(req.action);
          if (action === null) throw new Error('This cleanup is not valid.');
          const cleanup = req.type === 'checkCleanup'
            ? await checkCleanup(vault, work, now, action)
            : await runCleanup(vault, work, now, action, req.checked);
          scope.postMessage({ id, ok: true, status: cleanup.status, cleanup });
          break;
        }
        case 'serviceCacheGet': case 'serviceCachePut': case 'serviceReserve': case 'serviceSpend':
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), service: runServiceCall(vault, req) }); // NET-03, NET-04
          break;
        case 'mapPage':
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), mapPage: readMapPage(vault, work) });
          break;
        case 'storeRoadMap': case 'removeRoadMap':
          if (req.type === 'storeRoadMap') await storeRoadMap(vault, now, req); else removeRoadMap(vault);
          void batcher.request(true); // STO-16 (b): the user's own press, so also after a cut-off run
          scope.postMessage({ id, ok: true, status: readStatus(vault, work) });
          break;
        case 'roadPlan':
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), road: readRoad(work, req) });
          break;
        case 'acceptRoad': {
          const status = await acceptRoad(vault, work, now, req);
          batcher.saved();
          scope.postMessage({ id, ok: true, status });
          break;
        }
        case 'clearServiceCache':
          scope.postMessage({ id, ok: true, status: readStatus(vault, work), cleared: clearServiceCache(vault) });
          break;
        case 'setupWrite':
          scope.postMessage({ id, ok: true, ...(await applySetup(vault, work, now, () => crypto.randomUUID(), req)) });
          break;
      }
    } catch (e) {
      scope.postMessage(e instanceof RecomputeAfterImportError
        ? { id, ok: false, error: e.message, status: e.status }
        : { id, ok: false, error: message(e) });
    }
  };
  scope.onmessage = (ev) => {
    const req = ev.data;
    if (typeof req !== 'object' || req === null || typeof req.id !== 'number') return; // a malformed message is ignored
    chain = chain.then(() => handle(req)).catch(() => { /* handle replies to its own errors; nothing may wedge the queue */ });
  };
}

void main();

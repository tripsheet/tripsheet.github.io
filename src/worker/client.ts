// Main-thread side of the storage worker: one worker per page (design 0020).
import type { CleanupChanges } from '../core/cleanup';
import type { AnswerKind } from '../storage/vault';
import type { CheckedCleanup, CleanupAction, CleanupCheck, CleanupMenu } from './cleanup';
import type { ImportConfirm } from '../storage/vaultFile';
import type { ServiceStore } from '../services/client';
import type { RoadPlan } from '../core/road';
import type { MapPage } from './mapPage';
import type { ServiceReply } from './service';
import { MSG_TOO_LARGE } from '../storage/importError';
import { MAX_ZIP_BYTES } from '../storage/zip';
import type { FirstCarQuestion, HistoryPlan, HistoryResult, ImportSummary, MadeFile, OverlapRange, QueueIndex, ReportIndex, SetupIndex, SetupOp, SourceResult, StorageReply, StorageRequest, StorageStatus, TracePage, LogPage, WorkDayDetail, WorkDayIndex, WorkerEvent } from './protocol';

export type StorageState =
  /** `compressing`: STO-12's startup pass, rows done of total. */
  | { kind: 'starting'; compressing?: { done: number; total: number } }
  | { kind: 'busy' }
  | { kind: 'ready'; status: StorageStatus; error?: string }
  | { kind: 'failed'; error: string };

type Listener = (s: StorageState) => void;

let worker: Worker | null = null;
let state: StorageState = { kind: 'starting' };
let nextId = 1;
const listeners = new Set<Listener>();
export interface TransferResult { status: StorageStatus; parts?: ArrayBuffer[]; file?: MadeFile; confirm?: ImportConfirm; sources?: SourceResult[]; summary?: ImportSummary; days?: WorkDayIndex; day?: WorkDayDetail | null; queue?: QueueIndex; setup?: SetupIndex; report?: ReportIndex; trace?: TracePage | null; log?: LogPage; overlap?: OverlapRange[]; firstCar?: FirstCarQuestion; plan?: HistoryPlan; history?: HistoryResult; cleanup?: CleanupCheck; menu?: CleanupMenu; service?: ServiceReply; road?: RoadPlan | null; cleared?: number; mapPage?: MapPage }
/** STO-10: who wants the progress of a request. */
const progressOf = new Map<number, (read: number, size: number, checking: boolean) => void>();
/** STO-10, SRC-12: who wants to know which file inside an archive is read. */
const entryOf = new Map<number, (index: number, name: string) => void>();
const pending = new Map<number, { resolve: (r: TransferResult) => void; reject: (e: Error) => void }>();

const set = (s: StorageState): void => { state = s; listeners.forEach((l) => l(s)); };

function start(): void {
  if (worker) return;
  worker = new Worker(new URL('./storage.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (e: MessageEvent<WorkerEvent | StorageReply>) => {
    const m = e.data;
    if ('type' in m) {
      if (m.type === 'busy') set({ kind: 'busy' });
      else if (m.type === 'migrating') set({ kind: 'starting', compressing: { done: m.done, total: m.total } });
      else if (m.type === 'progress') progressOf.get(m.id)?.(m.read, m.size, m.checking === true);
      else if (m.type === 'entry') entryOf.get(m.id)?.(m.index, m.name);
      else if (m.type === 'status') { if (state.kind === 'ready') set({ kind: 'ready', status: m.status }); } // STO-16: a batched run started or ended
      else if (m.type === 'ready') set(m.error === undefined ? { kind: 'ready', status: m.status } : { kind: 'ready', status: m.status, error: m.error });
      else if (m.type === 'failed') set({ kind: 'failed', error: m.error });
      return;
    }
    const p = pending.get(m.id);
    pending.delete(m.id);
    progressOf.delete(m.id);
    entryOf.delete(m.id);
    if (!p) return;
    if (state.kind === 'ready' && m.status) set({ kind: 'ready', status: m.status });
    if (m.ok) { const { id: _id, ok: _ok, ...result } = m; p.resolve(result); } // every field of the reply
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
function request(req: Body<StorageRequest>, transfer: Transferable[] = [], onProgress?: (read: number, size: number, checking: boolean) => void, onEntry?: (index: number, name: string) => void): Promise<TransferResult> {
  if (!worker) return Promise.reject(new Error('Storage is not started.'));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    if (onProgress) progressOf.set(id, onProgress);
    if (onEntry) entryOf.set(id, onEntry);
    worker!.postMessage({ id, ...req } as StorageRequest, transfer);
  });
}

/** STO-13: what removing old history would free, per year, and the cutoff in force. */
export const getHistoryPlan = (): Promise<HistoryPlan> => request({ type: 'planHistory' }).then((r) => {
  if (!r.plan) throw new Error('No answer from storage.');
  return r.plan;
});
/** STO-13: remove everything before January 1 of `year` (the worker checks the result first and refuses on any difference). */
export const removeHistoryBefore = (year: number): Promise<HistoryResult> => request({ type: 'removeHistory', year }).then((r) => {
  if (!r.history) throw new Error('No answer from storage.');
  return r.history;
});
/** STO-13 (Q1 b): deletes the cutoff setting only; the kept facts stay. */
export const resetHistoryCutoff = (): Promise<StorageStatus> => request({ type: 'resetHistoryCutoff' }).then((r) => r.status);

/** STO-15: the stored files, the cutoff and the dates the data covers, for the advanced cleanup menu. */
export const getCleanupMenu = (): Promise<CleanupMenu> => request({ type: 'cleanupMenu' }).then((r) => {
  if (!r.menu) throw new Error('No answer from storage.');
  return r.menu;
});
/** STO-15: what an advanced cleanup would remove, free and change; writes nothing. */
export const checkAdvancedCleanup = (action: CleanupAction): Promise<CleanupCheck> => request({ type: 'checkCleanup', action }).then((r) => {
  if (!r.cleanup) throw new Error('No answer from storage.');
  return r.cleanup;
});
/** STO-15: the cleanup, with the changes its check showed; the worker writes nothing when its own runs find other ones. */
export const runAdvancedCleanup = (action: CleanupAction, checked: CheckedCleanup): Promise<CleanupCheck> => request({ type: 'runCleanup', action, checked }).then((r) => {
  if (!r.cleanup) throw new Error('No answer from storage.');
  return r.cleanup;
});

/** NET-03, NET-04: the vault side of the shared service client (design 0055); every call goes through the worker's one request chain. */
const serviceReply = async (req: Parameters<typeof request>[0]): Promise<ServiceReply> => {
  const r = await request(req);
  if (!r.service) throw new Error('No answer from storage.');
  return r.service;
};
export const serviceStore: ServiceStore = {
  async get(key) {
    const r = await serviceReply({ type: 'serviceCacheGet', key });
    return 'entry' in r ? r.entry : null;
  },
  async put(e) { await serviceReply({ type: 'serviceCachePut', ...e }); },
  async reserve(service, day, maxQueries, maxBytes) {
    const r = await serviceReply({ type: 'serviceReserve', service, day, maxQueries, maxBytes });
    if (!('verdict' in r)) throw new Error('No answer from storage.');
    return r.verdict;
  },
  async spend(service, day, bytes) { await serviceReply({ type: 'serviceSpend', service, day, bytes }); },
};

/** DIST-12 (design 0079, section 5): the Road map page's data, storing a downloaded map and removing the stored one; the run that follows comes as a status. */
export const getMapPage = (): Promise<MapPage> => request({ type: 'mapPage' }).then((r) => {
  if (!r.mapPage) throw new Error('No answer from storage.');
  return r.mapPage;
});
export const storeRoadMap = (release: string, area: string[], bytes: ArrayBuffer): Promise<StorageStatus> => request({ type: 'storeRoadMap', release, area, bytes }, [bytes]).then((r) => r.status);
export const removeRoadMap = (): Promise<StorageStatus> => request({ type: 'removeRoadMap' }).then((r) => r.status);
/** DIST-09 (design 0004): a trip's road request plan (null: none now), accepting its routed distance or keeping the current one, and D-78's clear. */
export const getRoadPlan = (computedAt: number, seq: number): Promise<RoadPlan | null> => request({ type: 'roadPlan', computedAt, seq }).then((r) => r.road ?? null);
export const acceptRoad = (computedAt: number, seq: number, keep: boolean): Promise<StorageStatus> => request({ type: 'acceptRoad', computedAt, seq, keep }).then((r) => r.status);
export const clearMapAnswers = (): Promise<number> => request({ type: 'clearServiceCache' }).then((r) => r.cleared ?? 0);
/** STO-16 (b): start a batched run now when answers are pending ("Apply now", leaving the day, opening the report or the log); the run goes on in the background and its end comes as a status. */
export const applyNow = (explicit = false): Promise<StorageStatus> => request({ type: 'apply', ...(explicit ? { explicit: true } : {}) }).then((r) => r.status);
export const recomputeFromScratch = (): Promise<StorageStatus> => request({ type: 'recompute' }).then((r) => r.status);
/** OUT-11: the work days and weeks of the working DB. */
export const getWorkDays = (): Promise<WorkDayIndex> => request({ type: 'workDays' }).then((r) => {
  if (!r.days) throw new Error('No answer from storage.');
  return r.days;
});
/** One work day by its seq range; null when a recompute ran since `computedAt`. */
export const getWorkDay = (computedAt: number, first: number, last: number): Promise<WorkDayDetail | null> =>
  request({ type: 'workDay', computedAt, first, last }).then((r) => r.day ?? null);
/** REV-05: the open review items, the stored answers and the weekly counts. */
export const getQueue = (): Promise<QueueIndex> => request({ type: 'queue' }).then((r) => {
  if (!r.queue) throw new Error('No answer from storage.');
  return r.queue;
});
const savers = new Set<() => void>();
/** AI-04: called after each `sendAnswers`, refused ones too, so every list on screen (a page and the assistant's panel) is read again. Returns the unsubscribe function. */
export function watchSaves(l: () => void): () => void {
  savers.add(l);
  return () => { savers.delete(l); };
}
/** REV-05, REV-06, STO-16: store and remove answers in one transaction; nothing runs (the answers are pending). Refused when `computedAt` is old. */
export const sendAnswers = (computedAt: number, put: { kind: AnswerKind; value: unknown }[], remove: { kind: AnswerKind; key: string }[]): Promise<StorageStatus> =>
  request({ type: 'answer', computedAt, put, remove }).then((r) => r.status).finally(() => savers.forEach((l) => l()));
/** Design 0032: the vehicles and settings. */
export const getSetup = (): Promise<SetupIndex> => request({ type: 'setup' }).then((r) => {
  if (!r.setup) throw new Error('No answer from storage.');
  return r.setup;
});
/**
 * One change: the new state, the overlap ranges when a period needs defaults first (VEH-02), or the first car's question
 * when a second vehicle needs it (VEH-01). Refusals reject with the message.
 */
export const writeSetup = (op: SetupOp): Promise<{ setup: SetupIndex } | { overlap: OverlapRange[] } | { firstCar: FirstCarQuestion }> => request({ type: 'setupWrite', op }).then((r) => {
  if (r.overlap) return { overlap: r.overlap };
  if (r.firstCar) return { firstCar: r.firstCar };
  if (!r.setup) throw new Error('No answer from storage.');
  return { setup: r.setup };
});
/** Design 0034: the yearly report of the working DB. */
export const getReport = (): Promise<ReportIndex> => request({ type: 'report' }).then((r) => {
  if (!r.report) throw new Error('No answer from storage.');
  return r.report;
});
/** OUT-06: 200 trips of one figure from `offset`; null when a recompute ran since `computedAt`. */
export const getTrace = (computedAt: number, id: string, offset: number): Promise<TracePage | null> =>
  request({ type: 'reportTrace', computedAt, figure: id, offset }).then((r) => r.trace ?? null);
/** Design 0035: the IRS log of a tax year. */
export const getLog = (year: number): Promise<LogPage> => request({ type: 'log', year }).then((r) => {
  if (!r.log) throw new Error('No answer from storage.');
  return r.log;
});
/** Saves bytes through a Blob URL and a download link. Text only, no HTML. */
function save(parts: BlobPart[], type: string, name: string): void {
  const url = URL.createObjectURL(new Blob(parts, { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  // Not at once: iOS Safari drops the download if the URL is gone before it starts.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
/** Design 0035: save text (the IRS log CSV) as a file. */
export const downloadText = (text: string, type: string, name: string): void => save([text], type, name);
const localDate = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** STO-08 (D-120): the last export or backup handed to the browser, until the user says whether it was saved. The page cannot see that by itself. */
export interface UnconfirmedFile extends MadeFile { name: string }
let unconfirmed: UnconfirmedFile | null = null;
const fileListeners = new Set<(f: UnconfirmedFile | null) => void>();
const setUnconfirmed = (f: UnconfirmedFile | null): void => { unconfirmed = f; fileListeners.forEach((l) => l(f)); };
/** STO-08: calls `l` now and on each change. Returns the unsubscribe function. */
export function watchUnconfirmed(l: (f: UnconfirmedFile | null) => void): () => void {
  fileListeners.add(l);
  l(unconfirmed);
  return () => { fileListeners.delete(l); };
}
/** STO-08: "Yes" tells the worker, "No" leaves the change mark and the export time as they are. A failed "Yes" keeps the question. */
export async function answerSaved(file: UnconfirmedFile, saved: boolean): Promise<void> {
  if (saved) await request({ type: 'fileSaved', file: { at: file.at, sha256: file.sha256 } });
  if (unconfirmed === file) setUnconfirmed(null); // a newer file keeps its own question
}
async function download(type: 'exportVault' | 'backup', mime: string, name: string): Promise<void> {
  const r = await request({ type });
  if (!r.parts || !r.file) throw new Error('No answer from storage.');
  save(r.parts, mime, name);
  setUnconfirmed({ ...r.file, name });
}
/** STO-05: export the vault and save it; the one action behind the panel button and the reminder banner (STO-08). */
export const downloadVault = (): Promise<void> => download('exportVault', 'application/json', `tripsheet-vault-${localDate(new Date())}.json`);
/** STO-07: the full backup, saved. */
export const downloadBackup = (): Promise<void> => download('backup', 'application/zip', `tripsheet-backup-${localDate(new Date())}.zip`);

/** STO-06, STO-07: the page keeps the File so a confirmed import can be sent again. */
export type ImportResult = { status: StorageStatus } | { confirm: ImportConfirm };
/** STO-06, STO-07: the page never parses the file; the worker checks it. Without `replace`, data in the vault is never touched. */
export async function importBytes(file: File, replace: boolean): Promise<ImportResult> {
  if (file.size > MAX_ZIP_BYTES) throw new Error(MSG_TOO_LARGE);
  // Read on each call: the transfer empties the buffer, and a confirmed import sends the file again.
  const bytes = await file.arrayBuffer();
  const r = await request({ type: 'import', bytes, replace }, [bytes]);
  return r.confirm ? { confirm: r.confirm } : { status: r.status };
}

export interface ImportOutcome { files: SourceResult[]; summary: ImportSummary | null; computeError: string | null }

/**
 * STO-10: files go to the worker one at a time in the browser's order; an error on one file is that file's
 * refusal and the loop goes on; then one finishImport. `onProgress` gets plain text.
 */
export async function importSources(files: readonly File[], onProgress: (text: string) => void): Promise<ImportOutcome> {
  const results: SourceResult[] = [];
  for (const [i, file] of files.entries()) {
    const label = `${i + 1} of ${files.length}: ${file.name}`;
    onProgress(`Storing ${label}`);
    try {
      // SRC-10, SRC-11, SRC-12: the worker reads the file (a large Timeline export as a stream, an archive file by file)
      // and applies the size limits. STO-10: an archive's percentage is of the archive itself (design 0044).
      const r = await request({ type: 'addSource', fileName: file.name, file }, [], (read, size, checking) => {
        onProgress(`${checking ? 'Checking' : 'Reading'} ${label}, ${Math.floor((read / size) * 100)}%`);
      }, (index, name) => {
        onProgress(`Storing ${label}, file ${index}: ${name}`);
      });
      results.push(...(r.sources ?? [{ fileName: file.name, outcome: 'refused', reason: 'No answer from storage.' }]));
    } catch (e) {
      results.push({ fileName: file.name, outcome: 'refused', reason: e instanceof Error ? e.message : String(e) });
    }
  }
  onProgress('Computing stops, trips and categories…');
  try {
    const r = await request({ type: 'finishImport' });
    return { files: results, summary: r.summary ?? null, computeError: null };
  } catch (e) {
    return { files: results, summary: null, computeError: e instanceof Error ? e.message : String(e) };
  }
}

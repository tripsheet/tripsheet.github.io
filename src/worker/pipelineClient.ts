// The storage worker's side of the pipeline worker (design 0060; STO-16): a Computer that runs a job in a nested worker.
import { createComputer, type Computed, type Computer, type Pull, type RunJob } from './compute';
import type { FromPipeline, ToPipeline } from './pipelineMessages';

/** The part of a Worker this client uses, so a test can stand one in. */
export interface WorkerLike {
  postMessage(m: ToPipeline, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<FromPipeline>) => void) | null;
  onerror: ((e: { message?: string; preventDefault(): void }) => void) | null;
  terminate(): void;
}

/**
 * STO-16 (c): one nested worker, made at the first run and again after it died (its kept results are gone with it). The storage worker answers each
 * `pull` at once, outside its request queue, with one synchronous read of one row; the bytes are transferred. If the worker cannot start (`spawn`
 * throws, or an error comes before its first message), this computer switches for good to the in-process one and runs the same job there; an
 * error after that fails the run. One run at a time: a second is refused.
 */
export function createWorkerComputer(spawn: () => WorkerLike, pull: Pull): Computer {
  let worker: WorkerLike | null = null;
  let inProcess: Computer | null = null;
  let heard = false;
  let runId = 0;
  let pending: { run: number; job: RunJob; resolve: (c: Computed) => void; reject: (e: Error) => void } | null = null;
  const settle = (): typeof pending => { const p = pending; pending = null; return p; };
  const dead = (error: string): void => {
    const was = heard;
    worker?.terminate();
    worker = null;
    const p = settle();
    if (!was) { // no message ever came: no worker can run here
      inProcess = createComputer(pull);
      if (p !== null) inProcess.run(p.job).then(p.resolve, p.reject);
      return;
    }
    p?.reject(new Error(error));
  };
  const start = (): WorkerLike => {
    heard = false;
    const w = spawn();
    w.onmessage = (e) => {
      heard = true;
      const m = e.data;
      if (m.type === 'pull') {
        void pull(m.id).then((row) => {
          const copy = row === null ? null : { ...row, bytes: row.bytes.byteOffset === 0 && row.bytes.byteLength === row.bytes.buffer.byteLength ? row.bytes : row.bytes.slice() };
          w.postMessage({ type: 'row', n: m.n, row: copy }, copy === null ? [] : [copy.bytes.buffer as ArrayBuffer]);
        }, (err: unknown) => dead(err instanceof Error ? err.message : String(err)));
      } else if (m.type === 'done' && pending?.run === m.run) settle()!.resolve(m.computed);
      else if (m.type === 'failed' && pending?.run === m.run) settle()!.reject(new Error(m.error));
    };
    // STO-16 (d): an error event (out of memory, a script error) fails the run; the tab lives on.
    // Handled here: otherwise the browser reports it again on the page, which takes it for the storage worker's own failure.
    w.onerror = (e) => { e.preventDefault(); dead(e.message || 'The pipeline worker stopped.'); };
    return w;
  };
  return {
    run: (job: RunJob) => {
      if (inProcess !== null) return inProcess.run(job);
      if (pending !== null) return Promise.reject(new Error('A run is already going.'));
      return new Promise<Computed>((resolve, reject) => {
        const run = ++runId;
        pending = { run, job, resolve, reject };
        try {
          worker ??= start();
          worker.postMessage({ type: 'run', run, job });
        } catch (e) { dead(e instanceof Error ? e.message : String(e)); }
      });
    },
    drop: () => { worker?.postMessage({ type: 'drop' }); inProcess?.drop(); },
    kept: () => inProcess?.kept() ?? 0,
  };
}

// The storage worker's side of the pipeline worker (design 0060; STO-16): a Computer that runs a job in a nested worker.
import type { Computed, Computer, Pull, RunJob } from './compute';
import type { FromPipeline, ToPipeline } from './pipelineMessages';

/** The part of a Worker this client uses, so a test can stand one in. */
export interface WorkerLike {
  postMessage(m: ToPipeline, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<FromPipeline>) => void) | null;
  onerror: ((e: { message?: string }) => void) | null;
  terminate(): void;
}

/**
 * STO-16 (c): one nested worker, made at the first run and again after it died (its kept results are gone with it). The storage worker answers each
 * `pull` at once, outside its request queue, with one synchronous read of one row; the bytes are transferred.
 */
export function createWorkerComputer(spawn: () => WorkerLike, pull: Pull): Computer {
  let worker: WorkerLike | null = null;
  let pending: { resolve: (c: Computed) => void; reject: (e: Error) => void } | null = null;
  const dead = (error: string): void => {
    worker?.terminate();
    worker = null;
    const p = pending;
    pending = null;
    p?.reject(new Error(error));
  };
  const start = (): WorkerLike => {
    const w = spawn();
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'pull') {
        void pull(m.id).then((row) => {
          const copy = row === null ? null : { ...row, bytes: row.bytes.byteOffset === 0 && row.bytes.byteLength === row.bytes.buffer.byteLength ? row.bytes : row.bytes.slice() };
          w.postMessage({ type: 'row', n: m.n, row: copy }, copy === null ? [] : [copy.bytes.buffer as ArrayBuffer]);
        }, (err: unknown) => dead(err instanceof Error ? err.message : String(err)));
      } else if (m.type === 'done') { const p = pending; pending = null; p?.resolve(m.computed); }
      else { const p = pending; pending = null; p?.reject(new Error(m.error)); }
    };
    // STO-16 (d): an error event (out of memory, a script error) fails the run; the tab lives on.
    w.onerror = (e) => dead(e.message || 'The pipeline worker stopped.');
    return w;
  };
  return {
    run: (job: RunJob) => new Promise<Computed>((resolve, reject) => {
      worker ??= start();
      pending = { resolve, reject };
      worker.postMessage({ type: 'run', job });
    }),
    drop: () => { worker?.postMessage({ type: 'drop' }); },
    kept: () => 0,
  };
}

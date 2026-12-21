// The pipeline worker (design 0060; STO-03, STO-11, STO-16): started by the storage worker. It parses the raw sources (asking for one row at
// a time and keeping each row's result for the next run), runs the pipeline and posts the serialized rows. It never touches a database or the network.
import { computeRun, newCache, type Pull } from './compute';
import type { FromPipeline, ToPipeline } from './pipelineMessages';

const scope = self as unknown as {
  postMessage(m: FromPipeline): void;
  onmessage: ((e: MessageEvent<ToPipeline>) => void) | null;
};
const cache = newCache();
const waiting = new Map<number, (row: Awaited<ReturnType<Pull>>) => void>();
let nextPull = 1;
const pull: Pull = (id) => new Promise((resolve) => {
  const n = nextPull++;
  waiting.set(n, resolve);
  scope.postMessage({ type: 'pull', n, id });
});

scope.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'row') { waiting.get(m.n)?.(m.row); waiting.delete(m.n); return; }
  if (m.type === 'drop') { cache.byId.clear(); cache.counter = null; return; }
  if (m.type === 'run') {
    computeRun(m.job, pull, cache).then(
      (computed) => scope.postMessage({ type: 'done', run: m.run, computed }),
      (e: unknown) => scope.postMessage({ type: 'failed', run: m.run, error: e instanceof Error ? e.message : String(e) }),
    );
  }
};
scope.postMessage({ type: 'ready' });

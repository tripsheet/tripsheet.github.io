// LOC-04 (c), designs 0062 and 0088: the lookup loop of the Review page. It runs only while that page is open; the caller aborts it on leaving.
import type { ServiceFailure, ServiceRequest, ServiceResult } from '../services/client';
import { readFuel } from '../services/overpass';

/** LOC-04 (c): the pauses before the second and the third try of a tile. A busy Overpass asks for at least 10 s. */
const PAUSES_MS = [15_000, 30_000];
/** LOC-04 (c): after this many tiles in a row failed every try the service is down; going on would only use up the daily limit (NET-03). */
const DOWN_AFTER = 3;

/** A failure that can pass by itself. Another 4xx is a refusal: asking again would not help. */
const isTemporary = (f: ServiceFailure): boolean => f.kind === 'network' || f.kind === 'timeout' || (f.kind === 'http' && (f.status === 429 || f.status >= 500));

const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((done) => {
  if (signal.aborted) { done(); return; }
  const end = (): void => { clearTimeout(timer); signal.removeEventListener('abort', end); done(); };
  const timer = setTimeout(end, ms);
  signal.addEventListener('abort', end);
});

/**
 * Asks for each tile, one at a time, in order; `onTile` is told after each answer. A temporary failure is tried again after a pause, and
 * `onPause` is told when one begins and ends. A tile that still fails, or has a bad answer, is left waiting and the loop goes on; it is kept
 * in `failed` and skipped from then on, so a loop started again by a new list does not spend the daily limit on it. Any other failure (the
 * daily limit, offline...) stops the loop. Returns the last failure, or null. Aborting stops it with no failure.
 */
export async function lookupTiles(paths: readonly string[], ask: (r: ServiceRequest) => Promise<ServiceResult>, onTile: () => void, signal: AbortSignal,
  failed: Map<string, ServiceFailure> = new Map(), onPause: (paused: boolean) => void = () => {}, sleep: typeof pause = pause): Promise<ServiceFailure | null> {
  let failure: ServiceFailure | null = null;
  let down = 0;
  for (const path of paths) {
    if (signal.aborted) return null;
    const before = failed.get(path);
    if (before !== undefined) { failure = before; continue; }
    const send = (): Promise<ServiceResult> => ask({ service: 'overpass', path, valid: (t) => readFuel(t) !== null });
    let res = await send();
    for (const ms of PAUSES_MS) {
      if (signal.aborted) return null;
      if (res.ok || !isTemporary(res.failure)) break;
      onPause(true);
      await sleep(ms, signal);
      if (signal.aborted) return null;
      onPause(false);
      res = await send();
    }
    const temporary = !res.ok && isTemporary(res.failure);
    if (!res.ok && (temporary || res.failure.kind === 'bad-answer')) failed.set(path, res.failure);
    if (signal.aborted) return null;
    down = temporary ? down + 1 : 0;
    if (res.ok) { onTile(); continue; }
    failure = res.failure;
    if (!failed.has(path) || down === DOWN_AFTER) return failure;
  }
  return failure;
}

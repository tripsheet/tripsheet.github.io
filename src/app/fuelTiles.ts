// LOC-04 (c), design 0062: the lookup loop of the Review page. It runs only while that page is open; the caller aborts it on leaving.
import type { ServiceFailure, ServiceRequest, ServiceResult } from '../services/client';
import { readFuel } from '../services/overpass';

/**
 * Asks for each tile, one at a time, in order; `onTile` is told after each answer. A bad answer leaves that tile waiting and the loop goes
 * on; any other failure (the daily limit, offline...) stops it. Returns the last failure, or null. Aborting stops it with no failure.
 */
export async function lookupTiles(paths: readonly string[], ask: (r: ServiceRequest) => Promise<ServiceResult>, onTile: () => void, signal: AbortSignal): Promise<ServiceFailure | null> {
  let failure: ServiceFailure | null = null;
  for (const path of paths) {
    if (signal.aborted) return null;
    const res = await ask({ service: 'overpass', path, valid: (t) => readFuel(t) !== null });
    if (signal.aborted) return null;
    if (res.ok) { onTile(); continue; }
    failure = res.failure;
    if (failure.kind !== 'bad-answer') return failure;
  }
  return failure;
}

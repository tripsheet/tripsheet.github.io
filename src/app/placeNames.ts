// LOC-06 (e), (f), design 0061: the lookup loop of the log view. It runs only while the view is open; the caller starts it from an
// effect and aborts it on leaving. It never runs from an import, a recompute or a worker.
import type { LogRow, Place } from '../core/log';
import type { ServiceRequest, ServiceResult, ServiceFailure } from '../services/client';
import { cellOf, readPlace, reversePath } from '../services/nominatim';

type Ask = (r: ServiceRequest) => Promise<ServiceResult>;

/** The distinct request paths (cells) of the rows that have a position, in row order. */
export function cellPaths(rows: readonly Pick<LogRow, 'at'>[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) if (r.at !== null) seen.add(reversePath(cellOf(r.at)));
  return [...seen];
}

/**
 * Asks for each path not in `known`, one at a time, in order. A name goes to `onPlace` as it arrives. An offline or bad answer leaves
 * that cell generic and the loop goes on; any other failure stops it and is returned. Aborting stops it with no failure.
 */
export async function lookupPlaces(
  paths: readonly string[], known: ReadonlyMap<string, Place>, ask: Ask, onPlace: (path: string, place: Place) => void, signal: AbortSignal,
): Promise<ServiceFailure | null> {
  for (const path of paths) {
    if (known.has(path)) continue;
    if (signal.aborted) return null;
    const res = await ask({ service: 'nominatim', path, valid: (t) => readPlace(t) !== null });
    if (signal.aborted) return null;
    if (res.ok) { const place = readPlace(res.text); if (place !== null) onPlace(path, place); continue; }
    if (res.failure.kind === 'offline' || res.failure.kind === 'bad-answer') continue;
    return res.failure;
  }
  return null;
}

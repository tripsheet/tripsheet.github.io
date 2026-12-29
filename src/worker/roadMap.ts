// DIST-12 in every run (design 0079, sections 4 and 5): the stored road map as the function the pipeline measures drives with, and the routes kept
// between runs, so a drive is searched for once. Pure of the browser: it runs in the pipeline worker, the storage worker and Node tests.
import type { MapInput } from '../core/distance';
import type { LatLng } from '../core/geo';
import { createRouter, ROUTE_VERSION, routesInside } from '../core/roadMap';
import { unpackRoadMap } from '../core/roadMapPack';
import { Sha256 } from '../storage/sha256';
import type { RoadMapRow } from '../storage/vault';

/** A kept route: meters, points led past, points ignored, and the way (whole 1e-5 degrees: the first point, then the difference to each next one). 0: no way. */
type Kept = [meters: number, via: number, ignored: number, line: number[]] | 0;
interface KeptFile { version: number; routes: Record<string, Kept> }

const E5 = 1e5;
function packLine(line: readonly LatLng[]): number[] {
  let lat = 0, lng = 0;
  return line.flatMap((p) => {
    const y = Math.round(p.lat * E5), x = Math.round(p.lng * E5), step = [y - lat, x - lng];
    lat = y; lng = x;
    return step;
  });
}
/** The kept routes of the row; null when another version of the router found them (or the text does not read): they are found again, and the old text never stays. */
function readKept(text: string | null): Map<string, Kept> | null {
  if (text === null) return new Map();
  try {
    const f = JSON.parse(text) as KeptFile;
    return f.version === ROUTE_VERSION ? new Map(Object.entries(f.routes)) : null;
  } catch { return null; }
}
/** The key of a route: the SHA-256 of its start, its end and its points. */
function routeKey(from: LatLng, to: LatLng, points: readonly LatLng[]): string {
  const h = new Sha256();
  h.update(new TextEncoder().encode(JSON.stringify([from, to, ...points].flatMap((p) => [p.lat, p.lng]))));
  return h.hex();
}

/** One pipeline run with the map: its input, and afterwards the routes to keep. */
export interface MapRun { input: { map?: MapInput }; /** The routes this run used, as the vault keeps them; null when the vault holds just these (or there is no map). */ routes: () => string | null }

/**
 * Opens the stored map for the runs of one job; each `run()` notes its own routes, so those of drives that a removal took away are not kept, and
 * finds again none that an earlier run of the job found. The map is unpacked at the first route that is not kept.
 */
export function openRoadMap(row: RoadMapRow | null): { run(): MapRun } {
  if (row === null) return { run: () => ({ input: {}, routes: () => null }) };
  const kept = readKept(row.routes), known = kept ?? new Map<string, Kept>(), stored = new Set(known.keys());
  let search: ReturnType<typeof createRouter> | null = null;
  const find = (from: LatLng, to: LatLng, points: readonly LatLng[]): Kept => {
    search ??= createRouter(unpackRoadMap(row.bytes));
    const r = search(from, to, points);
    return r === null ? 0 : [r.meters, r.via, r.ignored, packLine(r.line)];
  };
  return {
    run: () => {
      const used = new Map<string, Kept>();
      const route = (from: LatLng, to: LatLng, points: readonly LatLng[]): { meters: number; via: number; ignored: number } | null => {
        const key = routeKey(from, to, points);
        let r = known.get(key);
        if (r === undefined) { r = find(from, to, points); known.set(key, r); }
        used.set(key, r);
        return r === 0 ? null : { meters: r[0], via: r[1], ignored: r[2] };
      };
      return {
        input: { map: { release: row.release, route: routesInside(route, row.area) } },
        routes: () => (kept !== null && used.size === stored.size && [...used.keys()].every((k) => stored.has(k)) ? null
          : JSON.stringify({ version: ROUTE_VERSION, routes: Object.fromEntries(used) } satisfies KeptFile)),
      };
    },
  };
}

// The Road map page's side in the storage worker (DIST-12; design 0079, section 5): what the page shows, the area a download covers, and storing the
// downloaded map. Node tests run it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { carAt } from '../core/geo';
import { roadEligible } from '../core/road';
import { mapArea, routesInside, type Box, type MapDrive } from '../core/roadMap';
import { carPoints, type TimedPoint } from '../core/track';
import { checkRoadMap, digestHex } from '../storage/roadMap';
import { putRoadMap, readRoadMapId, readRoadMapInfo, roadMapId } from '../storage/vault';
import { computedAt, outputOf, readItems } from './days';

/** A tile fewer drives touch is left out: 99% of the drives with about half of the download (design 0078, section 2). */
export const LEAST_DRIVES = 10;

export interface MapPage {
  stored: { release: string; madeAt: number; /** Counted drives it measures now. */ measured: number; /** Drives it could measure that leave its area. */ outside: number; /** It holds all of `area`. */ covers: boolean } | null;
  /** The area a download now would cover, by today's drives; `inside` of `drives` lie wholly in it. */
  area: { tiles: string[]; boxes: Box[]; inside: number }; drives: number;
}

/** Counted drives with a distance the camera had no part in, whole or partly (D-114: partly covered drives stay as they are). */
export function mapDrives(work: Database): MapDrive[] {
  const points = outputOf<{ points: TimedPoint[] }>(work, 'facts')?.points ?? [];
  const items = readItems(work), out: MapDrive[] = [];
  items.forEach((t, i) => {
    const a = items[i - 1], b = items[i + 1];
    if (!roadEligible(t) || t.awaiting !== null || t.distance.source === 'track' || t.distance.source === 'track_gaps' || a?.kind !== 'stop' || b?.kind !== 'stop') return;
    const at = (p: { lat: number; lng: number }): { lat: number; lng: number } => ({ lat: p.lat, lng: p.lng });
    // As DIST-09 (core/road.ts, routePieces): from where an absorbed drive ended; a missing way (SEG-18) has no points of its own.
    out.push({ from: at(t.way?.from ?? a.leave ?? carAt(a)), to: at(t.way?.to ?? carAt(b)), points: t.way ? [] : carPoints(t, points).map(at) });
  });
  return out;
}

export function readMapPage(vault: Database, work: Database): MapPage {
  const drives = computedAt(work) === null ? [] : mapDrives(work), info = readRoadMapInfo(vault), { tiles, boxes, inside } = mapArea(drives, LEAST_DRIVES);
  const page = { area: { tiles, boxes, inside: inside.length }, drives: drives.length };
  if (info === null) return { stored: null, ...page };
  const known = new Set(info.area), find = routesInside(() => null, info.area);
  const measured = drives.length === 0 ? 0 : readItems(work).filter((t) => t.kind === 'trip' && t.awaiting === null && t.distance?.source === 'map').length;
  return {
    stored: { release: info.release, madeAt: info.madeAt, measured, outside: drives.filter((d) => find(d.from, d.to, d.points) === 'outside').length, covers: tiles.every((t) => known.has(t)) },
    ...page,
  };
}

/** Checks a downloaded map whole, then stores it in place of the one before with its routes, in one step. The same map again changes nothing. */
export async function storeRoadMap(vault: Database, now: number, req: { release: unknown; area: unknown; bytes: unknown }): Promise<void> {
  const bytes = req.bytes instanceof ArrayBuffer ? new Uint8Array(req.bytes) : new Uint8Array();
  const map = await checkRoadMap({ sha256: await digestHex(bytes), release: req.release, madeAt: now, area: req.area }, bytes);
  if (map === null) throw new Error('The downloaded road map cannot be used, so nothing was changed.');
  if (roadMapId(map) !== readRoadMapId(vault)) putRoadMap(vault, map);
}

// The drives the road map would measure (D-114), for the trial page (design 0078, section 7). Reads only; Node tests run it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { roadEligible } from '../core/road';
import type { MapDrive } from '../core/roadMap';
import { pointsIn, type TimedPoint } from '../core/track';
import { outputOf, readItems } from './days';

/** Counted drives with a distance the camera had no part in, whole or partly (D-114: partly covered drives stay as they are). */
export function mapDrives(work: Database): MapDrive[] {
  const points = outputOf<{ points: TimedPoint[] }>(work, 'facts')?.points ?? [];
  const items = readItems(work), out: MapDrive[] = [];
  items.forEach((t, i) => {
    const a = items[i - 1], b = items[i + 1];
    if (!roadEligible(t) || t.awaiting !== null || t.distance.source === 'track_gaps' || a?.kind !== 'stop' || b?.kind !== 'stop') return;
    const at = (p: { lat: number; lng: number }): { lat: number; lng: number } => ({ lat: p.lat, lng: p.lng });
    // As DIST-09 (core/road.ts, routePieces): from where an absorbed drive ended; a missing way (SEG-18) has no points of its own.
    out.push({ from: at(t.way?.from ?? a.leave ?? a.position.value), to: at(t.way?.to ?? b.position.value), points: t.way ? [] : pointsIn(points, t.start, t.end).map(at), meters: t.distance.value - t.carryInMeters }); // SEG-05: the absorbed drive's own meters are not on this way
  });
  return out;
}

// LOC-04 (c), design 0062: the gas stations of a map tile from OpenStreetMap, through Overpass. Pure: no network here; the shared
// client sends the request (NET-01) and keeps the answer 180 days (NET-04).
import type { Fuel } from '../core/gas';
import type { LatLng } from '../core/geo';
import { cleanName, isObject } from './text';

/** The box asked for is the tile widened by this on each side (over 100 m up to 60 degrees), so a station just across the edge is found. */
const EDGE_DEG = 0.002;

/** LOC-04 (c): the request path of the 0.1 x 0.1 degree tile holding a position; it depends on the tile only, so nothing finer leaves the browser. */
export function fuelPath(p: LatLng): string {
  const south = Math.floor(p.lat * 10), west = Math.floor(p.lng * 10);
  const edge = (tenths: number, side: number, max: number): string => Math.max(-max, Math.min(max, tenths / 10 + side * EDGE_DEG)).toFixed(3);
  const box = [edge(south, -1, 90), edge(west, -1, 180), edge(south + 1, 1, 90), edge(west + 1, 1, 180)].join(',');
  return `/interpreter?data=${encodeURIComponent(`[out:json][timeout:50];nwr["amenity"="fuel"](${box});out center;`)}`;
}

/** The fuel elements of an answer; null when it is not a whole one (Overpass reports a query it could not finish as a `remark` with HTTP 200). */
export function readFuel(text: string): Fuel[] | null {
  let o: unknown;
  try { o = JSON.parse(text); } catch { return null; }
  if (!isObject(o) || !Array.isArray(o['elements']) || 'remark' in o) return null;
  const out: Fuel[] = [];
  for (const e of o['elements'] as unknown[]) {
    if (!isObject(e) || (e['type'] !== 'node' && e['type'] !== 'way' && e['type'] !== 'relation') || !Number.isSafeInteger(e['id'])) return null;
    const tags = e['tags'];
    if (!isObject(tags) || tags['amenity'] !== 'fuel') continue; // only what was asked for can suggest a station
    const at = e['type'] === 'node' ? e : e['center'];
    if (!isObject(at)) continue; // an area with no geometry has no center
    const lat = at['lat'], lng = at['lon'];
    if (typeof lat !== 'number' || typeof lng !== 'number' || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    out.push({ id: `${e['type']}/${String(e['id'])}`, name: cleanName(tags['name']), position: { lat, lng } });
  }
  return out;
}

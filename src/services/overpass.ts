// OpenStreetMap through Overpass: the gas stations of a map tile (LOC-04 c, design 0062) and the places around a stop (VEN-06, design 0063). Pure: no network here; the shared
// client sends the request (NET-01) and keeps the answer 180 days (NET-04).
import type { Fuel } from '../core/gas';
import type { LatLng } from '../core/geo';
import type { MapPlace } from '../core/candidates';
import { cellOf } from './nominatim';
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

/** VEN-06 (c): the `amenity` values asked for, next to every `shop`. */
const AMENITIES = ['restaurant', 'fast_food', 'cafe', 'food_court', 'ice_cream', 'bar', 'pub', 'fuel', 'charging_station', 'car_wash', 'pharmacy', 'bank',
  'post_office', 'library', 'hospital', 'clinic', 'doctors', 'dentist'];
/** 200 m (VEN-06 c) plus the farthest a stop can be from the center of its cell. */
const AROUND_METERS = 280;
/** VEN-06 (g): the most features one answer holds. */
export const MAX_PLACES = 300;

/** VEN-06 (g): the request path of the places around a stop. It holds only the center of the stop's 0.001 degree cell (as LOC-06 a), never the stop's position. */
export function placesPath(p: LatLng): string {
  const c = cellOf(p), around = `nwr(around:${AROUND_METERS},${c.lat},${c.lng})`;
  return `/interpreter?data=${encodeURIComponent(`[out:json][timeout:25];(${around}["shop"];${around}["amenity"~"^(${AMENITIES.join('|')})$"];);out center ${MAX_PLACES};`)}`;
}

/** The elements of a whole answer; null when it is not one (Overpass reports a query it could not finish as a `remark` with HTTP 200). */
function elementsOf(text: string): Record<string, unknown>[] | null {
  let o: unknown;
  try { o = JSON.parse(text); } catch { return null; }
  if (!isObject(o) || !Array.isArray(o['elements']) || 'remark' in o) return null;
  const list = o['elements'] as unknown[];
  return list.every((e): e is Record<string, unknown> => isObject(e) && (e['type'] === 'node' || e['type'] === 'way' || e['type'] === 'relation') && Number.isSafeInteger(e['id'])) ? list : null;
}
const KEPT_TAGS = ['amenity', 'shop', 'name', 'brand'] as const;
/** Far over the 80 characters a reader shows; it only bounds what a wrong answer can store. */
const MAX_TAG = 400;

/** NET-04: the policy's `keep`: each element's type, id, position and the four tags the readers use, in Overpass's own form. */
export function keepElements(text: string): string | null {
  const elements = elementsOf(text);
  return elements === null ? null : JSON.stringify({ elements: elements.map((e) => {
    const tags = isObject(e['tags']) ? e['tags'] : {}, c = e['center'];
    return { type: e['type'], id: e['id'], lat: e['lat'], lon: e['lon'], ...(isObject(c) ? { center: { lat: c['lat'], lon: c['lon'] } } : {}),
      tags: Object.fromEntries(KEPT_TAGS.filter((k) => typeof tags[k] === 'string').map((k) => [k, (tags[k] as string).slice(0, MAX_TAG)])) };
  }) });
}

/** An element's position: undefined when an area has no geometry, null when it is malformed. */
function positionOf(e: Record<string, unknown>): LatLng | null | undefined {
  const at = e['type'] === 'node' ? e : e['center'];
  if (!isObject(at)) return undefined;
  const lat = at['lat'], lng = at['lon'];
  return typeof lat !== 'number' || typeof lng !== 'number' || Math.abs(lat) > 90 || Math.abs(lng) > 180 ? null : { lat, lng };
}

/** LOC-04 (c): the fuel elements of an answer; null when it is not a whole one. */
export function readFuel(text: string): Fuel[] | null {
  const out: Fuel[] = [];
  const elements = elementsOf(text);
  if (elements === null) return null;
  for (const e of elements) {
    const tags = e['tags'];
    if (!isObject(tags) || tags['amenity'] !== 'fuel') continue; // only what was asked for can suggest a station
    const position = positionOf(e);
    if (position === undefined) continue;
    if (position === null) return null;
    out.push({ id: `${String(e['type'])}/${String(e['id'])}`, name: cleanName(tags['name']), position });
  }
  return out;
}

/** VEN-06 (c): the places of an answer, and whether it reached the cap; null when it is not a whole one. A place with no name is left out, except fuel. */
export function readPlaces(text: string): { places: MapPlace[]; full: boolean } | null {
  const elements = elementsOf(text);
  if (elements === null) return null;
  const places: MapPlace[] = [];
  for (const e of elements.slice(0, MAX_PLACES)) { // the server may ignore the cap
    const tags = isObject(e['tags']) ? e['tags'] : {};
    const asked = AMENITIES.find((a) => a === tags['amenity']);
    const shop = cleanName(tags['shop']);
    if (asked === undefined && shop === null) continue;
    const name = cleanName(tags['name']) ?? cleanName(tags['brand']) ?? (asked === 'fuel' ? 'Gas station' : null);
    const position = positionOf(e);
    if (position === null) return null;
    if (name === null || position === undefined) continue;
    places.push({ id: `${String(e['type'])}/${String(e['id'])}`, kind: (asked ?? (shop === 'yes' ? 'shop' : shop!)).replaceAll('_', ' '), name, position });
  }
  return { places, full: elements.length >= MAX_PLACES };
}

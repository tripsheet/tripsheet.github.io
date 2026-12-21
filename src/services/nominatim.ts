// LOC-06 (design 0061): city and neighborhood names from Nominatim's reverse geocoder. Pure: no network here; the shared client
// sends the request and applies `keepPlace` (NET-04) so a street address is never stored or returned.
import type { LatLng } from '../core/geo';
import type { Place } from '../core/log';

export interface Cell { lat: string; lng: string }

/** LOC-06 (a): a position rounded to 0.001 degree, written with 3 decimals; a tiny negative gives "0.000", never "-0.000". */
export function cellOf(p: LatLng): Cell {
  const f = (x: number): string => { const t = (Math.round(x * 1000) / 1000).toFixed(3); return t === '-0.000' ? '0.000' : t; };
  return { lat: f(p.lat), lng: f(p.lng) };
}

/** LOC-06 (b): the request path of a cell; it is also the cache key (NET-04). Zoom 14 is neighborhood level, so no street is named. */
export const reversePath = (c: Cell): string => `/reverse?format=jsonv2&lat=${c.lat}&lon=${c.lng}&zoom=14&addressdetails=1&accept-language=en`;

const NAME_MAX = 80;
const clean = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, NAME_MAX).trim();
  return t === '' ? null : t;
};
const firstOf = (a: Record<string, unknown>, keys: readonly string[]): string | null => {
  for (const k of keys) { const v = clean(a[k]); if (v !== null) return v; }
  return null;
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** LOC-06 (c): the policy's `keep`: the city and neighborhood of an answer as `{"city":…,"neighborhood":…}`; null when it is not an answer. */
export function keepPlace(text: string): string | null {
  let o: unknown;
  try { o = JSON.parse(text); } catch { return null; }
  if (!isObject(o)) return null;
  let place: Place = { city: null, neighborhood: null };
  if (!('error' in o)) { // an answer with `error` names no place there and is kept empty
    if (!isObject(o['address'])) return null;
    const a = o['address'];
    const city = firstOf(a, ['city', 'town', 'village', 'hamlet']);
    let neighborhood = firstOf(a, ['neighbourhood', 'quarter', 'suburb']);
    if (neighborhood !== null && city !== null && neighborhood.toLowerCase() === city.toLowerCase()) neighborhood = null;
    place = { city, neighborhood };
  }
  return JSON.stringify({ city: place.city, neighborhood: place.neighborhood });
}

/** LOC-06 (c): reads a kept part; null when the text is not one (the check of a request, so an older cached format is fetched again). */
export function readPlace(text: string): Place | null {
  let o: unknown;
  try { o = JSON.parse(text); } catch { return null; }
  if (!isObject(o)) return null;
  const { city, neighborhood } = o;
  const ok = (v: unknown): v is string | null => v === null || typeof v === 'string';
  return ok(city) && ok(neighborhood) ? { city, neighborhood } : null;
}

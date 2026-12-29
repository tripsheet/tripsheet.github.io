/** A WGS84 coordinate in decimal degrees. */
export interface LatLng {
  readonly lat: number;
  readonly lng: number;
}

// Same radius as v1 (classifier/location.py) so distances stay comparable in golden diffs.
const EARTH_RADIUS_M = 6_371_000;

const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;

/** Great-circle distance in meters (haversine). Used for straight-line and waypoint-path distances. */
export function haversineMeters(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** SEG-05 (D-105, issue #417): where the car stands at a stop: its position, or the place where the drive ended when a walk led from there to it. */
export const carAt = (stop: { position: { value: LatLng }; car?: LatLng }): LatLng => stop.car ?? stop.position.value;

/**
 * LOC-01 (issue #85): whether a place covers a position during a time range: within its reach, and its
 * optional validity window [from, until] (a home after a move) overlaps the range. No window: always.
 */
export function placeHolds(
  p: { center: LatLng; reach: number; from?: number | undefined; until?: number | undefined }, position: LatLng, start: number, end: number,
): boolean {
  return (p.from === undefined || p.from <= end) && (p.until === undefined || start <= p.until) &&
    haversineMeters(p.center, position) <= p.reach;
}

/**
 * Parses Google Timeline's coordinate string, e.g. "12.3456789°, -45.6789012°" (rule SRC-02).
 * Returns null unless the text holds two finite numbers within WGS84 bounds.
 */
export function parseTimelineLatLng(text: string): LatLng | null {
  const match = /^\s*(-?\d+(?:\.\d+)?)°?\s*,\s*(-?\d+(?:\.\d+)?)°?\s*$/.exec(text);
  if (!match) return null;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

const METERS_PER_DEGREE_LAT = 111_195;

/**
 * Single-linkage clustering (rules LOC-01, LOC-02, LOC-04 a; design 0012): points within `meters` of each
 * other belong to one group, transitively. Returns groups of input indexes, each ascending, ordered by
 * their smallest index, so the result does not depend on input order.
 */
export function clusterWithin(points: readonly LatLng[], meters: number): number[][] {
  const parent = points.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const byLat = points.map((_, i) => i).sort((a, b) => points[a]!.lat - points[b]!.lat || a - b);
  const band = meters / METERS_PER_DEGREE_LAT;
  for (let x = 0; x < byLat.length; x++) {
    const i = byLat[x]!;
    for (let y = x + 1; y < byLat.length; y++) {
      const j = byLat[y]!;
      if (points[j]!.lat - points[i]!.lat > band) break;
      if (haversineMeters(points[i]!, points[j]!) <= meters) parent[find(i)] = find(j);
    }
  }
  const groups = new Map<number, number[]>();
  points.forEach((_, i) => {
    const root = find(i);
    const g = groups.get(root);
    if (g) g.push(i);
    else groups.set(root, [i]);
  });
  return [...groups.values()].sort((a, b) => a[0]! - b[0]!);
}

export const METERS_PER_MILE = 1609.344;
const METERS_PER_FOOT = 0.3048;

/**
 * OUT-14 (issue #230): a distance for a text the user reads, in US units. Under 0.1 mi in whole feet; under 10 mi
 * in miles with 2 decimals, so that two close distances still differ; from 10 mi with 1 decimal. Internal values stay meters.
 */
export function distanceText(meters: number): string {
  const mi = meters / METERS_PER_MILE;
  if (mi < 0.1) return `${Math.round(meters / METERS_PER_FOOT)} ft`;
  const two = mi.toFixed(2);
  return `${Number(two) < 10 ? two : mi.toFixed(1)} mi`;
}

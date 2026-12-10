// Golden check of learned store centers against v1 (issue #145, D-50; design 0016, section 9).
// Pure: no DOM, storage, network or clock. The script reads v1's database with V1_STORES_SQL.
// A check of the tool's output, not a processing rule: it changes no miles and no classification.
import { haversineMeters, type LatLng } from './geo';
import { CENTER_MIN_FOLDED, DASHCAM_WINS_REASON, type Registry } from './venues';

/** Same place: within D-35's "car moved" distance (150 m, SEG-13 a's threshold). */
export const SAME_PLACE_METERS = 150;
/** D-51: a place whose radius exceeds the 300 m grouping distance has chained (design 0023). */
const WIDE_PLACE_METERS = 300;
/** D-51 amended: a site whose place centers lie farther apart than the 1 km site distance has chained (design 0024). */
const WIDE_SITE_METERS = 1000;

/** v1's stores: the center from `known_stores`, the count from `store_observations`; `locked` is placed by hand. */
export const V1_STORES_SQL = `SELECT k.store_name AS store, k.center_lat AS lat, k.center_lon AS lng, k.locked AS locked,
  (SELECT COUNT(*) FROM store_observations o WHERE o.store_name = k.store_name) AS observations
  FROM known_stores k`;

export interface V1Store { store: string; lat: number | null; lng: number | null; locked: number | null; observations: number }

export type VenueDiffKind = 'apart' | 'only_v1' | 'only_v2';
export interface VenueDiff { kind: VenueDiffKind; store: string; meters: number | null; v1: number; v2: number }
export interface VenueReport {
  compared: number; same: number; apart: number; onlyV1: number; onlyV2: number;
  /** D-51: learned stores with more than one place, and places wider than the 300 m grouping (chaining). */
  severalPlaces: number; widePlaces: number;
  /** D-51 amended (design 0024): learned stores with more than one site, sites whose place centers are over 1 km apart, Google visits dropped by the dashcam. */
  severalSites: number; wideSites: number; droppedByDashcam: number;
  diffs: VenueDiff[];
}

interface Side { center: LatLng; n: number }

/**
 * Compares the stores whose center each side would use (3 or more observations, VEN-03; for v1 its own
 * `store_observations` rows). Names match exactly (VEN-05; v1 keys `known_stores` by the full name too).
 * Stores with a center on neither side are not reported. Stores placed by hand are not learned and are skipped:
 * v2's manual venues (VEN-07) and v1's `locked` rows.
 */
export function compareVenues(v1Rows: readonly V1Store[], registry: Registry): VenueReport {
  const v1 = new Map<string, Side>();
  for (const r of v1Rows) {
    if (r.locked === 1 || r.lat === null || r.lng === null || !Number.isFinite(r.lat) || !Number.isFinite(r.lng)) continue;
    v1.set(r.store, { center: { lat: r.lat, lng: r.lng }, n: r.observations });
  }
  // D-51: v2's side is the store's largest place (most observations; tie: the first seen), never the nearest one.
  const v2 = new Map<string, Side>();
  const places = new Map<string, number>();
  let widePlaces = 0;
  for (const v of registry.venues) {
    if (v.source !== 'learned') continue;
    places.set(v.store, (places.get(v.store) ?? 0) + 1);
    if (v.radius > WIDE_PLACE_METERS) widePlaces++;
    const had = v2.get(v.store);
    if (!had || v.folded.length > had.n) v2.set(v.store, { center: v.center, n: v.folded.length });
  }

  const centered = (s: Side | undefined): s is Side => s !== undefined && s.n >= CENTER_MIN_FOLDED;
  const stores = [...new Set([...v1.keys(), ...v2.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const severalPlaces = [...places.values()].filter((n) => n > 1).length;
  // Design 0024: sites per store and the widest spread of place centers inside each site.
  const sites = new Map<string, LatLng[]>();
  for (const v of registry.venues) {
    if (v.source !== 'learned') continue;
    const key = JSON.stringify([v.store, v.site]);
    sites.set(key, [...(sites.get(key) ?? []), v.center]);
  }
  const siteStores = new Map<string, number>();
  let wideSites = 0;
  for (const [key, centers] of sites) {
    const store = (JSON.parse(key) as [string, number])[0];
    siteStores.set(store, (siteStores.get(store) ?? 0) + 1);
    if (centers.some((a) => centers.some((b) => haversineMeters(a, b) > WIDE_SITE_METERS))) wideSites++;
  }
  const severalSites = [...siteStores.values()].filter((n) => n > 1).length;
  const droppedByDashcam = registry.skipped.filter((x) => x.reason.startsWith(DASHCAM_WINS_REASON)).length;
  const report: VenueReport = {
    compared: 0, same: 0, apart: 0, onlyV1: 0, onlyV2: 0, severalPlaces, widePlaces, severalSites, wideSites, droppedByDashcam, diffs: [],
  };
  for (const store of stores) {
    const a = v1.get(store), b = v2.get(store);
    const n1 = a?.n ?? 0, n2 = b?.n ?? 0;
    if (centered(a) && centered(b)) {
      const meters = Math.round(haversineMeters(a.center, b.center));
      report.compared++;
      if (meters <= SAME_PLACE_METERS) report.same++;
      else { report.apart++; report.diffs.push({ kind: 'apart', store, meters, v1: n1, v2: n2 }); }
    } else if (centered(a)) {
      report.onlyV1++;
      report.diffs.push({ kind: 'only_v1', store, meters: null, v1: n1, v2: n2 });
    } else if (centered(b)) {
      report.onlyV2++;
      report.diffs.push({ kind: 'only_v2', store, meters: null, v1: n1, v2: n2 });
    }
  }
  return report;
}

/** Counts only (safe for public CI); 'detail' adds one line per difference with the store name (local use only). */
export function formatVenueReport(period: string, r: VenueReport, mode: 'aggregates' | 'detail'): string {
  const lines = [
    `${period} venues: compared ${r.compared}, same place ${r.same}, farther than ${SAME_PLACE_METERS} m ${r.apart}, ` +
      `center only in v1 ${r.onlyV1}, only in v2 ${r.onlyV2}, stores with several places ${r.severalPlaces}, ` +
      `places wider than ${WIDE_PLACE_METERS} m ${r.widePlaces}, stores with several sites ${r.severalSites}, ` +
      `sites with places over ${WIDE_SITE_METERS / 1000} km apart ${r.wideSites}, Google visits dropped by the dashcam ${r.droppedByDashcam}`,
  ];
  if (mode === 'detail') {
    for (const d of r.diffs) {
      const at = d.meters === null ? '' : ` ${d.meters} m`;
      lines.push(`  ${d.kind}${at} | ${d.store} | observations v1 ${d.v1}, v2 ${d.v2}`);
    }
  }
  return lines.join('\n');
}

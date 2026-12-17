import { describe, expect, it } from 'vitest';
import { compareVenues, formatVenueReport, V1_STORES_SQL, type V1Store } from '../../src/core/golden-venues';
import { DASHCAM_WINS_REASON, type Registry, type Venue } from '../../src/core/venues';

// A tiny synthetic database with v1's schema (v1 db.py, `known_stores` and `store_observations`); no real data.
interface Db { exec(sql: string): void; prepare(sql: string): { all(): unknown[] }; close(): void }
const sqlite = async (): Promise<Db> => {
  const spec = 'node:sqlite';
  const mod = (await import(/* @vite-ignore */ spec)) as { DatabaseSync: new (path: string) => Db };
  return new mod.DatabaseSync(':memory:');
};
const V1_SCHEMA = `
CREATE TABLE known_stores (store_name TEXT PRIMARY KEY, lat REAL, lon REAL, visit_count INTEGER DEFAULT 1,
  locked INTEGER DEFAULT 0, center_lat REAL, center_lon REAL, radius_m REAL, plaza_id INTEGER);
CREATE TABLE store_observations (id INTEGER PRIMARY KEY, store_name TEXT NOT NULL, lat REAL NOT NULL,
  lon REAL NOT NULL, observed_at TEXT NOT NULL);`;

/** v1 rows: name, center, number of observation rows. */
async function v1Rows(stores: [string, number | null, number | null, number, (1 | 0)?][]): Promise<V1Store[]> {
  const db = await sqlite();
  try {
    db.exec(V1_SCHEMA);
    for (const [name, lat, lng, n, locked = 0] of stores) {
      db.exec(`INSERT INTO known_stores (store_name, lat, lon, visit_count, locked, center_lat, center_lon, radius_m)
        VALUES ('${name}', ${lat ?? 'NULL'}, ${lng ?? 'NULL'}, ${n + 1}, ${locked}, ${lat ?? 'NULL'}, ${lng ?? 'NULL'}, 0)`);
      for (let i = 0; i < n; i++) db.exec(`INSERT INTO store_observations (store_name, lat, lon, observed_at) VALUES ('${name}', 1, 2, '2032-01-01')`);
    }
    return db.prepare(V1_STORES_SQL).all() as V1Store[];
  } finally { db.close(); }
}
const venue = (store: string, lat: number, lng: number, folded: number, source: Venue['source'] = 'learned', place = 0, radius = 0): Venue => ({
  store, place, site: place, center: { lat, lng }, radius, source, folded: Array.from({ length: folded }, (_, i) => `${store}-${place}-${i}`),
  confidence: 0.9, evidence: [],
});
const registry = (venues: Venue[]): Registry => ({ observations: [], venues, pins: [], reviews: [], skipped: [] });
const DEG_PER_100M = 100 / 111_195; // latitude degrees per 100 m

describe('compareVenues (issue #145)', () => {
  it('reads v1 through V1_STORES_SQL and sorts stores into same place, apart and one-sided', async () => {
    const v1 = await v1Rows([
      ['Alpha Diner', 10, 20, 5],
      ['Beta Pizza', 10.1, 20, 3],
      ['Gamma Tacos', 10.2, 20, 4], // v2 saw it only twice: no center there
      ['Delta Wok', 10.3, 20, 2], // fewer than 3 in v1 and absent in v2: not reported
      ['Golf Grill', 10.6, 20, 4, 1], // locked in v1 (placed by hand): skipped, v2's center stands alone
      ['Hotel Bakery', null, null, 4], // no center in v1: skipped
    ]);
    // The observation count comes from store_observations, not visit_count (which v1 also raises without one).
    expect(v1.find((r) => r.store === 'Alpha Diner')?.observations).toBe(5);
    const r = compareVenues(v1, registry([
      venue('Alpha Diner', 10 + 1.4 * DEG_PER_100M, 20, 7), // 140 m: same place
      venue('Beta Pizza', 10.1 + 1.6 * DEG_PER_100M, 20, 3), // 160 m: apart
      venue('Gamma Tacos', 10.2, 20, 2),
      venue('Echo Cafe', 10.4, 20, 3), // new in v2
      venue('Fox Deli', 10.5, 20, 0, 'manual'), // placed by hand: not learned, skipped
      venue('Golf Grill', 10.7, 20, 3),
    ]));
    expect(r).toMatchObject({ compared: 2, same: 1, apart: 1, onlyV1: 1, onlyV2: 2 });
    expect(r.diffs.map((d) => [d.kind, d.store, d.meters])).toEqual([
      ['apart', 'Beta Pizza', 160], ['only_v2', 'Echo Cafe', null], ['only_v1', 'Gamma Tacos', null], ['only_v2', 'Golf Grill', null],
    ]);
  });

  it('prints counts only by default, never a store name', async () => {
    const r = compareVenues(await v1Rows([['Alpha Diner', 10, 20, 3]]), registry([venue('Alpha Diner', 10.01, 20, 3)]));
    const plain = formatVenueReport('p09', r, 'aggregates');
    expect(plain).toBe('p09 venues: compared 1, same place 0, farther than 150 m 1, center only in v1 0, only in v2 0, ' +
      'stores with several places 0, places wider than 300 m 0, stores with several sites 0, ' +
      'sites with places over 1 km apart 0, Google visits dropped by the dashcam 0');
    expect(formatVenueReport('p09', r, 'detail')).toContain('Alpha Diner');
  });

  it('compares v1 with the largest place of a store that has several (D-51), and counts them', async () => {
    const r = compareVenues(await v1Rows([['Alpha Diner', 10, 20, 5]]), registry([
      venue('Alpha Diner', 10.02, 20, 3, 'learned', 0), // first seen but smaller
      venue('Alpha Diner', 10 + 0.5 * DEG_PER_100M, 20, 30, 'learned', 1, 400), // largest: 50 m from v1, wide
    ]));
    expect(r).toMatchObject({ compared: 1, same: 1, severalPlaces: 1, widePlaces: 1, severalSites: 1, wideSites: 0 });
  });

  it('counts sites, chained sites and Google visits dropped by the dashcam (design 0024)', () => {
    const chained: Venue[] = [0, 1, 2].map((i) => ({ ...venue('Alpha Diner', 10 + i * 9 * DEG_PER_100M, 20, 1, 'learned', i), site: 0 }));
    const r = compareVenues([], { observations: [], venues: chained, pins: [], reviews: [], skipped: [
      { order: 'g1', reason: `${DASHCAM_WINS_REASON} 0.29 mi from dashcam observation c2 of Alpha Diner; the dashcam wins (D-51)` },
      { order: 'g2', reason: 'VEN-01: the stop is at a home' },
    ] });
    expect(r).toMatchObject({ severalPlaces: 1, severalSites: 0, wideSites: 1, droppedByDashcam: 1 });
  });
});

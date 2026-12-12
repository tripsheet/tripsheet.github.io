import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Item } from '../../src/core/segment';
import { addRawSource, migrateVault, putAnswer, putYearSetting } from '../../src/storage/vault';
import { recompute } from '../../src/worker/recompute';
import { readReport, readTrace, TRACE_PAGE } from '../../src/worker/report';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';

let vault: Database;
let work: Database;
const MI = 1609.344;
const D = Date.UTC(2026, 2, 2, 12, 0);
const H = 3_600_000;
const HOME = { lat: 40, lng: -90 };

const stop = (start: number, end: number): Item => ({
  kind: 'stop', start, end, type: { value: 'venue', confidence: 1, evidence: [], place: null },
  position: { value: HOME, confidence: 1, evidence: [], source: 'dashcam_fix' }, events: [], reviews: [], confidence: 1, evidence: [],
}) as unknown as Item;
const trip = (start: number, o: { mi?: number; cat?: string; chain?: unknown; reviews?: string[] } = {}): Item => ({
  kind: 'trip', start, end: start + 600_000, mode: 'drive', parts: [], awaiting: null,
  category: { value: o.cat ?? 'delivery', confidence: 1, evidence: [{ rule: 'CLS-02', note: 'because' }] },
  distance: { value: (o.mi ?? 10) * MI, confidence: 1, evidence: [], source: 'line' },
  chain: o.chain ?? null, vehicle: { value: 'my-car', confidence: 0.95, evidence: [] },
  reviews: (o.reviews ?? []).map((rule) => ({ rule, question: 'q', key: { start, end: start + 600_000 } })), confidence: 1, evidence: [],
}) as unknown as Item;
/** stop, trip, stop, ... one trip per `trips` entry, one hour apart. */
function put(trips: Item[]): void {
  const items = trips.flatMap((t, i) => [stop(t.start - 1000, t.start), t, ...(i === trips.length - 1 ? [stop(t.end, t.end + 1000)] : [])]);
  work.exec('DELETE FROM item');
  items.forEach((it, seq) => work.exec({ sql: 'INSERT INTO item (seq, kind, start_ms, end_ms, json) VALUES (?, ?, ?, ?, ?)', bind: [seq, it.kind, it.start, it.end, JSON.stringify(it)] }));
}
const output = (name: string, json: unknown): void => { work.exec({ sql: 'INSERT OR REPLACE INTO output (name, json) VALUES (?, ?)', bind: [name, JSON.stringify(json)] }); };
const homes = (list: unknown[]): void => output('home', { homes: list, warnings: [], reviews: [] });
const home = (id: string, source = 'google_home') => ({ id, name: id, source, value: HOME, confidence: 1, evidence: [] });
const at = (): number => Number(work.selectValue("SELECT value FROM meta WHERE key = 'computed_at'"));

beforeEach(async () => {
  vault = await memoryDb();
  work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'a'.repeat(64), importedAt: 1, bytes: new TextEncoder().encode(day) });
  await recompute(vault, work, 1000);
  output('timeline', { registry: { reviews: [] }, unattached: [] });
  output('vehicleReviews', []);
  homes([]);
});

describe('readReport (design 0034, 5.7)', () => {
  it('readings from the vault give the odometer total and the share over it (VEH-08, OUT-03)', () => {
    put([trip(D, { mi: 30 })]);
    putAnswer(vault, 'odometer', { id: 'r1', vehicle: 'my-car', at: Date.UTC(2026, 0, 1), miles: 1000, source: 'manual', note: '' });
    putAnswer(vault, 'odometer', { id: 'r2', vehicle: 'my-car', at: Date.UTC(2027, 0, 1), miles: 1500, source: 'manual', note: '' });
    const y = readReport(vault, work).years.find((x) => x.year === 2026)!;
    expect(y.rows[0]!.total.miles).toBe(500);
    expect(y.rows[0]!.total.noReadings).toBe(false);
    expect(y.share.value).toBeCloseTo(30 / 500, 6);
    const none = readReport(vault, work);
    expect(none.vehicles).toEqual([{ id: 'my-car', name: 'My car' }]);
  });

  it('OUT-12: the office is the home within 150 m of the stored position; with none near, the year counts as no and says so', () => {
    const chain = { straight: true, homes: ['h1'] };
    put([trip(D, { cat: 'commute_to_dash', mi: 10, chain })]);
    homes([home('h1')]);
    putYearSetting(vault, 'homeOffice', 2026, { on: true, office: { lat: 40.0005, lng: -90 } }); // 56 m away
    let y = readReport(vault, work).years[0]!;
    expect(y.business.miles).toBeCloseTo(10, 6);
    expect(y.flags).toEqual([]);
    putYearSetting(vault, 'homeOffice', 2026, { on: true, office: { lat: 40.01, lng: -90 } }); // 1.1 km away
    y = readReport(vault, work).years[0]!;
    expect(y.business.miles).toBe(0);
    expect(y.commuting.miles).toBeCloseTo(10, 6);
    expect(y.flags).toEqual(['office_lost']);
  });

  it('OUT-13 and D-38: the accepted-orders setting is read, and a night home not yet answered marks the report', () => {
    put([trip(D, { cat: 'commute_accepted', mi: 4 })]);
    putYearSetting(vault, 'acceptedOrders', 2026, { on: true });
    homes([home('h1', 'night_visits')]);
    const y = readReport(vault, work).years[0]!;
    expect(y.business.miles).toBeCloseTo(4, 6);
    expect(y.flags).toEqual(['home_unconfirmed']);
  });

  it('REV-05: open review items are counted by the year of their start', () => {
    put([trip(D, { reviews: ['CLS-09'] }), trip(D + 2 * H), trip(Date.UTC(2025, 5, 1), { reviews: ['CLS-06', 'REV-02'] })]);
    const r = readReport(vault, work);
    expect(r.openReviews).toEqual({ 2026: 1, 2025: 2 });
    expect(r.years.find((x) => x.year === 2026)!.inReview.trips).toBe(1);
  });

  it('a report on a working DB that was never written has no years', async () => {
    const empty = await memoryDb();
    expect(readReport(vault, empty)).toMatchObject({ computedAt: 0, years: [] });
  });
});

describe('readTrace (OUT-06)', () => {
  it('pages of 200 rows from the offset; the rows say why', () => {
    put(Array.from({ length: TRACE_PAGE + 5 }, (_, i) => trip(D + i * H, { mi: 1 })));
    const id = '2026/business';
    const first = readTrace(vault, work, { computedAt: at(), figure: id, offset: 0 })!;
    expect(first).toMatchObject({ id, total: TRACE_PAGE + 5, byRule: [{ rule: 'OUT-02', trips: TRACE_PAGE + 5 }] });
    expect(first.miles).toBeCloseTo(TRACE_PAGE + 5, 6);
    expect(first.rows).toHaveLength(TRACE_PAGE);
    expect(first.rows[0]).toMatchObject({ date: '2026-03-02', time: '12:00', category: 'delivery', rule: 'OUT-02', vehicle: 'My car', rate: 0.725 });
    expect(first.rows[0]!.dollars).toBeCloseTo(0.725, 6);
    expect(first.rows[0]!.evidence[0]).toEqual({ rule: 'CLS-02', note: 'because' });
    const rest = readTrace(vault, work, { computedAt: at(), figure: id, offset: TRACE_PAGE })!;
    expect(rest.rows.map((r) => r.seq)).toEqual(Array.from({ length: 5 }, (_, i) => first.rows.at(-1)!.seq + 2 * (i + 1)));
  });

  it('a stale computedAt or an unknown figure gives null', () => {
    put([trip(D)]);
    expect(readTrace(vault, work, { computedAt: at() - 1, figure: '2026/business', offset: 0 })).toBeNull();
    expect(readTrace(vault, work, { computedAt: at(), figure: '2026/nothing', offset: 0 })).toBeNull();
  });
});

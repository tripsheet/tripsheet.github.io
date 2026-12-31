// LOC-04 (b) to (e), design 0062: tiles through the client with a fake transport, suggestions in the queue, their answers.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { lookupTiles } from '../../src/app/fuelTiles';
import type { Item, Review } from '../../src/core/items';
import { PIPELINE_VERSION, type PipelineResult } from '../../src/core/pipeline';
import { createServiceClient, type Clock, type ServiceFailure, type ServiceResult, type ServiceStore } from '../../src/services/client';
import { fuelPath, readFuel } from '../../src/services/overpass';
import { answerKey, readPipelineRows, migrateVault, putAnswer, readAnswers, reserveServiceQuery } from '../../src/storage/vault';
import { writeWork } from '../../src/storage/work';
import { readWorkDay, readWorkDays } from '../../src/worker/days';
import { applyAnswer, readQueue } from '../../src/worker/queue';
import { runServiceCall } from '../../src/worker/service';
import { memoryDb } from '../helpers/memoryDb';

const DAY_MS = 24 * 3_600_000;
const at = (h: number, m = 0): number => Date.UTC(2026, 0, 5, h, m);
// Two invented stops in two tiles.
const A = { lat: 40.05, lng: -90.05 }, B = { lat: 40.25, lng: -90.05 };
const stop = (start: number, end: number, position: { lat: number; lng: number }, extra: object = {}): Item => ({
  kind: 'stop', start, end, type: { value: 'stop', confidence: 1, evidence: [], place: null }, position: { value: position, confidence: 1, evidence: [], source: 'dashcam_fix' },
  events: [], reviews: [], confidence: 1, evidence: [], offerPoint: false, personal: null, visit: null, ...extra,
}) as unknown as Item;
const trip = (start: number, end: number, category = 'between_orders'): Item => ({
  kind: 'trip', start, end, mode: 'drive', parts: [], awaiting: null, vehicle: null, chain: null,
  category: { value: category, confidence: 1, evidence: [] }, distance: { value: 1000, confidence: 1, evidence: [], source: 'line' }, reviews: [], confidence: 1, evidence: [],
}) as unknown as Item;
const CAN = [{ rule: 'CAN-07', note: 'n' }];
const reviewOf = (rule: string): Review => ({ rule, question: `q ${rule}`, key: { start: at(9), end: at(9, 6), position: A } });
const osm = (p: { lat: number; lng: number }, id = 7) => JSON.stringify({ version: 0.6, elements: [{ type: 'node', id, lat: p.lat + 0.0003, lon: p.lng, tags: { amenity: 'fuel', name: 'Imaginary Fuel' } }] });

let vault: Database, work: Database, now: number, computedAt = 1000;
/** Writes the day; every stored answer counts as applied, as after a run. */
const write = (extraA: object = {}, tripIn = 'between_orders', visits: { placeId: string }[] = []): void => {
  const items = [stop(at(0), at(8), { lat: 41, lng: -91 }), trip(at(8), at(9), tripIn), stop(at(9), at(9, 6), A, extraA), trip(at(9, 6), at(10)), stop(at(10), at(10, 5), B), trip(at(10, 5), at(11)), stop(at(11), at(20), { lat: 41, lng: -91 })];
  const home = { homes: [], warnings: [], reviews: [] };
  writeWork(work, { items, home, timeline: { unattached: [] }, facts: { visits } } as unknown as PipelineResult, [], PIPELINE_VERSION, ++computedAt, [], new Map(), new Map(), { inputs: 'x', applied: readPipelineRows(vault) });
};
beforeEach(async () => {
  vault = await memoryDb(); work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  now = Date.UTC(2026, 1, 1, 12);
  write();
});
const queue = () => readQueue(vault, work, now);
const gasItems = () => queue().items.filter((i) => i.rule === 'LOC-04');
const store = (): ServiceStore => ({
  get: async (key) => { const r = runServiceCall(vault, { type: 'serviceCacheGet', key }); return 'entry' in r ? r.entry : null; },
  put: async (e) => { runServiceCall(vault, { type: 'serviceCachePut', ...e }); },
  reserve: async (service, day, maxQueries, maxBytes) => { const r = runServiceCall(vault, { type: 'serviceReserve', service, day, maxQueries, maxBytes }); if (!('verdict' in r)) throw new Error('no verdict'); return r.verdict; },
  spend: async (service, day, bytes) => { runServiceCall(vault, { type: 'serviceSpend', service, day, bytes }); },
});
const clock: Clock = { now: () => (now += 2000), sleep: (_ms, signal) => new Promise<void>((done) => signal?.addEventListener('abort', () => done(), { once: true })) };
/** The Review page's loop over the waiting tiles, on a fake transport. */
const lookUp = (f: (url: string) => Promise<Response>) => {
  const client = createServiceClient({ fetch: ((u: string) => f(String(u))) as unknown as typeof fetch, clock, online: () => true, store: store() });
  return lookupTiles(queue().gasTiles, (r) => client.request(r), () => {}, new AbortController().signal);
};
const both = vi.fn(async (url: string) => new Response(osm(url.includes('40.198') ? B : A)));
beforeEach(() => { both.mockClear(); });

describe('LOC-04 (c) tiles', () => {
  it('one query per tile that holds a candidate, newest first, naming tile bounds only; a cached tile sends nothing', async () => {
    expect(queue().gasTiles).toEqual([fuelPath(B), fuelPath(A)]);
    expect(gasItems()).toEqual([]);
    expect(await lookUp(both)).toBeNull();
    expect(both).toHaveBeenCalledTimes(2);
    const sent = decodeURIComponent(both.mock.calls[1]![0]);
    expect(sent).toBe('https://overpass-api.de/api/interpreter?data=[out:json][timeout:50];nwr["amenity"="fuel"](39.998,-90.102,40.102,-89.998);out center;');
    expect(fuelPath({ lat: 40.0001, lng: -90.0999 })).toBe(fuelPath(A)); // anywhere in the tile sends the same
    expect(queue().gasTiles).toEqual([]);
    expect(await lookUp(both)).toBeNull();
    expect(both).toHaveBeenCalledTimes(2);
  });
  it('an OSM element near the stop gives the suggestion; an expired tile is not read and waits again (NET-04)', async () => {
    await lookUp(both);
    const [a] = gasItems();
    expect(a).toMatchObject({ seq: 2, question: 'Did you refuel here? You stopped for 6 min near Imaginary Fuel.', key: { start: at(9), end: at(9, 6), position: A } });
    expect(a!.evidence[0]!.note).toMatch(/^OpenStreetMap has a gas station .* "Imaginary Fuel" \(node\/7, amenity=fuel; confidence 0.7\)$/);
    now += 181 * DAY_MS;
    expect(gasItems()).toEqual([]);
    expect(queue().gasTiles).toHaveLength(2);
  });
  it('over the daily budget: nothing is sent, the tiles stay waiting, and a learned station still suggests', async () => {
    const day = new Date(now).toISOString().slice(0, 10);
    for (let i = 0; i < 99; i++) reserveServiceQuery(vault, 'overpass', day, 100, 10_000_000);
    putAnswer(vault, 'gas', { start: 1, end: 2, position: A, placeId: null });
    write();
    const failure = await lookUp(both);
    expect(failure).toMatchObject({ kind: 'over-budget', reason: 'queries' });
    expect(both).toHaveBeenCalledTimes(1); // the 100th
    expect(queue().gasTiles).toEqual([fuelPath(A)]);
    expect(gasItems().map((i) => i.evidence[0]!.note.includes('learned'))).toEqual([true, false]);
  });
  it('a query Overpass could not finish is a bad answer: not cached, the other tiles go on', async () => {
    let n = 0;
    const failure = await lookUp(async (u) => (n++ === 0 ? new Response(JSON.stringify({ elements: [], remark: 'runtime error: timed out' })) : both(u)));
    expect(failure?.kind).toBe('bad-answer');
    const ask = vi.fn();
    expect(await lookupTiles([fuelPath(B)], ask, () => {}, new AbortController().signal, new Map([[fuelPath(B), failure!]]))).toBe(failure); // a loop started again skips it and still reports it
    expect(ask).not.toHaveBeenCalled();
    expect(queue().gasTiles).toEqual([fuelPath(B)]);
    expect(gasItems()).toHaveLength(1);
  });
  it('a temporary failure is tried again after a pause; a tile that keeps failing is skipped, and the next one is still asked', async () => {
    const busy: ServiceResult = { ok: false, failure: { kind: 'http', status: 504, message: 'm' } }, good: ServiceResult = { ok: true, text: osm(A), cached: false, fetchedAt: 1 };
    const run = async (paths: string[], answers: ServiceResult[], stop = new AbortController(), sleeping = () => {}) => {
      const asked: string[] = [], pauses: number[] = [], shown: boolean[] = [], failed = new Map<string, ServiceFailure>();
      let got = 0;
      const failure = await lookupTiles(paths, async (r) => { asked.push(r.path); return answers[asked.length - 1] ?? busy; }, () => { got++; }, stop.signal, failed,
        (p) => shown.push(p), async (ms) => { pauses.push(ms); sleeping(); });
      return { asked: asked.join(''), pauses, shown, got, failure, failed: [...failed.keys()].join('') };
    };
    expect(await run(['a', 'b'], [busy, good, good])).toEqual({ asked: 'aab', pauses: [15_000], shown: [true, false], got: 2, failure: null, failed: '' });
    expect(await run(['a', 'b'], [busy, busy, busy, good])).toMatchObject({ asked: 'aaab', pauses: [15_000, 30_000], got: 1, failure: busy.failure, failed: 'a' });
    // The service is down: it stops after three tiles, so the daily limit is not used up.
    expect(await run(['a', 'b', 'c', 'd', 'e'], [])).toMatchObject({ asked: 'aaabbbccc', failure: busy.failure, failed: 'abc' });
    // A refusal is not tried again and stops the loop.
    expect(await run(['a', 'b'], [{ ok: false, failure: { kind: 'http', status: 403, message: 'm' } }])).toMatchObject({ asked: 'a', pauses: [], failure: { status: 403 }, failed: '' });
    // The page is left during a pause: nothing more is sent.
    const stop = new AbortController();
    expect(await run(['a', 'b'], [], stop, () => stop.abort())).toMatchObject({ asked: 'a', failure: null });
  });
  it('readFuel: an area by its center, untrusted names cleaned, malformed answers refused', () => {
    const way = { type: 'way', id: 5, center: { lat: 40, lon: -90 }, tags: { amenity: 'fuel', name: ' Fuel\u202e\u061c \n Co ' } };
    const bench = { type: 'node', id: 6, lat: 40, lon: -90, tags: { amenity: 'bench' } };
    expect(readFuel(JSON.stringify({ elements: [way, bench] }))).toEqual([{ id: 'way/5', name: 'Fuel Co', position: { lat: 40, lng: -90 } }]);
    for (const t of ['x', '[]', '{}', '{"elements":[{"type":"node","id":"1"}]}', '{"elements":[{"type":"node","id":1,"lat":"a","lon":2,"tags":{"amenity":"fuel"}}]}']) expect(readFuel(t)).toBeNull();
  });
});

describe('LOC-04 (d), (e) answers', () => {
  beforeEach(async () => { await lookUp(both); });
  const save = (put: { kind: string; value: unknown }[]) => applyAnswer(vault, work, now, () => 'id', { computedAt, put, remove: [] });

  it('"Gas station" is approvable in bulk, shows as answered until a run, then the item is gone; the day counts its open suggestion', async () => {
    const [a] = gasItems();
    expect(a!.offers.map((o) => o.label)).toEqual(['Yes, I refueled (a refuel between orders counts as business)', 'No']);
    expect(a!.approve).toBe(a!.offers[0]);
    expect(readWorkDays(vault, work, undefined, true, now).days.reduce((n, d) => n + d.reviews, 0)).toBe(2);
    await save([a!.approve!]);
    expect(gasItems()[0]!.answered).toMatchObject({ kind: 'gas', pending: true });
    write();
    expect(gasItems().map((i) => i.seq)).toEqual([4]);
  });
  it('"Not a gas station" silences that stop only, has Undo on its row, and replaces a pending "Gas station"', async () => {
    const [a] = gasItems();
    await save([a!.offers[0]!]);
    await save([a!.offers[1]!]);
    const value = { rule: 'LOC-04' as const, start: at(9), end: at(9, 6), position: A };
    expect(readAnswers(vault, ['gas', 'kept'])).toEqual([{ kind: 'kept', key: answerKey('kept', value), value, savedAt: expect.any(Number) as number }]);
    write();
    expect(gasItems().map((i) => i.seq)).toEqual([4]);
    const day = readWorkDays(vault, work).days.find((d) => d.first <= 2 && d.last >= 2)!;
    expect(readWorkDay(vault, work, { computedAt, first: day.first, last: day.last })!.undoRows[2]).toMatchObject([{ kind: 'kept', value }]);
    await save([a!.offers[0]!]);
    expect(readAnswers(vault, ['gas', 'kept']).map((r) => r.kind)).toEqual(['gas']);
  });
  it('(e) a CAN-01 or CAN-02 stop gets one item that offers "Refueling" itself and gains the evidence, never in bulk; left as computed before, it is not asked again', async () => {
    for (const rule of ['CAN-01', 'CAN-02']) {
      write({ asks: rule, evidence: CAN, reviews: [reviewOf(rule)] });
      const mine = queue().items.filter((i) => i.seq === 2);
      expect(mine.map((i) => i.rule)).toEqual([rule]);
      expect(mine[0]!.offers.map((o) => o.label)).toEqual(['Cancelled order (business)', 'Refueling (a refuel between orders counts as business)', 'Waiting for an order, or went back for one (no drive changes)', 'Personal stop']);
      expect(mine[0]!.approve).toBeNull();
      expect(mine[0]!.evidence[0]!.note).toContain('OpenStreetMap');
      write({ closed: [{ rule, key: reviewOf(rule).key }] });
      expect(gasItems().map((i) => i.seq)).toEqual([4]);
    }
  });
  it('CAN-07: an open item only gains the evidence; a stop passed through gets the suggestion (D-84) unless the user already explained it', async () => {
    write({ reviews: [reviewOf('CAN-07')], evidence: [{ rule: 'CAN-07', note: 'n' }] });
    const mine = queue().items.filter((i) => i.seq === 2);
    expect(mine.map((i) => i.rule)).toEqual(['CAN-07']);
    expect(mine[0]!.evidence[0]!.note).toContain('OpenStreetMap');
    write({ evidence: [{ rule: 'CAN-07', note: 'n' }] });
    expect(gasItems().map((i) => i.seq)).toEqual([2, 4]);
    putAnswer(vault, 'kept', { rule: 'CAN-07', start: at(9), end: at(9, 6), position: A });
    expect(gasItems().map((i) => i.seq)).toEqual([4]);
  });
  it('REV-06: never approved in bulk where the answer could add deductible miles; it can still be tapped', () => {
    write({}, 'commute_to_dash');
    expect(gasItems().map((i) => [i.seq, i.approve !== null, i.offers.length])).toEqual([[2, false, 2], [4, true, 2]]);
  });
  it('a saved answer keeps its item when its source is gone', async () => {
    write({ asks: 'CAN-01', evidence: CAN, reviews: [reviewOf('CAN-01')] });
    await save([queue().items.find((i) => i.seq === 2)!.offers[1]!]);
    vault.exec('DELETE FROM service_cache');
    expect(queue().items.find((i) => i.seq === 2)).toMatchObject({ rule: 'CAN-01', approve: null, answered: { kind: 'gas' } });
  });
  it('"Waiting" and "Cancelled order" silence the suggestion too', () => {
    putAnswer(vault, 'kept', { rule: 'CAN-07', start: at(9), end: at(9, 6), position: A, waiting: true });
    putAnswer(vault, 'categories', { start: at(9, 6), end: at(10), category: 'cancelled_order' });
    expect(gasItems()).toEqual([]);
  });
  it('issue #458: so does a waiting "Cancelled order" about a whole drive that is in parts now', () => {
    write({ cancels: { start: at(8) - 600_000, end: at(9) } });
    putAnswer(vault, 'categories', { start: at(8) - 600_000, end: at(9), category: 'cancelled_order' });
    expect(gasItems().map((i) => i.seq)).toEqual([4]);
  });
  it('STO-13: a stop before the history cutoff asks nothing and suggests nothing', () => {
    vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('historyCutoff', ?)", bind: [JSON.stringify({ date: '2027-01-01', removedAt: 1 })] });
    vault.exec('DELETE FROM service_cache');
    expect(queue()).toMatchObject({ gasTiles: [], items: [] });
  });
  it('the Google visit\'s place id reaches the stored answer', async () => {
    write({ visit: 0 }, 'between_orders', [{ placeId: 'g1' }]);
    await save([gasItems()[0]!.approve!]);
    expect(readAnswers(vault, ['gas'])[0]!.value).toMatchObject({ placeId: 'g1' });
  });
  it('failure path: a "Not a gas station" answer without a position is refused and nothing is stored', async () => {
    await expect(save([{ kind: 'kept', value: { rule: 'LOC-04', start: at(9), end: at(9, 6) } }])).rejects.toThrow('wrong shape');
    expect(readAnswers(vault, ['kept'])).toEqual([]);
  });
});

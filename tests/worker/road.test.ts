// DIST-09 (design 0004): the worker reads a trip's plan, accepts the routed distance from the vault cache only, and undoes it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { RoadPlan } from '../../src/core/road';
import type { Trip } from '../../src/core/segment';
import { addRawSource, migrateVault, putServiceCache, readAnswers } from '../../src/storage/vault';
import { roadSeqs } from '../../src/storage/work';
import { readItems, readWorkDay, computedAt } from '../../src/worker/days';
import { applyAnswer as save } from '../../src/worker/queue';
import type { StorageStatus } from '../../src/worker/protocol';
import { recompute } from '../../src/worker/recompute';
import { acceptRoad, clearServiceCache, readRoad, roadCacheKey } from '../../src/worker/road';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';

/** STO-16: a save runs nothing; these tests look at the results it leads to, so the run that applies the answers follows it. */
const applyAnswer = async (...a: Parameters<typeof save>): Promise<StorageStatus> => { await save(...a); return recompute(a[0], a[1], a[2]); };

let vault: Database;
let work: Database;
beforeEach(async () => {
  vault = await memoryDb();
  work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'a'.repeat(64), importedAt: 1, bytes: new TextEncoder().encode(day) });
  await recompute(vault, work, 1000);
});

/** An invented OSRM answer for a plan: every coordinate matched in one matching, each leg `leg` meters. */
const answerFor = (plan: RoadPlan, leg: number): string => JSON.stringify({
  code: 'Ok',
  matchings: [{ confidence: 0.9, distance: 1, geometry: '_c`|@_c`|@_ibE_ibE', legs: Array.from({ length: plan.coordinates - 1 }, () => ({ distance: leg })) }],
  tracepoints: Array.from({ length: plan.coordinates }, (_, k) => ({ matchings_index: 0, waypoint_index: k })),
});
const firstPlan = (): { seq: number; plan: RoadPlan } => {
  const seq = roadSeqs(work, 0, 1e9)[0]!;
  return { seq, plan: readRoad(work, { computedAt: computedAt(work), seq })! };
};

describe('DIST-09 accept and undo', () => {
  it('a drive of the day has a plan; accepting reads the cached answer and sets the distance; Undo restores it', async () => {
    const { seq, plan } = firstPlan();
    expect(plan.path).toMatch(/^\/match\/v1\/driving\//);
    const before = (readItems(work)[seq] as Trip).distance!.value;
    // Not saved yet: refused, nothing written.
    await expect(acceptRoad(vault, work, 2000, { computedAt: computedAt(work), seq })).rejects.toThrow(/not saved/);
    expect(readAnswers(vault, ['roads'])).toEqual([]);
    putServiceCache(vault, { key: roadCacheKey(plan.path!), service: 'osrm', request: plan.path!, fetchedAt: 1500, answer: answerFor(plan, 5000) });
    await acceptRoad(vault, work, 2000, { computedAt: computedAt(work), seq });
    await recompute(vault, work, 2000); // STO-16: the answer is applied by a run, not by the save
    const t = readItems(work)[seq] as Trip;
    expect(t.distance).toMatchObject({ source: 'road', confidence: 1 });
    expect(t.distance!.value).toBeCloseTo(Math.max(plan.kept + 5000 * (plan.coordinates - 1), plan.line) + plan.carry, 6);
    const stored = readAnswers(vault, ['roads']);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.value).toMatchObject({ replaced: { meters: before }, cacheKey: roadCacheKey(plan.path!), fetchedAt: 1500 });
    // The day view shows the answer with Undo on the trip's row, and no button any more.
    const detail = readWorkDay(vault, work, { computedAt: computedAt(work)!, first: 0, last: readItems(work).length - 2 })!;
    expect(detail.roadRows[seq]).toMatchObject({ plan: false, answer: { kind: 'roads', key: stored[0]!.key } });
    // Issue #266: the map draws the matched route of the saved answer; with the saved answers cleared (D-78) it falls back.
    expect(detail.roadRoutes[seq]).toHaveLength(1);
    expect(detail.roadRoutes[seq]![0]).toHaveLength(2);
    clearServiceCache(vault);
    expect(readWorkDay(vault, work, { computedAt: computedAt(work)!, first: 0, last: readItems(work).length - 2 })!.roadRoutes).toEqual({});
    await applyAnswer(vault, work, 3000, () => 'x', { computedAt: computedAt(work), put: [], remove: [{ kind: 'roads', key: stored[0]!.key }] });
    expect((readItems(work)[seq] as Trip).distance!.value).toBe(before);
    expect(readAnswers(vault, ['roads'])).toEqual([]);
  });

  it('a stale computedAt, a cached answer that cannot be read, or a road put through the answer screen is refused (critical failure path)', async () => {
    const { seq, plan } = firstPlan();
    await expect(acceptRoad(vault, work, 2000, { computedAt: 1, seq })).rejects.toThrow(/changed/);
    putServiceCache(vault, { key: roadCacheKey(plan.path!), service: 'osrm', request: plan.path!, fetchedAt: 1500, answer: '{"code":"Ok","matchings":[],"tracepoints":[]}' });
    await expect(acceptRoad(vault, work, 2000, { computedAt: computedAt(work), seq })).rejects.toThrow(/cannot use/);
    await expect(applyAnswer(vault, work, 3000, () => 'x', { computedAt: computedAt(work), put: [{ kind: 'roads', value: { start: 1, end: 2 } }], remove: [] })).rejects.toThrow(/not one this screen can store/);
    expect(readAnswers(vault, ['roads'])).toEqual([]);
  });

  it('Clear saved map answers empties the service cache only (D-78)', () => {
    putServiceCache(vault, { key: 'b'.repeat(64), service: 'osrm', request: '/x', fetchedAt: 1, answer: '{}' });
    expect(clearServiceCache(vault)).toBe(1);
    expect(vault.selectValue('SELECT count(*) FROM service_cache')).toBe(0);
    expect(vault.selectValue('SELECT count(*) FROM raw_source')).toBe(1);
  });
});

describe('NET-04: the road cache key', () => {
  it('is the shared client key of the osrm service, so an accept finds the answer the page fetched', async () => {
    const { cacheKey } = await import('../../src/services/client');
    const { roadCacheKey } = await import('../../src/worker/road');
    const path = '/match/v1/driving/1.00000,2.00000;1.10000,2.10000?timestamps=0;60';
    expect(roadCacheKey(path)).toBe(cacheKey('osrm', path));
  });
});

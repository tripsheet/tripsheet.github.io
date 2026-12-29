// DIST-09 (design 0004): the worker reads a trip's plan, accepts the routed distance from the vault cache only, and undoes it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { RoadPlan } from '../../src/core/road';
import type { Trip } from '../../src/core/segment';
import { addRawSource, migrateVault, putAnswer, putServiceCache, readAnswers } from '../../src/storage/vault';
import { roadSeqs } from '../../src/storage/work';
import { readItems, readWorkDay, computedAt } from '../../src/worker/days';
import { applyAnswer as save, readQueue } from '../../src/worker/queue';
import type { StorageStatus } from '../../src/worker/protocol';
import { recompute } from '../../src/worker/recompute';
import { readLog } from '../../src/worker/report';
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
    await expect(acceptRoad(vault, work, 2000, { computedAt: computedAt(work), seq, keep: false })).rejects.toThrow(/not saved/);
    expect(readAnswers(vault, ['roads'])).toEqual([]);
    putServiceCache(vault, { key: roadCacheKey(plan.path!), service: 'osrm', request: plan.path!, fetchedAt: 1500, answer: answerFor(plan, 5000) });
    await acceptRoad(vault, work, 2000, { computedAt: computedAt(work), seq, keep: false });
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
    await expect(acceptRoad(vault, work, 2000, { computedAt: 1, seq, keep: false })).rejects.toThrow(/changed/);
    putServiceCache(vault, { key: roadCacheKey(plan.path!), service: 'osrm', request: plan.path!, fetchedAt: 1500, answer: '{"code":"Ok","matchings":[],"tracepoints":[]}' });
    await expect(acceptRoad(vault, work, 2000, { computedAt: computedAt(work), seq, keep: false })).rejects.toThrow(/cannot use/);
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

describe('DIST-09 "Keep D" (design 0072)', () => {
  /** Google gave the first drive no distance and few points: DIST-04 asks. */
  const doubtful = (): string => {
    const f = JSON.parse(day) as { semanticSegments: { activity?: { distanceMeters?: number }; timelinePath?: unknown }[] };
    f.semanticSegments = f.semanticSegments.filter((s) => s.timelinePath === undefined);
    delete f.semanticSegments.find((s) => s.activity)!.activity!.distanceMeters;
    return JSON.stringify(f);
  };
  const setUp = async (): Promise<{ seq: number; plan: RoadPlan; req: (keep: boolean) => { computedAt: number | null; seq: number; keep: boolean } }> => {
    vault.exec('DELETE FROM raw_source');
    addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'b'.repeat(64), importedAt: 1, bytes: new TextEncoder().encode(doubtful()) });
    await recompute(vault, work, 1500);
    const { seq, plan } = firstPlan();
    await applyAnswer(vault, work, 1600, () => 'x', { computedAt: computedAt(work), put: [{ kind: 'categories', value: { start: plan.start, end: plan.end, category: 'delivery' } }], remove: [] });
    return { seq, plan, req: (keep) => ({ computedAt: computedAt(work), seq, keep }) };
  };
  const cache = (plan: RoadPlan): void => putServiceCache(vault, { key: roadCacheKey(plan.path!), service: 'osrm', request: plan.path!, fetchedAt: 1500, answer: answerFor(plan, 9000) });
  const logged = (): number[] => readLog(vault, work, 2026).log?.rows.map((r) => r.miles) ?? [];
  const detail = () => readWorkDay(vault, work, { computedAt: computedAt(work)!, first: 0, last: readItems(work).length - 1 })!;
  const items = () => readQueue(vault, work).items.filter((i) => i.rule === 'DIST-04');

  it('puts the drive in the IRS log with the miles it had; Undo takes it out again', async () => {
    const { seq, plan, req } = await setUp();
    expect((readItems(work)[seq] as Trip).reviews.map((r) => r.rule)).toEqual(['DIST-04']);
    expect(logged()).toEqual([]);
    cache(plan);
    await acceptRoad(vault, work, 2000, req(true));
    // STO-16 (e): it waits on the item and on the row, and the button stays, so the user can switch.
    expect(items()[0]).toMatchObject({ road: seq, answered: { kind: 'roads', pending: true, value: { keep: true } } });
    expect(detail().roadRows[seq]).toMatchObject({ plan: true, answer: { pending: true } });
    expect(detail().roadRoutes).toEqual({});
    await acceptRoad(vault, work, 2100, req(false));
    expect(items()[0]!.answered!.value).not.toHaveProperty('keep');
    await acceptRoad(vault, work, 2200, req(true));
    expect(readAnswers(vault, ['roads'])).toHaveLength(1);

    await recompute(vault, work, 3000);
    const t = readItems(work)[seq] as Trip;
    expect(t.distance).toMatchObject({ value: plan.current.meters, confidence: 1, kept: true });
    expect(items()).toEqual([]);
    expect(logged()).toEqual([plan.current.meters / 1609.344]);
    const key = readAnswers(vault, ['roads'])[0]!.key;
    expect(detail().roadRows[seq]).toEqual({ plan: false, answer: expect.objectContaining({ kind: 'roads', key }) });
    expect(detail().roadRows[seq]!.answer).not.toHaveProperty('pending');
    expect(detail().roadRoutes).toEqual({}); // the drive is measured as before, so the map draws it as before

    await applyAnswer(vault, work, 4000, () => 'x', { computedAt: computedAt(work), put: [], remove: [{ kind: 'roads', key }] });
    expect(items()).toHaveLength(1);
    expect(items()[0]!.answered).toBeNull();
    expect(logged()).toEqual([]);
  });

  it('is refused without a saved road result, or when nothing asks about the distance (critical failure path)', async () => {
    const seq0 = firstPlan();
    cache(seq0.plan);
    expect((readItems(work)[seq0.seq] as Trip).reviews.some((r) => r.rule.startsWith('DIST-'))).toBe(false);
    await expect(acceptRoad(vault, work, 2000, { computedAt: computedAt(work), seq: seq0.seq, keep: true })).rejects.toThrow(/no open question/);
    clearServiceCache(vault);
    const { plan, req } = await setUp();
    await expect(acceptRoad(vault, work, 2000, req(true))).rejects.toThrow(/not saved/);
    putServiceCache(vault, { key: roadCacheKey(plan.path!), service: 'osrm', request: plan.path!, fetchedAt: 1500, answer: '{"code":"NoMatch"}' });
    await expect(acceptRoad(vault, work, 2000, req(true))).rejects.toThrow(/cannot use/);
    await expect(acceptRoad(vault, work, 2000, { ...req(true), keep: 'yes' })).rejects.toThrow(/Not an answer/);
    expect(readAnswers(vault, ['roads'])).toEqual([]);
    expect(items()).toHaveLength(1);
  });

  it('a kept distance that changed is stale: its item has the Undo, and it does not look like a waiting answer', async () => {
    const { seq, plan, req } = await setUp();
    cache(plan);
    await acceptRoad(vault, work, 2000, req(true));
    const v = readAnswers(vault, ['roads'])[0]!.value as { replaced: { meters: number } };
    vault.exec({ sql: "UPDATE answer SET json = ? WHERE kind = 'roads'", bind: [JSON.stringify({ ...v, replaced: { ...v.replaced, meters: v.replaced.meters + 500 } })] });
    await recompute(vault, work, 3000);
    expect(logged()).toEqual([]);
    const stale = readQueue(vault, work).items.find((i) => i.rule === 'DIST-09')!;
    expect(stale).toMatchObject({ road: seq, answered: null, undo: [{ kind: 'roads' }] });
    expect(items()[0]!.answered).toBeNull();
    expect(detail().roadRows[seq]).toEqual({ plan: true, answer: null });
  });
});

describe('DIST-04 "Keep the app\'s distance" for many drives (design 0073)', () => {
  const doubtful = (): string => {
    const f = JSON.parse(day) as { semanticSegments: { activity?: { distanceMeters?: number }; timelinePath?: unknown }[] };
    f.semanticSegments = f.semanticSegments.filter((s) => s.timelinePath === undefined);
    delete f.semanticSegments.find((s) => s.activity)!.activity!.distanceMeters;
    return JSON.stringify(f);
  };
  const logged = (): number[] => readLog(vault, work, 2026).log?.rows.map((r) => r.miles) ?? [];
  const item = () => readQueue(vault, work).items.find((i) => i.rule === 'DIST-04');
  const meters = (): number[] => readItems(work).flatMap((it) => (it.kind === 'trip' ? [it.distance?.value ?? 0] : []));
  const send = (put: { kind: 'kept'; value: unknown }[], remove: { kind: 'kept'; key: string }[] = []) => save(vault, work, 2000, () => 'x', { computedAt: computedAt(work), put, remove });
  let seq = 0;
  const before = (): number => (readItems(work)[seq] as Trip).distance!.value;
  beforeEach(async () => {
    vault.exec('DELETE FROM raw_source');
    addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'b'.repeat(64), importedAt: 1, bytes: new TextEncoder().encode(doubtful()) });
    await recompute(vault, work, 1500);
    seq = item()!.seq!;
    const t = readItems(work)[seq]!;
    await applyAnswer(vault, work, 1600, () => 'x', { computedAt: computedAt(work), put: [{ kind: 'categories', value: { start: t.start, end: t.end, category: 'delivery' } }], remove: [] });
  });

  it('puts the drive in the IRS log with the miles it had, low confidence and the reason; Undo takes it out again', async () => {
    const before = meters(), q = item()!;
    expect(logged()).toEqual([]);
    expect(q).toMatchObject({ offers: [], approve: null, answered: null, low: [{ kind: 'kept', value: { rule: 'DIST-04', meters: before[(seq - 1) / 2] } }] });
    await send([{ kind: 'kept', value: q.low[0]!.value }]);
    expect(item()).toMatchObject({ answered: { kind: 'kept', pending: true } }); // STO-16 (e)
    await recompute(vault, work, 3000);
    expect(item()).toBeUndefined();
    expect(meters()).toEqual(before);
    expect(logged()).toEqual([before[(seq - 1) / 2]! / 1609.344]);
    const t = readItems(work)[seq] as Trip;
    expect(t.distance!.confidence).toBe(0.5);
    expect(t.distance!.evidence.at(-1)).toMatchObject({ rule: 'DIST-04', note: expect.stringContaining('kept by you without a road check') });
    // The drive can still be checked by road, and its row has the Undo.
    const detail = readWorkDay(vault, work, { computedAt: computedAt(work)!, first: 0, last: readItems(work).length - 1 })!;
    expect(detail.roadRows[seq]).toEqual({ plan: true, answer: null });
    const key = readAnswers(vault, ['kept'])[0]!.key;
    expect(detail.undoRows[seq]).toMatchObject([{ kind: 'kept', key }]);
    await send([], [{ kind: 'kept', key }]);
    await recompute(vault, work, 4000);
    expect(item()).toMatchObject({ answered: null });
    expect(logged()).toEqual([]);
  });

  it('a road distance accepted later wins, and its Undo brings the kept distance back; meanwhile the kept answer is listed as not used', async () => {
    const low = item()!.low[0]!, kept = before();
    await send([{ kind: 'kept', value: low.value }]);
    await recompute(vault, work, 3000);
    const answer = () => readQueue(vault, work).answers.find((a) => a.kind === 'kept');
    expect(answer()).not.toHaveProperty('unused');
    const plan = readRoad(work, { computedAt: computedAt(work), seq })!;
    putServiceCache(vault, { key: roadCacheKey(plan.path!), service: 'osrm', request: plan.path!, fetchedAt: 1500, answer: answerFor(plan, 9000) });
    await acceptRoad(vault, work, 3100, { computedAt: computedAt(work), seq, keep: false });
    await recompute(vault, work, 3200);
    const road = readAnswers(vault, ['roads'])[0]!;
    expect(logged()).toEqual([(road.value as { meters: number }).meters / 1609.344]);
    expect(answer()).toMatchObject({ unused: true });
    await applyAnswer(vault, work, 3300, () => 'x', { computedAt: computedAt(work), put: [], remove: [{ kind: 'roads', key: road.key }] });
    expect(logged()).toEqual([kept / 1609.344]);
    expect(item()).toBeUndefined();
  });

  it('a kept distance that changed reopens the question, and its answer is listed as not used, with an Undo of its own', async () => {
    const value = item()!.low[0]!.value as { rule: 'DIST-04'; start: number; end: number; meters: number };
    putAnswer(vault, 'kept', { ...value, meters: value.meters + 500 });
    await recompute(vault, work, 3000);
    expect(item()!.question).toContain('but this drive changed since');
    expect(logged()).toEqual([]);
    expect(readQueue(vault, work).answers.filter((a) => a.kind === 'kept')).toMatchObject([{ unused: true }]);
  });

  it('a distance that is not the one of now, or not asked about, is refused; a new answer replaces the old one over the drive (critical failure path)', async () => {
    const value = item()!.low[0]!.value as { start: number; end: number; meters: number };
    await expect(send([{ kind: 'kept', value: { ...value, meters: value.meters + 500 } }])).rejects.toThrow(/changed/);
    await expect(send([{ kind: 'kept', value: { ...value, end: value.end + 1 } }])).rejects.toThrow(/changed/);
    expect(readAnswers(vault, ['kept'])).toEqual([]);
    putAnswer(vault, 'kept', { ...value, rule: 'DIST-04', start: value.start + 1000 });
    await send([{ kind: 'kept', value }]);
    expect(readAnswers(vault, ['kept']).map((s) => s.value)).toEqual([value]);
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

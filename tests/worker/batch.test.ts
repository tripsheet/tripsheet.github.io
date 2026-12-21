// STO-16 (design 0060, issue #285): answers are saved at once and applied by one whole run per batch.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPipeline, PIPELINE_VERSION } from '../../src/core/pipeline';
import type { Item } from '../../src/core/segment';
import { addRawSource, migrateVault, putAnswer, readAnswers, readRawSourceById } from '../../src/storage/vault';
import { batchMark, startRun, writeWork } from '../../src/storage/work';
import { Batcher } from '../../src/worker/batch';
import { createComputer, type Computed, type Computer, type RunJob } from '../../src/worker/compute';
import { buildRoadPlans, buildTracks, computedAt, readItems, readWorkDay } from '../../src/worker/days';
import type { StorageStatus } from '../../src/worker/protocol';
import { applyAnswer, buildQueue, readQueue } from '../../src/worker/queue';
import { MSG_BATCH_CUT, load, readStatus, recomputeAfterImport, setComputer, snapshot, startStorage, waitForBatch } from '../../src/worker/recompute';
import { memoryDb } from '../helpers/memoryDb';
import orders from '../fixtures/synthetic/SRC-03-normal.csv?raw';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const TL = 'a'.repeat(64), DD = 'b'.repeat(64);
/** The fixture's one drive trip. */
const TRIP = { start: 1772440200000, end: 1772441100000 };

let vault: Database;
let work: Database;
let inner: Computer;
const newId = (): string => 'id-1';
beforeEach(async () => {
  vault = await memoryDb();
  work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: TL, importedAt: 1, bytes: enc(day) });
  addRawSource(vault, { kind: 'doordash', fileName: 'orders.csv', sha256: DD, importedAt: 2, bytes: enc(orders) });
  inner = createComputer(async (id) => readRawSourceById(vault, id));
});
afterEach(() => { vi.useRealTimers(); });

/** A batcher that starts at once (the queue is a plain call) and records the statuses it posts. */
function batcher(delayMs?: number): { b: Batcher; seen: StorageStatus[] } {
  const seen: StorageStatus[] = [];
  const b = new Batcher(vault, work, { now: () => 5000, enqueue: (f) => f(), onStatus: (s) => seen.push(s), ...(delayMs === undefined ? {} : { delayMs }) });
  return { b, seen };
}
/** The computer under test: the real one behind a gate and a call counter. */
function gated(): { release: () => void; calls: RunJob[] } {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const calls: RunJob[] = [];
  setComputer(vault, { run: async (job): Promise<Computed> => { calls.push(job); await gate; return inner.run(job); }, drop: () => inner.drop(), kept: () => inner.kept() });
  return { release, calls };
}
const cat = (category: string) => ({ kind: 'categories' as const, value: { ...TRIP, category } });
const save = (put: { kind: 'categories' | 'flexMarks' | 'notHome'; value: unknown }[], remove: { kind: 'categories'; key: string }[] = []): Promise<StorageStatus> =>
  applyAnswer(vault, work, 9000, newId, { computedAt: computedAt(work), put, remove });
const tables = (w: Database, skip = "key <> 'computed_at'"): Record<string, unknown[]> => {
  const out: Record<string, unknown[]> = {};
  for (const name of w.selectValues("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name") as string[]) {
    out[name] = w.selectObjects(`SELECT * FROM "${name}"${name === 'meta' ? ` WHERE ${skip}` : ''}`);
  }
  return out;
};

describe('STO-16 batched answers', () => {
  it('1 batch equals full run: a save runs nothing and marks the answers; one run applies all of them like a direct full run', async () => {
    await startStorage(vault, work, 1000);
    expect(readStatus(vault, work)).toMatchObject({ pending: false, applying: false, applyError: null });
    await save([cat('personal')]);
    await save([{ kind: 'flexMarks', value: { start: TRIP.start, end: TRIP.end } }]);
    const status = await save([{ kind: 'notHome', value: { lat: 1, lng: 2 } }]);
    // Nothing ran: the results are the old ones, the answers are pending and each is marked.
    expect(computedAt(work)).toBe(1000);
    expect(status.pending).toBe(true);
    const q = readQueue(vault, work);
    expect(q.answers).toHaveLength(3);
    expect(q.answers.every((a) => a.pending === true)).toBe(true);
    const detail = readWorkDay(vault, work, { computedAt: 1000, first: 0, last: readItems(work).length - 1 })!;
    expect(detail.categoryRows[1]!.answer!.stored.pending).toBe(true);
    expect(detail.marks[0]!.pending).toBe(true);
    // One run applies all three.
    const { b, seen } = batcher();
    await b.request();
    expect(readStatus(vault, work)).toMatchObject({ pending: false, applying: false, applyError: null });
    expect(computedAt(work)).toBe(5000);
    expect(batchMark(work)).toBe(false);
    expect(work.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'run_started'")).toBe(0);
    expect(seen.map((s) => s.applying)).toEqual([true, false]);
    expect(readQueue(vault, work).answers.some((a) => a.pending === true)).toBe(false);
    // The same rows as a direct run on the same vault (design 0060: the same bytes).
    const direct = await memoryDb();
    const l = await load(vault);
    writeWork(direct, runPipeline({ ...l.files, given: l.given, answers: l.answers }), l.rejected, PIPELINE_VERSION, 5000, l.sources, buildTracks(runPipeline({ ...l.files, given: l.given, answers: l.answers })), buildRoadPlans(runPipeline({ ...l.files, given: l.given, answers: l.answers })), l.record);
    expect(tables(work)).toEqual(tables(direct));
    // Not vacuous: the answer reached the trip.
    expect((readItems(work).find((i) => i.kind === 'trip' && i.mode === 'drive') as Extract<Item, { kind: 'trip' }>).category).toMatchObject({ value: 'personal' });
  });

  it('2 an answer saved during a run is not in it: A applied, B still pending and marked; a second run clears it', async () => {
    await startStorage(vault, work, 1000);
    const g = gated();
    await save([cat('personal')]);
    const { b } = batcher();
    const done = b.request();
    expect(readStatus(vault, work).applying).toBe(true);
    await save([{ kind: 'notHome', value: { lat: 1, lng: 2 } }]); // B, while the run is computing
    g.release();
    await done;
    expect(g.calls).toHaveLength(1);
    const q = readQueue(vault, work);
    expect(q.answers.find((a) => a.kind === 'categories')!.pending).toBeUndefined();
    expect(q.answers.find((a) => a.kind === 'notHome')!.pending).toBe(true);
    expect(readStatus(vault, work).pending).toBe(true);
    await b.request();
    expect(readStatus(vault, work).pending).toBe(false);
    expect(readQueue(vault, work).answers.some((a) => a.pending === true)).toBe(false);
  });

  it('3 reload: the pending answer survives, storage opens with pending set, then a run clears it', async () => {
    await startStorage(vault, work, 1000);
    await save([cat('personal')]);
    const opened = await startStorage(vault, work, 2000); // the next page load: nothing is stale, nothing runs
    expect(opened).toMatchObject({ pending: true, runCutOff: false, computedAt: 1000 });
    const { b } = batcher();
    await b.request();
    expect(readStatus(vault, work)).toMatchObject({ pending: false, computedAt: 5000 });
  });

  it('4 a run that fails keeps the working DB whole: no mark, still pending, the error is set; the next run succeeds and clears it', async () => {
    await startStorage(vault, work, 1000);
    await save([cat('personal')]);
    const before = tables(work, '1 = 1');
    setComputer(vault, { run: () => Promise.reject(new Error('out of memory')), drop: () => {}, kept: () => 0 });
    const { b, seen } = batcher();
    await b.request();
    expect(tables(work, '1 = 1')).toEqual(before);
    expect(work.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'run_started'")).toBe(0);
    expect(readStatus(vault, work)).toMatchObject({ pending: true, applying: false, runCutOff: false });
    expect(readStatus(vault, work).applyError).toContain('out of memory');
    expect(seen.at(-1)!.applyError).toContain('out of memory');
    setComputer(vault, inner);
    await b.request();
    expect(readStatus(vault, work)).toMatchObject({ pending: false, applyError: null });
  });

  it('5 a raw source row written during the run drops its result: still pending, one more run that reads the new file', async () => {
    await startStorage(vault, work, 1000);
    await save([cat('personal')]);
    const g = gated();
    const { b, seen } = batcher();
    const done = b.request();
    addRawSource(vault, { kind: 'doordash', fileName: 'more.csv', sha256: 'c'.repeat(64), importedAt: 3, bytes: enc(orders) });
    g.release();
    await done;
    expect(g.calls).toHaveLength(2);
    expect(seen.map((s) => [s.applying, s.pending])).toEqual([[true, true], [false, true], [true, true], [false, false]]);
    expect((work.selectValue("SELECT value FROM meta WHERE key = 'sources'") as string).split(',')).toHaveLength(3);
  });

  it('6 a batched run found cut off at startup runs nothing, shows no memory notice and offers Apply now', async () => {
    await startStorage(vault, work, 1000);
    await save([cat('personal')]);
    startRun(work, 4000, true);
    const opened = await startStorage(vault, work, 5000);
    expect(opened).toMatchObject({ runCutOff: false, pending: true, applyError: MSG_BATCH_CUT, computedAt: 1000 });
    const { b } = batcher();
    await b.request(true); // Apply now replaces the mark
    expect(readStatus(vault, work)).toMatchObject({ pending: false, applyError: null, runCutOff: false, computedAt: 5000 });
    // A mark of any other run still says so.
    startRun(work, 6000);
    expect((await startStorage(vault, work, 7000)).runCutOff).toBe(true);
  });

  it('7 a storage-side run asked during a batched run waits for it, then records its own inputs', async () => {
    await startStorage(vault, work, 1000);
    await save([cat('personal')]);
    const g = gated();
    const { b } = batcher();
    const batch = b.request();
    const after = recomputeAfterImport(vault, work, 6000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(computedAt(work)).toBe(1000); // not started: still the first run
    expect(batchMark(work)).toBe(true);  // the batched run's mark, not replaced
    g.release();
    await Promise.all([batch, after]);
    expect(readStatus(vault, work)).toMatchObject({ pending: false, computedAt: 6000 });
  });

  it('8 obsolete road answers the run deletes leave nothing pending', async () => {
    await startStorage(vault, work, 1000);
    const road = { start: 1000, end: 2000 };
    putAnswer(vault, 'roads', road as never);
    expect(readStatus(vault, work).pending).toBe(true);
    setComputer(vault, { run: async (job) => ({ ...(await inner.run(job)), obsoleteRoads: ['roads'].map(() => readAnswers(vault, ['roads'])[0]!.key) }), drop: () => {}, kept: () => 0 });
    const { b } = batcher();
    await b.request();
    expect(readAnswers(vault, ['roads'])).toEqual([]);
    expect(readStatus(vault, work).pending).toBe(false);
  });

  it('9 Undo of a pending answer leaves nothing pending; an answer the pipeline never reads is never pending', async () => {
    await startStorage(vault, work, 1000);
    await save([cat('personal')]);
    expect(readStatus(vault, work).pending).toBe(true);
    await save([], [{ kind: 'categories', key: readAnswers(vault, ['categories'])[0]!.key }]);
    expect(readStatus(vault, work).pending).toBe(false);
    putAnswer(vault, 'odometerIntervals', { vehicle: 'v', from: 1, to: 2, answer: 'explained' } as never);
    expect(readStatus(vault, work).pending).toBe(false);
    const { b } = batcher();
    await b.request(); // nothing pending: no run
    expect(computedAt(work)).toBe(1000);
  });

  it('10 the timer: two saves 2 min apart start one run 3 min after the second', async () => {
    await startStorage(vault, work, 1000);
    vi.useFakeTimers();
    const calls: RunJob[] = [];
    setComputer(vault, { run: (job) => { calls.push(job); return inner.run(job); }, drop: () => {}, kept: () => 0 });
    const { b } = batcher();
    await save([cat('personal')]);
    b.saved();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await save([{ kind: 'notHome', value: { lat: 1, lng: 2 } }]);
    b.saved();
    await vi.advanceTimersByTimeAsync(3 * 60_000 - 1);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await waitForBatch(work);
    expect(calls).toHaveLength(1);
    expect(readStatus(vault, work).pending).toBe(false);
  });

  it('D-56: a cut-off run\'s mark stops the timer and every automatic request; only an explicit press runs', async () => {
    await startStorage(vault, work, 1000);
    await save([cat('personal')]);
    for (const batch of [false, true]) {
      startRun(work, 4000, batch);
      const { b } = batcher();
      await b.request();
      expect(computedAt(work)).toBe(1000);
      expect(readStatus(vault, work).pending).toBe(true);
    }
    const { b } = batcher();
    await b.request(true);
    expect(readStatus(vault, work)).toMatchObject({ pending: false, computedAt: 5000, applyError: null });
  });

  it('an old apply error is not reported when nothing is pending', async () => {
    await startStorage(vault, work, 1000);
    await save([cat('personal')]);
    setComputer(vault, { run: () => Promise.reject(new Error('boom')), drop: () => {}, kept: () => 0 });
    const { b } = batcher();
    await b.request();
    expect(readStatus(vault, work).applyError).toContain('boom');
    await save([], [{ kind: 'categories', key: readAnswers(vault, ['categories'])[0]!.key }]);
    expect(readStatus(vault, work)).toMatchObject({ pending: false, applyError: null });
  });

  it('STO-11 the pipeline worker keeps its parse results: a run with no raw write pulls no row, a raw write pulls them all again', async () => {
    let pulls = 0;
    const c = createComputer(async (id) => { pulls++; return readRawSourceById(vault, id); });
    const job = (): Promise<Computed> => c.run(snapshot(vault, 1));
    await job();
    expect(pulls).toBe(2);
    await job();
    expect(pulls).toBe(2);
    addRawSource(vault, { kind: 'doordash', fileName: 'more.csv', sha256: 'c'.repeat(64), importedAt: 3, bytes: enc(orders) });
    await job();
    expect(pulls).toBe(5);
    c.drop();
    await job();
    expect(pulls).toBe(8);
  });
});

describe('STO-16 (e) the review item shows the answer not applied yet', () => {
  it('an item whose offer has the kind and key of a pending answer carries it as `answered`; an applied one does not', () => {
    const stop = (s: number, e: number): Item => ({ kind: 'stop', start: s, end: e, type: { value: 'venue', confidence: 1, evidence: [], place: null }, position: { value: { lat: 40, lng: -90 }, confidence: 1, evidence: [], source: 'dashcam_fix' }, events: [], reviews: [], confidence: 1, evidence: [] }) as unknown as Item;
    const trip: Item = { kind: 'trip', start: 100, end: 200, mode: 'drive', parts: [], awaiting: null, vehicle: null, chain: null, category: { value: 'personal', confidence: 1, evidence: [] }, distance: { value: 1000, confidence: 1, evidence: [], source: 'line' }, reviews: [{ rule: 'CLS-06', question: 'q', key: { start: 100, end: 200 } }], confidence: 1, evidence: [] } as unknown as Item;
    const items = [stop(0, 100), trip, stop(200, 300)];
    const days = [{ key: 'd', date: 'd', opened: 'start' as const, first: 0, last: 2, start: 0, end: 300, stops: 2, trips: 1, reviews: 1, totals: { byCategory: {}, inReview: { trips: 0, meters: 0 }, notCounted: 0 } }];
    const row = { kind: 'categories' as const, key: '100/200', value: { start: 100, end: 200, category: 'personal' } };
    const base = { computedAt: 1, timeZone: 'UTC', items, others: [], homeEvidence: [], days, weeks: [], sources: new Map(), vehicles: [], periods: [], stored: [row] };
    const pending = buildQueue({ ...base, applied: new Set() });
    expect(pending.items[0]!.answered).toMatchObject({ kind: 'categories', key: '100/200', pending: true });
    expect(pending.answers[0]!.pending).toBe(true);
    expect(pending.weeks).toEqual([]); // an item with an answer waiting is not counted as open
    expect(buildQueue({ ...base, weeks: [{ week: 'w', monday: 'm', keys: ['d'] }], applied: new Set() }).weeks[0]!.open).toBe(0);
    expect(buildQueue({ ...base, weeks: [{ week: 'w', monday: 'm', keys: ['d'] }] }).weeks[0]!.open).toBe(1);
    const applied = buildQueue({ ...base, applied: new Set(['categories\u0000100/200\u0000' + JSON.stringify(row.value)]) });
    expect(applied.items[0]!.answered).toBeNull();
    expect(applied.answers[0]!.pending).toBeUndefined();
  });
});

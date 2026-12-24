// VEN-07, STO-02, REV-05 (design 0055): placing a store by hand through the worker path.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { PIPELINE_VERSION, type PipelineResult } from '../../src/core/pipeline';
import type { Item } from '../../src/core/segment';
import { migrateVault, readAnswers } from '../../src/storage/vault';
import { writeWork } from '../../src/storage/work';
import { MAX_NAME_CHARS, placeRows, placeStore, readWorkDay } from '../../src/worker/days';
import { MSG_CHANGED } from '../../src/worker/protocol';
import { applyAnswer, readQueue } from '../../src/worker/queue';
import { memoryDb } from '../helpers/memoryDb';

const H = 3_600_000, T0 = Date.UTC(2026, 0, 5);
const split = (seq: number, source: string, orders: { order: string; kind: 'pickup' | 'delivery' }[], withReview = true): Item => ({
  kind: 'stop', start: T0 + seq * H, end: T0 + seq * H, type: { value: 'venue', confidence: 1, evidence: [], place: null },
  position: { value: { lat: 40, lng: -90 }, confidence: 0.5, evidence: [], source },
  events: orders.map((o) => ({ time: T0 + seq * H, kind: o.kind, order: o.order, rule: 'EVT-02', confidence: 0.5, evidence: [] })), offer: null, offerPoint: false,
  reviews: withReview ? [{ rule: 'EVT-02', question: 'Where did it happen?', key: { start: T0 + seq * H, end: T0 + seq * H, position: { lat: 40, lng: -90 } } }] : [],
  confidence: 1, evidence: [],
}) as unknown as Item;
const plain = (start: number, end: number): Item => ({
  kind: 'stop', start, end, type: { value: 'venue', confidence: 1, evidence: [], place: null },
  position: { value: { lat: 40, lng: -90 }, confidence: 1, evidence: [], source: 'dashcam_fix' }, events: [], offer: null, offerPoint: false, reviews: [], confidence: 1, evidence: [],
}) as unknown as Item;
const trip = (start: number, end: number): Item => ({
  kind: 'trip', start, end, mode: 'drive', parts: [], awaiting: null, vehicle: null, chain: null, category: { value: 'delivery', confidence: 1, evidence: [] },
  distance: { value: 1000, confidence: 1, evidence: [], source: 'line' }, reviews: [], confidence: 1, evidence: [],
}) as unknown as Item;
const pickup = (store: string, n = 1) => ({ order: `p${n}|d${n}|${store}`, kind: 'pickup' as const });
const delivery = { order: 'p1|d1|Taco', kind: 'delivery' as const };

// seq 0 home-like stop, 1 trip, 2 Taco split, 3 trip, 4 two-store split, 5 trip, 6 EVT-07 split, 7 trip, 8 delivery-only split, 9 trip, 10 end
const items = (): Item[] => [plain(T0, T0 + H), trip(T0 + H, T0 + 2 * H), split(2, 'interpolated', [pickup('Taco')]), trip(T0 + 2 * H, T0 + 4 * H),
  split(4, 'interpolated', [pickup('Taco', 2), pickup('Pizza', 3)]), trip(T0 + 4 * H, T0 + 6 * H), split(6, 'event_fix', [pickup('Taco', 4)]),
  trip(T0 + 6 * H, T0 + 8 * H), split(8, 'interpolated', [delivery]), trip(T0 + 8 * H, T0 + 10 * H), plain(T0 + 10 * H, T0 + 11 * H)];

let vault: Database, work: Database;
const writeSteps = (): void => writeWork(work, { items: items(), home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
beforeEach(async () => {
  vault = await memoryDb(); work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  writeSteps();
});
const pin = { lat: 40.01, lng: -90.01 };
const save = (value: unknown, computedAt = 5000) => applyAnswer(vault, work, 6000, () => 'id', { computedAt, put: [{ kind: 'venues', value }], remove: [] });

describe('VEN-07 which stops offer placing (design 0055, 5.3 and 5.4)', () => {
  it('only an interpolated stop whose pickups name exactly one store qualifies', () => {
    expect(items().map(placeStore)).toEqual([null, null, 'Taco', null, null, null, null, null, null, null, null]);
    expect(placeStore(split(2, 'interpolated', [pickup('')], false))).toBeNull(); // an empty name
    expect(placeStore(split(2, 'interpolated', [pickup('Taco', 1), pickup('Taco', 2)], false))).toBe('Taco'); // two orders, one store
    expect(placeStore(split(2, 'interpolated', [pickup('Taco', 1), pickup('', 2)], false))).toBe('Taco'); // VEN-03: one named and one unnamed pickup name one store
    expect(placeStore(split(2, 'interpolated', [pickup('Pizza'.padEnd(MAX_NAME_CHARS, 'x'))], false))).not.toBeNull(); // at the limit
    expect(placeStore(split(2, 'interpolated', [pickup('Pizza'.padEnd(MAX_NAME_CHARS + 1, 'x'))], false))).toBeNull(); // over the limit: save would refuse it, so no button
  });

  it('placeRows carries the store and the stored row; QueueItem.place is set only on the qualifying EVT-02 item', () => {
    const stored = [{ kind: 'venues' as const, key: 'Taco', value: { store: 'Taco', position: pin } }];
    expect(placeRows([], items(), 0)).toEqual({ 2: { store: 'Taco', placed: null } });
    expect(placeRows(stored, items(), 10)[12]).toEqual({ store: 'Taco', placed: { kind: 'venues', key: 'Taco', value: stored[0]!.value, day: null } });
    const q = readQueue(vault, work).items.filter((i) => i.rule === 'EVT-02');
    expect(q.map((i) => [i.seq, i.place])).toEqual([[2, 'Taco'], [4, null], [6, null], [8, null]]);
    expect(q.map((i) => i.offers.map((o) => o.label))).toEqual([['OK, keep the guess'], ['OK'], ['OK'], ['OK']]); // D-107 (4): next to the map link it says what "OK" does
    expect(readWorkDay(vault, work, { computedAt: 5000, first: 0, last: 10 })!.placeRows).toEqual({ 2: { store: 'Taco', placed: null } });
  });
});

describe('VEN-07, STO-02 saving a placed store (design 0055, 5.1 and 5.2)', () => {
  it('main path: the row is stored and listed under Your answers; a second save of the store replaces it', async () => {
    await save({ store: 'Taco', position: pin }).catch(() => undefined); // no sources here: the recompute after the write may fail; the write is what is tested
    expect(readAnswers(vault, ['venues']).map((r) => r.value)).toEqual([{ store: 'Taco', position: pin }]);
    const moved = { lat: 40.02, lng: -90.02 };
    writeSteps(); // the recompute here has no sources and emptied the working DB; the second save needs the stop again
    await applyAnswer(vault, work, 7000, () => 'id', { computedAt: 5000, put: [{ kind: 'venues', value: { store: 'Taco', position: moved } }], remove: [] }).catch(() => undefined);
    expect(readAnswers(vault, ['venues']).map((r) => r.value)).toEqual([{ store: 'Taco', position: moved }]);
  });

  it('failure path: an unknown store, a long name, a bad position and a stale computedAt write nothing', async () => {
    await expect(save({ store: 'Nowhere', position: pin })).rejects.toThrow(/not on any stop/);
    await expect(save({ store: 'Pizza'.padEnd(201, 'x'), position: pin })).rejects.toThrow(/not on any stop/);
    await expect(save({ store: '', position: pin })).rejects.toThrow(/not on any stop/);
    await expect(save({ store: 'Taco', position: { lat: 99, lng: 0 } })).rejects.toThrow(/wrong shape/);
    await expect(save({ store: 'Taco', position: pin, extra: 1 })).rejects.toThrow(/wrong shape/);
    await expect(save({ store: 'Taco', position: pin }, 4999)).rejects.toThrow(new RegExp(MSG_CHANGED.replace('.', '\\.')));
    expect(readAnswers(vault, ['venues'])).toEqual([]);
    expect(work.selectValue("SELECT value FROM meta WHERE key = 'computed_at'")).toBe('5000');
  });
});

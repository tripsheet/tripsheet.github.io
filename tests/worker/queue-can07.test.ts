// CAN-07, REV-05, REV-06, STO-02 (design 0050): the question of an unexplained stop, its four answers and their exclusivity.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { PIPELINE_VERSION, type PipelineResult } from '../../src/core/pipeline';
import type { Item, Review } from '../../src/core/segment';
import { migrateVault, putAnswer, readAnswers } from '../../src/storage/vault';
import { writeWork } from '../../src/storage/work';
import { applyAnswer, readQueue } from '../../src/worker/queue';
import { memoryDb } from '../helpers/memoryDb';

const at = (h: number, m = 0): number => Date.UTC(2026, 0, 5, h, m);
const pos = { lat: 40, lng: -90 };
const review: Review = { rule: 'CAN-07', question: 'What was this stop?', key: { start: at(10), end: at(11), position: pos } };
const stop = (start: number, end: number, extra: object = {}): Item => ({
  kind: 'stop', start, end, type: { value: 'stop', confidence: 1, evidence: [], place: null }, position: { value: pos, confidence: 1, evidence: [], source: 'dashcam_fix' },
  events: [], reviews: [], confidence: 1, evidence: [], offerPoint: false, personal: null, ...extra,
}) as unknown as Item;
const trip = (start: number, end: number, reviews: Review[]): Item => ({
  kind: 'trip', start, end, mode: 'drive', parts: [], awaiting: null, vehicle: null, chain: null,
  category: { value: 'between_orders', confidence: 0.5, evidence: [] }, distance: { value: 1000, confidence: 1, evidence: [], source: 'line' }, reviews, confidence: 1, evidence: [],
}) as unknown as Item;
const ev = [{ rule: 'CAN-07', note: 'n' }];
const items = (open: boolean): Item[] => [stop(at(8), at(9)), trip(at(9), at(10), open ? [review] : []), stop(at(10), at(11), { evidence: ev, reviews: open ? [review] : [] }), trip(at(11), at(12), open ? [review] : []), stop(at(12), at(13))];

let vault: Database, work: Database;
const registry = { venues: [], pins: [{ store: 'Taco Town', center: pos, radius: 30, folded: ['a'], evidence: [] }] };
const write = (open: boolean, computedAt = 1000): void => {
  const home = { homes: [], warnings: [], reviews: [] };
  writeWork(work, { items: items(open), home, timeline: { unattached: [], registry } } as unknown as PipelineResult, [], PIPELINE_VERSION, computedAt, [], new Map());
};
beforeEach(async () => {
  vault = await memoryDb(); work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  write(true);
});
const newId = (): string => 'id';
const kept = { rule: 'CAN-07', start: at(10), end: at(11), position: pos };
const gas = { start: at(10), end: at(11), position: pos, placeId: null };
const cancelled = { start: at(9), end: at(10), category: 'cancelled_order' };
/** Each save recomputes (and the synthetic day is gone), so the day is written again with a fresh `computedAt` before the next one. */
let n = 1000;
const save = async (put: { kind: string; value: unknown }[]): Promise<void> => { write(true, ++n); await applyAnswer(vault, work, n + 1, newId, { computedAt: n, put, remove: [] }); };
const stored = (): string[] => readAnswers(vault, ['kept', 'gas', 'categories']).map((r) => r.kind + (r.kind === 'kept' && (r.value as { waiting?: boolean }).waiting ? ':waiting' : '')).sort();

describe('CAN-07 in the queue', () => {
  it('main path: one item on the stop, not on the trips; four one-tap answers in order; never approved in bulk', () => {
    const q = readQueue(vault, work);
    const mine = q.items.filter((i) => i.rule === 'CAN-07');
    expect(mine).toHaveLength(1);
    expect(mine[0]!.seq).toBe(2);
    expect(mine[0]!.approve).toBeNull();
    expect(mine[0]!.offers.map((o) => [o.label, o.kind])).toEqual([['Cancelled order (business)', 'categories'], ['Refueling (business)', 'gas'], ['Waiting for the next order (business)', 'kept'], ['Personal stop', 'kept']]);
    expect(mine[0]!.offers[0]!.value).toEqual(cancelled);
    expect(mine[0]!.offers[1]!.value).toEqual(gas);
    expect(mine[0]!.noAnswer).toBeNull();
  });

  it('saving one answer deletes the stop\'s other stored answers in the same transaction; "Personal stop" and "Waiting" replace each other', async () => {
    putAnswer(vault, 'gas', gas);
    putAnswer(vault, 'categories', cancelled as never);
    await save([{ kind: 'kept', value: kept }]);
    expect(stored()).toEqual(['kept']);
    await save([{ kind: 'kept', value: { ...kept, waiting: true } }]);
    expect(stored()).toEqual(['kept:waiting']);
    await save([{ kind: 'gas', value: gas }]);
    expect(stored()).toEqual(['gas']);
    await save([{ kind: 'categories', value: cancelled }]);
    expect(stored()).toEqual(['categories']);
    await save([{ kind: 'kept', value: { ...kept, start: kept.start + 60_000 } }]); // a stop that moved a little
    expect(stored()).toEqual(['kept']);
  });

  it('failure path: an answer about another stop, or a refused request, deletes nothing', async () => {
    putAnswer(vault, 'gas', { ...gas, start: at(14), end: at(15) });
    putAnswer(vault, 'categories', { start: at(14), end: at(15), category: 'cancelled_order' } as never);
    await save([{ kind: 'kept', value: kept }]);
    expect(stored()).toEqual(['categories', 'gas', 'kept']);
    write(true, ++n);
    await expect(applyAnswer(vault, work, 9000, newId, { computedAt: n, put: [{ kind: 'gas', value: gas }, { kind: 'kept', value: { ...kept, waiting: false } }], remove: [] })).rejects.toThrow(/wrong shape/);
    expect(stored()).toEqual(['categories', 'gas', 'kept']);
  });

  it('VEN-06, CAN-07 (d): the item lists the stores near; a picked place is saved with any answer, changes neither its kind nor its key, and goes with it', async () => {
    const item = readQueue(vault, work).items.find((i) => i.rule === 'CAN-07')!;
    expect(item.places).toEqual({ at: pos, stores: [{ store: 'Taco Town', meters: 0, pickups: 1 }] });
    const venue = { name: 'Taco Town', id: null };
    await save([{ kind: 'categories', value: { ...cancelled, venue } }]);
    expect(readAnswers(vault, ['categories']).map((r) => r.value)).toEqual([{ ...cancelled, venue }]);
    expect(readQueue(vault, work).items.find((i) => i.rule === 'CAN-07')!.answered).toMatchObject({ kind: 'categories', value: { venue }, pending: true });
    await save([{ kind: 'categories', value: cancelled }]); // the same answer without a place replaces it
    expect(readAnswers(vault, ['categories']).map((r) => r.value)).toEqual([cancelled]);
    await save([{ kind: 'gas', value: { ...gas, venue: { name: 'Imaginary Fuel', id: 'node/7' } } }]);
    expect(stored()).toEqual(['gas']);
    await save([{ kind: 'kept', value: { ...kept, venue } }]);
    expect(stored()).toEqual(['kept']);
  });
});

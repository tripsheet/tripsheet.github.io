// CAN-07, REV-05, REV-06, STO-02 (design 0050): the question of an unexplained stop, its four answers and their exclusivity.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { PIPELINE_VERSION, type PipelineResult } from '../../src/core/pipeline';
import type { Item, Review } from '../../src/core/segment';
import { migrateVault, putAnswer, readAnswers } from '../../src/storage/vault';
import { writeWork } from '../../src/storage/work';
import { readWorkDay } from '../../src/worker/days';
import { applyAnswer, readQueue } from '../../src/worker/queue';
import { stopFinder } from '../../src/worker/replaced';
import { waitingText } from '../../src/app/ItemAnswers';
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
    expect(mine[0]!.offers.map((o) => [o.label, o.kind])).toEqual([['Cancelled order (business)', 'categories'], ['Refueling (business)', 'gas'], ['Waiting for an order, or went back for one (business)', 'kept'], ['Personal stop', 'kept']]);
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

  it('issue #458: "Cancelled order" about the whole drive in, longer than the part before the stop, replaces "Personal stop" and is replaced before the next run', async () => {
    const whole = { start: at(8, 30), end: at(10) };
    writeWork(work, { items: [stop(at(8), at(9)), trip(at(9), at(10), []), stop(at(10), at(11), { evidence: ev, personal: 'long', cancels: whole }), trip(at(11), at(12), [])], home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, ++n, [], new Map());
    const put = (kind: string, value: object) => applyAnswer(vault, work, n + 1, newId, { computedAt: n, put: [{ kind, value }], remove: [] });
    putAnswer(vault, 'kept', kept as never);
    await put('categories', { ...whole, category: 'cancelled_order' });
    expect(stored()).toEqual(['categories']);
    await put('gas', gas);
    expect(stored()).toEqual(['gas']);
  });

  it('issue #458: "Cancelled order" saved for the last part, from any button, is stored for the whole drive and takes the answers of its parts with it', async () => {
    const whole = { start: at(8, 30), end: at(10) };
    writeWork(work, { items: [stop(at(8), at(8, 30)), trip(at(8, 30), at(9), []), stop(at(9), at(9), { offerPoint: true }), trip(at(9), at(10), []), stop(at(10), at(11), { evidence: ev, personal: 'long', cancels: whole }), trip(at(11), at(12), []), stop(at(12), at(13))],
      home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, ++n, [], new Map());
    const put = (value: object) => applyAnswer(vault, work, n + 1, newId, { computedAt: n, put: [{ kind: 'categories', value }], remove: [] });
    const now = () => readAnswers(vault, ['categories']).map((r) => r.value);
    const next = { start: at(11), end: at(12), category: 'delivery' };
    putAnswer(vault, 'kept', kept as never);
    putAnswer(vault, 'categories', next as never);
    await put({ start: at(9), end: at(10), category: 'delivery' });
    expect(now()).toHaveLength(2); // another category stays on the part
    expect(stored()).toContain('kept');
    await put({ start: at(9), end: at(10), category: 'cancelled_order' });
    expect(now()).toHaveLength(2);
    expect(now()).toEqual(expect.arrayContaining([next, { ...whole, category: 'cancelled_order' }]));
    expect(stored()).not.toContain('kept');
  });

  it('issue #487 (5): until the next run both parts show the "Cancelled order" about the whole drive, and another category from a part replaces it', async () => {
    const whole = { start: at(8, 30), end: at(10) };
    const part = (start: number, end: number) => trip(start, end, [{ rule: 'CLS-06', question: 'q', key: { start, end } }]);
    writeWork(work, { items: [stop(at(8), at(8, 30)), part(at(8, 30), at(9)), stop(at(9), at(9), { offerPoint: true }), part(at(9), at(10)), stop(at(10), at(11), { evidence: ev, personal: 'long', cancels: whole }), part(at(11), at(12)), stop(at(12), at(13))],
      home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [], registry } } as unknown as PipelineResult, [], PIPELINE_VERSION, ++n, [], new Map());
    const put = (value: object) => applyAnswer(vault, work, n + 1, newId, { computedAt: n, put: [{ kind: 'categories', value }], remove: [] });
    const asked = () => readQueue(vault, work).items.filter((i) => i.rule === 'CLS-06');
    const row = () => readWorkDay(vault, work, { computedAt: n, first: 0, last: 6 })!.categoryRows;
    expect(asked().map((i) => (i.offers[0]!.value as { start: number }).start)).toEqual([at(8, 30), at(9), at(11)]); // each part on its own before
    await put({ ...whole, category: 'cancelled_order' });
    expect(asked().map((i) => i.answered?.value ?? null)).toEqual([{ ...whole, category: 'cancelled_order' }, { ...whole, category: 'cancelled_order' }, null]);
    expect([1, 3, 5].map((k) => row()[k]!.answer?.stored.value ?? null)).toEqual([{ ...whole, category: 'cancelled_order' }, { ...whole, category: 'cancelled_order' }, null]);
    // The offer point opens the next day: the first part's day still shows the answer.
    expect(readWorkDay(vault, work, { computedAt: n, first: 0, last: 1 })!.categoryRows[1]!.answer?.stored.value).toEqual({ ...whole, category: 'cancelled_order' });
    for (const offers of [asked()[1]!.offers, row()[3]!.offers]) {
      const delivery = offers.find((o) => (o.value as { category: string }).category === 'delivery')!;
      await put(delivery.value as object);
      expect(readAnswers(vault, ['categories']).map((r) => r.value)).toEqual([{ ...whole, category: 'delivery' }]); // one answer, so the next run has no lost one
    }
  });

  it('issue #487 (1): "Cancelled order" on the first part is not the stop\'s answer, though the rest is under 2 min', () => {
    const offer = at(9, 58), whole = { start: at(9), end: at(10) };
    const last = { ...trip(offer, at(10), []), offerTimes: [offer] } as Item;
    const stopOf = stopFinder([last, stop(at(10), at(11), { evidence: ev, personal: 'long', cancels: whole })]);
    expect(stopOf({ kind: 'categories', value: { start: at(9), end: offer, category: 'cancelled_order' } })).toBe(-1);
    expect(stopOf({ kind: 'categories', value: { ...whole, category: 'cancelled_order' } })).toBe(1);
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

describe('CAN-07 (g), design 0070: CAN-01, CAN-02 and CAN-05 offer the four answers', () => {
  const writeOutside = (rule: string, mode: string, computed: number): void => {
    const day = items(false);
    day[1] = { ...day[1]!, mode } as Item;
    day[2] = stop(at(10), at(11), { evidence: ev, asks: rule, ifPersonal: { drives: 0, meters: 0, business: false }, reviews: [{ ...review, rule }] });
    writeWork(work, { items: day, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [], registry } } as unknown as PipelineResult, [], PIPELINE_VERSION, computed, [], new Map());
  };
  const itemOf = (rule: string) => readQueue(vault, work).items.find((i) => i.rule === rule)!;

  for (const rule of ['CAN-01', 'CAN-02', 'CAN-05']) {
    it(`${rule}: true buttons with and without a drive in, places, no bulk; the waiting answer in its button's words`, async () => {
      writeOutside(rule, 'drive', 100);
      expect(itemOf(rule).offers.map((o) => o.label)).toEqual(['Cancelled order (business)', 'Refueling (a refuel between orders counts as business)', 'Waiting for an order, or went back for one (no drive changes)', 'Personal stop (no drive changes)']);
      writeOutside(rule, 'walk', 101);
      const item = itemOf(rule);
      expect(item.offers.map((o) => o.label)).toEqual(['Cancelled order (no drive changes)', 'Refueling (no drive changes)', 'Waiting for an order, or went back for one (no drive changes)', 'Personal stop (no drive changes)']);
      expect(item.offers[0]!.value).toEqual({ ...kept, cancelled: true });
      expect([item.approve, item.noAnswer, item.places?.stores.length]).toEqual([null, null, 1]);
      let computed = 101;
      for (const o of item.offers) {
        writeOutside(rule, 'walk', ++computed);
        await applyAnswer(vault, work, computed, newId, { computedAt: computed, put: [{ kind: o.kind, value: o.value }], remove: [] });
        expect(readAnswers(vault, ['kept', 'gas', 'categories'])).toHaveLength(1); // one answer per stop
        expect(waitingText(itemOf(rule), itemOf(rule).answered!, 'UTC', [])).toBe(o.label);
      }
    });
  }

  it('the day view offers the same answers when the stop opens a work day and the drive in belongs to the day before', () => {
    putAnswer(vault, 'categories', cancelled as never);
    writeOutside('CAN-01', 'drive', 100);
    const row = readWorkDay(vault, work, { computedAt: 100, first: 2, last: 4 })!.stopAnswerRows;
    expect(Object.keys(row)).toEqual(['2']);
    expect(row[2]!.offers).toEqual(itemOf('CAN-01').offers);
    expect(row[2]!.answers.map((a) => a.kind)).toEqual(['categories']);
  });

  it('an old "Leave as computed" goes with a new answer; one of another stop stays', async () => {
    putAnswer(vault, 'kept', { rule: 'CAN-05', start: at(10), end: at(11), position: pos });
    putAnswer(vault, 'kept', { rule: 'CAN-05', start: at(12), end: at(13), position: pos });
    writeOutside('CAN-05', 'drive', 100);
    await applyAnswer(vault, work, 101, newId, { computedAt: 100, put: [{ kind: 'kept', value: { ...kept, waiting: true } }], remove: [] });
    expect(readAnswers(vault, ['kept']).map((r) => [(r.value as { rule: string }).rule, (r.value as { start: number }).start]).sort()).toEqual([['CAN-05', at(12)], ['CAN-07', at(10)]]);
  });
});

// "Did you drive?" in the queue (design 0071; REV-05, REV-06, REV-08, STO-02).
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { waitingText } from '../../src/app/ItemAnswers';
import { undoRequest, undoText } from '../../src/app/itemText';
import { PIPELINE_VERSION, type PipelineResult } from '../../src/core/pipeline';
import type { Item, Review } from '../../src/core/segment';
import { migrateVault, putAnswer, readAnswers } from '../../src/storage/vault';
import { writeWork } from '../../src/storage/work';
import { undoRows } from '../../src/worker/days';
import type { Offer } from '../../src/worker/protocol';
import { applyAnswer, readQueue } from '../../src/worker/queue';
import { memoryDb } from '../helpers/memoryDb';

const at = (h: number, m = 0): number => Date.UTC(2026, 0, 5, h, m);
const pos = { lat: 40, lng: -90 };
const key = { start: at(9), end: at(10), position: pos };
const stop = (start: number, end: number): Item => ({
  kind: 'stop', start, end, type: { value: 'stop', confidence: 1, evidence: [], place: null }, position: { value: pos, confidence: 1, evidence: [], source: 'timeline_visit' },
  events: [], reviews: [], confidence: 1, evidence: [], offerPoint: false, personal: null,
}) as unknown as Item;
const trip = (start: number, end: number, extra: object = {}): Item => ({
  kind: 'trip', start, end, mode: 'drive', parts: [], awaiting: null, vehicle: null, chain: null, activities: [],
  category: { value: 'personal', confidence: 0.5, evidence: [] }, distance: { value: 1000, confidence: 1, evidence: [], source: 'line' }, reviews: [], confidence: 1, evidence: [], ...extra,
}) as unknown as Item;
let vault: Database, work: Database, n = 1000;
const write = (reviews: Review[], extra: object = {}, second: object = {}): void => {
  const items = [stop(at(8), at(9)), trip(at(9), at(10), { reviews, ...extra }), stop(at(10), at(11)), trip(at(11), at(12), second), stop(at(12), at(13))];
  writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, ++n, [], new Map());
};
const save = (put: { kind: string; value: unknown }[]): Promise<unknown> => applyAnswer(vault, work, n + 1, () => 'id', { computedAt: n, put, remove: [] });
const stored = (): unknown[] => readAnswers(vault, ['kept']).map((r) => r.value);
beforeEach(async () => {
  vault = await memoryDb(); work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
});
const YES = 'Yes, in my car', OTHER = 'Taxi, another vehicle or on foot (no miles)', NONE = 'No, I did not go anywhere (no miles)';

describe('did you drive? (design 0071)', () => {
  it.each(['SEG-03', 'SEG-06'])('%s: three answers under one key, none suggested; the waiting one in its button\'s words', async (rule) => {
    write([{ rule, question: 'q', key }]);
    const item = readQueue(vault, work).items[0]!;
    expect(item.offers.map((o) => o.label)).toEqual([YES, OTHER, NONE]);
    expect(item).toMatchObject({ approve: null, noAnswer: null });
    await save([item.offers[2]!]);
    await save([item.offers[0]!]);
    expect(stored()).toEqual([{ rule, ...key, drove: 'car' }]);
    const waiting = readQueue(vault, work).items[0]!;
    expect(waitingText(waiting, waiting.answered!, 'UTC', [])).toBe(YES);
  });

  it('the camera saw the car move: "I did not go anywhere" is not offered, and the save refuses it', async () => {
    write([{ rule: 'SEG-03', question: 'q', key, moved: true }]);
    expect(readQueue(vault, work).items[0]!.offers.map((o) => o.label)).toEqual([YES, OTHER]);
    await expect(save([{ kind: 'kept', value: { rule: 'SEG-03', ...key, drove: 'none' } }])).rejects.toThrow('This question changed');
    await expect(save([{ kind: 'kept', value: { rule: 'SEG-06', ...key, drove: 'car' } }])).rejects.toThrow('This question changed'); // no such item
    expect(stored()).toEqual([]);
  });

  it('a stored answer that does not apply: the others, and "Remove my answer"', () => {
    const said = { rule: 'SEG-03' as const, ...key, drove: 'none' as const };
    putAnswer(vault, 'kept', said);
    write([{ rule: 'SEG-03', question: 'q', key, moved: true, about: { kind: 'kept', value: said } }]);
    const item = readQueue(vault, work).items[0]!;
    expect(item.offers.map((o) => o.label)).toEqual([YES, OTHER]);
    expect(item.undo.map((u) => u.value)).toEqual([said]);
    expect(undoText(item)).toBe('Remove my answer');
  });

  it('saving replaces only an older answer about the same item; every other one stays', async () => {
    const old = { rule: 'SEG-06', start: at(9, 5), end: at(9, 40), position: pos, drove: 'none' }, moved = { rule: 'SEG-03', ...key, end: at(10, 1), drove: 'other' };
    for (const a of [old, moved]) putAnswer(vault, 'kept', a as never); // `old` may be about a drive that waits for a file question
    write([{ rule: 'SEG-03', question: 'q', key }]);
    await save([readQueue(vault, work).items[0]!.offers[0]!]);
    expect(stored()).toHaveLength(2);
    expect(stored()).toEqual(expect.arrayContaining([old, { rule: 'SEG-03', ...key, drove: 'car' }]));
  });

  it('a denial where the app now shows drives: asked once; "Yes" replaces the denial, "No" is a vehicle answer for them', async () => {
    const said = { rule: 'SEG-03' as const, start: at(9), end: at(12), position: pos, drove: 'none' as const };
    putAnswer(vault, 'kept', said);
    const lost: Review = { rule: 'SEG-03', question: 'q', key: { start: at(9), end: at(12) }, ask: 'lost', about: { kind: 'kept', value: said } };
    write([lost], {}, { reviews: [lost] });
    const items = readQueue(vault, work).items;
    expect(items).toHaveLength(1);
    expect(items[0]!.offers.map((o) => o.label)).toEqual(['Yes, it was my car (replaces my old answer)', 'No, a taxi, another vehicle or on foot (no miles)']);
    expect(items[0]).toMatchObject({ approve: null, undo: [], noAnswer: null });
    expect(items[0]!.offers[1]).toMatchObject({ kind: 'tripVehicles', value: { start: at(9), end: at(12), vehicle: 'other' } });
    await save([items[0]!.offers[0]!]);
    expect(stored()).toEqual([{ ...said, drove: 'car' }]);
  });

  it('an answer to another question never deletes a denial whose drives are still asked about', async () => {
    const said = { rule: 'SEG-03' as const, start: at(9), end: at(12), position: pos, drove: 'none' as const };
    putAnswer(vault, 'kept', said);
    const lost: Review = { rule: 'SEG-03', question: 'q', key: { start: at(9), end: at(10) }, named: [{ start: at(9), end: at(10) }], ask: 'lost', about: { kind: 'kept', value: said } };
    const gap = { start: at(11), end: at(12), position: pos };
    write([lost], {}, { reviews: [{ rule: 'SEG-03', question: 'q', key: gap }] });
    await save([readQueue(vault, work).items.find((i) => i.key.start === at(11))!.offers[1]!]);
    expect(stored()).toHaveLength(2);
    expect(stored()).toEqual(expect.arrayContaining([said, { rule: 'SEG-03', ...gap, drove: 'other' }]));
  });

  it('two questions within the tolerance: answering the second keeps the answer of the first', async () => {
    const near = { ...key, start: at(9, 1), end: at(10, 1) };
    write([{ rule: 'SEG-03', question: 'q', key }], {}, { reviews: [{ rule: 'SEG-03', question: 'q', key: near }] });
    for (const i of readQueue(vault, work).items) await save([i.offers[2]!]);
    expect(stored()).toHaveLength(2);
  });

  it('one question on both pieces of a split gap is shown once', () => {
    const r: Review = { rule: 'SEG-03', question: 'q', key };
    write([r], {}, { reviews: [r] });
    expect(readQueue(vault, work).items).toHaveLength(1);
  });

  it('"No" on a lost denial is a vehicle answer for each named time only', async () => {
    const said = { rule: 'SEG-03' as const, start: at(9), end: at(14), position: pos, drove: 'none' as const };
    const named = [{ start: at(9), end: at(10) }, { start: at(11), end: at(12) }];
    write([{ rule: 'SEG-03', question: 'q', key: { start: at(9), end: at(12) }, named, ask: 'lost', about: { kind: 'kept', value: said } }]);
    putAnswer(vault, 'kept', said);
    const item = () => readQueue(vault, work).items[0]!;
    const send = (put: { kind: string; value: unknown }[], remove: { kind: string; key: string }[]) => applyAnswer(vault, work, ++k, () => 'id', { computedAt: n, put, remove });
    const tap = (o: Offer) => send([o, ...(o.also ?? [])], o.remove ?? []);
    const cars = () => readAnswers(vault, ['tripVehicles']).map((r) => r.value);
    let k = n + 1;
    await tap(item().offers[1]!);
    expect(cars()).toEqual(expect.arrayContaining(named.map((x) => ({ ...x, vehicle: 'other' }))));
    await send(...undoRequest(item().answered!)); // Undo takes back both
    expect([cars(), stored()]).toEqual([[], [said]]);
    await tap(item().offers[1]!);
    await tap(item().offers[0]!); // "Yes" after "No"
    expect([cars(), stored()]).toEqual([[], [{ ...said, drove: 'car' }]]);
    await tap(item().offers[1]!); // and "No" after "Yes"
    expect([cars().length, stored()]).toEqual([2, [said]]);
    await tap(item().offers[0]!);
    await send(...undoRequest(item().answered!)); // Undo of "Yes" puts the old answer back
    expect([cars(), stored()]).toEqual([[], [said]]);
  });

  it('an applied answer, and SEG-08\'s "No", are shown with Undo on their drive\'s row', () => {
    const items = [stop(at(8), at(9)), trip(at(9), at(10), { closed: [{ rule: 'SEG-03', key }] }), stop(at(10), at(11)), trip(at(11), at(12), { closed: [{ rule: 'SEG-08', key: { start: at(11, 30), end: at(11, 30), position: pos } }] }), stop(at(12), at(13))];
    const a = (value: object) => ({ kind: 'kept' as const, key: 'k', value });
    const rows = undoRows([a({ rule: 'SEG-03', ...key, drove: 'other' }), a({ rule: 'SEG-08', start: at(11, 30), end: at(11, 30), position: pos, noStop: true })], items, 0, 'UTC');
    expect(Object.keys(rows)).toEqual(['1', '3']);
  });
});

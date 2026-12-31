import { offersLeft, waitingText } from '../../src/app/ItemAnswers';
import { undoRequest } from '../../src/app/itemText';
import type { Item, Trip } from '../../src/core/items';
import type { RoadPlan } from '../../src/core/road';
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { PIPELINE_VERSION, type PipelineResult } from '../../src/core/pipeline';
import { assignVehicles, type TripVehicleAnswer } from '../../src/core/vehicles';
import { clearDrive } from '../../src/core/report';
import { addRawSource, answerKey, migrateVault, putAnswer, readAnswers } from '../../src/storage/vault';
import { writeWork } from '../../src/storage/work';
import { readItems, readWorkDays, roadRows } from '../../src/worker/days';
import { readReport } from '../../src/worker/report';
import { MSG_CHANGED, type Offer } from '../../src/worker/protocol';
import { applyAnswer as save, readQueue } from '../../src/worker/queue';
import type { StorageStatus } from '../../src/worker/protocol';
import { recompute, startStorage } from '../../src/worker/recompute';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';

/** STO-16: a save runs nothing; these tests look at the results it leads to, so the run that applies the answers follows it. */
const applyAnswer = async (...a: Parameters<typeof save>): Promise<StorageStatus> => { await save(...a); return recompute(a[0], a[1], a[2]); };

/** UTC, January 2026: day of month, hour. */
const at = (d: number, h: number): number => Date.UTC(2026, 0, d, h);
const stop = (start: number, end: number, home = false): Item => ({
  kind: 'stop', start, end, type: { value: home ? 'home' : 'venue', confidence: 1, evidence: [], place: home ? 'home-1' : null },
  position: { value: { lat: 40, lng: -90 }, confidence: 1, evidence: [], source: 'dashcam_fix' }, events: [], reviews: [], confidence: 1, evidence: [],
}) as unknown as Item;
const trip = (start: number, end: number, o: { category?: string; rules?: string[]; files?: string[]; likely?: Record<string, [string, string][]> } = {}): Item => ({
  kind: 'trip', start, end, mode: 'drive', parts: [], awaiting: null, vehicle: null, chain: null,
  category: { value: o.category ?? 'delivery', confidence: 1, evidence: [{ rule: 'CLS-08', note: 'n' }] },
  distance: { value: 1000, confidence: 1, evidence: [], source: 'line' },
  reviews: (o.rules ?? []).map((rule) => ({ rule, question: `q ${rule}`, key: { start, end, ...(['SEG-03', 'SEG-08', 'SEG-09'].includes(rule) ? { position: { lat: 40, lng: -90 } } : {}) }, ...(o.files ? { files: o.files } : {}), ...(o.likely?.[rule] ? { likely: o.likely[rule].map(([label, category]) => ({ label, category })) } : {}) })),
  confidence: 1, evidence: [],
}) as unknown as Item;
/** CLS-13: the lost answer the item is about. */
const about = (it: Item, value: { start: number; end: number; category: 'delivery' }): Item => ({ ...it, reviews: it.reviews.map((r) => (r.rule === 'CLS-13' ? { ...r, about: { kind: 'categories', value } } : r)) }) as Item;
const ID_A = 'a'.repeat(64), ID_B = 'b'.repeat(64);

let vault: Database;
let work: Database;
beforeEach(async () => {
  vault = await memoryDb();
  work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
});

/** Day 1: home, then a trip per case; day 2: home again with a trip that has one open item. */
function synthetic(): Item[] {
  const rules: Parameters<typeof trip>[2][] = [
    { category: 'personal', rules: ['CLS-06'], likely: { 'CLS-06': [['Yes, personal', 'personal'], ['No, working', 'between_orders']] } },        // approve: personal
    { category: 'unknown', rules: ['FLX-03'] },         // category buttons, no approve
    { category: 'cancelled_order', rules: ['REV-02'], likely: { 'REV-02': [['Yes, cancelled', 'cancelled_order']] } }, // approve defined by rule, but the computed category is not approvable
    { rules: ['SEG-09'] },                              // design 0071: no default
    { rules: ['SEG-12'] },
    { rules: ['SRC-07'], files: [ID_A, ID_B] },
    { rules: ['SEG-08'] },                              // design 0071: keep the stop, or one drive
    { rules: ['FLX-02'] },
    { category: 'cancelled_order', rules: ['CLS-07'], likely: { 'CLS-07': [['Yes, cancelled', 'cancelled_order'], ['No, personal', 'personal']] } }, // D-52: one tap, not an approve
  ];
  const items: Item[] = [stop(at(5, 0), at(5, 8), true)];
  rules.forEach((o, i) => items.push(trip(at(5, 8 + i), at(5, 9 + i), o), stop(at(5, 9 + i), at(5, 9 + i))));
  items.push(trip(at(5, 18), at(5, 20)), stop(at(5, 20), at(6, 8), true), trip(at(6, 8), at(6, 9), { category: 'personal', rules: ['CLS-12'], likely: { 'CLS-12': [['Yes, personal', 'personal']] } }), stop(at(6, 9), at(6, 10)));
  return items;
}
function writeSynthetic(others: unknown[] = []): Item[] {
  const items = synthetic();
  const home = { homes: [{ id: 'home-1', name: 'Home', source: 'night_visits', evidence: [{ rule: 'LOC-01', note: 'night' }] }], warnings: [], reviews: others };
  writeWork(work, { items, home, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
  return items;
}

describe('REV-05, REV-06 the queue (design 0027, item table)', () => {
  it('offers exactly the answers each rule defines; approve only where it is defined and the computed category counts', async () => {
    addRawSource(vault, { kind: 'timeline', fileName: 'phone.json', sha256: ID_A, importedAt: Date.UTC(2026, 0, 2), bytes: new Uint8Array([1]) });
    const items = writeSynthetic([{ rule: 'LOC-01', question: 'home?', key: { start: at(5, 20), end: at(5, 21), position: { lat: 41, lng: -91 } } }, { rule: 'SEG-05', question: 'not counted', key: { start: at(5, 20), end: at(5, 21) } }]);
    const q = readQueue(vault, work);
    const by = (rule: string) => q.items.find((i) => i.rule === rule)!;

    const cls06 = by('CLS-06');
    expect(cls06.approve).toMatchObject({ kind: 'categories', label: 'Yes, personal', value: { category: 'personal', start: at(5, 8), end: at(5, 9) } });
    expect(cls06.offers[0]).toBe(cls06.approve);
    expect(cls06.offers.filter((o) => !o.more).map((o) => o.label)).toEqual(['Yes, personal', 'No, working']); // D-107 (3): the rest wait under "Something else"
    const cats = cls06.offers.map((o) => (o.value as { category: string }).category);
    expect(cats).toHaveLength(13); // each category once; only unknown is not offered (D-52)
    expect(new Set(cats).size).toBe(13);
    expect(cats).not.toContain('unknown');
    expect(cats).toContain('cancelled_order');

    expect(by('FLX-03').offers.length).toBe(13);
    expect(by('FLX-03').approve).toBeNull();
    expect(by('REV-02').approve).toBeNull(); // computed cancelled_order: not approved in bulk
    expect(by('REV-02').offers.length).toBe(13);

    // CLS-07: "Yes, cancelled order" first, one tap at a time, never an approve.
    expect(by('CLS-07').approve).toBeNull();
    expect(by('CLS-07').offers[0]).toMatchObject({ label: 'Yes, cancelled', kind: 'categories', value: { category: 'cancelled_order' } });
    expect(by('CLS-07').offers).toHaveLength(13);

    // SEG-08 (design 0071): keeping the stop is the approve; "one drive" shares its key.
    const seg08 = by('SEG-08');
    expect(seg08.approve).toBe(seg08.offers[0]);
    expect(seg08.approve).toMatchObject({ label: 'Yes, keep the stop', kind: 'kept', value: { rule: 'SEG-08', start: at(5, 14), end: at(5, 15) } });
    expect(seg08.offers.slice(1)).toMatchObject([{ label: 'No, it was one drive', kind: 'kept', value: { rule: 'SEG-08', noStop: true } }]);
    // D-107 (4): a statement has "OK", stored the same way, and no line that says why nothing can be answered.
    expect(by('SEG-05')).toMatchObject({ noAnswer: null, offers: [{ label: 'OK', kind: 'kept', value: { rule: 'SEG-05' } }], approve: { label: 'OK' } });
    // FLX-02: the suggested mark is the approve; "No, not a Flex block" is kept and never approve.
    const flx = by('FLX-02');
    expect(flx.offers.map((o) => [o.label, o.kind])).toEqual([['Yes, mark this block (its drives count as business)', 'flexMarks'], ['No, not a Flex block', 'kept']]);
    expect(flx.approve).toBe(flx.offers[0]);

    expect(by('SEG-09')).toMatchObject({ approve: null, noAnswer: null, offers: [{ label: 'Yes, in my car (miles can count)', kind: 'kept', value: { rule: 'SEG-09', drove: 'car' } }, { label: 'Taxi, another vehicle or on foot (no miles)', kind: 'kept', value: { rule: 'SEG-09', drove: 'other' } }] });

    expect(by('SEG-12').offers.map((o) => [o.kind, (o.value as { answer: string }).answer])).toEqual([['drives', 'own_car'], ['drives', 'taxi'], ['drives', 'other']]);
    expect(by('SRC-07').offers.map((o) => [o.kind, o.label, (o.value as { fileId: string }).fileId])).toEqual([
      ['stretches', 'phone.json, imported 2026-01-02', ID_A], ['stretches', `File ${ID_B.slice(0, 8)}`, ID_B],
    ]);
    expect(by('SRC-07').approve).toBeNull();
    // Issue #435: the drives and miles each file has there stand on its button; the answer stored is the file alone.
    const src07 = items.find((i) => i.reviews.some((r) => r.rule === 'SRC-07'))!;
    const label = (drives: { count: number; meters: number; untyped: number } | null) => {
      src07.reviews[0]!.shows = [{ fileId: ID_A, drives }];
      writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
      return readQueue(vault, work).items.find((i) => i.rule === 'SRC-07')!.offers[0]!;
    };
    expect(label({ count: 2, meters: 11_000, untyped: 0 })).toEqual({ label: 'phone.json, imported 2026-01-02: 2 drives, 6.84 mi', kind: 'stretches', value: { start: at(5, 13), end: at(5, 14), fileId: ID_A } });
    expect(label({ count: 0, meters: 0, untyped: 0 }).label).toBe('phone.json, imported 2026-01-02: no drives');
    expect(label({ count: 0, meters: 0, untyped: 2 }).label).toBe('phone.json, imported 2026-01-02: no drives, 2 movements of unknown type');
    expect(label(null).label).toBe('phone.json, imported 2026-01-02: nothing recorded then');

    const loc = by('LOC-01');
    expect(loc).toMatchObject({ seq: null, approve: null, evidence: [{ rule: 'LOC-01', note: 'night' }] });
    expect(loc.offers.map((o) => o.kind)).toEqual(['labels', 'notHome']);
  });

  it('REV-10: a SEG-07 item is a note that only offers "one drive"; it is asked nowhere and counted nowhere', () => {
    const position = { lat: 41, lng: -91 };
    writeSynthetic([{ rule: 'SEG-07', question: 'stop?', key: { start: at(5, 20), end: at(5, 30), position } }]);
    const q = readQueue(vault, work), [item] = q.notes;
    expect(q.items.map((i) => i.rule)).not.toContain('SEG-07');
    expect(q.weeks.reduce((n, w) => n + w.open, 0) + q.unplaced).toBe(q.items.length);
    const value = { rule: 'SEG-07', start: at(5, 20), end: at(5, 30), position };
    expect(item).toMatchObject({ rule: 'SEG-07', approve: null, noAnswer: null, offers: [{ label: 'No, it was one drive', kind: 'kept', value: { ...value, noStop: true } }] });
    expect(item!.offers).toHaveLength(1);
  });

  it('SEG-12, D-90: a disputed answer is shown with Undo and offers the two other choices under its own key; never approved in bulk (issue #345)', () => {
    const items = synthetic();
    const mine = { start: at(5, 12), end: at(5, 13), answer: 'own_car' as const };
    items[1]!.reviews = [{ rule: 'SEG-12', question: 'differ', key: { start: mine.start, end: mine.end }, about: { kind: 'drives', value: mine } }];
    putAnswer(vault, 'drives', mine);
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
    const item = readQueue(vault, work).items.find((i) => i.question === 'differ')!;
    expect(item.undo.map((u) => [u.kind, u.value])).toEqual([['drives', mine]]);
    expect(item.offers.map((o) => o.value)).toEqual([{ ...mine, answer: 'taxi' }, { ...mine, answer: 'other' }]);
    expect(item.offers.map((o) => o.label)).toEqual(['This one: it was a taxi or ride-share (no miles)', 'This one: it was another vehicle, or on foot (no miles)']);
    expect(item.approve).toBeNull();
  });

  it('REV-06: only items with a computed answer have a suggested one: SEG-09, FLX-03, SEG-12, SRC-07 and LOC-01 stay', async () => {
    writeSynthetic();
    const q = readQueue(vault, work);
    const approved = q.items.filter((i) => i.approve !== null).map((i) => i.rule);
    expect(approved).toEqual(['CLS-06', 'SEG-08', 'FLX-02', 'CLS-12']);
    expect(q.items.map((i) => i.rule)).toContain('SEG-09');
  });

  it('REV-05 (design 0045, D-67): an item with no answer says why; an item with an offer, an Undo or a clock has none', async () => {
    const items = synthetic();
    items[1] = trip(at(5, 8), at(5, 9), { rules: ['DIST-06'] }); // replaces the CLS-06 trip: no answer is defined for a distance item
    items[9] = trip(at(5, 12), at(5, 13), { rules: ['SEG-03'] }); // replaces the SEG-12 trip
    const lost = { start: at(5, 13), end: at(5, 14), category: 'delivery' as const };
    items[11] = about({ ...trip(at(5, 13), at(5, 14), { rules: ['CLS-13'] }), mode: 'walk' } as Item, lost); // no drive to answer: only the lost answer's Undo
    putAnswer(vault, 'categories', lost);
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
    const q = readQueue(vault, work);
    const by = (rule: string) => q.items.find((i) => i.rule === rule)!;
    expect(by('DIST-06')).toMatchObject({ offers: [], undo: [], road: null });
    expect(by('DIST-06').noAnswer).toMatch(/cannot check this drive by road, so this question stays open and the drive stays out of the IRS log/);
    // DIST-09, D-32: with a stored plan the distance item carries the Road distance button and needs no explanation; SEG-03 does not.
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map(), new Map([[1, {} as RoadPlan], [9, {} as RoadPlan]]));
    const q2 = readQueue(vault, work);
    expect(q2.items.find((i) => i.rule === 'DIST-06')).toMatchObject({ road: 1, noAnswer: null });
    expect(q2.items.find((i) => i.rule === 'SEG-03')).toMatchObject({ road: null });
    expect(by('CLS-13')).toMatchObject({ offers: [], noAnswer: null }); // Undo only
    expect(by('CLS-13').undo).toHaveLength(1);
    for (const rule of ['FLX-03', 'SEG-08', 'CLS-07', 'SEG-03', 'SEG-09']) expect(by(rule).noAnswer, rule).toBeNull();
  });

  it('DIST-12, EVT-08 (issue #565): the detour question has a suggested answer that keeps both parts of a split drive, and one Undo', async () => {
    const items = synthetic(), whole = { start: at(5, 8), end: at(5, 10) };
    for (const [i, h] of [[1, 8], [3, 9]] as const) {
      const t = trip(at(5, h), at(5, h + 1), { rules: ['DIST-12'] }) as Trip;
      items[i] = { ...t, distance: { ...t.distance!, source: 'activity' }, reviews: t.reviews.map((r) => ({ ...r, key: whole, mapOnly: true as const })) };
    }
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
    const asked = () => readQueue(vault, work).items.filter((i) => i.rule === 'DIST-12'), [q] = asked();
    expect(asked()).toHaveLength(1);
    expect(q!.low).toEqual([]);
    expect(q!.offers).toHaveLength(1);
    expect(q!.approve).toEqual(q!.offers[0]);
    expect(q!.offers[0]!.label, 'both parts').toBe('Keep 1.24 mi');
    const both = [q!.approve!, ...q!.approve!.also!].map(({ kind, value }) => ({ kind, value }));
    expect(both.map((o) => o.value)).toEqual([8, 9].map((h) => ({ rule: 'DIST-04', start: at(5, h), end: at(5, h + 1), meters: 1000, closes: ['DIST-12'] })));
    await save(vault, work, 6000, () => 'x', { computedAt: 5000, put: both, remove: [] });
    const waits = asked()[0]!;
    expect(waitingText(waits, waits.answered!, 'UTC', []), 'issue #581: the words of its button').toBe('Keep 1.24 mi');
    expect(offersLeft(waits), 'issue #581').toEqual([]);
    const [put, remove] = undoRequest(asked()[0]!.answered!);
    await save(vault, work, 7000, () => 'x', { computedAt: 5000, put, remove });
    expect(readAnswers(vault, ['kept'])).toEqual([]);
  });

  it('DIST-12, DIST-04 (issue #565): one answer closes both questions of a drive, but never in bulk', () => {
    const items = synthetic(), t = trip(at(5, 8), at(5, 9), { rules: ['DIST-04', 'DIST-12'] }) as Trip;
    items[1] = { ...t, distance: { ...t.distance!, source: 'points' }, reviews: t.reviews.map((r) => ({ ...r, ...(r.rule === 'DIST-04' ? { low: true as const } : { mapOnly: true as const }) })) };
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
    const by = (rule: string) => readQueue(vault, work).items.find((i) => i.rule === rule && i.seq === 1)!;
    expect(by('DIST-12')).toMatchObject({ approve: null, low: [], offers: [{ kind: 'kept', value: { closes: ['DIST-04', 'DIST-12'] } }] });
    expect(by('DIST-04').low).toEqual([]);
  });

  it('DIST-12, EVT-08 (design 0079): the map\'s one question of a split drive offers the kept distance of both parts, and both are stored', async () => {
    const items = synthetic(), whole = { start: at(5, 8), end: at(5, 10) };
    for (const [i, h] of [[1, 8], [3, 9]] as const) {
      const t = trip(at(5, h), at(5, h + 1), { rules: ['DIST-08'] }) as Trip;
      items[i] = { ...t, distance: { ...t.distance!, source: 'map', map: { release: 'r', meters: 900, source: 'points' } }, reviews: t.reviews.map((r) => ({ ...r, key: whole, mapOnly: true as const })) };
    }
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
    const asked = readQueue(vault, work).items.filter((i) => i.rule === 'DIST-08');
    expect(asked).toHaveLength(1);
    expect(asked[0]!.low.map((o) => o.value)).toEqual([8, 9].map((h) => ({ rule: 'DIST-04', start: at(5, h), end: at(5, h + 1), meters: 1000, closes: ['DIST-08'] })));
    await save(vault, work, 6000, () => 'x', { computedAt: 5000, put: asked[0]!.low.map((o) => ({ kind: o.kind, value: o.value })), remove: [] });
    expect(readAnswers(vault, ['kept'])).toHaveLength(2);
    const [put, remove] = undoRequest(readQueue(vault, work).items.find((i) => i.rule === 'DIST-08')!.answered!);
    await save(vault, work, 7000, () => 'x', { computedAt: 5000, put, remove });
    expect(readAnswers(vault, ['kept']), 'Undo of the one item takes back both').toEqual([]);
  });

  it('DIST-09, STO-16 (design 0072): a waiting road answer shows on every distance item of its drive, and on the row of one with only SEG-03', () => {
    const items = synthetic();
    items[1] = trip(at(5, 8), at(5, 9), { rules: ['DIST-04', 'DIST-08', 'CLS-06'] });
    items[9] = trip(at(5, 12), at(5, 13), { rules: ['SEG-03'] });
    for (const [start, end] of [[at(5, 8), at(5, 9)], [at(5, 12), at(5, 13)]] as const) putAnswer(vault, 'roads', { start, end, from: { lat: 41, lng: -91 }, to: { lat: 41, lng: -91 }, gaps: [], meters: 5000,
      replaced: { meters: 4000, rules: [] }, cacheKey: 'a'.repeat(64), fetchedAt: 0, confidence: 1, sent: 2, ignored: 0 });
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map(), new Map([[1, {} as RoadPlan], [9, {} as RoadPlan]]));
    const on = (seq: number) => readQueue(vault, work).items.filter((i) => i.seq === seq).map((i) => [i.rule, i.answered?.kind ?? null]);
    expect(on(1)).toEqual([['CLS-06', null], ['DIST-04', 'roads'], ['DIST-08', 'roads']]);
    expect(on(9)).toEqual([['SEG-03', null]]);
    expect(roadRows(readAnswers(vault, ['roads']), items, 0, [1, 9], 'UTC', new Set())[9]).toMatchObject({ plan: true, answer: { kind: 'roads', value: { start: at(5, 12) } } });
  });

  it('items know their work day; weekly open counts add up to the open items', async () => {
    writeSynthetic();
    const q = readQueue(vault, work);
    expect(q.items.map((i) => [i.rule, i.day])).toEqual([
      ['CLS-06', '2026-01-05'], ['FLX-03', '2026-01-05'], ['REV-02', '2026-01-05'], ['SEG-09', '2026-01-05'],
      ['SEG-12', '2026-01-05'], ['SRC-07', '2026-01-05'], ['SEG-08', '2026-01-05'], ['FLX-02', '2026-01-05'], ['CLS-07', '2026-01-05'],
      ['CLS-12', '2026-01-06'],
    ]);
    expect(q.weeks).toEqual([{ week: '2026-W02', monday: '2026-01-05', open: 10 }]);
    expect(q.weeks.reduce((n, w) => n + w.open, 0)).toBe(q.items.length);
    expect(readWorkDays(vault, work).weeks[0]!.reviews).toBe(10);
  });

  it('D-27, REV-05: trips with an open item are not clear, and a CLS-13 item offers category answers and the lost answer to undo (CLS-13, D-52)', async () => {
    writeSynthetic();
    expect(readItems(work).filter(clearDrive).map((t) => t.start)).toEqual([at(5, 18)]);
    const m = 60_000;
    putAnswer(vault, 'categories', { start: at(5, 8), end: at(5, 8) + 30 * m, category: 'delivery' }); // lost: matches no drive
    putAnswer(vault, 'categories', { start: at(5, 9) - m, end: at(5, 10) + m, category: 'personal' }); // still matches the next trip
    putAnswer(vault, 'categories', { start: at(9, 8), end: at(9, 9), category: 'delivery' }); // lost, outside the data
    work.exec({ sql: 'UPDATE item SET json = ? WHERE seq = 1', bind: [JSON.stringify(about(trip(at(5, 8), at(5, 9), { category: 'personal', rules: ['CLS-13', 'CLS-06'] }), { start: at(5, 8), end: at(5, 8) + 30 * m, category: 'delivery' }))] });
    const q = readQueue(vault, work);
    const lost = q.items.find((i) => i.rule === 'CLS-13')!;
    expect(lost.undo.map((u) => u.key)).toEqual([`${at(5, 8)}/${at(5, 8) + 30 * m}`]);
    expect(lost.offers).toHaveLength(13); // a category answer on this drive replaces the old answer
    const cls06 = q.items.find((i) => i.rule === 'CLS-06' && i.seq === 1)!;
    expect(cls06.offers.length).toBeGreaterThan(0);
    expect(cls06.approve).toBeNull(); // REV-06: bulk approve never replaces the user's lost answer
    expect(q.answers.map((a) => a.day)).toEqual([null, '2026-01-05', '2026-01-05']); // newest first; the last is outside the data
  });
});

// A real pipeline run: the fixture's Timeline day plus one invented order gives a drive trip asked as CLS-09.
const orders = 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n'
  + '2026-03-02 07:00:00,2026-03-02 08:00:00,2026-03-02 08:20:00,Test Burger (00001),2,1500,Order Delivered\n';
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
let nextId = 0;
const newId = (): string => `id-${++nextId}`;

describe('REV-05 answers through the worker path (design 0027, section 5)', () => {
  beforeEach(async () => {
    addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'a'.repeat(64), importedAt: 1, bytes: enc(day) });
    addRawSource(vault, { kind: 'doordash', fileName: 'orders.csv', sha256: 'b'.repeat(64), importedAt: 2, bytes: enc(orders) });
    await startStorage(vault, work, 1000);
  });
  const cls09 = () => readQueue(vault, work).items.find((i) => i.rule === 'CLS-09')!;

  it('main path: the answer is stored, the recompute removes the item and the trip counts; undo brings it back', async () => {
    const item = cls09();
    expect(item.offers.length).toBe(13);
    expect(item.approve).toBeNull();
    const before = readQueue(vault, work);
    const personal = item.offers.find((o) => (o.value as { category: string }).category === 'personal')!;

    await applyAnswer(vault, work, 2000, newId, { computedAt: before.computedAt, put: [{ kind: personal.kind, value: personal.value }], remove: [] });
    const after = readQueue(vault, work);
    expect(after.items.some((i) => i.rule === 'CLS-09')).toBe(false);
    expect(after.computedAt).toBe(2000);
    expect(after.answers).toMatchObject([{ kind: 'categories', value: { category: 'personal' } }]);
    expect(readWorkDays(vault, work).days[0]!.totals.byCategory.personal).toBeGreaterThan(0);

    await applyAnswer(vault, work, 3000, newId, { computedAt: 2000, put: [], remove: [{ kind: 'categories', key: after.answers[0]!.key }] });
    expect(cls09().rule).toBe('CLS-09');
    expect(readQueue(vault, work).answers).toEqual([]);
  });

  it('Change replaces the answer: one row remains', async () => {
    const first = cls09().offers[0]!;
    const q = readQueue(vault, work);
    await applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: first.kind, value: first.value }], remove: [] });
    const row = readQueue(vault, work).answers[0]!;
    const other = { ...(first.value as object), category: 'personal' };
    await applyAnswer(vault, work, 3000, newId, { computedAt: 2000, put: [{ kind: 'categories', value: other }], remove: [{ kind: 'categories', key: row.key }] });
    expect(readQueue(vault, work).answers).toMatchObject([{ value: { category: 'personal' } }]);
  });

  it('FLX-01 (design 0036): Edit is remove plus put; exactly the new mark remains, the old one does not survive', async () => {
    const q = readQueue(vault, work);
    const old = { start: 1000, end: 2000 }, edited = { start: 1000, end: 3000 };
    await applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'flexMarks', value: old }], remove: [] });
    const row = readQueue(vault, work).answers.find((a) => a.kind === 'flexMarks')!;
    await applyAnswer(vault, work, 3000, newId, { computedAt: 2000, put: [{ kind: 'flexMarks', value: edited }], remove: [{ kind: 'flexMarks', key: row.key }] });
    expect(readQueue(vault, work).answers.filter((a) => a.kind === 'flexMarks').map((a) => a.value)).toEqual([edited]);
    await applyAnswer(vault, work, 4000, newId, { computedAt: 3000, put: [{ kind: 'flexMarks', value: edited }], remove: [{ kind: 'flexMarks', key: '1000/3000' }] }); // same range: stays
    expect(readQueue(vault, work).answers.filter((a) => a.kind === 'flexMarks')).toHaveLength(1);
    await expect(applyAnswer(vault, work, 5000, newId, { computedAt: 3000, put: [], remove: [{ kind: 'flexMarks', key: '1000/3000' }] })).rejects.toThrow(MSG_CHANGED);
    expect(readQueue(vault, work).answers.filter((a) => a.kind === 'flexMarks')).toHaveLength(1);
  });

  it('STO-02: the answer survives a recompute after a PIPELINE_VERSION change', async () => {
    const o = cls09().offers[0]!;
    await applyAnswer(vault, work, 2000, newId, { computedAt: 1000, put: [{ kind: o.kind, value: o.value }], remove: [] });
    work.exec({ sql: "UPDATE meta SET value = '0' WHERE key = 'pipeline_version'" });
    await startStorage(vault, work, 3000);
    expect(readQueue(vault, work).answers).toHaveLength(1);
    expect(readQueue(vault, work).items.map((i) => i.rule)).toEqual(['SEG-19']); // the CLS-09 item is gone; the order is delivered where it was picked up
  });

  it('SEG-19 (design 0085): both answers close the question, replace each other and add no miles', async () => {
    work.exec({ sql: "UPDATE meta SET value = '0' WHERE key = 'pipeline_version'" });
    await startStorage(vault, work, 3000);
    const drives = (): unknown[] => readItems(work).filter((i) => i.kind === 'trip').map((i) => [i.start, i.end, i.distance?.value]);
    const item = readQueue(vault, work).items.find((i) => i.rule === 'SEG-19')!, before = drives();
    expect(item.offers.map((o) => o.label)).toEqual(['No, I did not drive then (the customer was here, or the order was closed later)', 'Yes, a drive is missing (no miles are added)']);
    expect(item.approve).toBeNull(); // REV-06: no default
    for (const [k, note] of [[0, 'left as computed by your answer (SEG-19)'], [1, 'you said that a drive is missing here; its way is not known, so no miles are added']] as const) {
      const o = item.offers[k]!;
      await applyAnswer(vault, work, 4000 + k, newId, { computedAt: readQueue(vault, work).computedAt, put: [{ kind: o.kind, value: o.value }], remove: [] });
      const after = readQueue(vault, work);
      expect(after.items.some((i) => i.rule === 'SEG-19')).toBe(false);
      expect(after.answers).toHaveLength(1);
      expect(readItems(work).flatMap((i) => i.evidence.filter((e) => e.rule === 'REV-08').map((e) => e.note))).toEqual([note]);
      expect(drives()).toEqual(before);
    }
  });

  it('failure path: a stale computedAt or a wrong shape writes nothing and does not recompute', async () => {
    const o = cls09().offers[0]!;
    const rows = (): unknown => vault.selectObjects('SELECT * FROM answer');
    const bad = async (req: Parameters<typeof applyAnswer>[4], msg: RegExp): Promise<void> => {
      await expect(applyAnswer(vault, work, 9999, newId, req)).rejects.toThrow(msg);
      expect(rows()).toEqual([]);
      expect(work.selectValue("SELECT value FROM meta WHERE key = 'computed_at'")).toBe('1000');
    };
    await bad({ computedAt: 999, put: [{ kind: o.kind, value: o.value }], remove: [] }, new RegExp(MSG_CHANGED.replace('.', '\\.')));
    await bad({ computedAt: 1000, put: [{ kind: 'categories', value: { start: 1, end: 2, category: 'nonsense' } }], remove: [] }, /wrong shape/);
    await bad({ computedAt: 1000, put: [{ kind: 'categories', value: { ...(o.value as object), extra: 1 } }], remove: [] }, /wrong shape/);
    await bad({ computedAt: 1000, put: [{ kind: 'halts', value: {} }], remove: [] }, /not one this screen/); // design 0055: venues is written now, so a kind this screen still refuses stands in
    await bad({ computedAt: 1000, put: [o, { kind: 'drives', value: 5 }], remove: [] }, /not one this screen/);
    await bad({ computedAt: 1000, put: [], remove: [{ kind: 'categories', key: 5 }] }, /can remove/);
    await bad({ computedAt: 1000, put: [{ kind: 'labels', value: { kind: 'home', name: 'x'.repeat(201), center: { lat: 1, lng: 2 }, radius: 150 } }], remove: [] }, /wrong shape/);
  });

  it('several answers in one request are stored together, one per key, and recomputed once', async () => {
    writeSynthetic();
    const q = readQueue(vault, work);
    const approves = q.items.flatMap((i) => (i.approve ? [i.approve] : []));
    expect(approves).toHaveLength(4);
    const put = [...approves, approves[0]!].map((a) => ({ kind: a.kind, value: a.value })); // the same trip asked twice
    await applyAnswer(vault, work, 7000, newId, { computedAt: q.computedAt, put, remove: [] });
    expect(vault.selectValue('SELECT count(*) FROM answer')).toBe(4);
    expect(readQueue(vault, work).answers.every((a) => typeof a.savedAt === 'number')).toBe(true); // D-122
    expect(work.selectValue("SELECT value FROM meta WHERE key = 'computed_at'")).toBe('7000');
  });

  it('CLS-13 (D-52): a category put replaces the answer of its own trip and lost overlapping ones, never one that still matches another trip', async () => {
    const o = cls09().offers.find((x) => (x.value as { category: string }).category === 'personal')!;
    const { start, end } = o.value as { start: number; end: number };
    const m = 60_000;
    const cats = (): unknown[] => vault.selectObjects("SELECT json FROM answer WHERE kind = 'categories' ORDER BY seq").map((r) => JSON.parse(r.json as string).category);
    putAnswer(vault, 'categories', { start: start - m, end: end + m, category: 'delivery' }); // its own trip: replaced
    putAnswer(vault, 'categories', { start: start + 5 * m, end: end - 5 * m, category: 'refuel' }); // overlaps, matches no drive (lost): replaced
    putAnswer(vault, 'categories', { start: end + 3_600_000, end: end + 7_200_000, category: 'delivery' }); // elsewhere: stays
    putAnswer(vault, 'flexMarks', { start, end }); // another kind: stays
    await applyAnswer(vault, work, 2000, newId, { computedAt: 1000, put: [{ kind: o.kind, value: o.value }], remove: [] });
    expect(cats()).toEqual(['delivery', 'personal']);
    expect(vault.selectValue("SELECT count(*) FROM answer WHERE kind = 'flexMarks'")).toBe(1);
    // Two overlapping puts in one request: every delete runs before any put, so both are stored.
    const other = { start: start + 6 * m, end: end - 6 * m, category: 'personal' };
    await applyAnswer(vault, work, 3000, newId, { computedAt: 2000, put: [o, { kind: 'categories', value: other }], remove: [] });
    expect(cats()).toEqual(['delivery', 'personal', 'personal']);
    // A refused request deletes nothing.
    const bad = { kind: 'categories', value: { start, end, category: 'nonsense' } };
    await expect(applyAnswer(vault, work, 4000, newId, { computedAt: 3000, put: [o, bad], remove: [] })).rejects.toThrow(/wrong shape/);
    expect(cats()).toHaveLength(3);
  });

  it('CLS-13: a lost answer over two drives goes with the last of them answered, not the first (issue #447)', async () => {
    const lost = { start: at(5, 8), end: at(5, 12), category: 'personal' as const };
    const a = trip(at(5, 8), at(5, 9)), b = trip(at(5, 10), at(5, 11));
    const items = [stop(at(5, 0), at(5, 8)), a, stop(at(5, 9), at(5, 10)), b, stop(at(5, 11), at(5, 20))];
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
    const put = (t: Item) => ({ kind: 'categories' as const, value: { start: t.start, end: t.end, category: 'personal' } });
    const stored = (): string[] => readAnswers(vault, ['categories']).map((r) => r.key).sort();
    const key = (t: { start: number; end: number }): string => `${t.start}/${t.end}`;
    putAnswer(vault, 'categories', lost);
    await save(vault, work, 6000, newId, { computedAt: 5000, put: [put(a)], remove: [] });
    expect(stored()).toEqual([key(a), key(lost)].sort());
    await save(vault, work, 6000, newId, { computedAt: 5000, put: [put(b)], remove: [] });
    expect(stored()).toEqual([key(a), key(b)].sort());
    // Both drives follow older answers and ask about a newer lost one: the first reply keeps it for the second.
    putAnswer(vault, 'categories', lost);
    await save(vault, work, 6000, newId, { computedAt: 5000, put: [put(a)], remove: [] });
    expect(stored()).toEqual([key(a), key(b), key(lost)].sort());
    await save(vault, work, 6000, newId, { computedAt: 5000, put: [put(b)], remove: [] });
    expect(stored()).toEqual([key(a), key(b)].sort());
  });

  it('CLS-13 (D-52): a stored answer that still matches a drive survives a put over another range that overlaps it', async () => {
    const o = cls09().offers.find((x) => (x.value as { category: string }).category === 'personal')!;
    const { start } = o.value as { start: number };
    const m = 60_000;
    putAnswer(vault, 'categories', { ...(o.value as object), category: 'delivery' } as never); // matches the drive, so it is not lost
    // A put ending inside that drive but starting 10 min before it: it matches no trip of its own and overlaps the stored answer.
    const adjacent = { start: start - 10 * m, end: start + 5 * m, category: 'personal' };
    await applyAnswer(vault, work, 2000, newId, { computedAt: 1000, put: [{ kind: 'categories', value: adjacent }], remove: [] });
    expect(vault.selectObjects("SELECT json FROM answer WHERE kind = 'categories' ORDER BY seq").map((r) => JSON.parse(r.json as string).category)).toEqual(['delivery', 'personal']);
  });

  it('REV-08: a kept answer is stored by the worker with its source-fact key, and a bad one writes nothing', async () => {
    const value = { rule: 'CAN-05', start: 1000, end: 2000 };
    await applyAnswer(vault, work, 2000, newId, { computedAt: 1000, put: [{ kind: 'kept', value }], remove: [] });
    expect(vault.selectValue("SELECT key FROM answer WHERE kind = 'kept'")).toBe('CAN-05/1000/2000');
    expect(readQueue(vault, work).answers).toMatchObject([{ kind: 'kept', value }]);
    await expect(applyAnswer(vault, work, 3000, newId, { computedAt: 2000, put: [{ kind: 'kept', value: { ...value, rule: 'CLS-09' } }], remove: [] })).rejects.toThrow(/wrong shape/);
    expect(vault.selectValue('SELECT count(*) FROM answer')).toBe(1);
    await applyAnswer(vault, work, 4000, newId, { computedAt: 2000, put: [], remove: [{ kind: 'kept', key: 'CAN-05/1000/2000' }] });
    expect(vault.selectValue('SELECT count(*) FROM answer')).toBe(0);
  });

  it('LOC-01: a home label gets its id in the worker', async () => {
    const q = readQueue(vault, work);
    await applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'labels', value: { kind: 'home', name: 'Home', center: { lat: 1, lng: 2 }, radius: 150 } }], remove: [] });
    expect(vault.selectValue("SELECT key FROM answer WHERE kind = 'labels'")).toMatch(/^id-\d+$/);
  });

  describe('LOC-01, STO-16 (e): one home label per place (issue #291)', () => {
    const position = { lat: 41, lng: -91 };
    const home = (lat: number) => ({ kind: 'labels', value: { kind: 'home', name: 'Home', center: { lat, lng: -91 }, radius: 150 } });
    const loc01 = () => readQueue(vault, work).items.find((i) => i.rule === 'LOC-01')!;
    const send = (put: unknown[], remove: unknown[] = []) => save(vault, work, 9000, newId, { computedAt: 5000, put, remove });
    const labels = () => readAnswers(vault, ['labels']);
    beforeEach(() => { writeSynthetic([{ rule: 'LOC-01', question: 'home?', key: { start: at(5, 20), end: at(5, 21), position } }]); });

    it('Yes shows as not applied yet; a second Yes, read again from the vault, leaves one label; Undo removes it', async () => {
      expect(loc01().answered).toBeNull();
      const yes = loc01().offers[0]!;
      await send([yes]);
      const first = loc01().answered!;
      expect(first).toMatchObject({ kind: 'labels', pending: true, value: { center: position } });
      await send([loc01().offers[0]!]);
      expect(labels()).toHaveLength(1);
      await send([], [{ kind: first.kind, key: first.key }]); // the Undo of a page that read the first save still works
      expect(labels()).toEqual([]);
      expect(loc01().answered).toBeNull();
    });

    it('a home within 150 m is replaced; homes farther away stay (D-38), and do not answer the question', async () => {
      await send([home(41.0018)]); // 200 m
      expect(loc01().answered).toBeNull();
      await send([home(41)]);
      expect(labels()).toHaveLength(2);
      await send([home(40.9991)]); // 100 m from the second, 300 m from the first
      expect(labels().map((r) => (r.value as { center: { lat: number } }).center.lat).sort()).toEqual([40.9991, 41.0018]);
    });

    it('two homes stored by the bug can each be removed; another Yes leaves one', async () => {
      const twice = () => { for (const id of ['x', 'y']) putAnswer(vault, 'labels', { id, kind: 'home', name: 'Home', center: position, radius: 150 }); };
      twice();
      await send([], [{ kind: 'labels', key: 'x' }]);
      expect(labels().map((r) => r.key)).toEqual(['y']);
      expect(loc01().answered).toMatchObject({ key: 'y' });
      twice();
      await send([home(41)]);
      expect(labels()).toHaveLength(1);
    });

    const noAt = (lat: number) => ({ kind: 'notHome', value: { lat, lng: -91 } });
    const stored = () => readAnswers(vault, ['labels', 'notHome']);
    it('issue #297: Yes then No leaves only "not my home"; the item shows it as not applied yet', async () => {
      await send([loc01().offers[0]!]);
      await send([loc01().offers[1]!]);
      expect(stored()).toMatchObject([{ kind: 'notHome', value: position }]);
      expect(loc01().answered).toMatchObject({ kind: 'notHome', pending: true });
    });

    it('issue #297: No then Yes leaves only the home label; the item shows it as not applied yet', async () => {
      await send([loc01().offers[1]!]);
      await send([loc01().offers[0]!]);
      expect(stored()).toMatchObject([{ kind: 'labels', value: { center: position } }]);
      expect(loc01().answered).toMatchObject({ kind: 'labels', pending: true });
    });

    it('issue #297: the opposite answer is replaced within 150 m only; farther homes and other labels stay (D-38)', async () => {
      putAnswer(vault, 'labels', { id: 'st', kind: 'flex_station', name: 'Station', center: position, radius: 150 });
      await send([home(41.0018)]); // 200 m
      await send([home(40.9991)]); // 100 m
      await send([noAt(41)]);
      expect(stored().map((r) => r.kind)).toEqual(['notHome', 'labels', 'labels']);
      expect(labels().map((r) => (r.value as { center: { lat: number } }).center.lat)).toEqual([41.0018, 41]);
      await send([home(40.9982)]); // 200 m from the "no"
      expect(stored().filter((r) => r.kind === 'notHome')).toHaveLength(1);
      await send([home(40.9991)]); // 100 m from it
      expect(stored().filter((r) => r.kind === 'notHome')).toHaveLength(0);
    });

    it('a label of another kind at the same place stays', async () => {
      putAnswer(vault, 'labels', { id: 'st', kind: 'flex_station', name: 'Station', center: position, radius: 150 });
      expect(loc01().answered).toBeNull();
      await send([home(41)]);
      expect(labels()).toHaveLength(2);
    });
  });
});


describe('FLX-02, STO-02: "Yes" and "No" of a suggested block replace each other (issue #297)', () => {
  const flx = () => readQueue(vault, work).items.find((i) => i.rule === 'FLX-02')!;
  const send = (put: unknown[]) => save(vault, work, 9000, newId, { computedAt: 5000, put, remove: [] });
  const stored = () => readAnswers(vault, ['flexMarks', 'kept']);
  beforeEach(() => { writeSynthetic(); });

  it('the latest answer is the only one stored and the one the item shows, in both orders', async () => {
    const [yes, no] = flx().offers;
    await send([yes]);
    await send([no]);
    expect(stored()).toMatchObject([{ kind: 'kept', value: { rule: 'FLX-02' } }]);
    expect(flx().answered).toMatchObject({ kind: 'kept', pending: true });
    await send([yes]);
    expect(stored()).toMatchObject([{ kind: 'flexMarks', value: yes!.value }]);
    expect(flx().answered).toMatchObject({ kind: 'flexMarks', pending: true });
  });

  it('a mark of another range, and an answer of another rule with the same range, stay', async () => {
    const [yes, no] = flx().offers;
    const { start, end } = yes!.value as { start: number; end: number };
    putAnswer(vault, 'flexMarks', { start: start - 3_600_000, end });
    putAnswer(vault, 'kept', { rule: 'CAN-05', start, end });
    await send([no]);
    await send([yes]);
    expect(stored().map((r) => r.kind)).toEqual(['flexMarks', 'kept', 'flexMarks']);
  });

  describe('D-106 (issue #419): a block of another range is already marked there', () => {
    const H = 3_600_000;
    const tap = (o: Offer) => save(vault, work, 9000, newId, { computedAt: 5000, put: [{ kind: o.kind, value: o.value }], remove: o.remove ?? [] });
    let range: { start: number; end: number }, own: { start: number; end: number }, away: { start: number; end: number };
    beforeEach(() => {
      range = { start: flx().key.start, end: flx().key.end };
      own = { start: range.start - H, end: range.end };
      away = { start: range.end, end: range.end + H }; // only touches the suggestion
      putAnswer(vault, 'flexMarks', own);
      putAnswer(vault, 'flexMarks', away);
    });
    const marks = () => readAnswers(vault, ['flexMarks']).map((r) => r.value as { start: number; end: number }).sort((a, b) => a.start - b.start);

    it('the question names both ranges, has three answers and is left out of bulk approve', () => {
      const q = flx();
      const hm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
      expect(q.question).toContain(`should be ${hm(range.start)} - ${hm(range.end)}, not ${hm(own.start)} - ${hm(own.end)} as`);
      expect(q.offers.map((o) => o.label)).toEqual(['Yes, redefine it', 'No, leave it as it is', 'There is no Flex here at all, remove the existing one']);
      expect(q.approve).toBeNull();
      expect(q.answered).toBeNull();
    });

    it('"Yes" replaces the overlapping block; a block that only touches the range stays', async () => {
      await tap(flx().offers[0]!);
      expect(marks()).toEqual([range, away]);
      expect(flx()).toMatchObject({ answered: { kind: 'flexMarks', pending: true } });
      expect(flx().offers).toHaveLength(2);
    });

    it('"No, leave it" keeps every block and closes the question', async () => {
      await tap(flx().offers[1]!);
      expect(marks()).toEqual([own, away]);
      expect(flx().answered).toMatchObject({ kind: 'kept', pending: true });
    });

    it('"There is no Flex here" deletes every overlapping block and closes the question', async () => {
      putAnswer(vault, 'flexMarks', { start: range.start, end: range.end - 1 });
      expect(flx().offers[2]!.remove).toHaveLength(2);
      await tap(flx().offers[2]!);
      expect(marks()).toEqual([away]);
      expect(flx().answered).toMatchObject({ kind: 'kept', pending: true });
    });

    it('a "Yes" to a suggestion that covers another one answers both; "Yes" to both keeps both marks', async () => {
      const inner = { start: range.start + 60_000, end: range.end };
      const items = readItems(work);
      const from = items.findIndex((i) => i.reviews.some((r) => r.rule === 'FLX-02'));
      const next = items.findIndex((i, k) => k > from && i.kind === items[from]!.kind);
      items[next]!.reviews.push({ rule: 'FLX-02', question: 'q', key: inner });
      writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
      vault.exec("DELETE FROM answer WHERE kind = 'flexMarks'");
      const both = () => readQueue(vault, work).items.filter((i) => i.rule === 'FLX-02').sort((a, b) => a.key.start - b.key.start);
      const [outerYes, innerYes] = both().map((q) => q.approve!);
      await tap(outerYes!);
      expect(both()[1]).toMatchObject({ question: 'q', offers: [], approve: null, noAnswer: null, answered: { kind: 'flexMarks', value: range, pending: true } });
      await tap(innerYes!); // as bulk approve stores both
      expect(marks()).toHaveLength(2);
      expect(both().map((q) => [q.answered?.value, q.offers.length])).toEqual([[range, 2], [inner, 2]]);
    });

    it('a block marked by hand after "Yes" is still named, so the third answer removes both', async () => {
      await tap(flx().offers[0]!);
      putAnswer(vault, 'flexMarks', own);
      expect(flx()).toMatchObject({ answered: { kind: 'flexMarks', value: range }, approve: null });
      await tap(flx().offers[2]!);
      expect(marks()).toEqual([away]);
    });

    it('the reported case: a "Yes" edited to another range before the run is asked about, not ignored', async () => {
      await tap(flx().offers[0]!);
      const edited = { start: range.start, end: range.end + 60_000 };
      await save(vault, work, 9000, newId, { computedAt: 5000, put: [{ kind: 'flexMarks', value: edited }], remove: [{ kind: 'flexMarks', key: `${range.start}/${range.end}` }] });
      expect(flx().answered).toBeNull();
      await tap(flx().offers[2]!);
      expect(marks()).toEqual([away]);
    });
  });
});

describe('SRC-06 (e), REV-05, REV-06: the clock item in the queue (design 0039)', () => {
  const key = { epoch: 1_000_000, lat: 40, lng: -90 };
  const clockItem = (start: number, o: { reasons?: ('no-winner' | 'dropped-fixes')[]; proposalMs?: number | null } = {}) => ({
    rule: 'SRC-06', question: 'which offset?', key: { start, end: start + 3_600_000 },
    clock: { key, firstEpoch: 1_000_000, lastEpoch: 1_003_600, reasons: o.reasons ?? ['no-winner'], proposalMs: o.proposalMs === undefined ? 8 * 3_600_000 : o.proposalMs,
      fixes: 3600, dropped: 2, votes: 0, top: null, runnerUp: null, files: [{ fileId: ID_A, read: 3602, glitches: 2 }] },
  });
  const writeWithClock = (reviews: unknown[]): void => {
    const items = synthetic();
    const home = { homes: [{ id: 'home-1', name: 'Home', source: 'night_visits', evidence: [] }], warnings: [], reviews: [] };
    writeWork(work, { items, home, timeline: { unattached: [] }, clockReviews: reviews } as unknown as PipelineResult, [], PIPELINE_VERSION, 1000, [], new Map());
  };

  it('is listed with its day and week, offers the proposal, and is never approved in bulk', () => {
    addRawSource(vault, { kind: 'timeline', fileName: 'x.json', sha256: ID_A, importedAt: 1, bytes: new Uint8Array([1]) });
    writeWithClock([clockItem(at(5, 10))]);
    const q = readQueue(vault, work);
    const it1 = q.items.find((i) => i.clock !== undefined)!;
    expect(it1.day).toBe('2026-01-05');
    expect(q.weeks.reduce((n, w) => n + w.open, 0)).toBe(q.items.length - q.unplaced);
    expect(it1.approve).toBeNull();
    expect(it1.offers).toEqual([{ label: expect.stringMatching(/^Use \+8 h 00 min, as in the nearest recording \(the recording becomes Jan 12, 1970, \d\d:\d\d - \d\d:\d\d\)$/), kind: 'clock', value: { ...key, offsetMs: 8 * 3_600_000 } }]);
    expect(it1.evidence.map((e) => e.rule)).toEqual(Array(it1.evidence.length).fill('SRC-06'));
    expect(it1.evidence.some((e) => e.note.includes('camera file: x.json: 2 of 3602'))).toBe(true);
  });

  it('offers: no proposal gives the typed offset only; dropped-fixes keeps the computed offsets; both reasons offer the proposal', () => {
    writeWithClock([clockItem(at(5, 10), { proposalMs: null }), clockItem(at(6, 9), { reasons: ['dropped-fixes'] }), clockItem(at(6, 12), { reasons: ['no-winner', 'dropped-fixes'] })]);
    const [a, b, c] = readQueue(vault, work).items.filter((i) => i.clock !== undefined);
    expect(a!.offers).toEqual([]);
    expect(a!.noAnswer).toBeNull(); // the typed offset is its answer
    expect(a!.evidence.at(-1)!.note).toMatch(/^no proposal/);
    expect(b!.offers.map((o) => [o.label, (o.value as { offsetMs: unknown }).offsetMs])).toEqual([['Yes, use these times', null]]);
    expect(c!.offers.map((o) => (o.value as { offsetMs: unknown }).offsetMs)).toEqual([8 * 3_600_000]);
  });

  it('a period outside every work day is listed with no day and counted in unplaced; the SRC-06 overlap item still offers OK', () => {
    writeWithClock([clockItem(Date.UTC(2026, 2, 1)), { rule: 'SRC-06', question: 'overlap', key: { start: at(5, 10), end: at(5, 11) } }]);
    const q = readQueue(vault, work);
    expect(q.items.find((i) => i.clock !== undefined)!.day).toBeNull();
    expect(q.unplaced).toBe(1);
    const overlap = q.items.find((i) => i.rule === 'SRC-06' && i.clock === undefined)!;
    expect(overlap.offers.map((o) => o.label)).toEqual(['OK']);
  });

  it('putting the proposal stores a clock row; a wrong shape or an offset over 999 h writes nothing', async () => {
    writeWithClock([clockItem(at(5, 10))]);
    const q = readQueue(vault, work);
    const o = q.items.find((i) => i.clock !== undefined)!.offers[0]!;
    const rows = (): unknown => vault.selectObjects('SELECT * FROM answer');
    await expect(applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'clock', value: { ...key, offsetMs: '8' } }], remove: [] })).rejects.toThrow(/wrong shape/);
    await expect(applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'clock', value: { ...(o.value as object), extra: 1 } }], remove: [] })).rejects.toThrow(/wrong shape/);
    await expect(applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'clock', value: { ...key, offsetMs: 9e15 } }], remove: [] })).rejects.toThrow(/wrong shape/);
    expect(rows()).toEqual([]);
    await applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: o.kind, value: o.value }], remove: [] });
    // The period settling by this answer is a core test (pipeline.test.ts); this vault holds no dashcam file.
    expect(readQueue(vault, work).answers).toMatchObject([{ kind: 'clock', value: { offsetMs: 8 * 3_600_000 } }]);
  });

  it('a typed offset waiting on an item with no proposal is its answer, and the item is not open (STO-16 e, issue #441)', async () => {
    writeWithClock([clockItem(at(5, 10), { proposalMs: null })]);
    const q = readQueue(vault, work);
    const open = (x: typeof q): number => x.weeks.reduce((n, w) => n + w.open, 0) + x.unplaced;
    await save(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'clock', value: { ...key, offsetMs: -3_600_000 } }], remove: [] });
    const after = readQueue(vault, work);
    expect(after.items.find((i) => i.clock !== undefined)!.answered).toMatchObject({ kind: 'clock', value: { offsetMs: -3_600_000 }, pending: true });
    expect(open(after)).toBe(open(q) - 1);
  });

  it('an old null answer the period no longer honors is offered for Undo', () => {
    putAnswer(vault, 'clock', { ...key, offsetMs: null });
    writeWithClock([clockItem(at(5, 10))]);
    const item = readQueue(vault, work).items.find((i) => i.clock !== undefined)!;
    expect(item.undo).toMatchObject([{ kind: 'clock', value: { offsetMs: null } }]);
  });
});

describe('VEH-09, OUT-09, REV-05: the odometer interval item in the queue (design 0040)', () => {
  const MI = 1609.344;
  const car = { id: 'car', name: 'Blue car', ownership: 'owned' as const, inService: null, line34: null, line35: null, line36: null };
  const r1 = { id: 'r1', vehicle: 'car', at: Date.UTC(2026, 0, 1), miles: 1000, source: 'manual' as const, note: '' };
  const r2 = { id: 'r2', vehicle: 'car', at: Date.UTC(2026, 1, 1), miles: 1200, source: 'manual' as const, note: '' };
  const answer = { vehicle: 'car', from: r1.at, to: r2.at, answer: 'explained' as const };
  const key = answerKey('odometerIntervals', answer);
  beforeEach(() => {
    // One drive of 100 mi in the interval against 200 mi on the odometer: ratio 0.5, out of band.
    const drive = { ...trip(at(5, 9), at(5, 10)), distance: { value: 100 * MI, confidence: 1, evidence: [], source: 'line' }, vehicle: { value: 'car', confidence: 1, evidence: [] } } as unknown as Item;
    const items = [stop(at(5, 0), at(5, 9), true), drive, stop(at(5, 10), at(5, 12), true)];
    const home = { homes: [{ id: 'home-1', name: 'Home', source: 'night_visits', evidence: [] }], warnings: [], reviews: [] };
    writeWork(work, { items, home, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 1000, [], new Map());
    putAnswer(vault, 'vehicles', car);
    putAnswer(vault, 'odometer', r1);
    putAnswer(vault, 'odometer', r2);
  });
  const item = () => readQueue(vault, work).items.find((i) => i.rule === 'VEH-09');
  const provisional = (): boolean => readReport(vault, work).years.find((y) => y.year === 2026)!.adjusted.provisional;
  const put = (a: object, computedAt = 1000) => save(vault, work, 2000, newId, { computedAt, put: [{ kind: 'odometerIntervals', value: a }], remove: [] });

  it('lists one item with no work day, its offers and no approve; Explained stores the row without a recompute and clears the mark', async () => {
    const q = readQueue(vault, work);
    expect(q.items.filter((i) => i.rule === 'VEH-09')).toHaveLength(1);
    const it1 = item()!;
    expect(it1).toMatchObject({ day: null, seq: null, approve: null, undo: [], key: { start: r1.at, end: r2.at } });
    expect(it1.offers).toEqual([ // ratio 0.5 is below 0.75: both offers (D-63)
      { label: 'No, someone else drove', kind: 'odometerIntervals', value: answer },
      { label: 'Yes, my trips are missing here', kind: 'odometerIntervals', value: { ...answer, answer: 'computed' } }]);
    expect(it1.check).toBeUndefined();
    expect(it1.evidence.map((e) => e.note).join('\n')).toMatch(/odometer: 1,000 mi on .* to 1,200 mi on .*: 200 mi[\s\S]*measured: 100 mi in 1 drives of Blue car/);
    expect(q.unplaced).toBeGreaterThanOrEqual(1);
    expect(q.weeks.every((w) => w.open === 0)).toBe(true);
    expect(provisional()).toBe(true);
    await put(answer);
    expect(vault.selectValue("SELECT json FROM answer WHERE kind = 'odometerIntervals'")).toBe(JSON.stringify(answer));
    expect(work.selectValue("SELECT value FROM meta WHERE key = 'computed_at'")).toBe('1000'); // no recompute ran
    expect(item()).toBeUndefined();
    expect(provisional()).toBe(false);
    expect(readQueue(vault, work).answers).toMatchObject([{ kind: 'odometerIntervals', key, value: answer }]);
  });
  it('D-63: Not explained keeps the computed factor, ends the provisional mark and shows in Your answers; no item is left', async () => {
    const computed = { ...answer, answer: 'computed' as const };
    await put(computed);
    expect(readAnswers(vault, ['odometerIntervals']).map((r) => r.value)).toEqual([computed]);
    expect(item()).toBeUndefined();
    expect(provisional()).toBe(false);
    const rep = readReport(vault, work);
    expect(rep.intervals[0]).toMatchObject({ factor: 2, answer: 'computed', explained: false, inReview: false });
    expect(rep.years.find((y) => y.year === 2026)!.adjusted.business.miles).toBeCloseTo(200, 6); // 100 mi x factor 2
  });
  it('D-63: a high ratio has the one offer, and a computed put on it is refused with the vault unchanged', async () => {
    vault.exec({ sql: "DELETE FROM answer WHERE kind = 'odometer' AND key = 'r2'" });
    putAnswer(vault, 'odometer', { ...r2, miles: 1050 }); // odometer 50 mi, drives 100 mi: ratio 2
    expect(item()!.offers).toEqual([{ label: 'I checked, both are right', kind: 'odometerIntervals', value: answer }]);
    expect(item()!.check).toEqual({ day: '2026-01-05', seq: 1 }); // the link to its first drive
    const rows = (): number => vault.selectValue('SELECT count(*) FROM answer') as number;
    const before = rows();
    await expect(put({ ...answer, answer: 'computed' })).rejects.toThrow(/readings changed/);
    expect(readAnswers(vault, ['odometerIntervals'])).toEqual([]);
    expect(rows()).toBe(before);
    expect(provisional()).toBe(true);
  });
  it('the link skips a drive the interval does not count', () => {
    vault.exec({ sql: "DELETE FROM answer WHERE kind = 'odometer' AND key = 'r2'" });
    putAnswer(vault, 'odometer', { ...r2, miles: 1050 });
    const car = { value: 'car', confidence: 1, evidence: [] }, distance = { value: 100 * MI, confidence: 1, evidence: [], source: 'line' };
    const items = [stop(at(5, 0), at(5, 9), true), { ...trip(at(5, 9), at(5, 10)), distance: null, vehicle: car } as unknown as Item, stop(at(5, 10), at(5, 11), true), { ...trip(at(5, 11), at(5, 12)), distance, vehicle: car } as unknown as Item, stop(at(5, 12), at(5, 13), true)];
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 1000, [], new Map());
    expect(item()!.check).toMatchObject({ seq: 3 });
  });
  it('D-63: a stored computed answer on an interval that is no longer below 0.75 is stale and does not close the item', async () => {
    await put({ ...answer, answer: 'computed' });
    vault.exec({ sql: "DELETE FROM answer WHERE kind = 'odometer' AND key = 'r2'" });
    putAnswer(vault, 'odometer', { ...r2, miles: 1050 });
    const open = item()!;
    expect(open.offers).toHaveLength(1);
    expect(open.undo).toMatchObject([{ kind: 'odometerIntervals', key }]);
    expect(readQueue(vault, work).items.filter((i) => i.rule === 'VEH-09')).toHaveLength(1);
    expect(provisional()).toBe(true);
  });
  it('D-63: a stored computed answer on an interval now in band makes no item', async () => {
    await put({ ...answer, answer: 'computed' });
    vault.exec({ sql: "DELETE FROM answer WHERE kind = 'odometer' AND key = 'r2'" });
    putAnswer(vault, 'odometer', { ...r2, miles: 1110 }); // drives 100 / odometer 110: in band
    expect(item()).toBeUndefined();
    expect(provisional()).toBe(false);
  });
  it('D-63: an interval with no drive miles offers only "Someone else drove these miles"', async () => {
    vault.exec({ sql: "DELETE FROM answer WHERE kind = 'odometer' AND key = 'r1'" });
    putAnswer(vault, 'odometer', { ...r1, at: Date.UTC(2026, 0, 6) }); // after the drive: the interval holds none
    expect(item()!.offers).toEqual([{ label: 'Someone else drove these miles', kind: 'odometerIntervals', value: { ...answer, from: Date.UTC(2026, 0, 6) } }]);
  });
  it('security L2: a put for an interval that is not in review and not answered is refused', async () => {
    await expect(put({ ...answer, vehicle: 'no-car' })).rejects.toThrow(/readings changed/);
    vault.exec({ sql: "DELETE FROM answer WHERE kind = 'odometer' AND key = 'r2'" });
    putAnswer(vault, 'odometer', { ...r2, miles: 1110 }); // drives 100 / odometer 110: in band, no item
    expect(item()).toBeUndefined();
    await expect(put(answer)).rejects.toThrow(/readings changed/);
    expect(readAnswers(vault, ['odometerIntervals'])).toEqual([]);
  });
  it('deleting the second reading leaves one stale item with no offer whose Undo removes the row', async () => {
    await put(answer);
    vault.exec({ sql: "DELETE FROM answer WHERE kind = 'odometer' AND key = 'r2'" });
    const stale = item()!;
    expect(stale).toMatchObject({ day: null, offers: [], approve: null, undo: [{ kind: 'odometerIntervals', key }] });
    expect(stale.question).toMatch(/^The readings of Blue car changed, so your answer about .* no longer applies\.$/);
    await save(vault, work, 3000, newId, { computedAt: 1000, put: [], remove: [{ kind: 'odometerIntervals', key }] });
    expect(item()).toBeUndefined();
    expect(readAnswers(vault, ['odometerIntervals'])).toEqual([]);
  });
  it('refuses a put whose readings are no longer in a row, a wrong answer value or from >= to, and the vault stays as it was', async () => {
    vault.exec({ sql: "DELETE FROM answer WHERE kind = 'odometer' AND key = 'r2'" });
    const rows = vault.selectValue('SELECT count(*) FROM answer');
    await expect(put(answer)).rejects.toThrow(/readings changed/);
    expect(vault.selectValue('SELECT count(*) FROM answer')).toBe(rows);
    putAnswer(vault, 'odometer', r2);
    putAnswer(vault, 'odometer', { ...r2, id: 'r3', at: r1.at + 1000, miles: 1100 }); // a reading between: r1 and r2 are no longer in a row
    await expect(put(answer)).rejects.toThrow(/readings changed/);
    await expect(put({ ...answer, answer: 'yes' })).rejects.toThrow(/wrong shape/);
    await expect(put({ ...answer, from: answer.to })).rejects.toThrow(/wrong shape/);
    expect(readAnswers(vault, ['odometerIntervals'])).toEqual([]);
  });
});

describe('VEH-09 "Another vehicle" for a round trip (design 0087)', () => {
  const MI = 1609.344;
  const car = { id: 'car', name: 'Blue car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null };
  const months = [0, 1, 2, 3, 4].map((m) => Date.UTC(2026, m, 1));
  const own = { value: 'car', confidence: 1, evidence: [] };
  const drive = (start: number, end: number, mi: number): Item => ({ ...trip(start, end), vehicle: own, distance: { value: mi * MI, confidence: 1, evidence: [], source: 'line' } }) as unknown as Item;
  const halt = (start: number, end: number, lat: number): Item => ({ ...stop(start, end), position: { value: { lat, lng: -90 }, confidence: 1, evidence: [], source: 'visit' } }) as unknown as Item;
  const HOUR = 3_600_000;
  /** Drives of an hour with stops of an hour between, from a stop at latitude 40. */
  const chain = (start: number, legs: [mi: number, lat: number][]): Item[] => [halt(start - HOUR, start, 40), ...legs.flatMap(([mi, lat], i) => [drive(start + 2 * i * HOUR, start + (2 * i + 1) * HOUR, mi), halt(start + (2 * i + 1) * HOUR, start + (2 * i + 2) * HOUR, lat)])];
  const april = Date.UTC(2026, 3, 10);
  /** Out from home over the lot; the loop from the lot (60 mi) and the one from home (61 mi) both fit 60 extra miles. */
  const items = [...[0, 1, 2].flatMap((m) => chain(Date.UTC(2026, m, 10), [[196, 41]])), ...chain(april, [[0.5, 40.1], [30, 40.3], [30, 40.1], [0.5, 40]]), ...chain(Date.UTC(2026, 3, 12), [[195, 41]])];
  const lot = { start: april + 2 * HOUR, end: april + 5 * HOUR, vehicle: 'other' }, home = { start: april, end: april + 7 * HOUR, vehicle: 'other' };
  const veh09 = () => readQueue(vault, work).items.find((i) => i.rule === 'VEH-09')!;
  const press = (o: Offer) => save(vault, work, 2000, () => 'id', { computedAt: 1000, put: [o], remove: o.remove ?? [] });
  const saved = () => readAnswers(vault, ['tripVehicles']).map((r) => r.value);
  beforeEach(() => {
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 1000, [], new Map());
    putAnswer(vault, 'vehicles', car as never);
    months.forEach((at, i) => putAnswer(vault, 'odometer', { id: `r${i}`, vehicle: 'car', at, miles: 1000 + i * 200, source: 'manual', note: '' }));
  });

  it('offers each round trip, closest first, with links and no default; the odometer answer stays', () => {
    const q = veh09();
    expect(q.offers.map((o) => o.label)).toEqual(['Another vehicle: Apr 10, 2026, 02:00 - 05:00 (2 drives, 60.0 mi)', 'Another vehicle: Apr 10, 2026, 00:00 - 07:00 (4 drives, 61.0 mi)', 'I checked, both are right']);
    expect(q.offers.map((o) => o.value)).toMatchObject([lot, home, { answer: 'explained' }]);
    expect(q.approve).toBeNull();
    expect(q.stops!.map((s) => s.at)).toEqual([home.start, lot.start]);
    expect(q.question).not.toMatch(/already ha/);
    expect(q.evidence.map((e) => e.note).join('\n')).toMatch(/usual ratio of Blue car: 0\.98 \(the median of 3 other intervals\), so about 60 mi are extra/);
  });
  it('a second choice before the next run leaves one answer, and "both are right" leaves none', async () => {
    await press(veh09().offers[0]!);
    expect(veh09().answered).toMatchObject({ kind: 'tripVehicles', value: lot });
    await press(veh09().offers[1]!);
    expect(saved()).toEqual([home]);
    expect(veh09().offers[2]!.label).toBe('I checked, both are right (takes back "Another vehicle": those miles count again)');
    await press(veh09().offers[2]!);
    expect(saved()).toEqual([]);
    expect(veh09()).toBeUndefined();
  });
  it('keeps an answer for the user\'s own car over the same range', async () => {
    putAnswer(vault, 'tripVehicles', { ...home, vehicle: 'car' });
    await press(veh09().offers[0]!);
    expect(saved()).toHaveLength(2);
  });
  it('says that a drive answered since the last run keeps its answer', () => {
    putAnswer(vault, 'tripVehicles', { start: lot.start, end: lot.start + HOUR, vehicle: 'car' });
    expect(veh09().offers[0]!.label).toBe('Another vehicle: Apr 10, 2026, 02:00 - 05:00 (2 drives, 60.0 mi; 1 of them keeps your own answer)');
  });
  it('once the answer is applied, its miles are out of the totals and the interval asks nothing', async () => {
    const miles = () => readReport(vault, work).years.find((y) => y.year === 2026)!.drive.miles;
    expect(miles()).toBeCloseTo(3 * 196 + 61 + 195, 6);
    await press(veh09().offers[0]!);
    const { items: after } = assignVehicles(items, { vehicles: [car as never], periods: [], defaults: [] }, { timeZone: 'UTC', orderTimes: [], blocks: [], dashcam: [] }, saved() as TripVehicleAnswer[]);
    writeWork(work, { items: after, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 3000, [], new Map());
    expect(miles()).toBeCloseTo(3 * 196 + 1 + 195, 6);
    expect(veh09()).toBeUndefined();
  });
});

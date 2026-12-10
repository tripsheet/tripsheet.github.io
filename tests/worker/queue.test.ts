import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { PIPELINE_VERSION, type PipelineResult } from '../../src/core/pipeline';
import { clearDrive } from '../../src/core/report';
import type { Item } from '../../src/core/segment';
import { addRawSource, migrateVault, putAnswer } from '../../src/storage/vault';
import { writeWork } from '../../src/storage/work';
import { readItems, readWorkDays } from '../../src/worker/days';
import { applyAnswer, MSG_CHANGED, readQueue } from '../../src/worker/queue';
import { recompute, startStorage } from '../../src/worker/recompute';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';

/** UTC, January 2026: day of month, hour. */
const at = (d: number, h: number): number => Date.UTC(2026, 0, d, h);
const stop = (start: number, end: number, home = false): Item => ({
  kind: 'stop', start, end, type: { value: home ? 'home' : 'venue', confidence: 1, evidence: [], place: home ? 'home-1' : null },
  position: { value: { lat: 40, lng: -90 }, confidence: 1, evidence: [], source: 'dashcam_fix' }, events: [], reviews: [], confidence: 1, evidence: [],
}) as unknown as Item;
const trip = (start: number, end: number, o: { category?: string; rules?: string[]; files?: string[] } = {}): Item => ({
  kind: 'trip', start, end, mode: 'drive', parts: [], awaiting: null,
  category: { value: o.category ?? 'delivery', confidence: 1, evidence: [{ rule: 'CLS-08', note: 'n' }] },
  distance: { value: 1000, confidence: 1, evidence: [], source: 'line' },
  reviews: (o.rules ?? []).map((rule) => ({ rule, question: `q ${rule}`, key: { start, end }, ...(o.files ? { files: o.files } : {}) })),
  confidence: 1, evidence: [],
}) as unknown as Item;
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
    { category: 'personal', rules: ['CLS-06'] },        // approve: personal
    { category: 'unknown', rules: ['FLX-03'] },         // category buttons, no approve
    { category: 'cancelled_order', rules: ['REV-02'] }, // approve defined by rule, but the computed category is not approvable
    { rules: ['SEG-09'] },                              // Q1: no answer defined
    { rules: ['SEG-12'] },
    { rules: ['SRC-07'], files: [ID_A, ID_B] },
  ];
  const items: Item[] = [stop(at(5, 0), at(5, 8), true)];
  rules.forEach((o, i) => items.push(trip(at(5, 8 + i), at(5, 9 + i), o), stop(at(5, 9 + i), at(5, 9 + i))));
  items.push(trip(at(5, 14), at(5, 16)), stop(at(5, 16), at(6, 8), true), trip(at(6, 8), at(6, 9), { category: 'personal', rules: ['CLS-12'] }), stop(at(6, 9), at(6, 10)));
  return items;
}
function writeSynthetic(others: unknown[] = []): Item[] {
  const items = synthetic();
  const home = { homes: [{ id: 'home-1', name: 'Home', source: 'night_visits', evidence: [{ rule: 'LOC-01', note: 'night' }] }], warnings: [], reviews: others };
  writeWork(work, { items, home, timeline: { registry: { reviews: [] }, unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
  return items;
}

describe('REV-05, REV-06 the queue (design 0027, item table)', () => {
  it('offers exactly the answers each rule defines; approve only where it is defined and the computed category counts', () => {
    addRawSource(vault, { kind: 'timeline', fileName: 'phone.json', sha256: ID_A, importedAt: Date.UTC(2026, 0, 2), bytes: new Uint8Array([1]) });
    writeSynthetic([{ rule: 'LOC-01', question: 'home?', key: { start: at(5, 20), end: at(5, 21), position: { lat: 41, lng: -91 } } }]);
    const q = readQueue(vault, work);
    const by = (rule: string) => q.items.find((i) => i.rule === rule)!;

    const cls06 = by('CLS-06');
    expect(cls06.approve).toMatchObject({ kind: 'categories', label: 'Keep: personal', value: { category: 'personal', start: at(5, 8), end: at(5, 9) } });
    expect(cls06.offers[0]).toBe(cls06.approve); // "Keep" first
    const cats = cls06.offers.map((o) => (o.value as { category: string }).category);
    expect(cats).toHaveLength(13); // keep + the twelve; unknown and cancelled_order are not offered (Q2)
    expect(cats).not.toContain('unknown');
    expect(cats).not.toContain('cancelled_order');

    expect(by('FLX-03').offers.length).toBe(12);
    expect(by('FLX-03').approve).toBeNull();
    expect(by('REV-02').approve).toBeNull(); // computed cancelled_order: not approved (Q2)
    expect(by('REV-02').offers.length).toBe(12);

    // Q1: no answer defined, so nothing to tap and nothing to approve.
    expect(by('SEG-09')).toMatchObject({ offers: [], approve: null });

    expect(by('SEG-12').offers.map((o) => [o.kind, (o.value as { answer: string }).answer])).toEqual([['drives', 'own_car'], ['drives', 'taxi'], ['drives', 'other']]);
    expect(by('SRC-07').offers.map((o) => [o.kind, o.label, (o.value as { fileId: string }).fileId])).toEqual([
      ['stretches', 'phone.json, imported 2026-01-02', ID_A], ['stretches', `File ${ID_B.slice(0, 8)}`, ID_B],
    ]);
    expect(by('SRC-07').approve).toBeNull();

    const loc = by('LOC-01');
    expect(loc).toMatchObject({ seq: null, approve: null, evidence: [{ rule: 'LOC-01', note: 'night' }] });
    expect(loc.offers.map((o) => o.kind)).toEqual(['labels', 'notHome']);
  });

  it('bulk approve covers only approve-eligible items: SEG-09, FLX-03, SEG-12, SRC-07 and LOC-01 stay', () => {
    writeSynthetic();
    const q = readQueue(vault, work);
    const approved = q.items.filter((i) => i.approve !== null).map((i) => i.rule);
    expect(approved).toEqual(['CLS-06', 'CLS-12']);
    expect(q.items.map((i) => i.rule)).toContain('SEG-09');
  });

  it('items know their work day; weekly open counts add up to the open items', () => {
    writeSynthetic();
    const q = readQueue(vault, work);
    expect(q.items.map((i) => [i.rule, i.day])).toEqual([
      ['CLS-06', '2026-01-05'], ['FLX-03', '2026-01-05'], ['REV-02', '2026-01-05'], ['SEG-09', '2026-01-05'],
      ['SEG-12', '2026-01-05'], ['SRC-07', '2026-01-05'], ['CLS-12', '2026-01-06'],
    ]);
    expect(q.weeks).toEqual([{ week: '2026-W02', monday: '2026-01-05', open: 7 }]);
    expect(q.weeks.reduce((n, w) => n + w.open, 0)).toBe(q.items.length);
    expect(readWorkDays(vault, work).weeks[0]!.reviews).toBe(7);
  });

  it('D-27, REV-05: trips with an open item are not clear, and a CLS-13 item lists only the lost answer to undo (Q3)', () => {
    writeSynthetic();
    expect(readItems(work).filter(clearDrive).map((t) => t.start)).toEqual([at(5, 14)]);
    const m = 60_000;
    putAnswer(vault, 'categories', { start: at(5, 8), end: at(5, 8) + 30 * m, category: 'delivery' }); // lost: matches no drive
    putAnswer(vault, 'categories', { start: at(5, 9) - m, end: at(5, 10) + m, category: 'personal' }); // still matches the next trip
    putAnswer(vault, 'categories', { start: at(9, 8), end: at(9, 9), category: 'delivery' }); // lost, outside the data
    work.exec({ sql: 'UPDATE item SET json = ? WHERE seq = 1', bind: [JSON.stringify(trip(at(5, 8), at(5, 9), { category: 'personal', rules: ['CLS-13', 'CLS-06'] }))] });
    const q = readQueue(vault, work);
    const lost = q.items.find((i) => i.rule === 'CLS-13')!;
    expect(lost.undo.map((u) => u.key)).toEqual([`${at(5, 8)}/${at(5, 8) + 30 * m}`]);
    // Q3 (open): no category answer and no approve on a trip with a lost answer, from any rule.
    expect(lost).toMatchObject({ offers: [], approve: null });
    expect(q.items.find((i) => i.rule === 'CLS-06' && i.seq === 1)).toMatchObject({ offers: [], approve: null });
    expect(q.answers.map((a) => a.day)).toEqual([null, '2026-01-05', '2026-01-05']); // newest first; the last is outside the data
  });
});

// A real pipeline run: the fixture's Timeline day plus one invented order gives a drive trip asked as CLS-09.
const orders = 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n'
  + '2026-03-02 07:00:00,2026-03-02 08:00:00,2026-03-02 08:20:00,Test Burger (00001),2,1500,Order Delivered\n';
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const open = (): number => readQueue(vault, work).items.length;
let nextId = 0;
const newId = (): string => `id-${++nextId}`;

describe('REV-05 answers through the worker path (design 0027, section 5)', () => {
  beforeEach(() => {
    addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'a'.repeat(64), importedAt: 1, bytes: enc(day) });
    addRawSource(vault, { kind: 'doordash', fileName: 'orders.csv', sha256: 'b'.repeat(64), importedAt: 2, bytes: enc(orders) });
    startStorage(vault, work, 1000);
  });
  const cls09 = () => readQueue(vault, work).items.find((i) => i.rule === 'CLS-09')!;

  it('main path: the answer is stored, the recompute removes the item and the trip counts; undo brings it back', () => {
    const item = cls09();
    expect(item.offers.length).toBe(12);
    expect(item.approve).toBeNull();
    const before = readQueue(vault, work);
    const personal = item.offers.find((o) => (o.value as { category: string }).category === 'personal')!;

    applyAnswer(vault, work, 2000, newId, { computedAt: before.computedAt, put: [{ kind: personal.kind, value: personal.value }], remove: [] });
    const after = readQueue(vault, work);
    expect(after.items.some((i) => i.rule === 'CLS-09')).toBe(false);
    expect(after.computedAt).toBe(2000);
    expect(after.answers).toMatchObject([{ kind: 'categories', value: { category: 'personal' } }]);
    expect(readWorkDays(vault, work).days[0]!.totals.byCategory.personal).toBeGreaterThan(0);

    applyAnswer(vault, work, 3000, newId, { computedAt: 2000, put: [], remove: [{ kind: 'categories', key: after.answers[0]!.key }] });
    expect(cls09().rule).toBe('CLS-09');
    expect(readQueue(vault, work).answers).toEqual([]);
  });

  it('Change replaces the answer: one row remains', () => {
    const first = cls09().offers[0]!;
    const q = readQueue(vault, work);
    applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: first.kind, value: first.value }], remove: [] });
    const row = readQueue(vault, work).answers[0]!;
    const other = { ...(first.value as object), category: 'personal' };
    applyAnswer(vault, work, 3000, newId, { computedAt: 2000, put: [{ kind: 'categories', value: other }], remove: [{ kind: 'categories', key: row.key }] });
    expect(readQueue(vault, work).answers).toMatchObject([{ value: { category: 'personal' } }]);
  });

  it('STO-02: the answer survives a recompute after a PIPELINE_VERSION change', () => {
    const o = cls09().offers[0]!;
    applyAnswer(vault, work, 2000, newId, { computedAt: 1000, put: [{ kind: o.kind, value: o.value }], remove: [] });
    work.exec({ sql: "UPDATE meta SET value = '0' WHERE key = 'pipeline_version'" });
    startStorage(vault, work, 3000);
    expect(readQueue(vault, work).answers).toHaveLength(1);
    expect(open()).toBe(0);
  });

  it('failure path: a stale computedAt or a wrong shape writes nothing and does not recompute', () => {
    const o = cls09().offers[0]!;
    const rows = (): unknown => vault.selectObjects('SELECT * FROM answer');
    const bad = (req: Parameters<typeof applyAnswer>[4], msg: RegExp): void => {
      expect(() => applyAnswer(vault, work, 9999, newId, req)).toThrow(msg);
      expect(rows()).toEqual([]);
      expect(work.selectValue("SELECT value FROM meta WHERE key = 'computed_at'")).toBe('1000');
    };
    bad({ computedAt: 999, put: [{ kind: o.kind, value: o.value }], remove: [] }, new RegExp(MSG_CHANGED.replace('.', '\\.')));
    bad({ computedAt: 1000, put: [{ kind: 'categories', value: { start: 1, end: 2, category: 'nonsense' } }], remove: [] }, /wrong shape/);
    bad({ computedAt: 1000, put: [{ kind: 'categories', value: { ...(o.value as object), extra: 1 } }], remove: [] }, /wrong shape/);
    bad({ computedAt: 1000, put: [{ kind: 'gas', value: {} }], remove: [] }, /not one this screen/);
    bad({ computedAt: 1000, put: [o, { kind: 'drives', value: 5 }], remove: [] }, /not one this screen/);
    bad({ computedAt: 1000, put: [], remove: [{ kind: 'categories', key: 5 }] }, /can remove/);
    bad({ computedAt: 1000, put: [{ kind: 'labels', value: { kind: 'home', name: 'x'.repeat(201), center: { lat: 1, lng: 2 }, radius: 150 } }], remove: [] }, /wrong shape/);
  });

  it('REV-06: bulk approve stores every approve in one request and recomputes once', () => {
    writeSynthetic();
    const q = readQueue(vault, work);
    const approves = q.items.flatMap((i) => (i.approve ? [i.approve] : []));
    expect(approves).toHaveLength(2);
    const put = [...approves, approves[0]!].map((a) => ({ kind: a.kind, value: a.value })); // the same trip asked twice
    applyAnswer(vault, work, 7000, newId, { computedAt: q.computedAt, put, remove: [] });
    expect(vault.selectValue('SELECT count(*) FROM answer')).toBe(2);
    expect(work.selectValue("SELECT value FROM meta WHERE key = 'computed_at'")).toBe('7000');
  });

  it('LOC-01: a home label gets its id in the worker', () => {
    const q = readQueue(vault, work);
    applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'labels', value: { kind: 'home', name: 'Home', center: { lat: 1, lng: 2 }, radius: 150 } }], remove: [] });
    expect(vault.selectValue("SELECT key FROM answer WHERE kind = 'labels'")).toMatch(/^id-\d+$/);
  });
});


// REV-07 (a), (b) in the review queue (design 0019; REV-05, REV-06): Keep, change, Undo, and Keep written in place.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Item, Review, Trip } from '../../src/core/segment';
import { addRawSource, migrateVault, putAnswer, readAnswers } from '../../src/storage/vault';
import { applyAnswer, buildQueue, readQueue, type QueueInput } from '../../src/worker/queue';
import { recompute } from '../../src/worker/recompute';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw'; // one drive on 2026-03-02 (UTC)

const H = 3_600_000;
const T0 = Date.UTC(2026, 2, 5);
const trip = (reviews: Review[]): Item => ({
  kind: 'trip', start: T0, end: T0 + H, mode: 'drive', parts: [], awaiting: null, category: { value: 'personal', confidence: 1, evidence: [] }, chain: null, vehicle: null,
  distance: { value: 1000, confidence: 1, evidence: [], source: 'line' }, reviews, confidence: 1, evidence: [],
}) as unknown as Item;
const stop = { kind: 'stop', start: T0 - H, end: T0, reviews: [], evidence: [], type: { evidence: [] }, position: { evidence: [] } } as unknown as Item;
const input = (items: Item[], stored: QueueInput['stored']): QueueInput => ({
  computedAt: 1, timeZone: 'UTC', items, others: [], homeEvidence: [],
  days: [{ key: '2026-03-05', date: '2026-03-05', opened: 'start', first: 0, last: items.length - 1, start: 0, end: 0, stops: 0, trips: 0, reviews: 0, totals: { byCategory: {}, inReview: { trips: 0, meters: 0 }, notCounted: 0 } }],
  weeks: [], stored, sources: new Map(), vehicles: [], periods: [],
});

describe('REV-07 offers (REV-05, REV-06)', () => {
  it('a category item: Keep (kept facts joined), the computed category next, the rest; no approve; Undo of the answer', () => {
    const a = { start: T0, end: T0 + H, category: 'personal' as const, keptFacts: ['order:o0'] };
    const r: Review = { rule: 'REV-07', question: 'keep?', key: { start: a.start, end: a.end }, facts: ['order:o0', 'order:o1'], about: { kind: 'categories', value: a }, computed: 'delivery' };
    const q = buildQueue(input([stop, trip([r])], [{ kind: 'categories', key: `${a.start}/${a.end}`, value: a }]));
    const i = q.items[0]!;
    expect(i.approve).toBeNull();
    expect(i.offers.slice(0, 2).map((o) => [o.label, o.value])).toEqual([
      ['Yes, keep personal (not business)', { ...a, keptFacts: ['order:o0', 'order:o1'] }],
      ['No, it was delivery (business)', { start: a.start, end: a.end, category: 'delivery' }],
    ]);
    const cats = i.offers.slice(1).map((o) => (o.value as { category: string }).category);
    expect(cats).not.toContain('personal');
    expect(cats).not.toContain('unknown');
    expect(i.undo).toHaveLength(1);
  });
  it('a drive item: Keep, then the two other SEG-12 answers', () => {
    const a = { start: T0, end: T0 + H, answer: 'own_car' as const };
    const f = `dashcam:${'a'.repeat(64)}`;
    const r: Review = { rule: 'REV-07', question: 'keep?', key: { start: a.start, end: a.end }, facts: [f], about: { kind: 'drives', value: a }, computed: null };
    const i = buildQueue(input([stop, trip([r])], [])).items[0]!;
    expect(i.offers.map((o) => o.label)).toEqual(['Yes, keep my own car', 'No, it was a taxi or ride-share (no miles)', 'No, it was another vehicle, or on foot (no miles)']);
    expect(i.offers.map((o) => (o.value as { answer: string }).answer)).toEqual(['own_car', 'taxi', 'other']);
    expect(i.offers[0]!.value).toEqual({ ...a, keptFacts: [f] });
  });
});

it('REV-07 (c), D-95: keeping an answer that covers less than half of the recorded drive says that the drive stays the car\'s, and stores the same', () => {
  const a = { start: T0, end: T0 + H, answer: 'taxi' as const };
  const r = (ask?: 'part'): Review => ({ rule: 'REV-07', question: 'q', key: { start: a.start, end: a.end }, facts: ['dashcam:x'], about: { kind: 'drives', value: a }, computed: 'own_car', ...(ask ? { ask } : {}) });
  const [part, whole] = (['part', undefined] as const).map((ask) => buildQueue(input([stop, trip([r(ask)])], [])).items[0]!.offers[0]!);
  expect([part!.label, whole!.label]).toEqual(["OK, the recorded drive stays my car's", 'Yes, keep a taxi (no miles)']);
  expect(part!.value).toEqual(whole!.value);
});

describe('REV-07 Keep is written in place', () => {
  let vault: Database, work: Database;
  beforeEach(async () => {
    vault = await memoryDb(); work = await memoryDb();
    migrateVault(vault);
    vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
    addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'a'.repeat(64), importedAt: 1, bytes: new TextEncoder().encode(day) });
    await recompute(vault, work, 1000);
  });
  const drive = (): Trip => (work.selectValues('SELECT json FROM item ORDER BY seq').map((j) => JSON.parse(j as string) as Item)
    .find((i): i is Trip => i.kind === 'trip' && i.mode === 'drive'))!;
  const seqs = (): unknown[] => vault.selectObjects("SELECT seq, key, json FROM answer WHERE kind = 'categories' ORDER BY seq");

  it('a category Keep keeps the row and its seq and deletes no overlapping lost answer; a change starts with no kept facts', async () => {
    const t = drive();
    putAnswer(vault, 'categories', { start: t.start - H, end: t.start - H / 2, category: 'personal' }); // lost, overlaps nothing it would replace
    putAnswer(vault, 'categories', { start: t.start, end: t.end, category: 'personal' });
    await recompute(vault, work, 1500);
    const before = seqs() as { seq: number; key: string }[];
    let q = readQueue(vault, work);
    await applyAnswer(vault, work, 2000, () => 'x', { computedAt: q.computedAt, put: [{ kind: 'categories', value: { start: t.start, end: t.end, category: 'personal', keptFacts: ['order:o9'] } }], remove: [] });
    const after = seqs() as { seq: number; key: string; json: string }[];
    expect(after.map((r) => [r.seq, r.key])).toEqual(before.map((r) => [r.seq, r.key]));
    expect(JSON.parse(after.at(-1)!.json)).toMatchObject({ category: 'personal', keptFacts: ['order:o9'] });
    q = readQueue(vault, work);
    await applyAnswer(vault, work, 3000, () => 'x', { computedAt: q.computedAt, put: [{ kind: 'categories', value: { start: t.start, end: t.end, category: 'delivery' } }], remove: [] });
    expect(readAnswers(vault, ['categories']).map((r) => r.value)).toContainEqual({ start: t.start, end: t.end, category: 'delivery' });
  });
  it('a drive Keep keeps the row and its seq', async () => {
    const t = drive();
    putAnswer(vault, 'drives', { start: t.start, end: t.end, answer: 'own_car' });
    putAnswer(vault, 'categories', { start: t.start, end: t.end, category: 'personal' }); // saved later
    const order = (): string[] => vault.selectValues('SELECT kind FROM answer ORDER BY seq') as string[];
    const before = order();
    const F = `dashcam:${'c'.repeat(64)}`;
    await applyAnswer(vault, work, 2000, () => 'x', { computedAt: readQueue(vault, work).computedAt, put: [{ kind: 'drives', value: { start: t.start, end: t.end, answer: 'own_car', keptFacts: [F] } }], remove: [] });
    expect(order()).toEqual(before);
    expect(readAnswers(vault, ['drives']).map((r) => r.value)).toEqual([{ start: t.start, end: t.end, answer: 'own_car', keptFacts: [F] }]);
  });
});

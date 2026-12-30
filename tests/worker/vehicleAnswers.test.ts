// VEH-03 (a), VEH-04, REV-07 (c) in the review queue (design 0033) and the day view (design 0038): offers, one item per key, and the answer write.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Item, Review, Trip } from '../../src/core/segment';
import type { Vehicle } from '../../src/core/vehicles';
import { addRawSource, migrateVault, putAnswer, readAnswers } from '../../src/storage/vault';
import { buildQueue, applyAnswer as save, readQueue, type QueueInput } from '../../src/worker/queue';
import type { StorageStatus } from '../../src/worker/protocol';
import { recompute } from '../../src/worker/recompute';
import { readWorkDay, readWorkDays } from '../../src/worker/days';
import { memoryDb } from '../helpers/memoryDb';

/** STO-16: a save runs nothing; these tests look at the results it leads to, so the run that applies the answers follows it. */
const applyAnswer = async (...a: Parameters<typeof save>): Promise<StorageStatus> => { await save(...a); return recompute(a[0], a[1], a[2]); };
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw'; // one drive on 2026-03-02 (UTC)

const car = (id: string): Vehicle => ({ id, name: `Car ${id}`, ownership: 'owned', inService: null, line34: null, line35: null, line36: null });
const H = 3_600_000;
const T0 = Date.UTC(2026, 2, 5);
const trip = (i: number, reviews: Review[]): Item => ({
  kind: 'trip', start: T0 + i * 2 * H, end: T0 + i * 2 * H + H, mode: 'drive', parts: [], awaiting: null, category: null, chain: null, vehicle: null,
  distance: { value: 1000, confidence: 1, evidence: [], source: 'line' }, reviews, confidence: 1, evidence: [],
}) as unknown as Item;
const stopAt = (i: number): Item => ({ kind: 'stop', start: T0 + i * 2 * H - H, end: T0 + i * 2 * H, reviews: [], evidence: [], type: { evidence: [] }, position: { evidence: [] } }) as unknown as Item;

describe('design 0033, 5.4: offers and one item per key', () => {
  const input = (items: Item[], extra: Partial<QueueInput> = {}): QueueInput => ({
    computedAt: 1, timeZone: 'UTC', items, others: [], homeEvidence: [],
    days: [{ key: '2026-03-05', date: '2026-03-05', opened: 'start', first: 0, last: items.length - 1, start: 0, end: 0, stops: 0, trips: 0, reviews: 0, totals: { byCategory: {}, inReview: { trips: 0, meters: 0 }, notCounted: 0 } }],
    weeks: [], stored: [], sources: new Map(), vehicles: [car('a'), car('b')],
    periods: [{ id: 'p', vehicle: 'a', first: '2026-03-05', last: '2026-03-05' }], ...extra,
  });
  const block: Review = { rule: 'VEH-04', question: 'block', key: { start: T0, end: T0 + 5 * H } };
  const labels = (o: { label: string }[]): string[] => o.map((x) => x.label);

  it('a block on two trips is one queue item with all vehicles, no car and other, and no approve', () => {
    const q = buildQueue(input([stopAt(0), trip(0, [block]), stopAt(1), trip(1, [block])]));
    expect(q.items).toHaveLength(1);
    expect(q.items[0]).toMatchObject({ rule: 'VEH-04', seq: 1, approve: null });
    expect(labels(q.items[0]!.offers)).toEqual(['Car a', 'Car b', 'No car (taxi or ride-share)', 'Another vehicle, or on foot']);
    expect(q.items[0]!.offers[0]!.value).toEqual({ ...block.key, vehicle: 'a' });
    expect(q.vehicles).toEqual([{ id: 'a', name: 'Car a' }, { id: 'b', name: 'Car b' }]);
  });
  it('D-107 (8): the question says how many drives keep their own answer, applied or waiting (issue #434)', () => {
    const items = [stopAt(0), trip(0, [block]), stopAt(1), trip(1, []), stopAt(2), trip(2, [block])];
    const own = { start: T0 + 2 * H, end: T0 + 3 * H, vehicle: 'taxi' };
    const row = (v: { start: number; end: number; vehicle: string }) => ({ kind: 'tripVehicles' as const, key: `${v.start}/${v.end}`, value: v });
    const ask = (stored: ReturnType<typeof row>[], applied = new Set<string>()) => buildQueue(input(items, { stored, applied })).items[0]!;
    expect(ask([]).question).toBe('block');
    expect(ask([row(own)]).question).toBe('block. 1 drive already has your answer and stays as it is.');
    const last = { start: T0 + 4 * H, end: T0 + 5 * H, vehicle: 'b' };
    expect(ask([row(last), row(own)]).question).toBe('block. 2 drives already have your answer and stay as they are.');
    // An answer naming the assumed car counts too, as in the run.
    expect(buildQueue(input(items, { stored: [row({ ...own, vehicle: 'my-car' })], vehicles: [], periods: [] })).items[0]!.question).toContain('1 drive already');
    // The waiting answer of the question itself is shown as its answer and is not counted.
    const mine = ask([row({ ...block.key, vehicle: 'a' }), row(own)]);
    expect(mine.question).toBe('block. 1 drive already has your answer and stays as it is.');
    expect(mine.answered).toMatchObject({ value: { ...block.key, vehicle: 'a' }, pending: true });
  });
  it('STO-13 (i): a question whose first trip is out of history is shown on the first trip that is not (issue #379)', () => {
    const items = [stopAt(0), trip(0, [block]), stopAt(1), trip(1, [block])];
    const base = input(items);
    const days = [{ ...base.days[0]!, last: 1 }, { ...base.days[0]!, key: '2026-03-06', first: 2 }];
    const at = (historyFrom?: number) => buildQueue({ ...base, days, ...(historyFrom === undefined ? {} : { historyFrom }) }).items.map((i) => [i.seq, i.day, i.offers.length]);
    expect(at()).toEqual([[1, '2026-03-05', 4]]);
    expect(at(items[1]!.end + 1)).toEqual([[3, '2026-03-06', 4]]);
    expect(at(items[3]!.end + 1)).toEqual([]);
  });
  it('DIST-06, D-123: a move nobody recorded can be answered "towed"; any other distance question has the road check alone (issue #555)', () => {
    const ask = (moved?: true): Review => ({ rule: 'DIST-06', question: 'how long?', key: { start: T0, end: T0 + H }, ...(moved ? { moved } : {}) });
    const items = (r: Review) => [stopAt(0), trip(0, [r]), stopAt(1)];
    const item = buildQueue(input(items(ask(true)))).items[0]!;
    expect(item).toMatchObject({ approve: null, noAnswer: null });
    expect(item.offers.map((o) => [o.label, o.kind, o.value])).toEqual([['I did not drive it: it was towed, or someone else moved it (no miles)', 'tripVehicles', { start: T0, end: T0 + H, vehicle: 'other' }]]);
    expect(buildQueue(input(items(ask()))).items[0]!.offers).toEqual([]);
  });
  it('SEG-12 a: a drive that waits at both edges of the camera record is one queue item (issue #377)', () => {
    const whole: Review = { rule: 'SEG-12', question: 'your car?', key: { start: T0, end: T0 + 3 * H } };
    const q = buildQueue(input([stopAt(0), trip(0, [whole]), stopAt(1), trip(1, [whole])]));
    expect(q.items.map((i) => i.seq)).toEqual([1]);
    expect(q.items[0]!.offers.map((o) => o.value)).toEqual(['own_car', 'taxi', 'other'].map((answer) => ({ ...whole.key, answer })));
  });
  it('VEH-03 d offers the vehicles in use that date, then no car and other', () => {
    const d: Review = { rule: 'VEH-03', question: 'which', key: { start: T0, end: T0 + H } };
    const q = buildQueue(input([stopAt(0), trip(0, [d])]));
    expect(labels(q.items[0]!.offers)).toEqual(['Car a', 'No car (taxi or ride-share)', 'Another vehicle, or on foot']);
  });
  it('a deleted-vehicle item offers vehicles and Undo; a lost item offers Undo only; neither has approve', () => {
    const a = { start: T0, end: T0 + H, vehicle: 'gone' };
    const l = { start: T0 + 20 * H, end: T0 + 21 * H, vehicle: 'taxi' };
    const stored = [a, l].map((v) => ({ kind: 'tripVehicles' as const, key: `${v.start}/${v.end}`, value: v }));
    const deleted: Review = { rule: 'VEH-03', question: 'deleted', key: { start: a.start, end: a.end }, answer: a };
    const q = buildQueue(input([stopAt(0), trip(0, [deleted])], { stored, others: [{ rule: 'VEH-03', question: 'lost', key: { start: l.start, end: l.end }, answer: l }] }));
    const byQ = (s: string) => q.items.find((i) => i.question === s)!;
    expect(labels(byQ('deleted').offers)).toEqual(['Car a', 'Car b', 'No car (taxi or ride-share)', 'Another vehicle, or on foot']);
    expect(byQ('deleted').undo).toHaveLength(1);
    expect(byQ('lost')).toMatchObject({ offers: [], approve: null });
    expect(byQ('lost').undo).toHaveLength(1);
    expect(q.answers).toHaveLength(2);
  });
  it('a deleted-vehicle item is not dropped behind a Which vehicle question with the same range', () => {
    const a = { start: T0, end: T0 + H, vehicle: 'gone' };
    const d: Review = { rule: 'VEH-03', question: 'which', key: { start: a.start, end: a.end } };
    const del: Review = { rule: 'VEH-03', question: 'deleted', key: { start: a.start, end: a.end }, answer: a };
    expect(buildQueue(input([stopAt(0), trip(0, [d, del])])).items.map((i) => i.question)).toEqual(['which', 'deleted']);
  });
  it('REV-07 offers Keep (same row, kept facts joined), the vehicles, the other of no car and other; names the file', () => {
    const f1 = `dashcam:${'a'.repeat(64)}`, f2 = `dashcam:${'b'.repeat(64)}`;
    const a = { start: T0, end: T0 + H, vehicle: 'taxi', keptFacts: [f1] };
    const r: Review = { rule: 'REV-07', question: 'keep?', key: { start: a.start, end: a.end }, answer: a, facts: [f1, f2] };
    const sources = new Map([['b'.repeat(64), { fileName: 'cam.csv', importedAt: 1 }]]);
    const q = buildQueue(input([stopAt(0), trip(0, [r])], { sources, stored: [{ kind: 'tripVehicles', key: `${a.start}/${a.end}`, value: a }] }));
    const i = q.items[0]!;
    expect(labels(i.offers)).toEqual(['Yes, keep no car (no miles)', 'No, it was Car a', 'No, it was Car b', 'No, it was another vehicle, or on foot (no miles)']);
    expect(i.offers[0]!.value).toEqual({ ...a, keptFacts: [f1, f2] });
    expect(i.approve).toBeNull();
    expect(i.evidence.some((e) => e.note === 'camera file: cam.csv')).toBe(true);
    expect(i.undo).toHaveLength(1);
  });
});

describe('design 0033, 5.5: the answer write extends the periods', () => {
  let vault: Database, work: Database, n = 0;
  const newId = (): string => `id-${++n}`;
  const rows = (): unknown[] => vault.selectObjects('SELECT kind, key, json FROM answer ORDER BY seq');
  const drive = (): Trip => (work.selectValues('SELECT json FROM item ORDER BY seq').map((j) => JSON.parse(j as string) as Item)
    .find((i): i is Trip => i.kind === 'trip' && i.mode !== 'walk'))!;
  beforeEach(async () => {
    n = 0;
    vault = await memoryDb(); work = await memoryDb();
    migrateVault(vault);
    vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
    addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'a'.repeat(64), importedAt: 1, bytes: new TextEncoder().encode(day) });
    putAnswer(vault, 'vehicles', car('a'));
    putAnswer(vault, 'vehicles', car('b'));
    putAnswer(vault, 'vehiclePeriods', { id: 'p1', vehicle: 'a', first: '2026-03-01', last: '2026-03-01' });
    putAnswer(vault, 'vehiclePeriods', { id: 'p2', vehicle: 'b', first: '2026-03-10', last: null });
    await recompute(vault, work, 1000);
  });

  it('a vehicle answer stores the answer and the extended period together, and the trip comes back with that vehicle', async () => {
    const t = drive();
    expect(t.mode).toBe('taxi'); // inside the span, no vehicle in use that date (VEH-04 a)
    const q = readQueue(vault, work);
    await applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'tripVehicles', value: { start: t.start, end: t.end, vehicle: 'a' } }], remove: [] });
    expect(readAnswers(vault, ['vehiclePeriods']).map((r) => r.value)).toContainEqual({ id: 'p1', vehicle: 'a', first: '2026-03-01', last: '2026-03-02' });
    expect(readAnswers(vault, ['tripVehicles'])).toHaveLength(1);
    expect(drive()).toMatchObject({ mode: 'drive', vehicle: { value: 'a', confidence: 1 } });
  });

  it('a wider vehicle answer adds no date for a drive that keeps its own answer (issue #434)', async () => {
    const t = drive();
    putAnswer(vault, 'tripVehicles', { start: t.start, end: t.end, vehicle: 'taxi' });
    await recompute(vault, work, 1500);
    const before = readAnswers(vault, ['vehiclePeriods']);
    await applyAnswer(vault, work, 2000, newId, { computedAt: readQueue(vault, work).computedAt, put: [{ kind: 'tripVehicles', value: { start: t.start - H, end: t.end + H, vehicle: 'a' } }], remove: [] });
    expect(drive()).toMatchObject({ mode: 'taxi', vehicle: null });
    expect(readAnswers(vault, ['vehiclePeriods'])).toEqual(before);
  });

  it('an answer for one drive replaces an older one of the same drive with another range (issue #434)', async () => {
    const t = drive();
    putAnswer(vault, 'tripVehicles', { start: t.start, end: t.end - 60_000, vehicle: 'taxi' });
    const value = { start: t.start, end: t.end, vehicle: 'other' };
    await applyAnswer(vault, work, 2000, newId, { computedAt: readQueue(vault, work).computedAt, put: [{ kind: 'tripVehicles', value }], remove: [] });
    expect(readAnswers(vault, ['tripVehicles']).map((r) => r.value)).toEqual([value]);
  });

  it('an answer for one drive also replaces an older one that lost its drive, so a moved start cannot bring it back (issue #434)', async () => {
    const t = drive();
    putAnswer(vault, 'tripVehicles', { start: t.start + 1000, end: t.end, vehicle: 'taxi' }); // given when the drive started later
    const value = { start: t.start, end: t.end, vehicle: 'other' };
    await applyAnswer(vault, work, 2000, newId, { computedAt: readQueue(vault, work).computedAt, put: [{ kind: 'tripVehicles', value }], remove: [] });
    expect(readAnswers(vault, ['tripVehicles']).map((r) => r.value)).toEqual([value]);
  });

  it('an answer for one drive keeps an older one that also covers another trip, whatever its mode (issue #434)', async () => {
    const t = drive();
    const seq = work.selectValue('SELECT MAX(seq) FROM item') as number;
    const cols = work.selectObject('SELECT * FROM item WHERE seq = ?', [work.selectValues('SELECT json FROM item ORDER BY seq').findIndex((j) => (JSON.parse(j as string) as Item).start === t.start && (JSON.parse(j as string) as Item).kind === 'trip')])!;
    const next = { ...t, start: t.end + H, end: t.end + 2 * H, mode: 'other', evidence: [] };
    const row = { ...cols, seq: seq + 1, json: JSON.stringify(next) };
    const names = Object.keys(row);
    work.exec({ sql: `INSERT INTO item (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`, bind: Object.values(row) as (string | number)[] });
    putAnswer(vault, 'tripVehicles', { start: t.start, end: next.end, vehicle: 'taxi' });
    await save(vault, work, 2000, newId, { computedAt: readQueue(vault, work).computedAt, put: [{ kind: 'tripVehicles', value: { start: t.start, end: t.end, vehicle: 'other' } }], remove: [] });
    expect(readAnswers(vault, ['tripVehicles'])).toHaveLength(2);
  });

  it('an answer for one drive replaces an older one that only reaches the start of the next trip (issue #436)', async () => {
    const t = drive();
    const seq = work.selectValue('SELECT MAX(seq) FROM item') as number;
    const cols = work.selectObject('SELECT * FROM item WHERE seq = ?', [work.selectValues('SELECT json FROM item ORDER BY seq').findIndex((j) => (JSON.parse(j as string) as Item).start === t.start && (JSON.parse(j as string) as Item).kind === 'trip')])!;
    const row = { ...cols, seq: seq + 1, json: JSON.stringify({ ...t, start: t.end, end: t.end + H }) };
    const names = Object.keys(row);
    work.exec({ sql: `INSERT INTO item (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`, bind: Object.values(row) as (string | number)[] });
    putAnswer(vault, 'tripVehicles', { start: t.start - 1000, end: t.end, vehicle: 'taxi' });
    const value = { start: t.start, end: t.end, vehicle: 'other' };
    await save(vault, work, 2000, newId, { computedAt: readQueue(vault, work).computedAt, put: [{ kind: 'tripVehicles', value }], remove: [] });
    expect(readAnswers(vault, ['tripVehicles']).map((r) => r.value)).toEqual([value]);
  });

  it('changing an old answer for many drives keeps a later own answer whose drive starts later now (issue #437)', async () => {
    const t = drive();
    const many = { start: t.start, end: t.end + H }, own = { start: t.start - 60_000, end: t.end, vehicle: 'taxi' };
    putAnswer(vault, 'tripVehicles', { ...many, vehicle: 'other' });
    putAnswer(vault, 'tripVehicles', own);
    await recompute(vault, work, 1500);
    const periods = readAnswers(vault, ['vehiclePeriods']);
    await applyAnswer(vault, work, 2000, newId, { computedAt: readQueue(vault, work).computedAt, put: [{ kind: 'tripVehicles', value: { ...many, vehicle: 'a' } }], remove: [] });
    expect(drive()).toMatchObject({ mode: 'taxi', vehicle: null });
    expect(readAnswers(vault, ['tripVehicles']).map((r) => r.value)).toEqual([own, { ...many, vehicle: 'a' }]); // newest first
    expect(readAnswers(vault, ['vehiclePeriods'])).toEqual(periods);
    // The drive's own row still gives the latest answer.
    const value = { start: t.start, end: t.end, vehicle: 'other' };
    await applyAnswer(vault, work, 3000, newId, { computedAt: 2000, put: [{ kind: 'tripVehicles', value }], remove: [] });
    expect(drive()).toMatchObject({ mode: 'other' });
  });

  it('answering a drive again under the same range makes that answer the latest (issue #437)', async () => {
    const t = drive();
    const value = { start: t.start, end: t.end, vehicle: 'other' };
    putAnswer(vault, 'tripVehicles', value);
    putAnswer(vault, 'tripVehicles', { start: t.start - H, end: t.end - 1, vehicle: 'taxi' }); // later, and it does not hold the first one's range
    await recompute(vault, work, 1500);
    expect(drive().mode).toBe('taxi');
    await applyAnswer(vault, work, 2000, newId, { computedAt: 1500, put: [{ kind: 'tripVehicles', value }], remove: [] });
    expect(drive().mode).toBe('other');
  });

  it('Undo of a drive\'s own answer adds its date to the vehicle of the wider answer it then follows (issue #434)', async () => {
    const t = drive();
    putAnswer(vault, 'tripVehicles', { start: t.start - H, end: t.end + H, vehicle: 'a' });
    putAnswer(vault, 'tripVehicles', { start: t.start, end: t.end, vehicle: 'taxi' });
    await applyAnswer(vault, work, 2000, newId, { computedAt: readQueue(vault, work).computedAt, put: [], remove: [{ kind: 'tripVehicles', key: `${t.start}/${t.end}` }] });
    expect(drive()).toMatchObject({ mode: 'drive', vehicle: { value: 'a' } });
    expect(readAnswers(vault, ['vehiclePeriods']).map((r) => r.value)).toContainEqual({ id: 'p1', vehicle: 'a', first: '2026-03-01', last: '2026-03-02' });
  });

  it('adds no period while one car is in use on every date (VEH-01), neither for an answer nor for an Undo (issue #434)', async () => {
    vault.exec("DELETE FROM answer WHERE kind = 'vehiclePeriods' OR key = 'b'");
    await recompute(vault, work, 1500);
    const t = drive();
    const value = { start: t.start, end: t.end, vehicle: 'a' };
    await applyAnswer(vault, work, 2000, newId, { computedAt: readQueue(vault, work).computedAt, put: [{ kind: 'tripVehicles', value }], remove: [] });
    expect(readAnswers(vault, ['vehicles'])).toHaveLength(1);
    expect(readAnswers(vault, ['vehiclePeriods'])).toEqual([]);
    putAnswer(vault, 'tripVehicles', { ...value, start: t.start - H, end: t.end + H });
    putAnswer(vault, 'tripVehicles', { ...value, vehicle: 'taxi' });
    await recompute(vault, work, 2500);
    await applyAnswer(vault, work, 3000, newId, { computedAt: readQueue(vault, work).computedAt, put: [], remove: [{ kind: 'tripVehicles', key: `${t.start}/${t.end}` }] });
    expect(readAnswers(vault, ['vehiclePeriods'])).toEqual([]);
    expect(drive()).toMatchObject({ mode: 'drive', vehicle: { value: 'a' } });
  });

  it('a put naming a deleted vehicle writes nothing', async () => {
    const t = drive();
    const before = rows();
    const q = readQueue(vault, work);
    await expect(applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'tripVehicles', value: { start: t.start, end: t.end, vehicle: 'zzz' } }], remove: [] }))
      .rejects.toThrow('This vehicle no longer exists.');
    expect(rows()).toEqual(before);
  });

  it('a vehicle answer, then Undo: the answer goes and the added date stays a period', async () => {
    const t = drive();
    let q = readQueue(vault, work);
    await applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'tripVehicles', value: { start: t.start, end: t.end, vehicle: 'a' } }], remove: [] });
    q = readQueue(vault, work);
    await applyAnswer(vault, work, 3000, newId, { computedAt: q.computedAt, put: [], remove: [{ kind: 'tripVehicles', key: q.answers[0]!.key }] });
    expect(readAnswers(vault, ['tripVehicles'])).toEqual([]);
    expect(readAnswers(vault, ['vehiclePeriods']).map((r) => r.value)).toContainEqual({ id: 'p1', vehicle: 'a', first: '2026-03-01', last: '2026-03-02' });
    expect(drive()).toMatchObject({ mode: 'drive', vehicle: { value: 'a' } }); // the period now covers the date (VEH-03 b)
  });

  it('REV-07 Keep updates the facts in place: a newer overlapping answer stays in force', async () => {
    const t = drive();
    const F = `dashcam:${'c'.repeat(64)}`;
    putAnswer(vault, 'tripVehicles', { start: t.start - H, end: t.end + H, vehicle: 'taxi' }); // older, wider
    putAnswer(vault, 'tripVehicles', { start: t.start, end: t.end, vehicle: 'a' }); // newer, per trip
    const q = readQueue(vault, work);
    await applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'tripVehicles', value: { start: t.start - H, end: t.end + H, vehicle: 'taxi', keptFacts: [F] } }], remove: [] });
    const rows = readAnswers(vault, ['tripVehicles']).reverse().map((r) => r.value);
    expect(rows).toEqual([{ start: t.start - H, end: t.end + H, vehicle: 'taxi', keptFacts: [F] }, { start: t.start, end: t.end, vehicle: 'a' }]);
    expect(drive()).toMatchObject({ vehicle: { value: 'a' } });
  });

  it('accepts a long bulk range, refuses one past the row cap, and writes nothing then', async () => {
    const before = rows();
    const q = readQueue(vault, work);
    await applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'tripVehicles', value: { start: 0, end: 900 * 86_400_000, vehicle: 'taxi' } }], remove: [] });
    expect(rows().length).toBe(before.length + 1);
    for (let i = 0; i < 10_000; i++) vault.exec({ sql: "INSERT INTO answer (kind, key, json) VALUES ('tripVehicles', ?, ?)", bind: [`${i}/${i}`, JSON.stringify({ start: i, end: i, vehicle: 'taxi' })] });
    const full = rows();
    await expect(applyAnswer(vault, work, 2000, newId, { computedAt: readQueue(vault, work).computedAt, put: [{ kind: 'tripVehicles', value: { start: 20_000, end: 20_000, vehicle: 'taxi' } }], remove: [] }))
      .rejects.toThrow('Too many vehicle answers');
    expect(rows()).toEqual(full);
    expect(full.length).toBe(before.length + 10_001);
  });

  it('other adds no period; Undo of it brings back the computed taxi', async () => {
    const t = drive();
    let q = readQueue(vault, work);
    await applyAnswer(vault, work, 2000, newId, { computedAt: q.computedAt, put: [{ kind: 'tripVehicles', value: { start: t.start, end: t.end, vehicle: 'other' } }], remove: [] });
    expect(readAnswers(vault, ['vehiclePeriods'])).toHaveLength(2);
    expect(drive().mode).toBe('other');
    q = readQueue(vault, work);
    expect(q.answers.map((a) => a.kind)).toEqual(['tripVehicles']);
    await applyAnswer(vault, work, 3000, newId, { computedAt: q.computedAt, put: [], remove: [{ kind: 'tripVehicles', key: q.answers[0]!.key }] });
    expect(drive().mode).toBe('taxi');
  });
});

describe('design 0038: "Not my car" in the day view', () => {
  let vault: Database, work: Database;
  const newId = (): string => 'id';
  const items = (): Item[] => work.selectValues('SELECT json FROM item ORDER BY seq').map((j) => JSON.parse(j as string) as Item);
  const driveSeq = (): number => items().findIndex((i) => i.kind === 'trip' && i.mode !== 'walk');
  const theDay = () => {
    const idx = readWorkDays(vault, work);
    const d = idx.days.find((x) => driveSeq() >= x.first && driveSeq() <= x.last)!;
    return { idx, d, detail: readWorkDay(vault, work, { computedAt: idx.computedAt, first: d.first, last: d.last })! };
  };
  beforeEach(async () => {
    vault = await memoryDb(); work = await memoryDb();
    migrateVault(vault);
    vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
    addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'a'.repeat(64), importedAt: 1, bytes: new TextEncoder().encode(day) });
    await recompute(vault, work, 1000);
  });

  it('one car (none entered): no car makes the drive taxi, out of the totals, and it survives a recompute; Undo brings it back', async () => {
    const seq = driveSeq();
    const before = theDay();
    expect(items()[seq]).toMatchObject({ mode: 'drive', vehicle: { value: 'my-car' } });
    const row = before.detail.vehicleRows[seq]!;
    expect(row.answer).toBeNull();
    expect(row.offers.map((o) => o.label)).toEqual(['No car (taxi or ride-share)', 'Another vehicle, or on foot']);
    const driven = Object.values(before.d.totals.byCategory).reduce((a, b) => a + b, 0);
    expect(driven).toBeGreaterThan(0);

    await applyAnswer(vault, work, 2000, newId, { computedAt: before.idx.computedAt, put: [{ kind: row.offers[0]!.kind, value: row.offers[0]!.value }], remove: [] });
    await recompute(vault, work, 3000);
    const t = items()[seq] as Trip;
    expect(t).toMatchObject({ mode: 'taxi', vehicle: null, reviews: [] });
    const after = theDay();
    expect(Object.values(after.d.totals.byCategory).reduce((a, b) => a + b, 0)).toBeCloseTo(driven - t.distance!.value);
    expect(after.d.totals.notCounted).toBe(before.d.totals.notCounted + 1);
    const shown = after.detail.vehicleRows[seq]!.answer!;
    expect(shown.text).toBe('no car');
    expect(shown.stored.value).toEqual({ start: t.start, end: t.end, vehicle: 'taxi' });

    await applyAnswer(vault, work, 4000, newId, { computedAt: after.idx.computedAt, put: [], remove: [{ kind: shown.stored.kind, key: shown.stored.key }] });
    expect(items()[seq]).toMatchObject({ mode: 'drive', vehicle: { value: 'my-car' } });
    expect(theDay().detail.vehicleRows[seq]!.answer).toBeNull();
  });

  it('two vehicles: the vehicles come first; an answer naming a deleted vehicle is not shown as the trip\'s answer', async () => {
    putAnswer(vault, 'vehicles', car('a'));
    putAnswer(vault, 'vehicles', car('b'));
    await recompute(vault, work, 2000);
    const seq = driveSeq();
    const t = items()[seq] as Trip;
    putAnswer(vault, 'tripVehicles', { start: t.start, end: t.end, vehicle: 'gone' });
    const row = theDay().detail.vehicleRows[seq]!;
    expect(row.offers.map((o) => o.label)).toEqual(['Car a', 'Car b', 'No car (taxi or ride-share)', 'Another vehicle, or on foot']);
    expect(row.offers[0]!.value).toEqual({ start: t.start, end: t.end, vehicle: 'a' });
    expect(row.answer).toBeNull();
  });

  it('one vehicle with a period is offered; an answer wider than the trip is the one shown', async () => {
    putAnswer(vault, 'vehicles', car('a'));
    putAnswer(vault, 'vehiclePeriods', { id: 'p1', vehicle: 'a', first: '2026-03-10', last: null });
    await recompute(vault, work, 2000);
    const seq = driveSeq();
    const t = items()[seq] as Trip;
    putAnswer(vault, 'tripVehicles', { start: t.start - H, end: t.end + H, vehicle: 'other' });
    const row = theDay().detail.vehicleRows[seq]!;
    expect(row.offers.map((o) => o.label)).toEqual(['Car a', 'No car (taxi or ride-share)', 'Another vehicle, or on foot']);
    expect(row.answer).toMatchObject({ text: 'another vehicle', stored: { key: `${t.start - H}/${t.end + H}` } });
  });
});

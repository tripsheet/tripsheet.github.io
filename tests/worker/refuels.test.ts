// LOC-08 (design 0075) through the queue: the long and the short question, the note, and what the answers store and take back. Invented data.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { describe as answerText, waitingText } from '../../src/app/ItemAnswers';
import { fromOsm } from '../../src/app/OsmCredit';
import { aroundLines, undoRequest } from '../../src/app/itemText';
import type { FuelPayment } from '../../src/core/fuel';
import type { Item } from '../../src/core/items';
import { PIPELINE_VERSION, type PipelineResult } from '../../src/core/pipeline';
import { fuelPath } from '../../src/services/overpass';
import { migrateVault, putAnswer, putServiceCache, readAnswers, readPipelineRows } from '../../src/storage/vault';
import { exportVault, loadVaultFile, SHAPES } from '../../src/storage/vaultFile';
import { writeWork } from '../../src/storage/work';
import { applyAnswer, readQueue } from '../../src/worker/queue';
import { readReport } from '../../src/worker/report';
import { applySetup } from '../../src/worker/setup';
import type { Offer } from '../../src/worker/protocol';
import { memoryDb, sqlite } from '../helpers/memoryDb';

const MIN = 60_000, NOW = Date.UTC(2032, 1, 1, 12);
const at = (h: number, m = 0): number => Date.UTC(2032, 0, 5, h, m);
const FAR = { lat: 41, lng: -40 }, A = { lat: 10.05, lng: -40.05 }, B = { lat: 10.052, lng: -40.08 };
const stop = (start: number, end: number, position = FAR): Item => ({
  kind: 'stop', start, end, type: { value: 'stop', confidence: 1, evidence: [], place: null }, position: { value: position, confidence: 1, evidence: [], source: 'dashcam_fix' },
  events: [], reviews: [], confidence: 1, evidence: [], offerPoint: false, personal: null, visit: null,
}) as unknown as Item;
const drive = (start: number, end: number, miles: number): Item => ({
  kind: 'trip', start, end, mode: 'drive', parts: [], awaiting: null, vehicle: { value: 'my-car', confidence: 1, evidence: [] }, chain: null,
  category: { value: 'between_orders', confidence: 1, evidence: [] }, distance: { value: miles * 1609.344, confidence: 1, evidence: [], source: 'line' }, reviews: [], confidence: 1, evidence: [],
}) as unknown as Item;
const tap = (time: number, seq: number): FuelPayment => ({ time, cents: 5000, position: FAR, seq, atStop: true, row: null, confidence: 0.7, evidence: [], ask: false });

let vault: Database, work: Database, computedAt: number;
/** Paid stop, drive, stop A, drive, stop B, drive, paid stop: 600 mi; then `last` mi to one more paid stop. */
const write = (last = 300): void => {
  const items = [stop(at(0), at(1)), drive(at(1), at(3), 200), stop(at(3), at(3, 6), A), drive(at(3, 6), at(5), 200), stop(at(5), at(5, 8), B), drive(at(5, 8), at(7), 200), stop(at(7), at(8)),
    drive(at(8), at(9), last), stop(at(9), at(10))];
  const fuelPayments = [tap(at(0, 30), 0), tap(at(7, 30), 6), tap(at(9, 30), 8)];
  writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] }, facts: { visits: [] }, fuelPayments } as unknown as PipelineResult, [], PIPELINE_VERSION, ++computedAt, [], new Map(), new Map(), { inputs: 'x', applied: readPipelineRows(vault) });
};
const tile = (places: { lat: number; lng: number }[]): void => {
  const answer = JSON.stringify({ version: 0.6, elements: places.map((p, id) => ({ type: 'node', id: id + 1, lat: p.lat, lon: p.lng, tags: { amenity: 'fuel', name: `Imaginary Fuel ${id + 1}` } })) });
  putServiceCache(vault, { key: 'a'.repeat(64), service: 'overpass', request: fuelPath(A), answer, fetchedAt: NOW });
};
beforeEach(async () => {
  vault = await memoryDb(); work = await memoryDb(); computedAt = 1000;
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  putAnswer(vault, 'vehicles', { id: 'my-car', name: 'Blue car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null, refuelMiles: 500 });
  write();
});
const queue = () => readQueue(vault, work, NOW);
const asked = () => queue().items.filter((i) => i.rule === 'LOC-08');
const save = (put: { kind: Offer['kind']; value: unknown }[], remove: { kind: Offer['kind']; key: string }[] = []) => applyAnswer(vault, work, NOW, () => 'id', { computedAt, put, remove });
const press = async (label: string | RegExp) => {
  const o = asked()[0]!.offers.find((x) => (typeof label === 'string' ? x.label === label : label.test(x.label)))!;
  await save([o, ...(o.also ?? [])].map(({ kind, value }) => ({ kind, value })), o.remove ?? []);
};
const stored = () => readAnswers(vault, ['kept', 'gas']).map((r) => `${r.kind} ${(r.value as { rule?: string }).rule ?? ''}`.trim()).sort();

describe('LOC-08 long stretch', () => {
  it('no question while the map is not read: only a note on the refuel that ends it', () => {
    expect(asked()).toEqual([]);
    expect(queue().refuelNotes).toEqual([{ seq: 6, text: expect.stringMatching(/^600 mi in Blue car since the refuel before, on Mon, Jan 5: a refuel may be missing here\. The map is still being checked/) }]);
  });
  it('no candidate: only the note', () => {
    tile([]);
    expect(asked()).toEqual([]);
    expect(queue().refuelNotes[0]!.text).toMatch(/No stop in between looks like a gas station\.$/);
  });
  it('asks once with one button per suggested stop, on no work day, never in bulk, and leaves the report count alone', () => {
    tile([A, B]);
    const [q, ...rest] = asked();
    expect(rest).toEqual([]);
    expect(q).toMatchObject({ day: null, seq: null, approve: null, answered: null, question: 'You drove 600 mi in Blue car between these two refuels, more than the 500 mi you entered. Did you refuel at one of these stops? A refuel between orders counts as business.' });
    expect(fromOsm([q!])).toBe(true);
    const own = queue().items.find((i) => i.rule === 'LOC-04' && i.seq === 2)!;
    expect(q!.offers[0]!.value).toEqual(own.offers[0]!.value); // the same answer, so CLS-14 treats it the same
    expect(q!.offers.map((o) => o.label)).toEqual(['Mon, Jan 5, 03:00, 6 min, near Imaginary Fuel 1', 'Mon, Jan 5, 05:00, 8 min, near Imaginary Fuel 2', 'None of these', "I don't know"]);
    expect(q!.stops!.map((s) => s.seq)).toEqual([2, 4]);
    expect(queue().refuelNotes).toEqual([]);
    expect(readReport(vault, work).openReviews).toEqual({});
  });
  it('a pick is the gas station answer; applied, it splits the stretch', async () => {
    tile([A, B]);
    await press(/05:00/);
    const q = asked()[0]!;
    expect(waitingText(q, q.answered!, 'UTC', [])).toMatch(/^Mon, Jan 5, 05:00/); // the button pressed, not the first gas button
    expect(stored()).toEqual(['gas']);
    write();
    expect(asked()).toEqual([]);
  });
  it('failure path: another button replaces a waiting "None of these" whole, and Undo leaves nothing behind', async () => {
    tile([A, B]);
    await press('None of these');
    expect(stored()).toEqual(['kept LOC-04', 'kept LOC-04', 'kept LOC-08']);
    expect(waitingText(asked()[0]!, asked()[0]!.answered!, 'UTC', [])).toBe('None of these');
    await press(/03:00/);
    expect(stored()).toEqual(['gas']);
    await press('None of these'); // "No" on the stop replaces its "gas station" (LOC-04 d)
    expect(stored()).toEqual(['kept LOC-04', 'kept LOC-04', 'kept LOC-08']);
    await press("I don't know");
    expect(stored()).toEqual(['kept LOC-08']);
    expect(waitingText(asked()[0]!, asked()[0]!.answered!, 'UTC', [])).toBe("I don't know");
    await press('None of these');
    await save(...undoRequest(asked()[0]!.answered!));
    expect(stored()).toEqual([]);
    expect(asked()[0]!.answered).toBeNull();
  });
  it('a "Yes" given to the stop\'s own question survives "I don\'t know" and a second pick; the newest answer shows and Undo takes only it', async () => {
    tile([A, B]);
    const own = queue().items.find((i) => i.rule === 'LOC-04' && i.seq === 2)!.offers[0]!;
    await save([{ kind: own.kind, value: own.value }]);
    await press("I don't know");
    expect(stored()).toEqual(['gas', 'kept LOC-08']);
    await press(/05:00/);
    expect(stored()).toEqual(['gas', 'gas']);
    const q = asked()[0]!;
    expect(waitingText(q, q.answered!, 'UTC', [])).toMatch(/05:00/);
    await save(...undoRequest(q.answered!));
    expect(waitingText(asked()[0]!, asked()[0]!.answered!, 'UTC', [])).toMatch(/03:00/);
  });
  it('a waiting pick keeps its item when the map answer is gone', async () => {
    tile([A, B]);
    await press(/05:00/);
    vault.exec('DELETE FROM service_cache');
    expect(asked()[0]!.answered).not.toBeNull();
    expect(queue().refuelNotes).toEqual([]);
  });
  it('two cars in the same weeks: Undo of a waiting "None of these" leaves a waiting "No" on a stop of the other car (issue #487)', async () => {
    tile([A, B]);
    const C = { lat: 11, lng: -40 }, other = { ...drive(at(4), at(4, 10), 5), vehicle: { value: 'red-car', confidence: 1, evidence: [] } } as unknown as Item;
    putAnswer(vault, 'vehicles', { id: 'red-car', name: 'Red car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null });
    const items = [stop(at(0), at(1)), drive(at(1), at(3), 200), stop(at(3), at(3, 6), A), drive(at(3, 6), at(4), 200), stop(at(4), at(4)), other, stop(at(4, 10), at(4, 20), C),
      drive(at(4, 20), at(5), 1), stop(at(5), at(5, 8), B), drive(at(5, 8), at(7), 200), stop(at(7), at(8))];
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] }, facts: { visits: [] }, fuelPayments: [tap(at(0, 30), 0), tap(at(7, 30), 10)] } as unknown as PipelineResult, [], PIPELINE_VERSION, ++computedAt, [], new Map(), new Map(), { inputs: 'x', applied: readPipelineRows(vault) });
    const no = { rule: 'LOC-04', start: at(4, 10), end: at(4, 20), position: C };
    await save([{ kind: 'kept', value: no }]);
    await press('None of these');
    await save(...undoRequest(asked()[0]!.answered!));
    expect(readAnswers(vault, ['kept']).map((r) => r.value)).toEqual([no]);
  });
  it('"None of these", applied, closes the question, the note and the stops\' own questions', async () => {
    tile([A, B]);
    await press('None of these');
    write();
    expect(queue().items.filter((i) => i.rule === 'LOC-08' || (i.rule === 'LOC-04' && i.seq !== null && [2, 4].includes(i.seq)))).toEqual([]);
    expect(queue().refuelNotes).toEqual([]);
  });
});

describe('LOC-08 short stretch', () => {
  beforeEach(() => { putAnswer(vault, 'vehicles', { id: 'my-car', name: 'Blue car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null }); write(20); });
  it('asks which payment was not a refuel; the denial takes it away', async () => {
    const [q] = asked();
    expect(q).toMatchObject({ question: 'You paid for fuel twice only 20 mi apart. Was one of them not a refuel?', key: { start: at(7, 30), end: at(9, 30) } });
    expect(q!.offers.map((o) => o.label)).toEqual(['Both were refuels', 'The first was not', 'The second was not', "I don't know"]);
    await press('The second was not');
    expect(waitingText(asked()[0]!, asked()[0]!.answered!, 'UTC', [])).toBe('The second was not');
    write(20);
    expect(asked()).toEqual([]);
  });
  it('"Both were refuels" closes it, in words that fit both questions', async () => {
    await press('Both were refuels');
    write(20);
    expect(asked()).toEqual([]);
    const [a] = queue().answers.filter((x) => x.kind === 'kept');
    expect(answerText(a!, 'UTC', [])).toMatch(/^Refuels: both are right and none is missing between them: /);
  });
  it('a refuel the user confirmed is not offered as "not"', () => {
    putAnswer(vault, 'gas', { start: at(7), end: at(8), position: FAR, placeId: null });
    write(20);
    expect(asked()[0]!.offers.map((o) => o.label)).toEqual(['Both were refuels', 'The second was not', "I don't know"]);
    putAnswer(vault, 'gas', { start: at(9), end: at(10), position: FAR, placeId: null });
    write(20);
    expect(asked()).toEqual([]);
  });
});

describe('LOC-08, VEH-01 storage', () => {
  it('the number and both answers survive export and import; wrong shapes are refused', async () => {
    const range = { start: 1, end: 5 * MIN };
    putAnswer(vault, 'kept', { rule: 'LOC-08', ...range, unsure: true });
    const db = loadVaultFile(await sqlite(), new TextEncoder().encode(exportVault(vault, NOW)), NOW);
    expect(readAnswers(db, ['vehicles'])[0]!.value).toMatchObject({ refuelMiles: 500 });
    expect(readAnswers(db, ['kept'])[0]!.value).toMatchObject({ unsure: true });
    db.close();
    expect(SHAPES.kept({ rule: 'LOC-08', ...range })).toBe(true);
    expect(SHAPES.kept({ rule: 'LOC-08', ...range, position: FAR })).toBe(false);
    expect(SHAPES.kept({ rule: 'EVT-06', ...range, unsure: true })).toBe(false);
  });
  it('the vehicle form saves, clears and checks the number', async () => {
    const car = { id: 'my-car', name: 'Blue car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null };
    const op = (extra: object) => applySetup(vault, work, NOW, () => 'id', { op: { op: 'vehicle', vehicle: { ...car, ...extra } } });
    for (const bad of [99, 2001, 400.5, '400', null]) await expect(op({ refuelMiles: bad })).rejects.toThrow('whole number from 100 to 2,000');
    await op({ refuelMiles: 450 });
    expect(readAnswers(vault, ['vehicles'])[0]!.value).toEqual({ ...car, refuelMiles: 450 });
    await op({});
    expect(readAnswers(vault, ['vehicles'])[0]!.value).toEqual(car);
  });
});

describe('LOC-04 (b): the refuels around a "Did you refuel here?" question (D-133)', () => {
  const own = (seq: number) => queue().items.find((i) => i.rule === 'LOC-04' && i.seq === seq)!;
  const lines = (seq: number) => aroundLines(own(seq).around!, 'UTC', own(seq).key.start).map((l) => (l.at === null ? l.text : `${l.at.when}: ${l.text}`));
  it('main path: the known refuel on each side, the unconfirmed stop in between, dates and miles', () => {
    tile([A, B]);
    expect(own(2).around!.vehicle).toBeNull(); // one car: no name
    expect(lines(2)).toEqual([
      'Mon, Jan 5, 00:30: 200 mi before, refueled (fuel payment)',
      'Mon, Jan 5, 05:00 - 05:08: 200 mi after, not confirmed, near Imaginary Fuel 2',
      'Mon, Jan 5, 07:30: 400 mi after, refueled (fuel payment)',
    ]);
    expect(lines(4)).toEqual([
      'Mon, Jan 5, 00:30: 400 mi before, refueled (fuel payment)',
      'Mon, Jan 5, 03:00 - 03:06: 200 mi before, not confirmed, near Imaginary Fuel 1',
      'Mon, Jan 5, 07:30: 200 mi after, refueled (fuel payment)',
    ]);
  });
  it('a saved answer counts before a run applies it: "Yes" is the nearest refuel, "No" leaves the list', async () => {
    tile([A, B]);
    const [yes, no] = own(4).offers as [Offer, Offer];
    await save([{ kind: yes.kind, value: yes.value }]);
    expect(lines(2).slice(1)).toEqual(['Mon, Jan 5, 05:00: 200 mi after, refueled (your answer)']);
    await save([{ kind: no.kind, value: no.value }]);
    expect(lines(2).slice(1)).toEqual(['Mon, Jan 5, 07:30: 400 mi after, refueled (fuel payment)']);
  });
  /** Paid stop, 100 mi, S2, 8 mi, S4, 6 mi, S6, 100 mi, paid stop, all within minutes around S4. */
  const close = (fuelPayments: FuelPayment[], vehicle = 'my-car') => {
    const items = [stop(at(0), at(1)), drive(at(1), at(5), 100), stop(at(5), at(5, 5), B), drive(at(5, 5), at(5, 15), 8), stop(at(5, 15), at(5, 20), A), drive(at(5, 20), at(5, 28), 6), stop(at(5, 28), at(5, 35), B),
      drive(at(5, 35), at(8), 100), stop(at(8), at(9))];
    (items[7] as { vehicle: { value: string } }).vehicle.value = vehicle;
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] }, facts: { visits: [] }, fuelPayments,
      gasStops: [{ seq: 4, start: at(5, 15), end: at(5, 20), position: A, placeId: null, paid: [], long: false }] } as unknown as PipelineResult, [], PIPELINE_VERSION, ++computedAt, [], new Map(), new Map(), { inputs: 'x', applied: readPipelineRows(vault) });
  };
  it('refuels that LOC-08 joins into one visit stay apart here: at the stop itself, and on both sides of it', () => {
    tile([A]);
    close([tap(at(0, 30), 0), tap(at(5, 3), 2), tap(at(5, 17), 4)]);
    expect(lines(4)).toEqual(['Mon, Jan 5, 05:03: 8 mi before, refueled (fuel payment)', 'No known refuel after this stop']);
    close([tap(at(5, 3), 2), tap(at(5, 30), 6)]);
    expect(lines(4)).toEqual(['Mon, Jan 5, 05:03: 8 mi before, refueled (fuel payment)', 'Mon, Jan 5, 05:30: 6 mi after, refueled (fuel payment)']);
  });
  /** Stops at A every `miles`, all unconfirmed; the question is on the middle one (seq 24), 12 on each side. */
  const row = (miles: number) => {
    tile([A]);
    const t = (i: number) => at(0, 20 * i), items = Array.from({ length: 25 }, (_, i) => [stop(t(i), t(i) + 6 * MIN, A), drive(t(i) + 6 * MIN, t(i + 1), miles)]).flat();
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] }, facts: { visits: [] }, fuelPayments: [],
      gasStops: items.flatMap((it, seq) => (it.kind === 'stop' ? [{ seq, start: it.start, end: it.end, position: A, placeId: null, paid: [], long: false }] : [])),
    } as unknown as PipelineResult, [], PIPELINE_VERSION, ++computedAt, [], new Map(), new Map(), { inputs: 'x', applied: readPipelineRows(vault) });
    const { before, after } = own(24).around!;
    return [before, after].map((s) => [s.maybe.map((m) => Math.round(m.miles)), s.more]);
  };
  it('the unconfirmed stops reach as far as a usual refuel (D-135): the entered 500 mi, else 600; the nearest one when all are farther; 10 at most', () => {
    expect(row(200)).toEqual([[[400, 200], 10], [[200, 400], 10]]);
    expect(row(900)).toEqual([[[900], 11], [[900], 11]]);
    expect(row(10)).toEqual([[[100, 90, 80, 70, 60, 50, 40, 30, 20, 10], 2], [[10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 2]]);
    putAnswer(vault, 'vehicles', { id: 'my-car', name: 'Blue car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null });
    expect(row(200)).toEqual([[[600, 400, 200], 9], [[200, 400, 600], 9]]);
  });
  it('the reach learned from the known refuels: 1.5 times their usual 300 mi (D-135)', () => {
    tile([A]);
    putAnswer(vault, 'vehicles', { id: 'my-car', name: 'Blue car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null });
    // Six paid stops 300 mi apart (seq 0 to 10), then ten unconfirmed ones 100 mi apart; the question is on the first of those.
    const t = (i: number) => at(0, 40 * i), items = Array.from({ length: 16 }, (_, i) => [stop(t(i), t(i) + 6 * MIN, A), drive(t(i) + 6 * MIN, t(i + 1), i < 5 ? 300 : 100)]).flat();
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] }, facts: { visits: [] }, fuelPayments: [0, 2, 4, 6, 8, 10].map((seq) => tap(items[seq]!.start + MIN, seq)),
      gasStops: items.flatMap((it, seq) => (it.kind === 'stop' && seq > 10 ? [{ seq, start: it.start, end: it.end, position: A, placeId: null, paid: [], long: false }] : [])),
    } as unknown as PipelineResult, [], PIPELINE_VERSION, ++computedAt, [], new Map(), new Map(), { inputs: 'x', applied: readPipelineRows(vault) });
    const { after } = own(12).around!;
    expect([after.maybe.map((m) => Math.round(m.miles)), after.more]).toEqual([[100, 200, 300, 400], 5]);
  });
  it('two cars: the car is named, and a refuel of the other one is left out', () => {
    tile([A]);
    putAnswer(vault, 'vehicles', { id: 'red-car', name: 'Red car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null });
    close([tap(at(5, 3), 2), tap(at(8, 30), 8)], 'red-car');
    expect(own(4).around!.vehicle).toBe('Blue car');
    expect(lines(4)).toEqual(['Mon, Jan 5, 05:03: 8 mi before, refueled (fuel payment)', 'No known refuel after this stop']);
  });
  it('failure path: no known refuel, a drive that waits, more stops than fit and a map not read are all said', () => {
    tile([A]);
    const items = Array.from({ length: 8 }, (_, i) => [stop(at(2 * i), at(2 * i, 6), A), drive(at(2 * i, 6), at(2 * i + 2), 10)]).flat();
    (items[1] as { awaiting: string | null }).awaiting = 'SEG-12';
    items.push(stop(at(16), at(16, 6), FAR), drive(at(16, 6), at(17), 10), stop(at(17), at(18)));
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] }, facts: { visits: [] }, fuelPayments: [],
      gasStops: items.flatMap((it, seq) => (it.kind === 'stop' && it.end - it.start === 6 * MIN ? [{ seq, start: it.start, end: it.end, position: it.position.value, placeId: null, paid: [], long: false }] : [])),
    } as unknown as PipelineResult, [], PIPELINE_VERSION, ++computedAt, [], new Map(), new Map(), { inputs: 'x', applied: readPipelineRows(vault) });
    expect(lines(2)).toEqual([
      'No known refuel before this stop', 'Mon, Jan 5, 00:00 - 00:06: miles before not known, not confirmed, near Imaginary Fuel 1',
      ...[4, 6, 8, 10, 12, 14].map((h, i) => `Mon, Jan 5, ${String(h).padStart(2, '0')}:00 - ${String(h).padStart(2, '0')}:06: ${10 * (i + 1)} mi after, not confirmed, near Imaginary Fuel 1`),
      'Some stops after are not checked for gas stations yet', 'No known refuel after this stop',
    ]);
    expect(lines(4)[1]).toContain('at least 10 mi before');
  });
});

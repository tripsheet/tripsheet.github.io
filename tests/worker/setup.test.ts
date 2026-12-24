import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { assignVehicles } from '../../src/core/vehicles';
import type { Item, Trip } from '../../src/core/segment';
import { addRawSource, migrateVault } from '../../src/storage/vault';
import { otherReviews } from '../../src/worker/days';
import { readQueue } from '../../src/worker/queue';
import { recompute } from '../../src/worker/recompute';
import { applySetup, readSetup, type SetupReply } from '../../src/worker/setup';
import type { SetupOp } from '../../src/worker/protocol';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw'; // one drive on 2026-03-02 (UTC)

let vault: Database;
let work: Database;
let n = 0;
const newId = (): string => `id-${++n}`;
const computed = (): string => work.selectValue("SELECT value FROM meta WHERE key = 'computed_at'") as string;
const answers = (): unknown[] => vault.selectObjects('SELECT kind, key, json FROM answer ORDER BY seq');
const trips = (): Trip[] => work.selectValues('SELECT json FROM item ORDER BY seq').map((j) => JSON.parse(j as string) as Item).filter((i): i is Trip => i.kind === 'trip');
const write = (op: SetupOp, now = 5000): Promise<SetupReply> => applySetup(vault, work, now, newId, { op });
const setup = (r: SetupReply) => { if (!('setup' in r)) throw new Error('no setup'); return r.setup; };
const car = { name: 'Civic', ownership: 'owned' as const, inService: null, line34: null, line35: null, line36: null };
/** VEH-01: the first vehicle is the assumed car, renamed. */
const mine = { ...car, id: 'my-car' };
const openFrom = (first: string) => ({ first, last: null });

beforeEach(async () => {
  n = 0;
  vault = await memoryDb();
  work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'a'.repeat(64), importedAt: 1, bytes: new TextEncoder().encode(day) });
  await recompute(vault, work, 1000);
});

describe('vehicles and settings writes (design 0032)', () => {
  it('a period write recomputes, and a plain drive outside the periods comes back taxi (VEH-04)', async () => {
    const v = setup(await write({ op: 'vehicle', vehicle: mine }, 2000)).vehicles[0]!;
    expect(computed()).toBe('2000');
    await write({ op: 'period', period: { vehicle: v.id, first: '2026-03-01', last: '2026-03-01' }, defaults: null }, 3000);
    expect(trips().find((t) => t.mode !== 'walk')!.mode).toBe('drive'); // after the span: stays a drive, bulk item
    expect(otherReviews(work).filter((r) => r.rule === 'VEH-04')).toHaveLength(1); // VEH-04 b, listed with the other items
    expect(readQueue(vault, work).items.find((q) => q.rule === 'VEH-04')).toMatchObject({ offers: [{ label: 'No car: do not count any of these drives', kind: 'tripVehicles' }], approve: null });
    const r = setup(await write({ op: 'period', period: { vehicle: v.id, first: '2026-03-03', last: null }, defaults: null }, 4000));
    expect(computed()).toBe('4000');
    expect(trips().filter((t) => t.mode === 'taxi')).toHaveLength(1);
    expect(r.periods).toHaveLength(2);
  });

  it('a reading or a setting write leaves computedAt unchanged', async () => {
    const v = setup(await write({ op: 'vehicle', vehicle: mine }, 2000)).vehicles[0]!;
    await write({ op: 'reading', reading: { vehicle: v.id, date: '2026-03-03', time: '14:15', miles: 100, source: 'manual', note: '' } }, 3000);
    await write({ op: 'acceptedOrders', year: 2026, on: true }, 3100);
    await write({ op: 'homeOffice', year: 2026, on: false, office: null }, 3200);
    expect(computed()).toBe('2000');
    const s = readSetup(vault, work);
    expect(s.readings[0]).toMatchObject({ date: '2026-03-03', time: '14:15', at: Date.UTC(2026, 2, 3, 14, 15), miles: 100 });
    expect(s.acceptedOrders).toEqual({ 2026: true });
    expect(s.years).toEqual([2026]);
  });

  it('VEH-06: a decreasing reading is refused with a message and the vault is unchanged', async () => {
    const v = setup(await write({ op: 'vehicle', vehicle: mine })).vehicles[0]!;
    await write({ op: 'reading', reading: { vehicle: v.id, date: '2026-03-03', time: '14:15', miles: 100, source: 'manual', note: '' } });
    const before = answers();
    await expect(write({ op: 'reading', reading: { vehicle: v.id, date: '2026-03-04', time: '09:00', miles: 99.5, source: 'photo', note: '' } }))
      .rejects.toThrow('Not saved: the odometer cannot go down. The reading at Mar 3, 2026, 2:15 PM shows 100 mi, more than this one.');
    await expect(write({ op: 'reading', reading: { vehicle: v.id, date: '2026-03-03', time: '14:15', miles: 100, source: 'manual', note: '' } }))
      .rejects.toThrow(/already has a reading/);
    await expect(write({ op: 'reading', reading: { vehicle: v.id, date: '2026-03-04', time: '09:00', miles: 100.25, source: 'photo', note: '' } }))
      .rejects.toThrow(/at most one decimal/);
    expect(answers()).toEqual(before);
  });

  it('editing a reading by its id does not conflict with its own old value', async () => {
    const v = setup(await write({ op: 'vehicle', vehicle: mine })).vehicles[0]!;
    const r = setup(await write({ op: 'reading', reading: { vehicle: v.id, date: '2026-03-03', time: '14:15', miles: 100, source: 'manual', note: '' } })).readings[0]!;
    const e = setup(await write({ op: 'reading', reading: { id: r.id, vehicle: v.id, date: '2026-03-03', time: '14:15', miles: 90, source: 'manual', note: 'fixed' } }));
    expect(e.readings).toHaveLength(1);
    expect(e.readings[0]!.miles).toBe(90);
  });

  it('a period overlapping another vehicle writes nothing and returns the ranges; with the picks it stores them', async () => {
    const a = setup(await write({ op: 'vehicle', vehicle: mine })).vehicles[0]!;
    const b = setup(await write({ op: 'vehicle', vehicle: { ...car, name: 'Rental', ownership: 'rented' }, firstPeriod: openFrom('2026-01-01') })).vehicles[1]!;
    const before = answers();
    const r = await write({ op: 'period', period: { vehicle: b.id, first: '2026-03-01', last: '2026-03-10' }, defaults: null });
    expect(r).toMatchObject({ overlap: [{ first: '2026-03-01', last: '2026-03-10', vehicles: [a.id, b.id].sort(), default: null }] });
    expect(answers()).toEqual(before);
    const done = setup(await write({ op: 'period', period: { vehicle: b.id, first: '2026-03-01', last: '2026-03-10' }, defaults: [{ first: '2026-03-01', last: '2026-03-10', vehicle: b.id }] }));
    expect(done.periods).toHaveLength(2);
    expect(done.defaults).toMatchObject([{ vehicle: b.id, first: '2026-03-01', last: '2026-03-10' }]);
    // "Not now": a period saved with no defaults stores none.
    const c = setup(await write({ op: 'vehicle', vehicle: { ...car, name: 'Third' } })).vehicles[2]!;
    const none = setup(await write({ op: 'period', period: { vehicle: c.id, first: '2026-03-02', last: null }, defaults: [] }));
    expect(none.defaults).toHaveLength(1); // nothing new stored; VEH-03 d will ask per trip
  });

  it('refuses a name already used, a period with first after last, and a time in the spring-forward gap', async () => {
    const v = setup(await write({ op: 'vehicle', vehicle: mine })).vehicles[0]!;
    await expect(write({ op: 'vehicle', vehicle: car, firstPeriod: openFrom('2026-01-01') })).rejects.toThrow('Another vehicle already has this name.');
    await expect(write({ op: 'period', period: { vehicle: v.id, first: '2026-03-05', last: '2026-03-01' }, defaults: null })).rejects.toThrow('The last day cannot be before the first day.');
    vault.exec({ sql: "UPDATE setting SET json = ? WHERE key = 'timeZone'", bind: [JSON.stringify('America/New_York')] });
    await expect(write({ op: 'reading', reading: { vehicle: v.id, date: '2026-03-08', time: '02:30', miles: 1, source: 'manual', note: '' } })).rejects.toThrow('This time does not exist on that date (clocks moved forward).');
    await expect(write({ op: 'bogus' } as unknown as SetupOp)).rejects.toThrow(/Not a change/);
  });

  it('deleting a vehicle removes its periods, readings and defaults and recomputes', async () => {
    const a = setup(await write({ op: 'vehicle', vehicle: mine }, 2000)).vehicles[0]!;
    await write({ op: 'period', period: { vehicle: a.id, first: '2026-03-02', last: null }, defaults: null });
    await write({ op: 'reading', reading: { vehicle: a.id, date: '2026-03-03', time: '10:00', miles: 5, source: 'manual', note: '' } });
    const s = setup(await write({ op: 'deleteVehicle', id: a.id }, 6000));
    expect([s.vehicles.map((v) => v.name), s.assumed, s.periods, s.defaults, s.readings]).toEqual([['My car'], true, [], [], []]);
    expect(computed()).toBe('6000');
    expect(trips().filter((t) => t.mode === 'drive').every((t) => t.vehicle?.value === 'my-car')).toBe(true); // VEH-01: the assumed car again
  });

  it('OUT-12: the office must be one of the homes; a stored office with no home near it is flagged', async () => {
    const home = (lat: number, lng: number) => ({ homes: [{ id: 'home-1', name: 'Home', value: { lat, lng }, confidence: 0.9, evidence: [], source: 'google_home', from: Date.UTC(2026, 0, 1) - 30 * 86_400_000 }], warnings: [], reviews: [] });
    const setHome = (h: unknown): void => { work.exec({ sql: "UPDATE output SET json = ? WHERE name = 'home'", bind: [JSON.stringify(h)] }); };
    setHome(home(10, 20));
    expect(readSetup(vault, work).homes).toEqual([{ position: { lat: 10, lng: 20 }, name: 'Home (first seen 2026-01-01)', waiting: false }]);
    await expect(write({ op: 'homeOffice', year: 2026, on: true, office: { lat: 11, lng: 20 } })).rejects.toThrow(/from the list/);
    await expect(write({ op: 'homeOffice', year: 2026, on: true, office: null })).rejects.toThrow('Pick your home office.');
    const s = setup(await write({ op: 'homeOffice', year: 2026, on: true, office: { lat: 10, lng: 20 } }));
    expect(s.homeOffice[2026]).toEqual({ on: true, office: { lat: 10, lng: 20 } });
    expect(s.officeFound[2026]).toBe(true);
    setHome(home(30, 40));
    expect(readSetup(vault, work).officeFound[2026]).toBe(false);
    await expect(write({ op: 'acceptedOrders', year: 26, on: true })).rejects.toThrow(/Not a change/);
  });

  it('VEH-02: saving an edited period with the preselected picks adds no default, so a later one still wins', async () => {
    const a = setup(await write({ op: 'vehicle', vehicle: mine })).vehicles[0]!;
    const b = setup(await write({ op: 'vehicle', vehicle: { ...car, name: 'Rental', ownership: 'rented' }, firstPeriod: openFrom('2026-01-01') })).vehicles[1]!;
    await write({ op: 'period', period: { vehicle: b.id, first: '2026-03-01', last: '2026-03-31' }, defaults: [{ first: '2026-03-01', last: '2026-03-31', vehicle: a.id }] });
    await write({ op: 'period', period: { vehicle: b.id, first: '2026-03-10', last: '2026-03-14' }, defaults: [{ first: '2026-03-10', last: '2026-03-14', vehicle: b.id }] });
    const first = readSetup(vault, work).periods.find((p) => p.vehicle === b.id && p.first === '2026-03-01')!;
    const edit = { vehicle: b.id, id: first.id, first: '2026-03-01', last: '2026-03-30' };
    const asked = await write({ op: 'period', period: edit, defaults: null });
    if (!('overlap' in asked)) throw new Error('expected ranges');
    expect(asked.overlap.map((r) => r.default)).toEqual([a.id, b.id, a.id]);
    const before = readSetup(vault, work).defaults.length;
    const s = setup(await write({ op: 'period', period: edit, defaults: asked.overlap.map((r) => ({ first: r.first, last: r.last, vehicle: r.default! })) }));
    expect(s.defaults).toHaveLength(before);
    const noon = Date.UTC(2026, 2, 12, 12);
    const items = [
      { kind: 'trip', start: noon, end: noon + 600_000, mode: 'drive', parts: [], evidence: [], reviews: [], confidence: 1, awaiting: null },
    ] as unknown as Item[];
    const out = assignVehicles(items, { vehicles: s.vehicles, periods: s.periods, defaults: s.defaults }, { timeZone: 'UTC', orderTimes: [], blocks: [], dashcam: [] });
    expect((out.items[0] as Trip).vehicle?.value).toBe(b.id);
  });

  it('VEH-02: picks for a range the worker did not name, or for a vehicle outside the range, are refused and nothing is written', async () => {
    const a = setup(await write({ op: 'vehicle', vehicle: mine })).vehicles[0]!;
    const b = setup(await write({ op: 'vehicle', vehicle: { ...car, name: 'Rental' }, firstPeriod: openFrom('2026-01-01') })).vehicles[1]!;
    const c = setup(await write({ op: 'vehicle', vehicle: { ...car, name: 'Third' } })).vehicles[2]!;
    const before = answers();
    const p = { vehicle: b.id, first: '2026-03-01', last: '2026-03-10' };
    await expect(write({ op: 'period', period: p, defaults: [{ first: '2026-03-02', last: '2026-03-10', vehicle: b.id }] })).rejects.toThrow(/Not a change/);
    await expect(write({ op: 'period', period: p, defaults: [{ first: '2026-03-01', last: '2026-03-10', vehicle: c.id }] })).rejects.toThrow(/Not a change/);
    expect(answers()).toEqual(before);
  });

  it('deleting a vehicle that has a default removes the default too', async () => {
    const a = setup(await write({ op: 'vehicle', vehicle: mine })).vehicles[0]!;
    const b = setup(await write({ op: 'vehicle', vehicle: { ...car, name: 'Rental' }, firstPeriod: openFrom('2026-01-01') })).vehicles[1]!;
    await write({ op: 'period', period: { vehicle: b.id, first: '2026-03-01', last: '2026-03-10' }, defaults: [{ first: '2026-03-01', last: '2026-03-10', vehicle: b.id }] });
    const s = setup(await write({ op: 'deleteVehicle', id: b.id }));
    expect(s.defaults).toEqual([]);
    expect(s.periods.map((p) => p.vehicle)).toEqual([a.id]);
  });

  it('a reading date outside 1900 to 2100 is refused', async () => {
    const v = setup(await write({ op: 'vehicle', vehicle: mine })).vehicles[0]!;
    await expect(write({ op: 'reading', reading: { vehicle: v.id, date: '2500-01-01', time: '10:00', miles: 1, source: 'manual', note: '' } })).rejects.toThrow(/between 1900 and 2100/);
  });
});

describe('VEH-01: one car assumed while no vehicle is entered (D-59)', () => {
  const drives = (): Trip[] => trips().filter((t) => t.mode === 'drive');
  it('no vehicle: the screen shows My car, every drive is on it, and no vehicle review appears', () => {
    const s = readSetup(vault, work);
    expect([s.assumed, s.vehicles.map((v) => [v.id, v.name])]).toEqual([true, [['my-car', 'My car']]]);
    expect(drives().length).toBeGreaterThan(0);
    expect(drives().every((t) => t.vehicle?.value === 'my-car' && t.vehicle.evidence[0]!.rule === 'VEH-01')).toBe(true);
    expect(otherReviews(work).filter((r) => r.rule.startsWith('VEH-'))).toEqual([]);
    expect(answers()).toEqual([]); // nothing stored yet
  });

  it('a reading or Part V answers for My car store it; it cannot be deleted while assumed', async () => {
    await expect(write({ op: 'deleteVehicle', id: 'my-car' })).rejects.toThrow(/assumed/);
    const r = setup(await write({ op: 'reading', reading: { vehicle: 'my-car', date: '2026-03-03', time: '10:00', miles: 5, source: 'manual', note: '' } }));
    expect([r.assumed, r.vehicles.map((v) => v.name), r.readings.map((x) => x.miles)]).toEqual([false, ['My car'], [5]]);
    const e = setup(await write({ op: 'vehicle', vehicle: { ...car, id: 'my-car', name: 'Camry', line34: 'yes' } }));
    expect(e.vehicles).toMatchObject([{ id: 'my-car', name: 'Camry', line34: 'yes' }]);
    expect(e.periods).toEqual([]);
    expect(drives().every((t) => t.vehicle?.value === 'my-car')).toBe(true);
  });

  it('a second vehicle first asks for the first car\'s dates and writes nothing; the answer stores both, and the trips stay on the first car', async () => {
    const asked = await write({ op: 'vehicle', vehicle: { ...car, name: 'Rental' } }, 2000);
    expect(asked).toMatchObject({ firstCar: { vehicle: 'my-car', name: 'My car', first: '2026-03-02' } });
    expect(answers()).toEqual([]);
    expect(computed()).toBe('1000');
    await expect(write({ op: 'vehicle', vehicle: { ...car, name: 'Rental' }, firstPeriod: { first: '2026-03-05', last: '2026-03-01' } })).rejects.toThrow(/cannot be before/);
    expect(answers()).toEqual([]);
    const s = setup(await write({ op: 'vehicle', vehicle: { ...car, name: 'Rental' }, firstPeriod: { first: '2026-03-02', last: null } }, 3000));
    expect(s.vehicles.map((v) => v.name)).toEqual(['My car', 'Rental']);
    expect(s.periods).toMatchObject([{ vehicle: 'my-car', first: '2026-03-02', last: null }]);
    expect(computed()).toBe('3000');
    expect(drives().every((t) => t.vehicle?.value === 'my-car' && t.vehicle.evidence[0]!.rule === 'VEH-03')).toBe(true);
    await expect(write({ op: 'vehicle', vehicle: { ...car, name: 'Late' }, firstPeriod: { first: '2026-03-02', last: null } })).rejects.toThrow(/changed meanwhile/);
    // A third vehicle asks nothing: the first car already has a period.
    expect(setup(await write({ op: 'vehicle', vehicle: { ...car, name: 'Third' } })).vehicles).toHaveLength(3);
  });

  it('a period on My car stores it in the same write', async () => {
    const s = setup(await write({ op: 'period', period: { vehicle: 'my-car', first: '2026-03-02', last: null }, defaults: null }));
    expect([s.assumed, s.vehicles.map((v) => v.id), s.periods.map((p) => p.vehicle)]).toEqual([false, ['my-car'], ['my-car']]);
  });
});

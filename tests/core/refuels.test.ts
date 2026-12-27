// LOC-08 (design 0075) on tiny built timelines: refuels, stretches, the limit. Invented data.
import { describe, expect, it } from 'vitest';
import type { FuelPayment } from '../../src/core/fuel';
import { refuelStretches, type RefuelInput } from '../../src/core/refuels';
import type { Item } from '../../src/core/segment';
import type { Vehicle } from '../../src/core/vehicles';

const HOUR = 3_600_000, MILE = 1609.344;
const P = { lat: 10, lng: -40 };
const car = (id: string, refuelMiles?: number): Vehicle => ({ id, name: id, ownership: 'owned', inService: null, line34: null, line35: null, line36: null, ...(refuelMiles === undefined ? {} : { refuelMiles }) });
const stop = (h: number): Item => ({ kind: 'stop', start: h * HOUR, end: (h + 1) * HOUR, position: { value: P } }) as unknown as Item;
const drive = (h: number, miles: number | null, vehicle: string | null = 'a', awaiting: string | null = null): Item => ({
  kind: 'trip', mode: 'drive', start: h * HOUR, end: (h + 1) * HOUR, awaiting, vehicle: vehicle === null ? null : { value: vehicle }, distance: miles === null ? null : { value: miles * MILE },
}) as unknown as Item;
/** Stop 0, drive 1 of `miles[0]`, stop 2, drive 3 of `miles[1]`, ...: item `seq` starts at hour `seq`. */
const line = (...miles: number[]): Item[] => [stop(0), ...miles.flatMap((m, i) => [drive(2 * i + 1, m), stop(2 * i + 2)])];
const pay = (seq: number, extra: Partial<FuelPayment> = {}): FuelPayment => ({ time: (seq + 0.5) * HOUR, cents: 5000, position: P, seq, atStop: seq % 2 === 0, row: null, confidence: 0.7, evidence: [], ask: false, ...extra });
const run = (items: readonly Item[], payments: readonly FuelPayment[], extra: Partial<RefuelInput> = {}) => refuelStretches({ items, payments, vehicles: [car('a')], yes: [], kept: [], from: null, ...extra });
const brief = (s: ReturnType<typeof run>) => s.map((x) => [Math.round(x.miles), x.kind]);

describe('LOC-08 refuels', () => {
  const six = line(300, 300, 300, 300, 300, 700), all = [0, 2, 4, 6, 8, 10, 12].map((s) => pay(s));
  it('main path: the limit is 1.5 times the median; what the user entered wins', () => {
    const learned = run(six, all);
    expect(learned.map((s) => s.kind)).toEqual([null, null, null, null, null, 'long']);
    expect(learned[0]!.limit).toMatchObject({ entered: false, from: 6 });
    expect(learned[0]!.limit!.miles).toBeCloseTo(450);
    expect(run(six, all, { vehicles: [car('a', 800)] }).every((s) => s.kind === null)).toBe(true);
    expect(run(six, all, { vehicles: [car('a', 250)] }).every((s) => s.kind === 'long')).toBe(true);
  });
  it('4 stretches teach no limit', () => {
    const s = run(line(300, 300, 300, 900), all.slice(0, 5));
    expect(s.map((x) => [x.limit, x.kind])).toEqual([[null, null], [null, null], [null, null], [null, null]]);
  });
  it('an applied "gas station" answer is a refuel and splits the long stretch', () => {
    const items = line(400, 500);
    expect(brief(run(items, [pay(0), pay(4)], { vehicles: [car('a', 600)] }))).toEqual([[900, 'long']]);
    const s = run(items, [pay(0), pay(4)], { vehicles: [car('a', 600)], yes: [{ start: 2 * HOUR, end: 3 * HOUR, position: P, placeId: null }] });
    expect(brief(s)).toEqual([[400, null], [500, null]]);
    expect(s[0]!.b).toMatchObject({ confirmed: true, paid: false, time: 2 * HOUR });
  });
  it('a "No" at the stop, or at a tap inside a drive, takes the refuel away', () => {
    const items = line(300, 20, 300), payments = [pay(0), pay(2), pay(3), pay(6)];
    expect(brief(run(items, payments))).toEqual([[300, null], [10, 'short'], [310, null]]); // the drive with the tap is split by time
    const [, short] = run(items, payments);
    expect(short!.a.denials).toEqual([{ rule: 'LOC-04', start: 2 * HOUR, end: 3 * HOUR, position: P }]);
    expect(short!.b.denials).toEqual([{ rule: 'LOC-07', start: 3.5 * HOUR, end: 3.5 * HOUR, position: P }]);
    expect(brief(run(items, payments, { kept: short!.a.denials! }))).toEqual([[310, null], [310, null]]);
    expect(brief(run(items, payments, { kept: short!.b.denials! }))).toEqual([[300, null], [320, null]]);
  });
  it('one visit: the same stop, within 30 min, or no miles in between', () => {
    const same = [pay(2), pay(2, { time: 2.6 * HOUR })];
    expect(run(line(300, 300), [...same, pay(4)])).toHaveLength(1);
    expect(run(line(300, 0, 300), [pay(2), pay(4), pay(6)])).toMatchObject([{ a: { seqs: [2, 4], denials: [{ rule: 'LOC-04' }, { rule: 'LOC-04' }] } }]);
    expect(run(line(300, 5), [pay(2, { time: 2.9 * HOUR }), pay(3, { time: 3.2 * HOUR })])).toEqual([]);
  });
  it('a tap with neither a stop nor a place cannot be denied', () => {
    expect(run(line(20), [pay(0), pay(1, { position: null })])[0]!.b.denials).toBeNull();
  });
  it('a "No" at a tap holds when newer files put a stop there; "Yes, add the stop" confirms a tap still inside a drive', () => {
    const key = (seq: number) => ({ start: (seq + 0.5) * HOUR, end: (seq + 0.5) * HOUR, position: P });
    expect(run(line(20), [pay(0), pay(2)], { kept: [{ rule: 'LOC-07', ...key(2) }] })).toEqual([]);
    expect(run(line(20), [pay(0), pay(1)], { yes: [{ ...key(1), placeId: null }] })[0]!.b.confirmed).toBe(true);
  });
  it('a stretch with unknown miles teaches nothing', () => {
    const items = line(300, 300, 300, 300, 300);
    items[1] = drive(1, 300, 'a', 'SEG-12');
    expect(run([stop(0), ...items.slice(1)], [0, 2, 4, 6, 8, 10].map((x) => pay(x)))[0]!.limit).toBeNull();
  });
  it('a short stretch is not called short while a drive in it waits or has no distance or vehicle', () => {
    for (const d of [drive(3, 10, 'a', 'SEG-12'), drive(3, null), drive(3, 10, null)]) {
      expect(run([stop(0), drive(1, 5), stop(2), d, stop(4), drive(5, 5), stop(6)], [pay(0), pay(6)])).toMatchObject([{ unknown: true, kind: null }]);
    }
  });
  it('each vehicle has its own stretches; a taxi has none; refuels before the cutoff are ignored', () => {
    const items = [stop(0), drive(1, 300), stop(2), drive(3, 50, 'b'), stop(4), drive(5, 7, 'taxi'), stop(6), drive(7, 300), stop(8), drive(9, 80, 'b'), stop(10)];
    const s = run(items, [2, 4, 6, 8, 10].map((x) => pay(x)), { vehicles: [car('a'), car('b')] });
    expect(s.map((x) => [x.vehicle, Math.round(x.miles)])).toEqual([['a', 300], ['b', 80]]);
    expect(run(items, [pay(2), pay(8)], { from: 3 * HOUR })).toEqual([]);
  });
});

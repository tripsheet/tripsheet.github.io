// LOC-07 (design 0065) on tiny built timelines; the whole import path is in tests/worker/fuel.test.ts.
import { describe, expect, it } from 'vitest';
import { fuelPayments, type FuelPayment } from '../../src/core/fuel';
import { gasStops, suggestGas } from '../../src/core/gas';
import type { Tap } from '../../src/core/gpay';
import type { Item, Trip } from '../../src/core/items';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { at, expandDay, pattern, plane, type DayScenario } from '../helpers/dayScenario';
import pair from '../fixtures/synthetic/LOC-07-fuel-pair.json';
import orderPayment from '../fixtures/synthetic/LOC-07-order-payment.json';
import pickupStation from '../fixtures/synthetic/LOC-07-pickup-station.json';
import inDrive from '../fixtures/synthetic/LOC-07-tap-in-drive.json';

interface Case extends DayScenario {
  taps: { minute: number; x: number; y: number; cents: number }[];
  rows?: { date: string; cents: number; merchant: string }[];
}
const tapsOf = (c: Case): Tap[] => c.taps.map((t, index) => ({ time: at(t.minute), cents: t.cents, position: plane(t.x, t.y), failed: false, origin: { fileId: 'p', index } })).sort((a, b) => a.time - b.time);
const run = (c: Case, taps = tapsOf(c), added: { time: number; position: { lat: number; lng: number } }[] = []) => {
  const input = expandDay(c);
  const tl = buildTimeline({ ...input, answers: { ...input.answers, taps: added } });
  expect(checkTimeline(tl.items)).toEqual([]); // SEG-01
  const rows = (c.rows ?? []).map((r, i) => ({ ...r, reference: null, origin: { fileId: 'c', row: i + 2 } }));
  const fuel = fuelPayments(tl.items, taps, rows, input.orders, 'UTC');
  return { items: tl.items, fuel, stops: gasStops(tl.items, tl.unattached, input.facts.visits, fuel) };
};
const meters = (items: readonly Item[]) => items.filter((i): i is Trip => i.kind === 'trip').map((t) => t.distance!.value);

describe('LOC-07 fuel payments', () => {
  it('main path: a paired tap at a 6-min stop is marked at 0.9 and suggests a gas station; no item changes', () => {
    const { items, fuel, stops } = run(pair as unknown as Case);
    expect(fuel).toHaveLength(1);
    expect(fuel[0]).toMatchObject({ seq: 2, atStop: true, confidence: 0.9, ask: false, row: { merchant: 'IMAGINARY FUEL', date: '2026-01-05' } });
    const paid = stops.filter((s) => s.paid);
    expect(paid.map((s) => s.seq)).toEqual([2]);
    const s = suggestGas(paid[0]!, [], [])!;
    expect(s.confidence).toBe(0.9);
    expect(s.evidence.every((e) => e.rule === 'LOC-07')).toBe(true);
    expect(items[2]).toMatchObject({ kind: 'stop', type: { value: 'stop' } });
  });
  it('step 8: unpaired 0.7; paired with no place 0.75', () => {
    const c = pair as unknown as Case;
    expect(run({ ...c, rows: [] }).fuel[0]).toMatchObject({ confidence: 0.7, row: null });
    expect(run(c, tapsOf(c).map((t) => ({ ...t, position: null }))).fuel[0]).toMatchObject({ atStop: true, confidence: 0.75 });
  });
  it('step 5 (failure path): one row and two payments on its date pair with neither, whatever the amounts', () => {
    const c = pair as unknown as Case;
    const { fuel } = run({ ...c, taps: [...c.taps, { minute: 1, x: 0, y: 0, cents: 200 }] });
    expect(fuel.map((f) => [f.row, f.confidence])).toEqual([[null, 0.7], [null, 0.7]]);
    expect(fuel[0]!.evidence.map((e) => e.note).join()).toContain('could be any of 2 payments');
  });
  it('step 5: a failed tap and its retry are one payment; a payment on the row\'s date is preferred to one a day off', () => {
    const c = pair as unknown as Case;
    const retry = run({ ...c, taps: [...c.taps, { minute: 23, x: 6080, y: 0, cents: 7500 }] });
    expect(retry.fuel.map((f) => f.confidence)).toEqual([0.9, 0.9]);
    const nextDay = run({ ...c, taps: [...c.taps, { minute: 1440 + 22, x: 0, y: 0, cents: 7500 }] });
    expect(nextDay.fuel.map((f) => f.row !== null)).toEqual([true, false]);
  });
  it('step 5: two rows that could only be the same payment pair with nothing', () => {
    const c = pair as unknown as Case;
    const { fuel } = run({ ...c, rows: [...c.rows!, { date: '2026-01-05', cents: 1000, merchant: 'OTHER' }] });
    expect(fuel[0]).toMatchObject({ row: null, confidence: 0.7 });
  });
  it('step 5: a row a day off still pairs, two days off does not', () => {
    const c = pair as unknown as Case;
    const on = (date: string) => run({ ...c, rows: [{ date, cents: 1, merchant: 'M' }] }).fuel[0]!.row;
    expect(on('2026-01-06')).not.toBeNull();
    expect(on('2026-01-07')).toBeNull();
  });
  it('step 9: a paid stop is suggested up to 30 min, by the payment alone over 15', () => {
    const c = pair as unknown as Case;
    const car = (stand: number) => [{ stand: 10 }, { drive: 10, east: 6000 }, { stand }, { drive: 10, east: 6000 }, { stand: 10 }];
    const paid = (stand: number) => run({ ...c, car: car(stand) }).stops.filter((s) => s.seq === 2);
    expect(paid(22)).toMatchObject([{ long: true }]);
    expect(paid(31)).toEqual([]);
  });
  it('failure path: a tap in the order window and a tap of a store amount give no mark (D-88)', () => {
    const { fuel, stops } = run(orderPayment as unknown as Case);
    expect(fuel).toEqual([]);
    expect(stops.filter((s) => s.paid)).toEqual([]);
  });
  it('failure path: a tap at a pickup stop 10 min before its confirmation is marked and asks nothing', () => {
    const { fuel, stops } = run(pickupStation as unknown as Case);
    expect(fuel).toMatchObject([{ seq: 2, atStop: true, ask: false }]);
    expect(stops.filter((s) => s.seq === 2)).toEqual([]);
  });
});

describe('LOC-07 step 10: a tap inside a drive', () => {
  const c = inDrive as unknown as Case;
  const added = [{ time: at(20), position: plane(5000, 60) }];

  it('asks on a Google drive; yes splits it into trip, stop, trip whose distances add up (DIST-05)', () => {
    const before = run(c);
    expect(before.fuel).toMatchObject([{ seq: 1, atStop: false, ask: true }]);
    expect(pattern(before.items)).toBe('S T S');
    const after = run(c, tapsOf(c), added);
    expect(pattern(after.items)).toBe('S T S T S');
    expect(after.items[2]).toMatchObject({ start: at(20), end: at(20), position: { value: plane(5000, 60), source: 'fuel_tap' } });
    const [whole] = meters(before.items), parts = meters(after.items);
    expect(parts[0]! + parts[1]!).toBeCloseTo(whole!, 0);
    expect(after.fuel).toMatchObject([{ seq: 2, atStop: true, ask: false }]);
  });
  it('an answer within 2 min of an end stop adds nothing (failure path)', () => {
    for (const minute of [10.5, 12, 28]) expect(pattern(run(c, tapsOf(c), [{ time: at(minute), position: plane(100, 0) }]).items)).toBe('S T S');
  });
  it('the added stop is kept however short the movement next to it (no SEG-05 absorption)', () => {
    expect(pattern(run(c, tapsOf(c), [{ time: at(13), position: plane(100, 0) }]).items)).toBe('S T S T S');
  });
  it('a failed tap and its retry ask once', () => {
    const two = { ...c, taps: [...c.taps, { minute: 20.5, x: 5000, y: 60, cents: 100 }] };
    expect(run(two).fuel.map((f) => f.ask)).toEqual([true, false]);
  });
  it('failure path: inside a dashcam drive there is no question and the answer splits nothing', () => {
    const cam: Case = { car: [{ stand: 10 }, { drive: 20, east: 10000 }, { stand: 10 }], taps: c.taps };
    const { items, fuel } = run(cam, tapsOf(cam), added);
    expect(pattern(items)).toBe('S T S');
    const [f] = fuel as [FuelPayment];
    expect(f).toMatchObject({ seq: 1, ask: false });
    expect(f.evidence.map((e) => e.note).join()).toContain('the car moving');
  });
});

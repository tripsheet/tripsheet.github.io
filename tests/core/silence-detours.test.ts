// SEG-13 (d), EVT-02: detours on foot around the drives of a dashcam silence (issues #338, #342, #461). All places are invented.
import { describe, expect, it } from 'vitest';
import type { Item, Stop, Trip } from '../../src/core/items';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { haversineMeters, type LatLng } from '../../src/core/geo';
import { roadPlan } from '../../src/core/road';
import { pathMeters } from '../../src/core/track';
import { at, expandDay, plane, type DayScenario } from '../helpers/dayScenario';

const run = (sc: DayScenario): Item[] => {
  const { items } = buildTimeline(expandDay(sc));
  expect(checkTimeline(items)).toEqual([]);
  return items;
};
const trips = (items: readonly Item[]) => items.filter((i): i is Trip => i.kind === 'trip');
const km = (items: readonly Item[]) => trips(items).map((t) => (t.mode === 'drive' ? Math.round(t.distance!.value) : t.mode));
const silent = (east: number): DayScenario['car'] => [{ stand: 30 }, { off: 40, east }, { stand: 20 }];
const later: DayScenario['car'] = [{ drive: 10, east: 3000 }, { stand: 10 }];

describe('SEG-13 d: the gap into the camera\'s stop after a detour on foot (issue #342)', () => {
  const past: DayScenario = { car: silent(1500), google: [
    { drive: [32, 38], from: [0, 0], to: [1200, 0], meters: 1200 }, { walk: [38, 50], from: [1200, 0], to: [2200, 0] }, { visit: [50, 58], at: [2200, 0] }] };
  const beside: DayScenario = { car: silent(1500), google: [
    { drive: [32, 38], from: [0, 0], to: [600, 0], meters: 600 }, { walk: [38, 50], from: [600, 0], to: [1700, 0] }, { visit: [50, 58], at: [1700, 0] }] };

  it('the gap drive runs from where the last drive left the car, in one question', () => {
    for (const [sc, want] of [[past, [1200, 'walk', 300]], [beside, [600, 'walk', 900]]] as const) {
      const items = run(sc);
      expect(km(items)).toEqual(want);
      expect(trips(items).map((t) => t.reviews.map((r) => r.rule))).toEqual([[], [], ['SEG-03']]);
      const visit = items.at(-3) as Stop; // the place the driver walked to keeps its position
      expect(haversineMeters(visit.position.value, plane(want[0] === 600 ? 1700 : 2200, 0))).toBeLessThan(1);
    }
  });

  it('SEG-18 asks nothing more when the car drives on', () => {
    const items = run({ ...beside, car: [...beside.car!, ...later!] });
    expect(km(items)).toEqual([600, 'walk', 900, 3000]);
    expect(items.flatMap((i) => i.reviews)).toHaveLength(1);
  });

  it('an answer settles the whole way, with no second question about the walk', () => {
    const sc = { ...beside, car: [...beside.car!, ...later!] };
    const ask = run(sc).flatMap((i) => i.reviews)[0]!;
    for (const [drove, want] of [['car', [600, 'walk', 900, 3000]], ['other', [600, 'walk', 'other', 3000]]] as const) {
      const input = expandDay(sc);
      const { items } = buildTimeline({ ...input, answers: { ...input.answers, drove: [{ rule: 'SEG-03', ...ask.key, position: ask.key.position!, drove }] } });
      expect(km(items), drove).toEqual(want);
      expect(items.flatMap((i) => i.reviews.map((r) => r.rule)), drove).toEqual(drove === 'car' ? ['DIST-06'] : []);
    }
  });

  it('an order event in the gap adds no miles', () => {
    const items = run({ ...beside, orders: [{ pickup: 5, delivery: 64 }] });
    expect(trips(items).filter((t) => t.mode === 'drive').reduce((sum, t) => sum + t.distance!.value, 0)).toBeCloseTo(1500, 0);
  });
});

describe('SEG-13 d: where the car stood before the gap (issue #342)', () => {
  const drive = (to: number, meters = to) => ({ drive: [32, 38] as [number, number], from: [0, 0] as [number, number], to: [to, 0] as [number, number], meters });
  const walk = (from: number, to: number) => ({ walk: [38, 50] as [number, number], from: [from, 0] as [number, number], to: [to, 0] as [number, number] });

  it('a gap over 800 m, a drive by SEG-03 alone, is measured the same way', () => {
    const items = run({ car: [...silent(1500)!, ...later!], google: [drive(1200), walk(1200, 2350), { visit: [50, 58], at: [2350, 0] }] });
    expect(km(items)).toEqual([1200, 'walk', 300, 3000]);
    expect(items.flatMap((i) => i.reviews)).toHaveLength(1);
  });

  it("home 1.1 km from the camera's place is no car parked near home (D-89)", () => {
    const items = run({ car: silent(1500), places: [{ kind: 'home', id: 'h', at: [2600, 0] }], google: [drive(900), walk(900, 2600), { visit: [50, 58], at: [2600, 0] }] });
    expect(km(items)).toEqual([900, 'walk', 600]);
  });

  it('a drive absorbed where the car stood counts once (SEG-05)', () => {
    const items = run({ car: [...silent(2500)!, ...later!], google: [{ drive: [32, 36], from: [0, 0], to: [1000, 0], meters: 1000 }, { visit: [36, 41], at: [1000, 0] },
      { drive: [41, 43], from: [1000, 0], to: [1400, 0], meters: 400 }, { walk: [43, 55], from: [1400, 0], to: [3200, 0] }, { visit: [55, 58], at: [3200, 0] }] });
    expect(trips(items).reduce((sum, t) => sum + (t.distance?.value ?? 0), 0)).toBeCloseTo(2500 + 3000, -1);
    expect(items.flatMap((i) => i.reviews)).toHaveLength(1);
  });

  it('raw points that show the way of the gap still measure it', () => {
    const items = run({ car: silent(1500), google: [drive(600), walk(600, 1700), { visit: [50, 54], at: [1700, 0] }],
      points: [[56, 1700, 0], [58, 600, 0], [60, 600, 3000], [64, 1500, 3000], [66, 1500, 0]] });
    expect(km(items).at(-1)).toBe(8000);
  });

  it('a taxi before the gap leaves it as it is: where the car stood is not known', () => {
    const sc: DayScenario = { car: silent(1500), google: [drive(1200), { drive: [40, 50], from: [1200, 0], to: [2350, 0], meters: 1150 }, { visit: [50, 58], at: [2350, 0] }], drives: [{ start: 40, end: 50, answer: 'taxi' }] };
    expect(km(run(sc))).toEqual([1200, 'taxi', 850]);
  });
});

describe('SEG-13 d: lost movement after a Google drive already ended at the camera\'s place (issue #338)', () => {
  it('makes no extra drive', () => {
    const items = run({ car: silent(2800), google: [{ drive: [32, 38], from: [0, 0], to: [1000, 0], meters: 1050, points: false }, { visit: [50, 57], at: [3100, 0] }],
      points: [[32, 0, 0], [35, 500, 0], [38, 1000, 0], [50, 2800, 0]] });
    expect(trips(items).map((t) => t.mode)).toEqual(['drive', 'other']);
    expect(trips(items)[0]!.distance!.value).toBeCloseTo(3150, -1);
  });
});

describe('EVT-02: an order event in a drive over a walk (issue #461)', () => {
  const total = (items: readonly Item[]) => Math.round(trips(items).reduce((sum, t) => sum + (t.distance?.value ?? 0), 0));

  it('a drive made for the move is not sent through the walk', () => {
    const items = run({ car: silent(2000), orders: [{ pickup: 10, delivery: 45 }],
      google: [{ walk: [35, 45], from: [0, 0], to: [3000, 0] }, { walk: [45, 60], from: [3000, 0], to: [0, 0] }] });
    expect(total(items)).toBe(2000);
    const stop = items.find((i): i is Stop => i.kind === 'stop' && i.events.some((e) => e.kind === 'delivery'))!;
    expect(stop.start).toBe(at(45));
    expect(haversineMeters(stop.position.value, plane(3000, 0))).toBeLessThan(5); // where the driver was
  });

  it('a store placed by hand takes the car with it', () => {
    const items = run({ car: silent(2000), orders: [{ pickup: 45, delivery: 80, store: 'Cafe' }], venues: [{ store: 'Cafe', at: [2500, 0] }],
      google: [{ walk: [35, 45], from: [0, 0], to: [3000, 0] }, { walk: [45, 60], from: [3000, 0], to: [0, 0] }] });
    expect(km(items)).toEqual([2500, 500]);
  });

  it('nor is a walk made a drive', () => {
    const items = run({ car: silent(1500), orders: [{ pickup: 10, delivery: 60 }],
      google: [{ drive: [40, 50], from: [0, 0], to: [600, 0], meters: 600 }, { walk: [55, 66], from: [600, 0], to: [2600, 0] }] });
    expect(total(items)).toBe(1500);
  });

  const issue: DayScenario = { car: silent(2000), google: [{ walk: [35, 45], from: [0, 0], to: [3000, 0] }, { walk: [45, 60], from: [3000, 0], to: [0, 0] }] };
  const order = { orders: [{ pickup: 10, delivery: 45 }] };

  it('the road map, the road check and the day map leave out the points of the walk too (DIST-12, DIST-09, DIST-07 h)', () => {
    const through = (a: LatLng, b: LatLng, pts: readonly LatLng[]) => ({ meters: pathMeters([a, ...pts, b]), via: pts.length, ignored: 0, line: [] });
    for (const sc of [issue, { ...issue, ...order }]) {
      const input = expandDay(sc);
      const { items } = buildTimeline({ ...input, map: { release: 'test.0', route: through } });
      expect(total(items)).toBe(2000);
      items.forEach((t, i) => {
        if (t.kind !== 'trip') return;
        const plan = roadPlan(t, items[i - 1], items[i + 1], { points: input.facts.points, track: input.facts.points }, input.periods);
        expect(plan!.coordinates).toBe(2);
      });
    }
  });

  it("the car's own points still lead the drive beside a short walk", () => {
    const points: [number, number, number][] = [[33, 0, 0], [40, 1500, 2000], [49, 3000, 4000], [56, 4500, 2000], [64, 6000, 0]];
    const items = run({ car: silent(6000), points, orders: [{ pickup: 10, delivery: 49 }], google: [{ walk: [68, 69.5], from: [6000, 0], to: [6050, 0] }] });
    expect(total(items)).toBe(10000);
    // A walk to the door holds the only point near the customer.
    const door = run({ car: silent(6000), points: [[33, 0, 0], [50, 3000, 4000], [64, 6000, 0]], orders: [{ pickup: 10, delivery: 50 }],
      google: [{ walk: [49, 51], from: [3000, 4000], to: [3040, 4000], points: false }] });
    expect(total(door)).toBe(10000);
  });
});

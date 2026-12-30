// SEG-19 (design 0085, issue #566): the car left during a Google visit. Synthetic days only; times in minutes, places in meters east.
import { describe, expect, it } from 'vitest';
import type { Item, Stop, Trip } from '../../src/core/items';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { at, expandDay, plane, type DayScenario } from '../helpers/dayScenario';

const build = (sc: DayScenario): Item[] => {
  const { items } = buildTimeline(expandDay(sc));
  expect(checkTimeline(items)).toEqual([]);
  return items;
};
const trips = (items: readonly Item[]): Trip[] => items.filter((i): i is Trip => i.kind === 'trip');
const stops = (items: readonly Item[]): Stop[] => items.filter((i): i is Stop => i.kind === 'stop');
const shape = (items: readonly Item[]): string[] => items.map((i) => (i.kind === 'trip' ? i.mode : 'S'));
const rules = (items: readonly Item[]): string[] => items.flatMap((i) => i.reviews.map((r) => r.rule));

/** A visit to the store from 10 to 60, then a walk that Google starts 5 km away, at the customer. */
const late = (points: [number, number, number][]): DayScenario => ({
  google: [{ drive: [0, 10], from: [-4000, 0], to: [0, 0] }, { visit: [10, 60], at: [0, 0] }, { walk: [60, 68], from: [5000, 0], to: [5100, 0] },
    { visit: [68, 75], at: [5100, 0] }, { drive: [75, 85], from: [5100, 0], to: [9000, 0] }, { visit: [85, 100], at: [9000, 0] }],
  points,
});
/** The pickup at 20 and the delivery at 30 of one order, inside one visit from 10 to 60. */
const round = (points: [number, number, number][], delivery = 30): DayScenario => ({
  google: [{ drive: [0, 10], from: [-4000, 0], to: [0, 0] }, { visit: [10, 60], at: [0, 0] }, { drive: [60, 70], from: [0, 0], to: [6000, 0] }, { visit: [70, 90], at: [6000, 0] }],
  orders: [{ pickup: 20, delivery }], points,
});

describe('SEG-19: the car left during a Google visit', () => {
  it('a visit that ends too late: the drive is built, the walk keeps its own length and nobody is asked about it', () => {
    const items = build(late([[40, 100, 0], [54, 300, 0], [59.5, 4900, 0]]));
    expect(shape(items)).toEqual(['S', 'drive', 'S', 'drive', 'S', 'walk', 'S', 'drive', 'S']);
    const drive = trips(items)[1]!;
    expect([drive.start, drive.end]).toEqual([at(54), at(60)]);
    expect(drive.evidence.map((e) => e.rule)).toContain('SEG-19');
    expect(drive.distance!.value).toBeCloseTo(5000, -2);
    expect(rules(items)).not.toContain('SEG-03');
    expect(rules(items)).toEqual(['DIST-04']); // too few points to be sure of the way
  });

  it('the same points as slow as a walk build nothing', () => {
    const items = build({ ...late([[12, 100, 0], [59.5, 800, 0]]), google: late([]).google!.map((g) => (g.walk ? { ...g, from: [900, 0] } : g)) });
    expect(trips(items).filter((t) => t.evidence.some((e) => e.rule === 'SEG-19'))).toEqual([]);
  });

  it('a delivery round trip inside a visit to the store: two drives with the customer between them', () => {
    const items = build(round([[15, 50, 0], [28, 1500, 0], [32, 1700, 0], [36, 80, 0]]));
    expect(shape(items)).toEqual(['S', 'drive', 'S', 'drive', 'S', 'drive', 'S', 'drive', 'S']);
    const customer = stops(items)[2]!;
    expect(customer.type.value).toBe('customer');
    expect(customer.position.value.lng).toBeCloseTo(plane(1600, 0).lng, 5);
    const [, there, back] = trips(items);
    expect([there!, back!].map((t) => Math.round(t.distance!.value / 100))).toEqual([16, 18]);
    expect(rules(items)).not.toContain('SEG-19');
  });

  it('a delivery just outside the points away is put at the nearest of them, never back at the store', () => {
    const items = build(round([[15, 50, 0], [31, 1500, 0], [36, 80, 0]]));
    expect(stops(items)[2]!.position.value.lng).toBeCloseTo(plane(1500, 0).lng, 5);
    expect(rules(items)).toContain('EVT-02');
  });

  it('no point shows the drive: no drive is built, and the stop asks', () => {
    for (const points of [[], [[15, 50, 0], [30, 300, 0], [36, 80, 0]]] as [number, number, number][][]) {
      const items = build(round(points));
      expect(shape(items)).toEqual(['S', 'drive', 'S', 'drive', 'S']);
      expect(rules(items)).toEqual(['SEG-19']);
      expect(stops(items)[1]!.reviews[0]!.question).toMatch(/^An order was picked up at \d\d:\d\d and delivered at \d\d:\d\d, both at this stop, and the app found no drive in between\. Did you drive to the customer\?$/);
    }
  });

  it('a far point with no delivery near it is noise (D-54): the visit stays whole', () => {
    const sc = round([[15, 50, 0], [40, 3000, 0], [45, 80, 0]]);
    expect(shape(build({ ...sc, orders: [] }))).toEqual(['S', 'drive', 'S', 'drive', 'S']);
    expect(rules(build(sc))).toEqual(['SEG-19']); // the delivery was 10 min before the point
  });

  /** The places of the stops, in meters east. */
  const places = (items: readonly Item[]): number[] => stops(items).map((x) => Math.round((x.position.value.lng - plane(0, 0).lng) / (plane(1, 0).lng - plane(0, 0).lng)));
  const meters = (items: readonly Item[]): number[] => trips(items).map((t) => Math.round(t.distance?.value ?? 0));

  it('a delivery at the very time of the only far point is there, and the way counts once', () => {
    const items = build(round([[15, 50, 0], [30, 1500, 0], [36, 80, 0]]));
    expect(places(items)).toEqual([-4000, 0, 1500, 0, 6000]);
    expect(meters(items).slice(1, 3)).toEqual([1500, 1500]);
  });

  it('joined to lost movement (SEG-06), the customer stays at the far point and both parts ask about the distance', () => {
    const items = build({ google: [{ drive: [0, 10], from: [-4000, 0], to: [0, 0] }, { visit: [10, 60], at: [0, 0] }, { visit: [90, 120], at: [9000, 0] }],
      orders: [{ pickup: 20, delivery: 58 }], points: [[15, 50, 0], [50, 80, 0], [57, 4500, 0], [91, 9000, 0]] });
    expect(places(items)).toEqual([-4000, 0, 4500, 9000]);
    expect(meters(items).slice(1).reduce((a, b) => a + b, 0)).toBeCloseTo(9000, -2);
    for (const t of trips(items).slice(1)) expect(t.reviews.length).toBeGreaterThan(0);
  });

  it('a second visit at the same place is cut too; a stay Google shows at the customer is kept', () => {
    const sc = round([[15, 50, 0], [28, 1500, 0], [32, 1700, 0], [36, 80, 0]]);
    const twice = build({ ...sc, google: [...sc.google!, { visit: [22, 60], at: [60, 0] }] });
    expect(shape(twice)).toEqual(['S', 'drive', 'S', 'drive', 'S', 'drive', 'S', 'drive', 'S']);
    expect(rules(twice)).not.toContain('SEG-03');
    const customer = build({ ...sc, google: [...sc.google!, { visit: [29, 31], at: [1600, 0] }] });
    expect(places(customer)).toEqual([-4000, 0, 1600, 0, 6000]);
    expect(stops(customer)[2]).toMatchObject({ start: at(29), end: at(31) });
  });

  it('two round trips inside one visit', () => {
    const sc = round([[15, 50, 0], [28, 1500, 0], [32, 1700, 0], [36, 80, 0], [48, 1500, 0], [52, 1700, 0], [56, 80, 0]]);
    expect(places(build({ ...sc, orders: [{ pickup: 20, delivery: 30 }, { pickup: 40, delivery: 50 }] }))).toEqual([-4000, 0, 1600, 0, 1600, 0, 6000]);
  });

  it('a pickup in the camera\'s time at the same visit counts', () => {
    const items = build({ ...round([[23, 50, 0], [28, 1500, 0], [32, 1700, 0], [36, 80, 0]]), carStart: 12, carAt: [0, 0], car: [{ stand: 9 }] });
    expect(places(items)).toContain(1600);
    expect(rules(items)).not.toContain('SEG-19');
  });
});

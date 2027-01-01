// SEG-20 (design 0089, issue #597): a Google walk that hides drives. Synthetic days only; times in minutes, places in meters east.
import { describe, expect, it } from 'vitest';
import type { Item, Trip } from '../../src/core/items';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { at, expandDay, type DayScenario } from '../helpers/dayScenario';

const build = (sc: DayScenario): Item[] => {
  const { items } = buildTimeline(expandDay(sc));
  expect(checkTimeline(items)).toEqual([]);
  return items;
};
const trips = (items: readonly Item[]): Trip[] => items.filter((i): i is Trip => i.kind === 'trip');
const shape = (items: readonly Item[]): string[] => items.map((i) => (i.kind === 'trip' ? i.mode : 'S'));
const rules = (items: readonly Item[]): string[] => items.flatMap((i) => i.reviews.map((r) => r.rule));
type P = [number, number, number];

/** A drive home, a walk from 30 to 200 that starts there and ends 9 km away, and a drive on from there. */
const day = (points: P[], more: Partial<DayScenario> = {}): DayScenario => ({
  google: [{ drive: [0, 10], from: [-4000, 0], to: [0, 0] }, { visit: [10, 30], at: [0, 0] }, { walk: [30, 200], from: [0, 0], to: [9000, 0] },
    { visit: [200, 220], at: [9000, 0] }, { drive: [220, 230], from: [9000, 0], to: [13_000, 0] }, { visit: [230, 250], at: [13_000, 0] }],
  points, ...more,
});
const OUT: P[] = [[33, 1200, 0], [36, 2600, 0], [40, 4000, 0]];
const AROUND: P[] = [[60, 4200, 0], [100, 4100, 300], [150, 3900, 0]];

describe('SEG-20: a Google walk that hides drives', () => {
  it('a fast stretch at each end becomes drive, time on foot, drive, and nobody is asked about the walk', () => {
    const items = build(day([...OUT, ...AROUND, [189, 3500, 0]]));
    expect(shape(items)).toEqual(['S', 'drive', 'S', 'drive', 'S', 'walk', 'S', 'drive', 'S', 'drive', 'S']);
    const [, there, walk, back] = trips(items);
    expect([there!.start, there!.end, walk!.end, back!.end]).toEqual([at(30), at(40), at(189) + 1000, at(200)]);
    for (const t of [there!, back!]) { expect(t.evidence.map((e) => e.rule)).toContain('SEG-20'); expect(t.awaiting).toBeNull(); }
    expect(there!.distance!.value).toBeCloseTo(4000, -2);
    // From the car, not from the last point on foot.
    expect(back!.distance!.value).toBeCloseTo(5000, -2);
    expect(rules(items)).toEqual(['DIST-04', 'DIST-04']); // too few points to be sure of the way
    expect(trips(items)[1]!.reviews[0]!.question).toContain('Google shows no drive here, only a walk');
  });

  it('a drive that starts far from where the last one ended keeps its own start, and SEG-18 asks', () => {
    const items = build(day([...OUT, [90, 5500, 0], [189, 6500, 0]]));
    expect(rules(items)).toContain('SEG-03');
  });

  it('scattered points while walking around make no drive', () => {
    for (const points of [[...AROUND], [[60, 300, 0], [61, 1200, 0], [64, 1150, 0]], [[60, 300, 0], [63, 1600, 0], [66, 350, 0]], [[60, 200, 0], [62, 1900, 0], [85, 250, 0]]] as P[][]) {
      const g = day(points).google!.map((x) => (x.walk ? { ...x, to: [500, 0] as [number, number] } : x));
      const items = build({ google: g, points: points.map(([t, x, y]) => [t, points.length === AROUND.length && x > 3000 ? x - 3900 : x, y]) });
      expect(items.flatMap((i) => i.evidence).filter((e) => e.rule === 'SEG-20')).toEqual([]);
    }
  });

  it("Google's own end of the walk far from a point seconds away is no drive", () => {
    const items = build(day([[30.05, 1500, 0], [60, 1600, 0], [199, 1700, 0], [199.9, 1700, 0]]));
    expect(items.flatMap((i) => i.evidence).filter((e) => e.rule === 'SEG-20')).toEqual([]);
  });

  it('a stretch over which Google shows a drive of its own is that drive', () => {
    const d = day([...OUT, ...AROUND]);
    const items = build({ ...d, google: [...d.google!.slice(0, 3), { drive: [32, 39], from: [800, 0], to: [3700, 0] }, ...d.google!.slice(3)] });
    expect(trips(items).filter((t) => t.start < at(50) && t.evidence.some((e) => e.rule === 'SEG-20'))).toEqual([]);
  });

  it('back to back with a Google drive, the miles of both count once', () => {
    const before: DayScenario = { google: [{ visit: [0, 20], at: [-4000, 0] }, { drive: [20, 30], from: [-4000, 0], to: [0, 0] }, { walk: [30, 200], from: [0, 0], to: [4100, 0] }, { visit: [200, 220], at: [4100, 0] }], points: [...OUT, ...AROUND] };
    const after: DayScenario = { google: [{ visit: [0, 30], at: [4000, 0] }, { walk: [30, 200], from: [4000, 0], to: [9000, 0] }, { drive: [200, 210], from: [9000, 0], to: [13_000, 0] }, { visit: [210, 230], at: [13_000, 0] }], points: [...AROUND, [189, 3900, 0]] };
    // The same with the hidden drive turning back, where no straight line can hide a loss.
    const turn = (sc: DayScenario, f: (x: number) => number, meters: number): DayScenario => ({ points: sc.points!.map(([t, x, y]) => [t, f(x), y]),
      google: sc.google!.map((g) => (g.walk ? { ...g, from: [f(g.from![0]), 0], to: [f(g.to![0]), 0] } : g.visit ? { ...g, at: [g.at![0] === 4100 || g.at![0] === 4000 ? f(g.at![0]) : g.at![0], 0] } : { ...g, meters })) });
    for (const [sc, m] of [[turn(before, (x) => x, 4000), 8000], [turn(after, (x) => x, 4000), 9100], [turn(before, (x) => -x, 4000), 8000], [turn(after, (x) => 18_000 - x, 4000), 9100]] as const) {
      const sum = trips(build(sc)).filter((t) => t.mode === 'drive').reduce((n, t) => n + t.distance!.value, 0);
      expect(Math.round(sum / 100) * 100).toBe(m);
    }
  });
});

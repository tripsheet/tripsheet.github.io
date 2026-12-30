// SEG-05, D-105 (issue #417): the drives around a stop run to and from the place where the car stands; DIST-03 (issue #415): absorbed drives beside a raised one.
import { describe, expect, it } from 'vitest';
import type { Item, Stop, Trip } from '../../src/core/items';
import { roadPlan } from '../../src/core/road';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { expandDay, plane, type DayScenario } from '../helpers/dayScenario';

const build = (sc: DayScenario): Item[] => {
  const { items } = buildTimeline(expandDay(sc));
  expect(checkTimeline(items)).toEqual([]);
  return items;
};
const drives = (items: readonly Item[]): Trip[] => items.filter((i): i is Trip => i.kind === 'trip' && i.mode === 'drive');
const meters = (items: readonly Item[]): number[] => drives(items).map((t) => Math.round(t.distance!.value));
const asked = (items: readonly Item[]): string[] => items.flatMap((i) => i.reviews.map((r) => r.rule));

/** 3000 m to a place with no visit, 280 m on foot to a visit, then 5000 m back the way it came. */
const walked: NonNullable<DayScenario['google']> = [
  { visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3000, 0], meters: 3000, points: false },
  { walk: [20, 24], from: [3000, 0], to: [3280, 0], meters: 280, points: false }, { visit: [24, 50], at: [3280, 0] },
  { drive: [50, 60], from: [3000, 0], to: [-2000, 0], meters: 5000, points: false }, { visit: [60, 90], at: [-2000, 0] },
];

describe('SEG-05: a walk from the parked car to a visit (issue #417)', () => {
  it('the drives run to and from the parked car, and the stop stays at the visit', () => {
    const items = build({ google: walked });
    expect(meters(items)).toEqual([3000, 5000]);
    expect(asked(items)).toEqual([]);
    const stop = items[2] as Stop;
    expect(stop.position.value).toEqual(plane(3280, 0));
    expect(stop.car).toEqual(plane(3000, 0));
    expect(stop.evidence.some((e) => e.rule === 'SEG-05' && e.note.includes('the car stayed'))).toBe(true);
  });
  it('the road check asks for the same way (DIST-09)', () => {
    const sc = expandDay({ google: walked }), items = buildTimeline(sc).items;
    expect(roadPlan(items[1]!, items[0], items[2], sc.facts, sc.periods)).toMatchObject({ to: plane(3000, 0) });
    expect(roadPlan(items[3]!, items[2], items[4], sc.facts, sc.periods)).toMatchObject({ from: plane(3000, 0) });
  });
  it('without a drive that ended there the car is not known to stand there: the visit counts as before', () => {
    const [, , walk, ...rest] = walked;
    const items = build({ google: [{ visit: [0, 5], at: [2000, 0] }, { walk: [5, 20], from: [2000, 0], to: [3000, 0], meters: 1000, points: false }, walk!, ...rest] });
    expect((items[2] as Stop).car).toBeUndefined();
  });
  it("the end of a drive Google displaces (DIST-02) is not where the car stands", () => {
    // Out 1500 m and back to the start by the recorded points; Google reports 200 m and an end 300 m from the visit.
    const loop: [number, number, number][] = [[10.5, 300, 0], [12, 900, 0], [14, 1500, 0], [16, 900, 0], [18, 300, 0], [19.5, 0, 0]];
    const items = build({ google: [
      { visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [100, 0], to: [300, 0], meters: 200 },
      { walk: [20, 24], from: [300, 0], to: [0, 0], meters: 300 }, { visit: [24, 50], at: [0, 0] },
    ], points: loop });
    expect(drives(items)[0]!.distance!.evidence.some((e) => e.rule === 'DIST-02')).toBe(true);
    expect(items.some((i) => i.kind === 'stop' && i.car !== undefined)).toBe(false);
    expect(meters(items)).toEqual([3000]);
  });
  it('a short drive before the walk: the car stands where that drive ended', () => {
    const items = build({ google: [
      { visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3000, 0], meters: 3000, points: false },
      { drive: [21, 23], from: [3000, 0], to: [3100, 0], meters: 100, points: false }, { walk: [23, 27], from: [3100, 0], to: [3550, 0], meters: 450, points: false },
      { visit: [27, 50], at: [3550, 0] }, { drive: [50, 60], from: [3100, 0], to: [-2000, 0], meters: 5100, points: false }, { visit: [60, 90], at: [-2000, 0] },
    ] });
    expect(meters(items)).toEqual([3000, 5200]); // the 100 m go to the next drive
    expect(asked(items)).toEqual([]);
  });
  it('a movement Google gave no mode may be the car: the drives still run to the visit', () => {
    const items = build({ google: walked.map(({ walk, ...g }) => (walk ? { ...g, nomode: walk } : g)) });
    expect(items.some((i) => i.kind === 'stop' && i.car !== undefined)).toBe(false);
    expect(meters(items)).toEqual([3280, 5280]);
  });
  it('the camera decides where the car is: a dashcam stop after the walk keeps its own place', () => {
    // The car really stands at 3280 m, so the way there is a drive's.
    const items = build({ google: walked.slice(0, 4), carStart: 30, carAt: [3280, 0], car: [{ stand: 20 }] });
    expect(meters(items)).toEqual([3280]);
    expect(items.some((i) => i.kind === 'stop' && i.car !== undefined)).toBe(false);
  });
});

describe('SEG-05, DIST-03: an absorbed drive beside a raised one (issue #415)', () => {
  /** Out to `reach`, back 400 m to the camera's place 3000 m out. */
  const back = (google: number): Item[] => build({ google: [
    { visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3400, 0], meters: google, points: false }, { visit: [20, 30], at: [3400, 0] },
    { drive: [30, 33], from: [3400, 0], to: [3000, 0], meters: 400, points: false }, { visit: [33, 60], at: [3000, 0] },
  ], carStart: 40, carAt: [3000, 0], car: [{ stand: 20 }] });
  it("a longer distance by Google never gives a shorter total", () => {
    const total = (google: number): number => { const items = back(google); return Math.round(drives(items)[0]!.distance!.value + (items.at(-1) as Stop).carryMeters); };
    expect([2900, 3100, 3400, 3600].map(total)).toEqual([3800, 3800, 3800, 4000]);
  });
  it('recorded points far off the line never add their path to the next drive without a question', () => {
    const items = build({ google: [
      { visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3400, 0], meters: 3100 },
      { drive: [21, 24], from: [3400, 0], to: [3000, 0], meters: 400 }, { visit: [24, 60], at: [3000, 0] },
      { drive: [60, 70], from: [3000, 0], to: [8000, 0], meters: 5000 }, { visit: [70, 90], at: [8000, 0] },
    ], points: [[12, 500, 2500], [14, 1500, 2500], [16, 2500, 2500], [18, 3300, 1500]] });
    expect(meters(items)).toEqual([3100, 5700]); // 400 m back, and 300 m to the straight line of the way out
  });
  it('the same after a drive that itself took the meters of an absorbed one', () => {
    const chain = (google: number): number[] => meters(build({ google: [
      { visit: [-20, -10], at: [-400, 0] }, { drive: [-10, -7], from: [-400, 0], to: [0, 0], meters: 400, points: false }, { visit: [-7, 10], at: [0, 0] },
      { drive: [10, 20], from: [0, 0], to: [3400, 0], meters: google, points: false },
      { drive: [21, 24], from: [3400, 0], to: [3000, 0], meters: 400, points: false }, { visit: [24, 60], at: [3000, 0] },
      { drive: [60, 70], from: [3000, 0], to: [8000, 0], meters: 5000, points: false }, { visit: [70, 90], at: [8000, 0] },
    ] }));
    expect(chain(2900)).toEqual([3400, 5800]);
    expect(chain(3100)).toEqual([3500, 5700]);
  });
  it("the absorbed drive's own meters are no part of the raise DIST-04 asks about", () => {
    const on = (google: number): Item[] => build({ google: [
      { visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3000, 0], meters: google, points: false }, { visit: [20, 30], at: [3000, 0] },
      { drive: [30, 33], from: [3000, 0], to: [3400, 0], meters: 400, points: false }, { visit: [33, 60], at: [3400, 0] },
    ], carStart: 40, carAt: [3400, 0], car: [{ stand: 20 }] });
    const small = on(2900), big = on(2600);
    expect(meters(small)).toEqual([3400]);
    expect(drives(small)[0]!.reviews).toEqual([]);
    expect(drives(big)[0]!.reviews.map((r) => r.rule)).toEqual(['DIST-04']);
  });
  it("an absorbed drive carries at least the straight line from 100 m on", () => {
    const short = (east: number, google: number): Item[] => build({ google: [
      { visit: [0, 10], at: [0, 0] }, { drive: [10, 13], from: [0, 0], to: [east, 0], meters: google, points: false }, { visit: [13, 30], at: [east, 0] },
      { drive: [30, 40], from: [east, 0], to: [east + 3000, 0], meters: 3000, points: false }, { visit: [40, 60], at: [east + 3000, 0] },
    ] });
    const items = short(400, 250);
    expect(meters(items)).toEqual([3400]);
    expect((items[0] as Stop).evidence.some((e) => e.rule === 'DIST-03')).toBe(true);
    expect(meters(short(90, 60))).toEqual([3090]); // the straight line between the stops still holds the total
  });
});

// SEG-18 (design 0074): the next drive starts where the last one ended. Synthetic days only; times in minutes, places in meters east.
import { describe, expect, it } from 'vitest';
import type { DroveAnswer, Item, Review, Stop, Trip } from '../../src/core/items';
import { applyRoadAnswers, roadAnswer, roadPlan, type RoadAnswer } from '../../src/core/road';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import type { PipelineResult } from '../../src/core/pipeline';
import { buildTracks } from '../../src/worker/days';
import { at, expandDay, type DayScenario } from '../helpers/dayScenario';

type Google = NonNullable<DayScenario['google']>[number];
const visit = (s: number, e: number, x: number): Google => ({ visit: [s, e], at: [x, 0] });
const move = (kind: 'drive' | 'walk' | 'other' | 'nomode', s: number, e: number, a: number, b: number): Google => ({ [kind]: [s, e], from: [a, 0], to: [b, 0] });
const build = (sc: DayScenario, drove: DroveAnswer[] = []): Item[] => {
  const input = expandDay(sc), { items } = buildTimeline({ ...input, answers: { ...input.answers, drove } });
  expect(checkTimeline(items)).toEqual([]);
  return items;
};
const trips = (items: readonly Item[]): Trip[] => items.filter((i): i is Trip => i.kind === 'trip');
const open = (items: readonly Item[]): Review[] => trips(items).flatMap((t) => t.reviews).filter((r) => ['SEG-03', 'SEG-06', 'SEG-09'].includes(r.rule));
const asks = (items: readonly Item[]): Review[] => open(items).filter((r) => r.question.startsWith('Your drive that ended'));
const answer = (r: Review, drove: DroveAnswer['drove']): DroveAnswer => ({ rule: 'SEG-03', start: r.key.start, end: r.key.end, position: r.key.position!, drove });
const miles = (items: readonly Item[]): number => trips(items).reduce((n, t) => n + (t.mode === 'drive' ? t.distance!.value : 0), 0);
/** What each answer to the one question adds, in meters. */
const adds = (sc: DayScenario, drove: DroveAnswer['drove']): number => {
  const items = build(sc), r = asks(items);
  expect(r).toHaveLength(1);
  const now = build(sc, [answer(r[0]!, drove)]);
  expect(asks(now)).toEqual([]);
  return Math.round(miles(now) - miles(items));
};

/** A drive to 3000, `between` from minute 20 to 60, then a drive from `x` to 8000. */
const day = (x: number, between: Google[], more: Partial<DayScenario> = {}): DayScenario =>
  ({ google: [visit(0, 10, 0), move('drive', 10, 20, 0, 3000), ...between, move('drive', 60, 70, x, 8000), visit(70, 90, 8000)], ...more });
const walked = day(4000, [visit(20, 30, 3000), move('walk', 30, 45, 3000, 4000), visit(45, 60, 4000)]);
const detour = day(3200, [visit(20, 25, 3000), move('walk', 25, 40, 3000, 5000), visit(40, 42, 5000), move('walk', 42, 56, 5000, 3200), visit(56, 60, 3200)]);

describe('SEG-18: follow the car', () => {
  it('a walk of 1 km between two drives asks once, without miles; "Yes" adds the way and asks about its distance', () => {
    const items = build(walked), r = asks(items)[0]!;
    expect(trips(items).map((t) => [t.mode, t.reviews.map((x) => x.rule)])).toEqual([['drive', []], ['walk', ['SEG-03']], ['drive', []]]);
    expect(trips(items)[1]).toMatchObject({ confidence: 0.5, distance: null });
    expect(trips(items)[1]!.evidence.map((e) => e.rule)).toContain('SEG-18');
    expect(r.question).toMatch(/^Your drive that ended at \d\d:\d\d left the car 0\.62 mi from where your next drive starts at \d\d:\d\d, and the app knows no drive of your car in between\. Did you drive it there\? "Yes" adds 0\.62 mi, the other answers add nothing\.$/);
    const yes = trips(build(walked, [answer(r, 'car')]))[1]!;
    expect(yes).toMatchObject({ mode: 'drive', route: 'DIST-06' });
    expect(yes.reviews.map((x) => x.rule)).toEqual(['DIST-06']);
    expect(yes.reviews[0]!.question).toContain('a straight line from where the car was left to where it was next');
    expect([adds(walked, 'car'), adds(walked, 'other'), adds(walked, 'none')]).toEqual([1000, 0, 0]);
  });

  it('a detour of 2 km with 200 m missing: "Yes" adds 200 m, and the road check routes those 200 m, not the walk', () => {
    expect(adds(detour, 'car')).toBe(200);
    // Points along the walk are not the car's.
    const sc: DayScenario = { ...detour, points: [[28, 3500, 0], [34, 4300, 0], [47, 4400, 0]] };
    const items = build(sc, [answer(asks(build(sc))[0]!, 'car')]);
    const i = items.findIndex((t) => t.kind === 'trip' && t.way !== undefined);
    const { facts, periods } = expandDay(sc);
    const plan = roadPlan(items[i]!, items[i - 1], items[i + 1], facts, periods)!;
    expect(plan.pieces.map((p) => p.points)).toEqual([0]);
    expect(Math.round(plan.line)).toBe(200);
    // The map draws the missing way, not the walk.
    const [piece] = buildTracks({ items, facts, dashcam: { periods } } as unknown as PipelineResult).get(i)!;
    expect(piece).toMatchObject({ source: 'line' });
    expect(piece!.points).toHaveLength(2);
    const accepted = roadAnswer(plan, { ok: true, meters: 260, confidence: 1, sent: 2, ignored: 0, empty: 1, routes: [] }, 'k', 0);
    const after = applyRoadAnswers(items, [accepted], facts, periods);
    expect(after.reviews).toEqual([]);
    expect(after.items[i]).toMatchObject({ distance: { value: 260, source: 'road' }, reviews: [] });
  });

  it('inside a dash session the missing way counts without a question (D-137, issue #590); "other" still takes it out', () => {
    const dash: DayScenario = { ...walked, sessions: [[5, 65]] };
    const items = build(dash), way = trips(items)[1]!;
    expect(trips(items).flatMap((t) => t.reviews)).toEqual([]);
    expect(way).toMatchObject({ mode: 'drive', confidence: 0.7, distance: { source: 'line', confidence: 0.7 } });
    expect(way.evidence.filter((e) => e.rule === 'SEG-18')).toHaveLength(2);
    expect(Math.round(miles(items) - miles(build(walked)))).toBe(1000);
    // The answers of the question that no longer shows keep working.
    const r = asks(build(walked))[0]!;
    expect(Math.round(miles(items) - miles(build(dash, [answer(r, 'other')])))).toBe(1000);
    const yes = build(dash, [answer(r, 'car')]);
    expect(miles(yes)).toBeCloseTo(miles(items), 6);
    expect(trips(yes).flatMap((t) => t.reviews)).toEqual([]);
    expect(trips(yes)[1]!.confidence).toBe(0.7);
  });

  it('outside the session, after a visit home or beside a movement that asks itself, the question stays (D-137)', () => {
    const sessions: [number, number][] = [[5, 65]];
    for (const s of [[25, 65], [5, 55]] as [number, number][]) expect(asks(build({ ...walked, sessions: [s] }))).toHaveLength(1);
    expect(asks(build({ ...walked, sessions, places: [{ kind: 'home', id: 'h', at: [3000, 0] }] }))).toHaveLength(1);
    for (const pending of [[10, 20], [60, 70]] as [number, number][]) expect(trips(build({ ...walked, sessions, pending: [pending] })).filter((t) => t.way)).toEqual([]);
    const beside = day(5000, [visit(20, 30, 3000), move('walk', 30, 38, 3000, 3600), visit(38, 45, 3600), move('drive', 45, 55, 3600, 5000), visit(55, 60, 5000)], { sessions, drives: [{ start: 45, end: 55, answer: 'taxi' }] });
    expect(asks(build(beside))).toHaveLength(1);
  });

  it('several walks: one question, and "Yes" adds the whole way once', () => {
    const back = day(3900, [visit(20, 24, 3000), move('walk', 24, 32, 3000, 3900), visit(32, 36, 3900), move('walk', 36, 44, 3900, 3000), visit(44, 48, 3000), move('walk', 48, 56, 3000, 3900), visit(56, 60, 3900)]);
    expect(trips(build(back)).map((t) => t.reviews.length)).toEqual([0, 1, 0, 0, 0]);
    expect(adds(back, 'car')).toBe(900);
    const row = day(4400, [visit(20, 30, 3000), move('walk', 30, 38, 3000, 3600), visit(38, 45, 3600), move('walk', 45, 55, 3600, 4400), visit(55, 60, 4400)]);
    expect(adds(row, 'car')).toBe(1400);
  });

  it('a taxi between: silent alone; beside a walk "Yes" adds only the walk\'s part', () => {
    const drives = [{ start: 45, end: 55, answer: 'taxi' as const }];
    expect(asks(build(day(5000, [visit(20, 45, 3000), move('drive', 45, 55, 3000, 5000), visit(55, 60, 5000)], { drives })))).toEqual([]);
    const both = day(5000, [visit(20, 30, 3000), move('walk', 30, 38, 3000, 3600), visit(38, 45, 3600), move('drive', 45, 55, 3600, 5000), visit(55, 60, 5000)], { drives });
    expect(asks(build(both))[0]!.question).toMatch(/1\.24 mi from .*"Yes" adds 0\.37 mi/);
    expect(adds(both, 'car')).toBe(600);
  });

  it('"Yes" never adds more than the missing way, nor a short drive that SEG-05 counts already', () => {
    // A detour of 2 km beside a gap that was answered: 600 m are missing.
    const beside: DayScenario = { google: [visit(0, 10, 0), move('drive', 10, 20, 0, 3000), visit(20, 25, 3000), move('walk', 25, 50, 3000, 5000), visit(50, 55, 5000), visit(60, 65, 5200),
      move('walk', 65, 85, 5200, 3600), visit(85, 90, 3600), move('drive', 90, 100, 3600, 8000), visit(100, 120, 8000)] };
    const gap = answer(open(build(beside)).find((r) => !r.question.startsWith('Your drive that ended'))!, 'other');
    const was = build(beside, [gap]);
    expect(Math.round(miles(build(beside, [gap, answer(asks(was)[0]!, 'car')])) - miles(was))).toBe(600);
    // The absorbed 400 m between two walks are in the next drive.
    const short: DayScenario = { google: [visit(0, 10, 0), move('drive', 10, 20, 0, 3000), visit(20, 30, 3000), move('walk', 30, 40, 3000, 3600), visit(40, 45, 3600), move('drive', 45, 47, 3600, 4000),
      visit(47, 55, 4000), move('walk', 55, 65, 4000, 4600), visit(65, 70, 4600), move('drive', 70, 80, 4600, 8000), visit(80, 90, 8000)] };
    expect(adds(short, 'car')).toBeLessThanOrEqual(1200);
  });

  // Issue #487 (12): 600 m are missing; on the detour on foot a short drive of 400 m was absorbed, which the next drive counts.
  const around: DayScenario = { google: [visit(0, 10, 0), move('drive', 10, 20, 0, 3000), visit(20, 25, 3000), move('walk', 25, 45, 3000, 5000), visit(45, 50, 5000), move('drive', 50, 52, 5000, 5400),
    visit(52, 57, 5400), move('walk', 57, 77, 5400, 3600), visit(77, 82, 3600), move('drive', 82, 92, 3600, 8000), visit(92, 110, 8000)] };

  it('a short drive absorbed on the detour is not counted twice: "Yes" adds the missing way less its meters (issue #487)', () => {
    const items = build(around), q = asks(items)[0]!;
    expect(trips(items).at(-1)!.carryInMeters).toBeCloseTo(420, 0); // Google's 400 m by DIST-01
    expect(q.question).toMatch(/left the car 0\.37 mi from .* "Yes" adds 0\.11 mi \(0\.26 mi of the way is already counted\), the other answers add nothing\.$/);
    expect([adds(around, 'car'), adds(around, 'other'), adds(around, 'none')]).toEqual([180, 0, 0]);
    const now = build(around, [answer(q, 'car')]);
    expect(trips(now).find((t) => t.way)!.distance!.value).toBeCloseTo(600, 0);
    expect(trips(now).at(-1)!.carryInMeters).toBe(0);
  });

  /** A road distance of `meters` accepted on the last drive, applied to `now`; its meters there. */
  const roadOn = (sc: DayScenario, seen: Item[], now: Item[], more: Partial<RoadAnswer> = {}): number => {
    const { facts, periods } = expandDay(sc), i = seen.indexOf(trips(seen).at(-1)!);
    const plan = roadPlan(seen[i]!, seen[i - 1], seen[i + 1], facts, periods)!;
    const a = { ...roadAnswer(plan, { ok: true, meters: 5000 + plan.carry, confidence: 1, sent: 2, ignored: 0, empty: 0, routes: [] }, 'k', 0), ...more };
    const got = applyRoadAnswers(now, [a], facts, periods);
    expect(got.reviews).toEqual([]);
    expect(trips(got.items).at(-1)!.distance!.source).toBe('road');
    return Math.round(trips(got.items).at(-1)!.distance!.value);
  };

  it('a road distance on the next drive gives up the absorbed meters at "Yes" and gets them back when it is undone (issue #487)', () => {
    const no = build(around), yes = build(around, [answer(asks(no)[0]!, 'car')]);
    expect([roadOn(around, no, no), roadOn(around, no, yes), roadOn(around, yes, yes), roadOn(around, yes, no)]).toEqual([5420, 5000, 5000, 5420]);
    // "Yes" about the last walk alone: that drive comes first now, so it carries the 420 m.
    const beside: DayScenario = { google: [visit(0, 10, 0), move('drive', 10, 20, 0, 3000), visit(20, 23, 3000), move('walk', 23, 29, 3000, 3200), visit(29, 34, 3200), move('drive', 34, 36, 3200, 3600),
      visit(36, 41, 3600), move('walk', 41, 50, 3600, 4200), visit(50, 60, 4200), move('drive', 60, 70, 4200, 8000), visit(70, 90, 8000)] };
    const open1 = build(beside), yes1 = build(beside, [answer(asks(open1)[0]!, 'car')]);
    expect([open1, yes1].map((x) => trips(x).filter((t) => t.mode === 'drive').map((t) => Math.round(t.carryInMeters)))).toEqual([[0, 420], [0, 420, 0]]);
    expect([roadOn(beside, open1, yes1), roadOn(beside, yes1, open1)]).toEqual([5000, 5420]);
    // Saved before the carry was stored: as accepted.
    expect(roadOn(around, no, yes, { carry: undefined })).toBe(5420);
  });

  it('an absorbed piece of a split drive: "Yes" never lowers the miles, and the question names no net number (issue #487)', () => {
    // Google gives the short drive 900 m, more than its path; an order's stop splits it.
    const g = [...around.google!.slice(0, 5), { ...move('drive', 50, 54, 5000, 5300), meters: 900 } as Google, visit(54, 57, 5300), move('walk', 57, 77, 5300, 3700), visit(77, 82, 3700), move('drive', 82, 92, 3700, 8000), visit(92, 110, 8000)];
    const sc: DayScenario = { google: g, orders: [{ pickup: 5, delivery: 52 }] };
    expect(trips(build(sc)).at(-1)!.carryInMeters).toBeGreaterThan(700);
    expect(asks(build(sc))[0]!.question).toContain('"Yes" adds at most 0.43 mi, less a short drive on the way that is already counted, the other');
    expect(adds(sc, 'car')).toBe(0);
  });

  it('while the confirmed way waits for a file answer (SRC-07), the next drive keeps the absorbed meters (issue #487)', () => {
    const sc: DayScenario = { ...around, pending: [[27, 40]] }, items = build(sc);
    const now = build(sc, [answer(asks(items)[0]!, 'car')]);
    expect(trips(now).find((t) => t.way)!.awaiting).toBe('SRC-07');
    const counted = (x: readonly Item[]): number => Math.round(miles(x.filter((t) => t.kind === 'trip' && t.awaiting === null)));
    expect(counted(now)).toBe(counted(items));
  });

  it('no drive after the absorbed one: its meters count nowhere yet, so "Yes" adds the whole way and says so (issue #487)', () => {
    const sc: DayScenario = { ...files, google: [visit(34, 40, 0), move('walk', 41, 46, 0, 2000), visit(46, 48, 2000), move('drive', 48, 50, 2000, 2400), visit(50, 54, 2400), move('walk', 54, 68, 2400, 900)],
      car: [{ stand: 30 }, { off: 40, east: 900, file: true }, { stand: 20 }] };
    const [r] = seen(build(sc));
    expect(r!.question).toContain('"Yes" adds 0.56 mi, the other');
    expect(Math.round(miles(build(sc, [answer(r!, 'car')])) - miles(build(sc)))).toBe(900);
  });

  it('silent when the car is where the drive starts, or 140 m from it, and with a gap that already asks', () => {
    expect(open(build(day(3000, [visit(20, 24, 3000), move('walk', 24, 32, 3000, 3900), visit(32, 40, 3900), move('walk', 40, 48, 3900, 3000), visit(48, 60, 3000)])))).toEqual([]);
    expect(open(build(day(3140, [visit(20, 30, 3000), move('walk', 30, 37, 3000, 3140), visit(37, 60, 3140)])))).toEqual([]);
    expect(asks(build(day(4000, [visit(20, 30, 3000), visit(45, 60, 4000)])))).toEqual([]);
  });

  it('an order event inside the walk: one question about the whole way', () => {
    const sc = day(5000, [visit(20, 30, 3000), move('walk', 30, 50, 3000, 5000), visit(50, 60, 5000)], { orders: [{ pickup: 5, delivery: 40 }] });
    expect(trips(build(sc)).filter((t) => t.mode === 'walk')).toHaveLength(2);
    expect(adds(sc, 'car')).toBe(2000);
  });

  it('names home when the car was left there', () => {
    const items = build({ ...walked, places: [{ kind: 'home', id: 'home', at: [3000, 0] }] });
    expect(asks(items)[0]!.question).toMatch(/^Your drive that ended at home at \d\d:\d\d left/);
  });

  it('issues #466 and #467: one question names the way that was silent', () => {
    const car = (meters: number, silent: number, before: number, after: number): DayScenario['car'] => [{ stand: before }, { off: silent, east: meters }, { stand: after }];
    const typed: DayScenario = { car: car(3000, 40, 30, 20), google: [move('drive', 32, 38, 0, 1000), move('other', 38, 46, 1000, 1900), move('nomode', 46, 50, 1900, 2000), move('drive', 50, 60, 2000, 3000)] };
    expect(open(build(typed))).toHaveLength(1);
    expect(adds(typed, 'car')).toBe(1000);
    const gap: DayScenario = { car: car(4767, 41, 10, 15), google: [move('drive', 15, 20, 0, 2516), visit(22, 39, 2516), move('walk', 39, 47, 2516, 3390), visit(47, 50, 3390)] };
    expect(adds(gap, 'car')).toBe(874);
    // The camera saw the car move, so "I did not go anywhere" is refused, and the question says why.
    expect(open(build(typed, [answer(asks(build(typed))[0]!, 'none')])).map((r) => r.question)).toEqual([expect.stringMatching(/Your car moved 1\.86 mi between .+ while the camera was off\. Did you drive it there\?.+You said that you did not go anywhere\.$/)]);
  });

  // Issue #463: the camera stood at 0 until minute 30; a new file starts at minute 70 with the car 3700 m away. Google shows walks only.
  const files: DayScenario = { car: [{ stand: 30 }, { off: 40, east: 3700, file: true }, { stand: 20 }],
    google: [visit(34, 40, 0), move('walk', 42, 52, 0, 1800), visit(54, 58, 1800), move('walk', 60, 68, 1800, 3700)] };
  const seen = (items: readonly Item[]): Review[] => open(items).filter((r) => r.question.startsWith('The camera last saw your car'));

  it('the car moved between two dashcam files with only walks there: one question, "Yes" adds the way (issue #463)', () => {
    const items = build(files), [r, ...more] = seen(items);
    expect(more).toEqual([]);
    expect(open(items)).toHaveLength(1);
    expect(miles(items)).toBe(0);
    expect(r!.question).toBe('The camera last saw your car at 12:30, and it next saw it at 13:10, 2.30 mi away. The app knows no drive of your car in between. Did you drive it there? "Yes" adds 2.30 mi, the other answers add nothing.');
    const yes = build(files, [answer(r!, 'car')]);
    expect(Math.round(miles(yes))).toBe(3700);
    expect(open(yes)).toEqual([]);
    const other = build(files, [answer(r!, 'other')]);
    expect([miles(other), open(other)]).toEqual([0, []]);
    // The camera saw the car in two places, so "I did not go anywhere" does not apply.
    expect(r!.moved).toBe(true);
    expect(seen(build(files, [answer(r!, 'none')]))[0]!.question).toMatch(/You said that you did not go anywhere\.$/);
  });

  it('a camera place at a gap between files pairs with a drive on the other side of the walk (issue #463)', () => {
    // The first walk leads to a Google drive that starts 1800 m from where the camera saw the car.
    const drive: DayScenario = { ...files, google: [...files.google!.slice(0, 3), move('drive', 60, 68, 1800, 3700)] };
    const [r, ...more] = seen(build(drive));
    expect(more).toEqual([]);
    expect(r!.question).toMatch(/^The camera last saw your car at 12:30, and your next drive starts at 13:00, 1\.12 mi away\./);
    expect(Math.round(miles(build(drive, [answer(r!, 'car')])) - miles(build(drive)))).toBe(1800);
    const after: DayScenario = { ...files, google: [move('drive', 32, 38, 0, 1800), visit(39, 50, 1800), move('walk', 52, 66, 1800, 3700)] };
    expect(asks(build(after)).map((x) => x.question)).toEqual([expect.stringMatching(/^Your drive that ended at 12:3\d left the car 1\.18 mi from where the camera next saw it at 13:10, and /)]);
  });

  it('three files: the question names the right times and lands on the walk after the camera last saw the car (issue #463)', () => {
    const third: DayScenario = { ...files, car: [...files.car!, { off: 10, file: true }, { stand: 10 }] };
    expect(seen(build(third)).map((r) => r.question)).toEqual([expect.stringMatching(/^The camera last saw your car at 12:30, and it next saw it at 13:10, /)]);
    // Gap 1: a walk of 2 km and back; gap 2: the car moves 3700 m.
    const later: DayScenario = { car: [{ stand: 30 }, { off: 40, file: true }, { stand: 20 }, { off: 40, east: 3700, file: true }, { stand: 20 }],
      google: [move('walk', 34, 46, 0, 2000), visit(46, 50, 2000), move('walk', 50, 64, 2000, 0), move('walk', 94, 106, 0, 1800), visit(106, 110, 1800), move('walk', 110, 128, 1800, 3700)] };
    const [r, ...more] = seen(build(later));
    expect(more).toEqual([]);
    expect(r!.question).toMatch(/^The camera last saw your car at 13:30, and it next saw it at 14:10, /);
    expect(r!.key.start).toBeGreaterThanOrEqual(at(90));
  });

  it('two steps under 150 m with a camera stop between them still ask about the whole way (D-111, issue #463)', () => {
    const sc: DayScenario = { carStart: 40, carAt: [4140, 0], car: [{ stand: 5 }, { off: 5, file: true }, { stand: 10 }],
      google: [visit(0, 10, 0), move('drive', 10, 20, 0, 4000), visit(20, 28, 4000), move('walk', 28, 36, 4000, 4140), visit(36, 58, 4140), move('walk', 58, 66, 4140, 4280), visit(66, 70, 4280), move('drive', 70, 80, 4280, 9000), visit(80, 90, 9000)] };
    expect(asks(build(sc)).map((r) => r.question)).toEqual([expect.stringMatching(/left the car 0\.17 mi from where your next drive starts/)]);
  });

  it('no question when the car stands at one place in both files, or a drive between them explains the move (issue #463)', () => {
    const back = [visit(34, 40, 0), move('walk', 42, 52, 0, 1800), visit(54, 58, 1800), move('walk', 60, 68, 1800, 0)];
    expect(open(build({ car: [{ stand: 30 }, { off: 40, file: true }, { stand: 20 }], google: back }))).toEqual([]);
    expect(open(build({ ...files, google: [visit(34, 40, 0), move('drive', 42, 52, 0, 3700), visit(52, 70, 3700)] }))).toEqual([]);
  });

  it('a stop beside the question keeps its own place', () => {
    const lngs = (items: readonly Item[]): number[] => items.filter((i): i is Stop => i.kind === 'stop').map((s) => s.position.value.lng);
    expect(lngs(build(detour, [answer(asks(build(detour))[0]!, 'car')]))).toEqual(lngs(build(detour)));
  });
});

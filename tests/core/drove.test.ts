// "Was there a drive?" (design 0071, D-107 (6)): SEG-03, SEG-06, SEG-09 and SEG-08's "No". Synthetic days only.
import { describe, expect, it } from 'vitest';
import type { DroveAnswer } from '../../src/core/drove';
import { NO_ANSWERS, runPipeline, type KeptAnswer, type PipelineAnswers, type PipelineResult } from '../../src/core/pipeline';
import { clearDrive } from '../../src/core/report';
import { buildTimeline, checkTimeline, type Item, type Review, type Stop, type Trip } from '../../src/core/segment';
import { keptKeyMatches } from '../../src/core/segment-google';
import type { TimelineFile } from '../../src/core/timeline';
import { at, expandDay, pattern, type DayScenario } from '../helpers/dayScenario';

type Case = DayScenario & { name: string };
const files = import.meta.glob(['../fixtures/synthetic/SEG-*.json', '../fixtures/synthetic/DIST-*.json'], { eager: true, import: 'default' }) as Record<string, { cases?: Case[] }>;
const CASES = Object.entries(files).flatMap(([f, x]) => (x.cases ?? []).map((c) => ({ id: `${f.split('/').at(-1)}: ${c.name}`, c })));
const build = (sc: DayScenario, drove: DroveAnswer[] = []): Item[] => { const input = expandDay(sc); return buildTimeline({ ...input, answers: { ...input.answers, drove } }).items; };
const trips = (items: readonly Item[]): Trip[] => items.filter((i): i is Trip => i.kind === 'trip');
const droveItems = (items: readonly Item[]): Review[] => items.flatMap((i) => i.reviews).filter((r) => ['SEG-03', 'SEG-06', 'SEG-09'].includes(r.rule));
const answer = (r: Review, drove: DroveAnswer['drove']): DroveAnswer => ({ rule: r.rule as DroveAnswer['rule'], start: r.key.start, end: r.key.end, position: r.key.position!, drove });
const holding = (items: readonly Item[], r: Review): Trip => trips(items).find((t) => [...t.reviews, ...(t.closed ?? [])].some((x) => x.rule === r.rule && keptKeyMatches(x.key, r.key)))!;
const miles = (items: readonly Item[]): number => trips(items).reduce((n, t) => n + (t.mode === 'drive' ? t.distance!.value : 0), 0);
const rules = (t: Trip): string[] => t.reviews.map((r) => r.rule);

describe('every synthetic day, each item answered alone (design 0071)', () => {
  const asked = CASES.flatMap(({ id, c }) => { const items = build(c); return droveItems(items).map((r, k) => ({ id: `${id} #${k} ${r.rule}`, c, items, r })); });
  it('covers all three rules and both the camera and the plain question', () => {
    expect(asked.length).toBeGreaterThan(40);
    expect(new Set(asked.map((x) => x.r.rule))).toEqual(new Set(['SEG-03', 'SEG-06', 'SEG-09']));
    expect(new Set(asked.map((x) => x.r.moved))).toEqual(new Set([true, undefined]));
    for (const { r } of asked) { expect(r.key.position).toBeDefined(); expect(r.question).toMatch(/Did you drive( then)?\?$/); }
  });
  it.each(asked)('$id', ({ c, items, r }) => {
    const was = holding(items, r);
    for (const drove of ['car', 'other', 'none'] as const) {
      if (drove === 'none' && r.rule === 'SEG-09') continue; // never offered
      const now = build(c, [answer(r, drove)]);
      expect(checkTimeline(now), drove).toEqual([]);
      const open = droveItems(now).filter((x) => x.rule === r.rule && keptKeyMatches(x.key, r.key));
      if (drove === 'none' && r.moved) { // the camera saw the car move: asked again, nothing changes
        expect(open[0]!.question).toMatch(/You said that you did not go anywhere\.$/);
        expect(miles(now)).toBe(miles(items));
        continue;
      }
      if (open[0]?.about) { expect(open[0].question).toMatch(/leave no time for a drive/); expect(miles(now)).toBe(miles(items)); continue; }
      expect(open, drove).toEqual([]);
      const t = holding(now, r);
      expect(droveItems(now).length, drove).toBe(droveItems(items).length - 1);
      if (drove === 'car') {
        expect(t.mode).toBe('drive');
        if (r.rule !== 'SEG-09') expect(rules(t).some((x) => /^(DIST|SEG-0|SEG-1[23]|SRC-07)/.test(x)), 'the distance is still asked').toBe(true);
        if (was.mode === 'drive') expect(miles(now), 'a confirmed drive keeps its miles').toBeCloseTo(miles(items), 3);
      } else {
        expect(t.mode).not.toBe('drive');
        expect(t.distance).toBeNull();
        expect(t.route).toBeNull();
        expect(miles(now)).toBeLessThanOrEqual(miles(items) + 0.001);
      }
      if (was.activities.length === 0 && was.mode === 'drive') { // the drives next to it keep their own miles; SEG-05's carry may move to the next drive that counts
        const rest = (l: readonly Item[], x: Trip): number[] => trips(l).filter((y) => y !== x && y.mode === 'drive').map((y) => Math.round(y.distance!.value - y.carryInMeters));
        expect(rest(now, t), drove).toEqual(rest(items, was));
      }
    }
  });
});

const visit = (s: number, e: number, x: number): NonNullable<DayScenario['google']>[number] => ({ visit: [s, e], at: [x, 0] });
describe('miles of each answer (design 0071)', () => {
  const only = (sc: DayScenario): Review => { const l = droveItems(build(sc)); expect(l).toHaveLength(1); return l[0]!; };

  it('a gap of 600 m, and one next to home: "Yes" counts the straight line, in a drive with time', () => {
    const near: DayScenario = { google: [visit(0, 30, 0), visit(45, 60, 600)] };
    const home: DayScenario = { google: [visit(0, 30, 0), visit(30, 60, 2000)], places: [{ kind: 'home', id: 'home', at: [0, 0] }] };
    for (const [sc, meters] of [[near, 600], [home, 2000]] as const) {
      expect(miles(build(sc))).toBe(0);
      const now = build(sc, [answer(only(sc), 'car')]), t = trips(now)[0]!;
      expect(miles(now)).toBeCloseTo(meters, -1);
      expect(t.end).toBeGreaterThan(t.start);
      expect(rules(t)).toEqual(['DIST-06']);
      expect(t.reviews[0]!.question).toMatch(/its distance is estimated at/);
    }
    expect(only(near).question).toMatch(/^Your timeline has no record \d\d:\d\d - \d\d:\d\d, but you moved .*\. Did you drive\?$/);
    expect(only(home).question).toMatch(/^Your timeline jumps .* from one place to another at \d\d:\d\d\. Did you drive\?$/);
  });

  it('Google drive, lost movement, Google drive: a denial leaves exactly the two Google distances', () => {
    const sc: DayScenario = { google: [visit(0, 10, 0), { drive: [10, 20], from: [0, 0], to: [2000, 0], meters: 2000, points: false }, { drive: [40, 50], from: [6000, 0], to: [8000, 0], meters: 2000, points: false }, visit(50, 70, 8000)], points: [[20, 2000, 0], [40, 6000, 0]] };
    const r = only(sc);
    expect(r.rule).toBe('SEG-06');
    expect(pattern(build(sc))).toBe('S T S');
    const now = build(sc, [answer(r, 'none')]);
    expect(pattern(now)).toBe('S T S T S T S');
    expect(trips(now).map((t) => [t.mode, Math.round(t.distance?.value ?? 0)])).toEqual([['drive', 2000], ['other', 0], ['drive', 2000]]);
    expect(trips(now).flatMap(rules).filter((x) => x === 'DIST-06')).toEqual([]);
  });

  it('SEG-09 "Yes": Google\'s own distance; "taxi or on foot": none', () => {
    const sc = files['../fixtures/synthetic/SEG-09-modes.json']!.cases!.find((c) => c.name === 'no mode into an order stop')!;
    const r = only(sc), google = expandDay(sc).facts.activities.find((a) => a.mode === null)!.distanceMeters!;
    expect(r.question).toMatch(/^Google shows a movement .* but not how you moved\. Did you drive\?$/);
    expect(miles(build(sc, [answer(r, 'car')])) - miles(build(sc))).toBeCloseTo(google, 0);
    expect(miles(build(sc, [answer(r, 'other')]))).toBe(miles(build(sc)));
  });

  it('SEG-08 "No, it was one drive": one trip with the miles of the two parts, the answer kept on it', () => {
    const sc = files['../fixtures/synthetic/SEG-08-loop.json']!.cases!.find((c) => c.name === 'loop past a known place')!;
    const split = build(sc), r = split.flatMap((i) => i.reviews).find((x) => x.rule === 'SEG-08')!;
    expect(r.question).toMatch(/^This round trip passed .+ at \d\d:\d\d\. Did you stop there\?$/);
    const input = expandDay(sc);
    const now = buildTimeline({ ...input, answers: { ...input.answers, noStops: [{ rule: 'SEG-08', start: r.key.start, end: r.key.end, position: r.key.position! }] } }).items;
    expect(pattern(now)).toBe('S T S');
    expect(miles(now)).toBeCloseTo(miles(split), 0);
    expect(trips(now)[0]!.closed).toMatchObject([{ rule: 'SEG-08' }]);
    expect(checkTimeline(now)).toEqual([]);
  });

  it('two gaps around a 1 min stop: an answer changes only its own', () => {
    const sc: DayScenario = { google: [visit(0, 30, 0), visit(30, 31, 2000), visit(31, 60, 4500)] };
    const [a, b] = droveItems(build(sc)) as [Review, Review];
    const now = build(sc, [answer(a, 'other')]);
    expect(trips(now).map((t) => t.mode)).toEqual(['other', 'drive']);
    expect(trips(build(sc, [answer(b, 'other')])).map((t) => t.mode)).toEqual(['drive', 'other']);
    expect(checkTimeline(now)).toEqual([]);
  });

  it('an answer whose gap moved over 2 min no longer applies: the app asks again', () => {
    const sc: DayScenario = { google: [visit(0, 30, 0), visit(45, 60, 2000)] };
    const a = answer(only(sc), 'other');
    expect(trips(build({ google: [visit(0, 34, 0), visit(45, 60, 2000)] }, [a]))[0]).toMatchObject({ mode: 'drive', reviews: [{ rule: 'SEG-03' }] });
  });
});

describe('the whole run (design 0071)', () => {
  const file = (sc: DayScenario): TimelineFile => { const f = expandDay(sc).facts; return { fileId: 'a', visits: [...f.visits], activities: [...f.activities], points: [...f.points], droppedPoints: [], positions: [], droppedPositions: [], duplicatePoints: 0, warnings: [] }; };
  const go = (sc: DayScenario, answers: Partial<PipelineAnswers> = {}): PipelineResult =>
    runPipeline({ timeline: [file(sc)], doordash: [], dashcam: [], sms: [], given: { timeZone: 'UTC', labels: [], flexMarks: [] }, answers: { ...NO_ANSWERS, ...answers } });
  const gap: DayScenario = { google: [visit(0, 30, 0), visit(45, 60, 3000)] };
  const category = { start: at(30), end: at(45), category: 'personal' as const };
  const kept = (drove: DroveAnswer['drove'], items: readonly Item[]): KeptAnswer => answer(droveItems(items)[0]!, drove);

  it('only "Yes" together with an accepted road distance lets the drive into the IRS log', () => {
    const open = go(gap).items, [from, to] = [open[0] as Stop, open[2] as Stop];
    const roads = [{ start: at(30), end: at(45), from: from.position.value, to: to.position.value, gaps: [], meters: 3600, replaced: { meters: 3000, rules: ['DIST-06'] }, cacheKey: 'k', fetchedAt: 1, confidence: 1, sent: 2, ignored: 0 }];
    const yes = [kept('car', open)], categories = [category];
    const t = (a: Partial<PipelineAnswers>): Trip => trips(go(gap, { categories, ...a }).items)[0]!;
    expect(rules(t({ roads }))).toEqual(['SEG-03']);
    expect(rules(t({ kept: yes }))).toEqual(['DIST-06']);
    expect(clearDrive(t({ roads })) || clearDrive(t({ kept: yes }))).toBe(false);
    const both = t({ roads, kept: yes });
    expect(clearDrive(both)).toBe(true);
    expect(both.distance).toMatchObject({ value: 3600, source: 'road' });
  });

  it('a confirmed drive with no vehicle in use asks (VEH-04); it is never silently a taxi', () => {
    const vehicles = { vehicles: [{ id: 'v1', name: 'A', ownership: 'owned', inService: null, line34: null, line35: null, line36: null }, { id: 'v2', name: 'B', ownership: 'owned', inService: null, line34: null, line35: null, line36: null }],
      periods: [{ id: 'p1', vehicle: 'v1', first: '2000-01-01', last: '2000-01-02' }, { id: 'p2', vehicle: 'v1', first: '2090-01-01', last: null }], defaults: [] };
    const run = (k: KeptAnswer[]): Trip => trips(runPipeline({ timeline: [file(gap)], doordash: [], dashcam: [], sms: [], given: { timeZone: 'UTC', labels: [], flexMarks: [], vehicles: vehicles as never }, answers: { ...NO_ANSWERS, kept: k } }).items)[0]!;
    expect(run([]).mode).toBe('taxi');
    const t = run([kept('car', go(gap).items)]);
    expect(t.mode).toBe('drive');
    expect(rules(t)).toContain('VEH-04');
  });

  const newer: DayScenario = { google: [visit(0, 30, 0), { drive: [30, 45], from: [0, 0], to: [3000, 0], meters: 3300 }, visit(45, 60, 3000)] };
  it.each(['other', 'none'] as const)('a denial (%s), then new data shows a drive: asked, out of the log; "Yes" and "No" both settle it', (drove) => {
    const said = kept(drove, go(gap).items);
    const plain = go(newer, { categories: [category] }).items;
    expect(clearDrive(trips(plain)[0]!)).toBe(true);
    const r = go(newer, { categories: [category], kept: [said] }), t = trips(r.items)[0]!;
    expect(clearDrive(t)).toBe(false);
    expect(t.reviews).toMatchObject([{ rule: 'SEG-03', ask: 'lost', about: { kind: 'kept', value: said } }]);
    expect(t.reviews[0]!.question).toMatch(/^You said that you .*but the app now shows your car driving .*Was it your car\?$/);
    expect(miles(r.items)).toBe(miles(plain));
    expect(clearDrive(trips(go(newer, { categories: [category], kept: [{ ...said, drove: 'car' }] }).items)[0]!)).toBe(true);
    const no = go(newer, { kept: [said], tripVehicles: [{ ...t.reviews[0]!.key, vehicle: 'other' }] }).items;
    expect(trips(no)[0]).toMatchObject({ mode: 'other', reviews: [] });
  });

  it('a denial with no length inside a new drive asks too; next to it, it does not', () => {
    const touching: DayScenario = { google: [visit(0, 30, 0), visit(30, 60, 3000)] };
    const said = kept('none', go(touching).items);
    expect(said.start).toBeLessThanOrEqual(said.end);
    const jump: KeptAnswer = { ...said, start: at(37), end: at(37) };
    expect(trips(go(newer, { kept: [jump] }).items)[0]!.reviews.some((x) => x.ask === 'lost')).toBe(true);
    expect(trips(go(newer, { kept: [{ ...jump, start: at(30), end: at(30) }] }).items)[0]!.reviews).toEqual(trips(go(newer).items)[0]!.reviews);
  });
});

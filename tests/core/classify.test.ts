import { describe, expect, it } from 'vitest';
import { classify, flexBlocks } from '../../src/core/classify';
import { categoryButton } from '../../src/core/answer-words';
import type { Item, Stop, Trip } from '../../src/core/items';
import { buildSessions, sessionContext } from '../../src/core/sessions';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { at, expandDay, plane, type DayScenario } from '../helpers/dayScenario';
import { withSplits } from '../helpers/splits';
import type { PinCircle, Venue } from '../../src/core/venues';

interface Case extends DayScenario { name: string }
const files = import.meta.glob('../fixtures/synthetic/{CLS,FLX,CAN,REV,OUT}-*.json', { eager: true, import: 'default' }) as Record<string, { rule: string; cases: Case[] }>;
const fixture = (file: string, name: string): Case => files[`../fixtures/synthetic/${file}.json`]!.cases.find((c) => c.name.startsWith(name))!;

const CLASSIFY_RULES = /^(CLS|FLX|CAN|REV)-/;
/** The pipeline of design 0015: build, flexBlocks, buildSessions, classify. */
function pipeline(c: DayScenario) {
  const input = expandDay(c);
  const tl = buildTimeline(input);
  expect(checkTimeline(tl.items)).toEqual([]);
  const blocks = flexBlocks(tl.items, (c.flex ?? []).map(([start, end]) => ({ start: at(start), end: at(end) })));
  const sessions = c.sessionsFrom === 'none' ? [] : c.sessionsFrom === 'ses01' ? buildSessions(input.orders, [], [], []) : buildSessions(input.orders, tl.items, input.places, blocks);
  const ci = withSplits({ timeZone: 'UTC', items: tl.items, orders: input.orders, sessions, places: input.places, registry: tl.registry, blocks, gas: input.gas, answers: input.categoryAnswers, info: [], offers: [], kept: [], points: { facts: input.facts, periods: input.periods } });
  const items = classify(ci);
  expect(checkTimeline(items)).toEqual([]);
  return { items, input: ci, built: tl.items };
}
const trips = (items: readonly Item[]) => items.filter((i): i is Trip => i.kind === 'trip');
const classifyReviews = (it: Item) => it.reviews.map((r) => r.rule).filter((r) => CLASSIFY_RULES.test(r));
const tripReviewRules = (items: readonly Item[]) => trips(items).flatMap(classifyReviews).sort();
const stopReviewRules = (items: readonly Item[]) => items.filter((i) => i.kind === 'stop').flatMap(classifyReviews).sort();
const cats = (items: readonly Item[]) => trips(items).map((t) => (t.category ? t.category.value : null));
const run = (file: string, name: string) => pipeline(fixture(file, name)).items;
const drive = (items: readonly Item[], k: number): Trip => trips(items).filter((t) => t.mode === 'drive')[k]!;

describe('fixtures: categories and review rules', () => {
  for (const [path, f] of Object.entries(files)) {
    for (const c of f.cases) {
      it(`${path.split('/').pop()}: ${c.name}`, () => {
        const { items } = pipeline(c);
        if (c.categories) expect(cats(items)).toEqual(c.categories);
        if (c.tripReviews) expect(tripReviewRules(items)).toEqual(c.tripReviews);
        if (c.stopReviews) expect(stopReviewRules(items)).toEqual(c.stopReviews);
      });
    }
  }
});

describe('CLS-01: commute chain', () => {
  it('evidence names the rule; confidence 0.9; no review', () => {
    const t = drive(run('CLS-01-commute-chain', 'home errand'), 0);
    expect(t.category).toMatchObject({ value: 'commute_to_dash', confidence: 0.9 });
    expect(t.category!.evidence[0]!.rule).toBe('CLS-01');
  });
  it('Q1 (answered 2026-12-09): the session whose first pickup the chain reaches, even when SES-03 would pick the previous one', () => {
    const { items, input } = pipeline(fixture('CLS-01-commute-chain', 'previous session nearer'));
    const t = drive(items, 2);
    expect(sessionContext(input.sessions, t.start)!.session).toBe(0); // the previous session is nearer
    expect(t.category).toMatchObject({ value: 'commute_to_dash', confidence: 0.9 });
    expect(t.reviews).toEqual([]);
  });
});

describe('CLS-05: a gas stop must not make a commute deductible', () => {
  it('last delivery, gas, home: no refuel; both commute_from_dash (D-33)', () => {
    const items = run('CLS-05-commute-home', 'last delivery gas home');
    expect(cats(items)).not.toContain('refuel');
    expect(drive(items, 1).category!.evidence[0]!.rule).toBe('CLS-05');
  });
  it('a home whose validity window ended before the day is no home: no chain home (LOC-01, issue #85)', () => {
    const { input } = pipeline(fixture('CLS-05-commute-home', 'last delivery gas home'));
    const first = input.items[0]!.start;
    const moved = input.places.map((p) => (p.kind === 'home' ? { ...p, until: first - 1 } : p));
    const items = classify({ ...input, places: moved });
    expect(trips(items).some((t) => t.category?.evidence[0]?.rule === 'CLS-05')).toBe(false);
    const last = input.items[input.items.length - 1]!; // the home stop
    const kept = input.places.map((p) => (p.kind === 'home' ? { ...p, until: last.start } : p)); // ends included
    expect(drive(classify({ ...input, places: kept }), 1).category!.evidence[0]!.rule).toBe('CLS-05');
  });
});

describe('CLS-11 and the invariants', () => {
  it('a walk gets no category; every other trip of a drive gets one', () => {
    const { items } = pipeline(fixture('CLS-05-commute-home', 'a walk into home'));
    const t = trips(items);
    expect(t.map((x) => [x.mode, x.category === null])).toEqual([['drive', false], ['drive', false], ['walk', true]]);
  });
  it('classify does not mutate its input and changes no times', () => {
    const { input, items } = pipeline(fixture('CLS-09-unknown', 'events only beyond a home stop'));
    const before = JSON.stringify(input.items);
    classify(input);
    expect(JSON.stringify(input.items)).toBe(before);
    expect(items.map((i) => [i.kind, i.start, i.end])).toEqual(input.items.map((i) => [i.kind, i.start, i.end]));
  });
});

describe('D-82: a home stop fences the 3 h proximity window (issue #270)', () => {
  it('a drive whose only near order events lie beyond a home stop is a confident CLS-08 personal, and the evidence says why', () => {
    for (const k of [0, 1]) {
      const t = drive(run('CLS-09-unknown', 'events only beyond a home stop'), k);
      expect(t.category).toMatchObject({ value: 'personal', confidence: 0.8 });
      expect(t.category!.evidence[0]!.note).toContain('on its side of home');
    }
  });
  it('a drive fenced by home is personal while the next drive, with an event 175 min ahead and no home between, still asks', () => {
    const items = run('CLS-09-unknown', 'events behind a home stop ignored');
    expect(drive(items, 2).category!.evidence[0]!.note).toContain('on its side of home');
    expect(drive(items, 3).category).toMatchObject({ value: 'unknown' });
  });
  it('CLS-01 reading: a drive to the first pickup over 180 min early uses the fenced test, so it is CLS-08 here', () => {
    const t = drive(run('CLS-01-commute-chain', 'a drive to the first pickup over 180 min early'), 1);
    expect(t.category).toMatchObject({ value: 'personal', confidence: 0.8 });
    expect(t.category!.evidence[0]!.note).toContain('on its side of home');
  });
});

describe('CLS-13: an answer must win', () => {
  it('confidence 1, no classification review, the computed category kept in the evidence', () => {
    const t = drive(run('CLS-13-answer', 'an answer on a CLS-09'), 0);
    expect(t.category).toMatchObject({ value: 'personal', confidence: 1 });
    expect(t.reviews.map((r) => r.rule)).toEqual([]);
    expect(t.category!.evidence.map((e) => e.rule)).toEqual(['CLS-13', 'CLS-09']);
    expect(t.category!.evidence[0]!.note).toContain('computed unknown');
  });
  it('Q3 (answered 2026-12-09): an orphaned answer sends the drive it overlaps to review, showing the old answer', () => {
    const t = drive(run('CLS-13-answer', 'an answer matching no trip'), 0);
    const r = t.reviews.find((x) => x.rule === 'CLS-13')!;
    expect(r.question).toContain('personal');
    expect(t.category!.value).toBe('unknown');
    expect(r.question).not.toContain('forgetting');
  });
  it('an orphaned answer over two drives asks on each, and says that forgetting it closes both (issue #447)', () => {
    const items = run('CLS-13-answer', 'an answer over two drives');
    for (const i of [0, 1]) expect(drive(items, i).reviews.find((x) => x.rule === 'CLS-13')!.question).toMatch(/too\? This old answer also covers another drive; forgetting it removes it there too\.$/);
  });
  it('a newer orphaned answer asks also on a drive an older answer applies to again; an older one does not (issue #447)', () => {
    const asks = (name: string): number => drive(run('CLS-13-answer', name), 0).reviews.filter((r) => r.rule === 'CLS-13').length;
    expect(asks('an older answer applies again')).toBe(1);
    expect(asks('a newer answer applies')).toBe(0);
  });
});

describe('REV-01: a category under 0.65 carries a review item', () => {
  it('holds on every fixture', () => {
    for (const f of Object.values(files)) {
      for (const c of f.cases) {
        for (const t of trips(pipeline(c).items)) if (t.category && t.category.confidence < 0.65) expect(t.reviews.length, `${c.name}`).toBeGreaterThan(0);
      }
    }
  });
});

describe('D-107 (3): category questions show the likely answers first', () => {
  const CATEGORY_QUESTIONS = ['CLS-03', 'CLS-06', 'CLS-07', 'CLS-09', 'CLS-12', 'CLS-13', 'CAN-04', 'REV-02', 'FLX-03'];
  const all = Object.values(files).flatMap((f) => f.cases).flatMap((c) => {
    const { items, input } = pipeline(c);
    return trips(items).filter((t) => t.mode === 'drive').flatMap((t) => t.reviews.filter((r) => CATEGORY_QUESTIONS.includes(r.rule)).map((r) => ({ t, r, name: c.name, input })));
  });
  it('covers every category rule', () => { expect(new Set(all.map((x) => x.r.rule))).toEqual(new Set(CATEGORY_QUESTIONS)); });
  it('each first answer is another category in its own words, and the computed one that bulk approve may store is among them (REV-06)', () => {
    for (const { t, r, name } of all) {
      const cats = r.likely!.map((l) => l.category);
      expect(new Set(cats).size, name).toBe(cats.length);
      for (const l of r.likely!) expect(l.label, name).toContain(l.category === 'between_orders' && r.rule === 'CLS-06' ? 'No, I was working (business)' : categoryButton(l.category).slice(1));
      if (['CLS-03', 'CLS-06', 'CLS-12', 'CAN-04', 'REV-02'].includes(r.rule) && t.category!.value !== 'unknown') expect(cats, name).toContain(t.category!.value);
    }
  });
  it('no question uses the codes of the categories', () => {
    for (const { r } of all) expect(r.question).not.toMatch(/[a-z]_[a-z]|gig/);
  });
  it('with an order in hand "personal" is not offered first by a rule that REV-07 would question', () => {
    const block = (orders: DayScenario['orders']): Trip => drive(pipeline({
      flex: [[0, 170]], ...(orders ? { orders } : {}),
      google: [{ visit: [0, 20], at: [0, 0] }, { drive: [20, 120], from: [0, 0], to: [60_000, 0] }, { visit: [120, 170], at: [60_000, 0] }],
    }).items, 0);
    const likely = (t: Trip) => t.reviews.find((r) => r.rule === 'REV-02')!.likely!.map((l) => l.label);
    expect(likely(block(undefined))).toEqual(['Yes, Amazon Flex (business)', 'No, personal (not business)']);
    expect(likely(block([{ pickup: 10, delivery: 130 }]))).toEqual(['Yes, Amazon Flex (business)']);
  });
  it('with an order in hand no commute is offered first either: FLX-03 into and out of a block', () => {
    const day = (flex: [number, number], pickup: number, delivery: number): string[] => drive(pipeline({
      flex: [flex], orders: [{ pickup, delivery }],
      google: [{ visit: [0, 20], at: [0, 0] }, { drive: [20, 40], from: [0, 0], to: [20_000, 0] }, { visit: [40, 80], at: [20_000, 0] }],
    }).items, 0).reviews.find((r) => r.rule === 'FLX-03')!.likely!.map((l) => l.label);
    const expected = ['Yes, between two jobs (business)', 'No, delivery (business)'];
    expect(day([40, 80], 10, 60)).toEqual(expected);
    expect(day([0, 20], 10, 60)).toEqual(expected);
  });
});

describe('CLS-14: refuel evidence', () => {
  it('names the rule and the gas answer; the trip out of a D-23 pair is between_gigs', () => {
    const items = run('FLX-03-d23-pairs', 'D gas answered F');
    expect(drive(items, 1).category!.evidence[0]!.rule).toBe('CLS-14');
    expect(drive(items, 2).category).toMatchObject({ value: 'between_gigs', confidence: 0.9 });
  });
});

describe('CLS-10, CAN-04 and CLS-13 follow-ups', () => {
  it('a confident CLS-08 trip after a chain home keeps its 0.8 (REV-04)', () => {
    const t = drive(run('CLS-10-follow-up', 'a confident CLS-08'), 2);
    expect(t.category).toMatchObject({ value: 'personal', confidence: 0.8 });
    expect(t.category!.evidence[0]!.rule).toBe('CLS-08');
  });
  it('a lost answer survives CLS-10: the item is on the trip and the answer is named', () => {
    const t = drive(run('CLS-10-follow-up', 'a lost answer'), 2);
    expect(t.category!.confidence).toBe(0.5);
    expect(t.reviews.map((r) => r.rule)).toEqual(['CLS-13']);
  });
  it('an answer overlapping no drive trip puts the item on the stop it overlaps', () => {
    const items = run('CLS-13-answer', 'an answer overlapping no drive');
    const stop = items.find((i) => i.kind === 'stop' && i.reviews.some((r) => r.rule === 'CLS-13'))!;
    expect(stop.reviews.find((r) => r.rule === 'CLS-13')!.question).toContain('personal');
  });
  it('CAN-04 reads the dashcam fixes of a run trip', () => {
    const t = drive(run('CAN-04-detour', 'a dashcam run'), 0);
    expect(t.parts.some((p) => p.source === 'dashcam')).toBe(true);
    expect(t.reviews.map((r) => r.rule)).toContain('CAN-04');
  });
  it('CLS-01: a trip into the first pickup that starts over 180 min early is never to_pickup', () => {
    for (const [file, name] of [['CLS-01-commute-chain', 'a long wait'], ['CLS-01-commute-chain', 'a 185 min drive'], ['CLS-01-commute-chain', 'from the last delivery']] as const) {
      const t = drive(run(file, name), name === 'from the last delivery' ? 1 : 0);
      expect(t.category).toMatchObject({ value: 'unknown', confidence: 0.5 });
      expect(t.category!.evidence[0]!.rule).toBe('CLS-09');
    }
  });
});

describe('FLX-01: flexBlocks', () => {
  const { built } = pipeline(fixture('FLX-02-suggest', 'station and 3'));
  const stops = built.filter((i): i is Stop => i.kind === 'stop');
  const station = stops[1]!; // 16..30
  it('overlapping marks are one block from the first to the last stop inside', () => {
    const b = flexBlocks(built, [{ start: at(16), end: at(33) }, { start: at(31), end: at(41) }]);
    expect(b.length).toBe(1);
    expect(b[0]).toMatchObject({ first: 2, last: 4, start: station.start, end: stops[2]!.end });
    expect(b[0]!.evidence[0]!.rule).toBe('FLX-01');
  });
  it('marks that only touch stay two blocks', () => {
    expect(flexBlocks(built, [{ start: at(16), end: at(30) }, { start: at(30), end: at(50) }]).length).toBe(2);
  });
  it('a stop is inside when at least half its time is; a mark with no stop makes no block', () => {
    expect(flexBlocks(built, [{ start: at(16), end: at(22) }]).length).toBe(0); // 6 of 14 min
    expect(flexBlocks(built, [{ start: at(16), end: at(23) }]).length).toBe(1); // 7 of 14 min
    expect(flexBlocks(built, [{ start: at(11), end: at(14) }]).length).toBe(0); // inside a trip
  });
});

describe('FLX-02: the suggested range', () => {
  it('runs from the station\'s arrival to the last short stop\'s departure', () => {
    const { items } = pipeline(fixture('FLX-02-suggest', 'station and 3'));
    const r = items.flatMap((i) => i.reviews).find((x) => x.rule === 'FLX-02')!;
    expect(r.key).toMatchObject({ start: at(16), end: at(60) });
    expect(r.question).toMatch(/^Were you working an Amazon Flex block \d\d:\d\d - \d\d:\d\d\? You visited the Flex station, then made 3 short stops\.$/); // REV-09 (e)
  });
  it('a long stop after the run is not part of it: the range ends at the 4th short stop\'s departure', () => {
    const { items } = pipeline(fixture('FLX-02-suggest', '4 short stops'));
    const r = items.flatMap((i) => i.reviews).find((x) => x.rule === 'FLX-02')!;
    expect(r.key).toMatchObject({ start: at(16), end: at(70) });
  });
});

describe('seeded days: every drive trip is categorized, nothing else', () => {
  const rng = (seed: number) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  it('200 days: categories, null for the rest, times kept, SEG-01 holds, REV-01 holds', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const r = rng(seed);
      const pick = (n: number) => Math.floor(r() * n);
      const sc: DayScenario = { google: [], orders: [], places: [{ kind: 'home', id: 'home', at: [0, 0] }, { kind: 'place', id: 'station', at: [2000, 0], tag: 'flex_station' }] };
      let t = 0, x = 0;
      for (let k = 0, n = 3 + pick(6); k < n; k++) {
        const len = 4 + pick(40);
        if (k % 2 === 0) { sc.google!.push({ visit: [t, t + len], at: [x, 0] }); t += len; }
        else { const d = (pick(3) - 1) * (500 + pick(4000)); const m = 4 + pick(30); sc.google!.push(pick(5) === 0 ? { walk: [t, t + m], from: [x, 0], to: [x + 300, 0] } : { drive: [t, t + m], from: [x, 0], to: [x + d, 0] }); x += d; t += m; }
      }
      for (let k = 0, n = pick(4); k < n; k++) { const p = pick(t) + r(); sc.orders!.push({ pickup: p, delivery: p + pick(30) + r() }); }
      if (pick(3) === 0) sc.flex = [[pick(t), pick(t) + pick(60)]];
      if (sc.flex && sc.flex[0]![1] < sc.flex[0]![0]) sc.flex = [[sc.flex[0]![1], sc.flex[0]![0]]];
      const { items, built } = pipeline(sc);
      items.forEach((it, i) => {
        expect([it.kind, it.start, it.end], `seed ${seed}`).toEqual([built[i]!.kind, built[i]!.start, built[i]!.end]);
        if (it.kind === 'trip') {
          expect(it.category === null, `seed ${seed} item ${i}`).toBe(it.mode !== 'drive');
          if (it.category && it.category.confidence < 0.65) expect(it.reviews.length, `seed ${seed}`).toBeGreaterThan(0);
        }
      });
    }
  });
});

describe('CAN-07 and CAN-01 with a store of several places (VEN-01, D-51, issue #161)', () => {
  // The CAN-01 day with its stop at (2000, 150); the registry is replaced by learned places of one store. CAN-01 and CAN-02 no longer
  // fire on this stop (it is in CAN-07 a): CAN-07's evidence lists the candidate venues, and its absence is what CAN-02 used to say.
  const place = (i: number, x: number, y: number): Venue => ({
    store: 'Taco', place: i, site: i, center: plane(x, y), radius: 0, source: 'learned', folded: [`o${i}`], confidence: 0.9, evidence: [],
  });
  const venuesAt = (places: Venue[], pins: PinCircle[] = []): string | null => {
    const c = fixture('CAN-01-candidates', 'stop within reach of two venues');
    const input = expandDay({ ...c, venues: [] });
    const tl = buildTimeline(input);
    const sessions = buildSessions(input.orders, tl.items, input.places, []);
    const items = classify(withSplits({ timeZone: 'UTC', items: tl.items, orders: input.orders, sessions, places: input.places, registry: { observations: [], venues: places, pins, skipped: [] }, blocks: [], gas: input.gas, answers: input.categoryAnswers, info: [], offers: [], kept: [], points: { facts: input.facts, periods: input.periods } }));
    const stops = items.filter((i): i is Stop => i.kind === 'stop');
    expect(stops.flatMap((i) => i.reviews)).toEqual([]); // a short window is passed through (Q1 b); never CAN-01 or CAN-02
    return stops.flatMap((i) => i.evidence).find((e) => e.rule === 'CAN-07' && e.note.startsWith('venues near the stop: '))?.note.slice('venues near the stop: '.length) ?? null;
  };

  it('a stop 150 m from one of two places 2 km apart is near the store', () => {
    expect(venuesAt([place(0, 2000, 0), place(1, 2000, 2000)])).toBe('Taco');
  });

  it('a stop halfway between two places 2 km apart is near no venue', () => {
    expect(venuesAt([place(0, 2000, -850), place(1, 2000, 1150)])).toBeNull();
  });

  it('a stop at a Google pin the dashcam rule dropped is still near the store (design 0024, issue #164)', () => {
    const pin: PinCircle = { store: 'Taco', center: plane(2000, 0), radius: 0, folded: ['g1'], evidence: [] };
    expect(venuesAt([place(0, 2000, -600)], [pin])).toBe('Taco');
    expect(venuesAt([place(0, 2000, -600)])).toBeNull();
  });

  it('two places of one store both in reach name the store once', () => {
    expect(venuesAt([place(0, 2000, 0), place(1, 2000, 320)])).toBe('Taco');
  });
});

describe('OUT-12 chain-shape: what classify records on each drive trip (design 0034)', () => {
  it('home straight to the first pickup: straight, with the home id; the delivery after it is straight with no home', () => {
    const items = run('OUT-12-chain-shape', 'home straight');
    expect(drive(items, 0).chain).toEqual({ straight: true, homes: ['home'] });
    expect(drive(items, 1).chain).toEqual({ straight: true, homes: [] });
  });
  it('home, an errand, the first pickup: not straight, both trips carry the home', () => {
    const items = run('CLS-01-commute-chain', 'home errand');
    expect(drive(items, 0).chain).toEqual({ straight: false, homes: ['home'] });
    expect(drive(items, 1).chain).toEqual({ straight: false, homes: ['home'] });
  });
  it('an offer point on the way does not break the chain', () => {
    const { input } = pipeline(fixture('CLS-01-commute-chain', 'home errand'));
    const items = classify({ ...input, items: input.items.map((it, i) => (i === 2 && it.kind === 'stop' ? { ...it, offerPoint: true } : it)) });
    expect(drive(items, 0).chain).toEqual({ straight: true, homes: ['home'] });
  });
  it('a chain that begins at the start of the data (no anchor before it) is not straight', () => {
    const items = run('CLS-01-commute-chain', 'from a store, not home');
    expect(drive(items, 0).chain).toEqual({ straight: false, homes: [] });
  });
});

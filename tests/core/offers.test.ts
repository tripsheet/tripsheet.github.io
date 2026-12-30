import { describe, expect, it } from 'vitest';
import { classify, flexBlocks, type CategoryAnswer } from '../../src/core/classify';
import { DEDUCTIBLE } from '../../src/core/golden';
import type { DoorDashText, Item, Stop, Trip } from '../../src/core/items';
import { offerMarkers, pairOffers, placeOffers } from '../../src/core/sms';
import { buildSessions } from '../../src/core/sessions';
import { applyRoadAnswers, roadPlan, type RoadAnswer } from '../../src/core/road';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { at, expandDay, type DayScenario } from '../helpers/dayScenario';
import { withSplits } from '../helpers/splits';
import fixture from '../fixtures/synthetic/SRC-09-EVT-08-offer-scenarios.json';
import explains from '../fixtures/synthetic/CAN-04-offer-explains.json';

interface Case extends DayScenario {
  name: string;
  texts: { at: number; store: string; kind?: DoorDashText['kind']; others?: number }[];
  categories: string[]; offerPoints: number;
}
const cases = (fixture as unknown as { cases: Case[] }).cases;
const byName = (name: string): Case => cases.find((c) => c.name === name)!;

/** The pipeline's steps from the timeline on (design 0018): sessions, offers, placement, classification. */
function run(c: Case, withTexts = true, roads: readonly RoadAnswer[] = []) {
  const input = expandDay(c);
  const tl = buildTimeline(input);
  const marks = (c.flex ?? []).map(([start, end]) => ({ start: at(start), end: at(end) }));
  const blocks = flexBlocks(tl.items, marks);
  const sessions = c.sessionsFrom === 'none' ? [] : buildSessions(input.orders, tl.items, input.places, blocks);
  const texts: DoorDashText[] = withTexts
    ? c.texts.map((t, i) => ({ kind: t.kind ?? 'offer', time: at(t.at), store: t.store, others: t.others ?? 0, origin: { fileId: 'f', index: i } }))
    : [];
  const { offers, info } = pairOffers(input.orders, texts);
  const dist = { facts: input.facts, periods: input.periods, dashcamTime: tl.dashcamTime, silences: tl.silences };
  const answers: CategoryAnswer[] = input.categoryAnswers;
  const placed = placeOffers({ items: tl.items, orders: input.orders, sessions, places: input.places, blocks, offers, ctx: dist, answers: { categories: answers, drives: input.answers.drives, roads } });
  const ci = withSplits({
    timeZone: 'UTC', items: placed.items, orders: input.orders, sessions, places: input.places, registry: tl.registry, blocks: placed.blocks,
    gas: input.gas, answers, points: { facts: input.facts, periods: input.periods }, info, offers, kept: [],
  });
  const items = classify(ci);
  return { items, offers, info, built: tl.items, placed: placed.items, blocks: placed.blocks, dist, markers: offerMarkers(items, offers, info, dist) };
}
const trips = (items: readonly Item[]): Trip[] => items.filter((i): i is Trip => i.kind === 'trip');
const drives = (items: readonly Item[]): Trip[] => trips(items).filter((t) => t.mode === 'drive');
const cats = (items: readonly Item[]) => drives(items).map((t) => t.category?.value);
const reviewRules = (items: readonly Item[]) => items.flatMap((i) => i.reviews.map((r) => `${i.kind}:${r.rule}`)).sort();
const miles = (items: readonly Item[], pick: (c: string) => boolean) => drives(items).reduce((s, t) => s + (t.category && pick(t.category.value) ? t.distance!.value : 0), 0);

describe('EVT-08 / CLS-15 scenarios', () => {
  for (const c of cases) {
    it(`${c.name}: categories, offer points, SEG-01, and no review item added by the texts`, () => {
      const r = run(c);
      expect(checkTimeline(r.items)).toEqual([]);
      expect(cats(r.items)).toEqual(c.categories);
      expect(r.items.filter((i) => i.kind === 'stop' && i.offerPoint)).toHaveLength(c.offerPoints);
      expect(r.items.length - run(c, false).items.length).toBe(2 * c.offerPoints);
      expect(reviewRules(r.items)).toEqual(reviewRules(run(c, false).items));
      const all = (items: readonly Item[]) => drives(items).reduce((sum, t) => sum + t.distance!.value, 0);
      expect(all(r.items)).toBeCloseTo(all(run(c, false).items), 3);
    });
  }
});

describe('CLS-15-offer-mid-trip', () => {
  const c = byName('CLS-15-offer-mid-trip');
  it('splits at the dashcam fix, the parts add up (DIST-05), and DEDUCTIBLE miles do not change', () => {
    const r = run(c), plain = run(c, false);
    const point = r.items.find((i): i is Stop => i.kind === 'stop' && i.offerPoint)!;
    expect(point).toMatchObject({ start: at(13), end: at(13), events: [], position: { source: 'event_fix' } });
    expect(point.offer!.text.store).toBe('Pizza Place');
    const [a, b] = drives(r.items);
    expect(b!.offerAt).toBe(at(13));
    expect(a!.category).toMatchObject({ value: 'commute_to_dash', confidence: 0.9 });
    expect(b!.category).toMatchObject({ value: 'commute_accepted', confidence: 0.9 });
    expect(b!.category!.evidence[0]!.rule).toBe('CLS-15');
    expect(b!.category!.evidence[0]!.note).toContain('Pizza Place');
    expect(a!.distance!.value + b!.distance!.value).toBeCloseTo(drives(plain.items)[0]!.distance!.value, 3);
    expect(miles(r.items, (v) => DEDUCTIBLE.includes(v as never))).toBeCloseTo(miles(plain.items, (v) => DEDUCTIBLE.includes(v as never)), 3);
    expect(miles(r.items, (v) => v.startsWith('commute'))).toBeCloseTo(miles(plain.items, (v) => v.startsWith('commute')), 3);
    expect(r.markers.map((m) => [m.kind, m.store, m.time])).toEqual([['offered', 'Pizza Place', at(13)]]);
  });
  it('DIST-07 c, D-123: the first part keeps the short move inside the stop before, also for the road check (issue #555)', () => {
    const r = run({ ...c, places: [], car: [{ stand: 3 }, { drive: 0.5, east: 150 }, { drive: 0.5, north: 150 }, { stand: 6 }, { drive: 2, east: 1000 }, { off: 1.5, east: 750 }, { drive: 8.5, east: 4250 }, { stand: 10 }], orders: [{ pickup: 27, delivery: 45, store: 'Pizza Place' }], texts: [{ at: 17, store: 'Pizza Place' }] });
    const i = r.items.findIndex((x) => x.kind === 'trip'), [a, b] = drives(r.items);
    expect(r.items.filter((x) => x.kind === 'stop' && x.offerPoint)).toHaveLength(1);
    expect([a!.lead?.length, b!.lead]).toEqual([1, undefined]);
    expect(a!.distance!.value + b!.distance!.value).toBeCloseTo(6300, 0);
    const plan = roadPlan(a!, r.items[i - 1], r.items[i + 1], { points: [], track: [] }, r.dist.periods)!;
    expect(plan.kept).toBeCloseTo(a!.distance!.value - 750, 0);
  });
  it('DIST-08: a part over 80 mph adds no question and does not undo the split (D-45, issue #563)', () => {
    const r = run({ ...c, places: [], car: [{ stand: 10 }, { drive: 3, east: 7200 }, { drive: 7, east: 2000 }, { stand: 10 }] });
    const [a] = drives(r.items);
    expect(a!.end).toBe(at(13));
    expect(a!.distance!.value / 180).toBeGreaterThan(36);
    expect(r.items.filter((x) => x.kind === 'stop' && x.offerPoint)).toHaveLength(1);
    expect(reviewRules(r.items).filter((x) => x === 'trip:DIST-08')).toEqual([]);
  });
  it('a stop on the way after the offer carries it as evidence, and nothing else changes', () => {
    const r = run(byName('CLS-15-offer-before-errand'));
    const second = drives(r.items)[1]!;
    expect(second.category!.value).toBe('commute_to_dash');
    expect(second.category!.evidence.map((e) => e.rule)).toEqual(['CLS-01', 'CLS-15']);
    expect(drives(r.items)[0]!.category!.evidence.map((e) => e.rule)).toEqual(['CLS-01']);
  });
});

describe('EVT-08-answered-trip', () => {
  it('keeps the user\'s answer and does not split, though the offer paired', () => {
    const r = run(byName('EVT-08-answered-trip'));
    expect(r.offers).toHaveLength(1);
    expect(r.placed).toEqual(r.built);
  });
});

describe('EVT-08-flex-between-gigs', () => {
  it('a Flex block origin: one trip, between_gigs, no offer point', () => {
    const r = run(byName('EVT-08-flex-between-gigs'));
    expect(r.offers).toHaveLength(1);
    expect(r.placed).toEqual(r.built);
  });
});

describe('CAN-06-cancel-evidence', () => {
  it('a cancel text after a CLS-07 trip is evidence on it; no new item, no category change', () => {
    const c = byName('CAN-06-cancel-evidence');
    const r = run(c), plain = run(c, false);
    const t = drives(r.items)[0]!;
    expect(t.category!.value).toBe('cancelled_order');
    expect(t.category!.evidence.some((e) => e.rule === 'CAN-06')).toBe(true);
    expect(drives(plain.items)[0]!.category!.evidence.some((e) => e.rule === 'CAN-06')).toBe(false);
    expect(reviewRules(r.items)).toEqual(reviewRules(plain.items));
    expect(r.markers.map((m) => [m.kind, m.store])).toEqual([['info', 'Cafe']]);
  });
  it('a text more than 60 min after the trip is not evidence', () => {
    const c = byName('CAN-06-cancel-evidence');
    const r = run({ ...c, texts: [{ at: 100, store: 'Cafe', kind: 'cancel' }] });
    expect(drives(r.items)[0]!.category!.evidence.some((e) => e.rule === 'CAN-06')).toBe(false);
  });
});

describe('CLS-15-offer-at-home / CLS-10', () => {
  it('the stop holding the offer carries it, and T\' is its departure; no split', () => {
    const r = run(byName('CLS-15-offer-at-home'));
    const home = r.items[0] as Stop;
    expect(home.offer?.order).toBe('o0');
    expect(drives(r.items)[0]!.offerAt).toBe(home.end);
    expect(drives(r.items)[0]!.category!.evidence.map((e) => e.rule)).toEqual(['CLS-15', 'CLS-01']);
  });
  it('CLS-10 reads commute_accepted as commute_to_dash', () => {
    const r = run(byName('CLS-10-accepted-counts-as-commute-to-dash'));
    expect(drives(r.items)[0]!.category!.evidence[0]!.rule).toBe('CLS-10');
    expect(drives(r.items)[0]!.reviews).toEqual([]);
  });
  it('after the arrival the offer is information with a marker, and nothing changes', () => {
    const r = run(byName('CLS-15-offer-after-arrival'));
    expect(r.offers).toHaveLength(1);
    expect(r.placed).toEqual(r.built);
    expect(r.markers).toHaveLength(1);
  });
});

describe('EVT-08 readings', () => {
  it('EVT-08-route-unknown-no-split / EVT-08-dist07-gap-no-split: a trip already in review is not split; the offer is evidence only', () => {
    for (const name of ['EVT-08-route-unknown-no-split', 'EVT-08-dist07-gap-no-split']) {
      const r = run(byName(name));
      expect(r.offers).toHaveLength(1);
      expect(drives(r.built)[0]!.reviews.length, name).toBeGreaterThan(0);
      expect(r.placed, name).toEqual(r.built);
    }
  });

  it('EVT-08-answer-on-part: an answer on the commute_accepted part keeps the split, is applied, and raises no review', () => {
    const c = { ...byName('CLS-15-offer-mid-trip'), answers: [{ start: 13, end: 22, category: 'personal' as const }] };
    const r = run(c);
    expect(r.items.filter((i) => i.kind === 'stop' && i.offerPoint)).toHaveLength(1);
    expect(cats(r.items)).toEqual(['commute_to_dash', 'personal', 'delivery']);
    expect(drives(r.items)[1]!.category!.evidence[0]!.rule).toBe('CLS-13');
    expect(r.items.flatMap((i) => i.reviews.filter((x) => x.rule === 'CLS-13'))).toEqual([]);
  });

  it('EVT-08-answer-on-whole-trip: an answer on the whole trip blocks the split', () => {
    const c = { ...byName('CLS-15-offer-mid-trip'), answers: [{ start: 10, end: 22, category: 'personal' as const }] };
    expect(run(c).items.filter((i) => i.kind === 'stop' && i.offerPoint)).toHaveLength(0);
  });

  it('EVT-08-split-then-flex-block: the Flex block follows the inserted stop', () => {
    const r = run(byName('EVT-08-split-then-flex-block'));
    expect(r.blocks).toHaveLength(1);
    expect(r.items[r.blocks[0]!.first]!.start).toBe(at(70));
    expect(r.items[r.blocks[0]!.last]!.end).toBe(at(100));
  });

  it('EVT-08-offer-in-trimmed-drive: a drive whose Google activity reaches outside it splits; its parts divide its own share (issue #252)', () => {
    const c = byName('EVT-08-offer-in-trimmed-drive');
    const r = run(c), plain = run(c, false);
    const whole = drives(plain.items)[0]!;
    expect(whole.start).toBeGreaterThan(at(11)); // SEG-15 trimmed the standing at home: the activity starts before the trip
    expect(whole.distance!.source).toBe('activity');
    const [a, b] = drives(r.items);
    expect(b!.offerAt).toBe(at(40));
    for (const part of [a!, b!]) expect(part.distance!.evidence.map((e) => e.rule)).toContain('DIST-05');
    expect(a!.distance!.value + b!.distance!.value).toBeCloseTo(whole.distance!.value, 3);
    expect(b!.distance!.value / whole.distance!.value).toBeCloseTo(10 / 25, 2); // 10 of the 25 min of driving, at an even pace
  });

  it('DIST-09 after EVT-08: an answer accepted on a part fits that part again; one on the whole trip keeps it whole', () => {
    const c = byName('EVT-08-offer-in-trimmed-drive');
    const answerFor = (items: readonly Item[], t: Trip): RoadAnswer => {
      const i = items.indexOf(t);
      const plan = roadPlan(t, items[i - 1], items[i + 1], expandDay(c).facts, expandDay(c).periods)!;
      return { start: plan.start, end: plan.end, from: plan.from, to: plan.to, gaps: plan.gaps, meters: 12_345, replaced: plan.current,
        cacheKey: '0'.repeat(64), fetchedAt: 0, confidence: 0.9, sent: 2, ignored: 0 };
    };
    const split = run(c);
    const part = drives(split.placed)[1]!;
    const again = run(c, true, [answerFor(split.placed, part)]);
    const applied = applyRoadAnswers(again.placed, [answerFor(split.placed, part)], expandDay(c).facts, expandDay(c).periods);
    expect(drives(applied.items).map((t) => t.distance!.source)).toEqual(['activity', 'road', 'activity']);
    expect(reviewRules(applied.items)).not.toContain('trip:DIST-09');
    const plain = run(c, false);
    const whole = drives(plain.placed)[0]!;
    const kept = run(c, true, [answerFor(plain.placed, whole)]);
    expect(drives(kept.placed)).toHaveLength(drives(plain.placed).length); // EVT-08 never splits a trip an accepted road distance fits whole
  });

  it('EVT-08-offer-in-split-drive: the second part of a drive SEG-07 split at a known place splits at the offer too (issue #252)', () => {
    const base = byName('EVT-08-offer-in-trimmed-drive');
    // The car leaves home at 10, stands 10 min at a labeled place from 18 to 28, then drives on to the pickup.
    const points: [number, number, number][] = base.points!.map(([m, , y]) => [m, m <= 10 ? 0 : m <= 18 ? 4000 * (m - 10) / 8 : m <= 28 ? 4000 : m <= 50 ? 4000 + 8000 * (m - 28) / 22 : base.points!.find((q) => q[0] === m)![1], y]);
    const c = { ...base, points, places: [...base.places!, { kind: 'place' as const, id: 'shop', at: [4000, 0] as [number, number] }] };
    const r = run(c), plain = run(c, false);
    const last = drives(plain.items)[1]!;
    expect(last.start).toBeGreaterThanOrEqual(at(27)); // the dwell split the Google drive: its activity reaches outside this part
    expect(last.distance!.source).toBe('activity');
    expect(r.items.filter((i) => i.kind === 'stop' && i.offerPoint)).toHaveLength(1);
    const [, a, b] = drives(r.items);
    expect(b!.offerAt).toBe(at(40));
    expect(b!.category!.value).toBe('commute_accepted');
    expect(a!.distance!.value + b!.distance!.value).toBeCloseTo(last.distance!.value, 3);
    expect(reviewRules(r.items)).toEqual(reviewRules(plain.items));
  });

  it('EVT-08-two-sessions: each session keeps its own offer point', () => {
    const r = run(byName('EVT-08-two-sessions'));
    const points = r.items.filter((i): i is Stop => i.kind === 'stop' && i.offerPoint);
    expect(points.map((p) => p.offer!.order)).toEqual(['o0', 'o1']);
  });

  it('EVT-08 d: the marker of a paired offer sits at the stop holding it', () => {
    const r = run(byName('CLS-15-offer-at-home'));
    expect(r.markers[0]!.position).toEqual((r.items[0] as Stop).position.value);
  });
});

describe('CAN-04: a detour a paired offer explains (design 0054, D-76)', () => {
  const detour = (items: readonly Item[]): Trip => drives(items).find((t) => t.start <= at(30) && t.end >= at(30))!;
  for (const c of (explains as unknown as { cases: (Case & { explained: boolean })[] }).cases) {
    it(`${c.name}: ${c.explained ? 'ratio only, no question' : 'the question stays'}; categories and miles unchanged`, () => {
      const r = run({ ...c, categories: [], offerPoints: 0 }), plain = run({ ...c, categories: [], offerPoints: 0 }, false);
      expect(checkTimeline(r.items)).toEqual([]);
      expect(detour(plain.items).reviews.map((x) => x.rule)).toContain('CAN-04');
      expect(detour(r.items).reviews.some((x) => x.rule === 'CAN-04')).toBe(!c.explained);
      expect(cats(r.items)).toEqual(cats(plain.items));
      expect(drives(r.items).map((t) => t.distance!.value)).toEqual(drives(plain.items).map((t) => t.distance!.value));
      // only CAN-04 items differ
      const others = (items: readonly Item[]) => reviewRules(items).filter((x) => x !== 'trip:CAN-04');
      expect(others(r.items)).toEqual(others(plain.items));
      if (c.explained) {
        const note = detour(r.items).category!.evidence.find((e) => e.rule === 'CAN-04')!.note;
        expect(note).toContain('explained by the order offer');
        expect(note).toContain('Pizza Place');
        expect(note).toContain('Exit Diner'); // Q2 a: the venue is listed, not asked
      }
    });
  }
});

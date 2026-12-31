// DIST-12, issue #565 (design 0086): a detour of the road map next to a guessed stop, on invented days along an invented plane.
import { describe, expect, it } from 'vitest';
import type { MapInput } from '../../src/core/distance';
import { haversineMeters as line } from '../../src/core/geo';
import type { Item, Trip } from '../../src/core/items';
import { applyKeptDistances, keptOffer } from '../../src/core/road';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { SHAPES } from '../../src/storage/vaultFile';
import { expandDay, plane, type DayScenario } from '../helpers/dayScenario';

type Route = MapInput['route'];
/** 12 km in 30 min; two deliveries a minute apart, 400 m, are placed by guess between the points. */
const twoGuesses: DayScenario = {
  google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 40], from: [0, 0], to: [12_000, 0], meters: 12_600, points: true }, { visit: [40, 60], at: [12_000, 0] }],
  orders: [{ pickup: 5, delivery: 24 }, { pickup: 5, delivery: 25 }],
};
const way = (meters: number) => ({ meters, via: 0, ignored: 0, line: [] });
/** 1.1 times the straight line, and `detour` meters for a way under 1 km. */
const roads = (detour: number): Route => (a, b) => way(line(a, b) < 1000 ? detour : line(a, b) * 1.1);
const build = (sc: DayScenario, route?: Route) => buildTimeline({ ...expandDay(sc), ...(route ? { map: { release: 'test.0', route } } : {}) }).items;
const drives = (items: readonly Item[]) => items.filter((i): i is Trip => i.kind === 'trip' && i.mode === 'drive');
const asks = (t: Trip) => t.reviews.map((r) => r.rule);
const notes = (t: Trip) => t.evidence.map((e) => e.note).join('\n');

describe('DIST-12: a detour of the map that nothing recorded shows', () => {
  it('the drives on both sides of both guessed stops keep the distance without the map, and only the one with the detour asks', () => {
    const was = drives(build(twoGuesses)), items = build(twoGuesses, roads(3000)), now = drives(items);
    expect(now).toHaveLength(3);
    now.forEach((t, i) => {
      expect(t.distance).toMatchObject({ value: was[i]!.distance!.value, source: was[i]!.distance!.source });
      expect(t.distance!.map).toBeUndefined();
    });
    expect(now.map(asks)).toEqual([[], ['DIST-12'], []]);
    expect(now[1]!.distance!.confidence).toBe(0.5);
    expect(now[1]!.reviews[0]!.question).toContain('the way on the road map is 1.86 mi, several times the distance without the map');
    expect(notes(now[1]!)).toContain('its fastest way is 1.86 mi, the distance without it 0.26 mi, and nothing recorded shows such a detour');
    expect(notes(now[0]!)).toMatch(/its fastest way is .* mi, the distance without it .* mi\. The stop after it was placed by guess/);
    expect(notes(now[2]!)).toContain('The stop before it was placed by guess');
    expect(checkTimeline(items)).toEqual([]);
  });
  it('under 3 times, or under 0.25 mi more, the map measures all of them', () => {
    for (const m of [1200, 820]) expect(drives(build(twoGuesses, roads(m))).map((t) => [t.distance!.source, asks(t)])).toEqual([['map', []], ['map', []], ['map', []]]);
  });
  // Google's 700 m for a drive to a place 300 m away.
  const short: DayScenario = {
    google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [300, 0], meters: 700 }, { visit: [20, 40], at: [300, 0] }],
  };
  it('without a guessed stop the drive falls back and asks too', () => {
    const [t] = drives(build(short, () => way(2600)));
    expect([t!.distance!.source, asks(t!)]).toEqual(['activity', ['DIST-12']]);
  });
  it('recorded points that show the detour keep the map\'s distance, with no question (critical failure path)', () => {
    const input = expandDay(short), t0 = input.facts.activities[0]!.start;
    const seen = [600, 1200, 1200, 600].map((x, i) => ({ ...plane(x, 0), time: t0 + (i + 1) * 120_000 }));
    const facts = { ...input.facts, points: seen, track: seen } as unknown as typeof input.facts;
    const [t] = drives(buildTimeline({ ...input, facts, map: { release: 'test.0', route: () => way(2600) } }).items);
    expect(t!.distance).toMatchObject({ source: 'map', value: 2600 });
    expect(asks(t!)).not.toContain('DIST-12');
    expect(t!.distance!.evidence.map((e) => e.note).join('\n')).toContain('but the recorded points show it');
  });
});

describe('DIST-12: keeping the distance without the map', () => {
  const items = build(twoGuesses, roads(3000)), asked = drives(items)[1]!, offer = keptOffer(asked)!;
  const answer = { rule: 'DIST-04' as const, start: asked.start, end: asked.end, ...offer };
  it('one answer closes the question and keeps the distance; the vault takes it', () => {
    expect(offer).toEqual({ meters: asked.distance!.value, closes: ['DIST-12'] });
    expect(SHAPES.kept(answer)).toBe(true);
    const t = drives(applyKeptDistances(items, [answer]))[1]!;
    expect(asks(t)).toEqual([]);
    expect(t.distance!.value).toBe(asked.distance!.value);
    expect(t.distance!.evidence.at(-1)!.note).toContain('the distance without the road map');
  });
  it('an answer given before the map never closes the question it did not see, and one about the detour does not follow the map\'s distance', () => {
    const old = drives(applyKeptDistances(items, [{ rule: 'DIST-04', start: asked.start, end: asked.end, meters: offer.meters }]))[1]!;
    expect(old.reviews.map((r) => r.question).join()).toContain('but this question was not open then');
    const mapped = items.map((i) => (i === asked ? { ...asked, distance: { ...asked.distance!, source: 'map' as const } } : i));
    expect(drives(applyKeptDistances(mapped, [answer]))[1]!.reviews[0]!.question).toContain('the road map measures this drive now');
  });
});

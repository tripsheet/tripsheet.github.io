import { describe, expect, it } from 'vitest';
import { haversineMeters, type LatLng } from '../../src/core/geo';
import { findHome, findRegularPlaces, knownPlaces, learnStations, stationAt, type PlaceLabel } from '../../src/core/places';
import type { LabelKind, Stop } from '../../src/core/segment';
import type { Visit } from '../../src/core/timeline';
import { plane } from '../helpers/dayScenario';

type XY = [number, number];
const files = import.meta.glob('../fixtures/synthetic/LOC-*.json', { eager: true, import: 'default' }) as Record<string, any>;
const fixture = (name: string) => files[`../fixtures/synthetic/${name}.json`];

interface VisitSpec { at: XY; type?: string | null; from: string; to: string }
const visitOf = (v: VisitSpec): Visit => ({
  start: Date.parse(v.from), end: Date.parse(v.to), position: plane(...v.at),
  semanticType: v.type ?? null, placeId: null, origins: [], cut: false,
});
const labelOf = (id: string, kind: LabelKind, at: XY, radius = 100): PlaceLabel => ({ id, kind, name: `label ${id}`, center: plane(...at), radius });
const T0 = Date.UTC(2026, 0, 5, 12);
const HOUR = 3_600_000;
// A stop of `hours` hours (as minutes) on the local plane; stops are spread a day apart.
const stopOf = (x: number, y: number, minutes: number, day: number): Stop => ({
  kind: 'stop', start: T0 + day * 24 * HOUR, end: T0 + day * 24 * HOUR + minutes * 60_000,
  position: { value: plane(x, y), confidence: 0.95, evidence: [], source: 'dashcam_fix' },
  type: { value: 'stop', confidence: 0.5, evidence: [], place: null },
  visit: null, halt: null, carryMeters: 0, offer: null, offerPoint: false, personal: null, events: [], confidence: 0.9, evidence: [], reviews: [],
});
const near = (a: LatLng | undefined, xy: XY | null, meters = 5) => {
  if (xy === null) return expect(a).toBeUndefined();
  expect(haversineMeters(a!, plane(...xy))).toBeLessThan(meters);
};

describe('findHome (LOC-01)', () => {
  it('takes every HOME place (not INFERRED_HOME) at its first visit, ignores night visits, asks nothing', () => {
    const f = fixture('LOC-01-home-visit');
    const r = findHome(f.visits.map(visitOf), [], [], 'America/New_York');
    expect(r.homes.map((h) => [h.id, h.source, h.confidence, h.name])).toEqual([
      ['home-1', 'google_home', 0.9, 'Home'], ['home-2', 'google_home', 0.9, 'Home'],
    ]);
    f.expectHomes.forEach((xy: XY, i: number) => near(r.homes[i]!.value, xy));
    expect(r.homes[0]!.evidence[0]!.rule).toBe('LOC-01');
    expect(r.warnings).toEqual([]);
    expect(r.reviews).toEqual([]);
  });

  for (const c of fixture('LOC-01-night-cluster').cases) {
    it(`night cluster: ${c.name}`, () => {
      const r = findHome(c.visits.map(visitOf), [], [], c.tz);
      if (c.expectHome === null) {
        expect(r.homes).toEqual([]);
        expect(r.warnings.map((w) => w.code)).toEqual(['LOC_HOME_UNKNOWN']);
        return;
      }
      expect(r.homes).toHaveLength(1);
      expect(r.homes[0]).toMatchObject({ source: 'night_visits', confidence: 0.7 });
      near(r.homes[0]!.value, c.expectHome);
      expect(r.reviews.map((x) => x.question)).toEqual([expect.stringMatching(/^Do you live at this place\? You were there on at least \d+ nights?\. /)]);
    });
  }

  it('LOC-01: counts nights, not dates: a visit before midnight and one after it are the same night', () => {
    const visit = (from: string, to: string) => ({ start: Date.parse(from), end: Date.parse(to), position: plane(0, 0), semanticType: null }) as unknown as Parameters<typeof findHome>[0][number];
    const one = [visit('2026-03-03T23:10:00Z', '2026-03-04T00:30:00Z'), visit('2026-03-04T02:00:00Z', '2026-03-04T06:00:00Z')];
    expect(findHome(one, [], [], 'UTC').reviews[0]!.question).toContain('at least 1 night.');
    expect(findHome([...one, visit('2026-03-04T23:30:00Z', '2026-03-05T06:00:00Z')], [], [], 'UTC').reviews[0]!.question).toContain('at least 2 nights.');
  });

  const nightVisits = fixture('LOC-01-night-cluster').cases[3].visits.map(visitOf); // clusters at [0,0] and [4000,0]
  it('a "not my home" answer skips that cluster: the runner-up is the home, none left gives the warning', () => {
    const one = findHome(nightVisits, [], [plane(4000, 0)], 'UTC');
    near(one.homes[0]!.value, [0, 0]);
    expect(one.reviews).toHaveLength(1);
    const none = findHome(nightVisits, [], [plane(4000, 0), plane(60, 0)], 'UTC');
    expect(none.homes).toEqual([]);
    expect(none.reviews).toEqual([]);
    expect(none.warnings.map((w) => w.code)).toEqual(['LOC_HOME_UNKNOWN']);
  });

  it('any home label means no night home and no review', () => {
    const r = findHome(nightVisits, [labelOf('h', 'home', [9000, 0])], [], 'UTC');
    expect(r.homes.map((h) => h.source)).toEqual(['label']);
    expect(r.reviews).toEqual([]);
  });

  it('critical failure path: nothing found gives no homes and the warning; a home label fills in at 1.0', () => {
    const f = fixture('LOC-01-home-unknown');
    const one = findHome(f.visits.map(visitOf), [], [], 'UTC'); // a single night visit is no cluster
    expect(one.homes).toEqual([]);
    expect(one.warnings).toHaveLength(1);
    expect(one.warnings[0]!.text).toContain('Home was not found');
    const l = f.homeLabel;
    const labeled = findHome(f.visits.map(visitOf), [labelOf(l.id, l.kind, l.at, l.radius)], [], 'UTC');
    expect(labeled.homes).toHaveLength(1);
    expect(labeled.homes[0]).toMatchObject({ source: 'label', confidence: 1, name: `label ${l.id}` });
    near(labeled.homes[0]!.value, l.at);
    expect(labeled.warnings).toEqual([]);
  });

  for (const c of fixture('LOC-01-several-homes').cases) {
    it(`several homes: ${c.name}`, () => {
      const labels = c.labels.map(([id, at]: [string, XY]) => labelOf(id, 'home', at));
      const r = findHome(fixture('LOC-01-several-homes').visits.map(visitOf), labels, [], 'UTC');
      expect(r.homes.map((h) => [h.source, h.confidence])).toEqual(c.expectHomes.map((e: any[]) => [e[2], e[3]]));
      c.expectHomes.forEach((e: any[], i: number) => near(r.homes[i]!.value, [e[0], e[1]]));
      expect(r.homes.map((h) => h.id)).toEqual(c.expectHomes.map((_: unknown, i: number) => `home-${i + 1}`));
      expect(r.reviews, c.name).toEqual([]);
    });
  }
});

describe('findHome: validity windows after a move (LOC-01, issue #85)', () => {
  const DAY = 24 * HOUR;
  const v = (x: number, from: string, to: string): Visit => visitOf({ at: [x, 0], type: 'HOME', from, to });
  const visits = [v(0, '2025-01-10T22:00:00Z', '2025-01-11T07:00:00Z'), v(0, '2025-06-01T22:00:00Z', '2025-06-02T07:00:00Z'),
    v(5000, '2025-08-01T22:00:00Z', '2025-08-02T07:00:00Z')];

  it('a Google home runs from 30 days before its first HOME visit to 30 days after the end of its last', () => {
    const r = findHome(visits, [], [], 'UTC');
    expect(r.homes.map((h) => [h.from, h.until])).toEqual([
      [Date.parse('2025-01-10T22:00:00Z') - 30 * DAY, Date.parse('2025-06-02T07:00:00Z') + 30 * DAY],
      [Date.parse('2025-08-01T22:00:00Z') - 30 * DAY, Date.parse('2025-08-02T07:00:00Z') + 30 * DAY],
    ]);
    expect(r.homes[0]!.evidence[0]!.note).toContain('30 days');
    expect(r.reviews).toEqual([]);
    expect(knownPlaces(r.homes, [])[0]).toMatchObject({ from: r.homes[0]!.from, until: r.homes[0]!.until });
  });

  it('a home label carries only its own "until"; a Google home it absorbs does not change it', () => {
    const until = Date.parse('2025-03-01T04:59:59Z');
    const r = findHome(visits, [{ ...labelOf('h', 'home', [20, 0]), until }, labelOf('g', 'home', [9000, 0])], [], 'UTC');
    expect(r.homes.map((h) => [h.source, h.from, h.until])).toEqual([
      ['label', undefined, undefined], ['label', undefined, until], ['google_home', Date.parse('2025-08-01T22:00:00Z') - 30 * DAY, Date.parse('2025-08-02T07:00:00Z') + 30 * DAY],
    ]);
    expect(knownPlaces(r.homes, []).map((p) => 'until' in p)).toEqual([false, true, true]);
  });
});

describe('knownPlaces (LOC-03, LOC-05)', () => {
  it('gives each home its own id, maps label kinds to tag, applies each label at its own center, leaves home labels to home', () => {
    const homes = findHome([], [labelOf('h', 'home', [0, 0]), labelOf('g', 'home', [3000, 0])], [], 'UTC').homes;
    const places = knownPlaces(homes, [labelOf('b', 'flex_station', [500, 0], 80), labelOf('h', 'home', [0, 0]), labelOf('a', 'work', [900, 0])]);
    expect(places.map((p) => [p.kind, p.id, p.label, p.tag])).toEqual([
      ['home', 'home-1', 'label g', undefined], ['home', 'home-2', 'label h', undefined],
      ['place', 'label:a', 'label a', 'work'], ['place', 'label:b', 'label b', 'flex_station'],
    ]);
    expect(places[3]).toMatchObject({ reach: 80, label: 'label b' });
    expect(knownPlaces([], [])).toEqual([]);
  });
});

describe('findRegularPlaces (LOC-02)', () => {
  const f = fixture('LOC-02-regular-place');
  const homes = findHome([], [labelOf('h', 'home', f.home), ...(f.home2 ? [labelOf('g', 'home', f.home2)] : [])], [], 'UTC').homes;
  for (const c of f.cases) {
    it(c.name, () => {
      const stops = c.stops.map(([x, y, min]: number[], i: number) => stopOf(x!, y!, min!, i));
      const places = findRegularPlaces(stops, homes, []);
      expect(places).toHaveLength(c.expectPlaces);
      for (const p of places) {
        expect(p.radius).toBe(150);
        expect(p.evidence[0]!.rule).toBe('LOC-02');
        expect(p.stops.length).toBeGreaterThanOrEqual(3);
      }
    });
  }
  it('stops at a home after its "until" are no longer at a home and can form a regular place (issue #85)', () => {
    const stops = [0, 1, 2].map((i) => stopOf(i * 10, 0, 130, i));
    const home = findHome([], [labelOf('h', 'home', [0, 0])], [], 'UTC').homes;
    expect(findRegularPlaces(stops, home, [])).toHaveLength(0);
    const moved = findHome([], [{ ...labelOf('h', 'home', [0, 0]), until: stops[0]!.start - 1 }], [], 'UTC').homes;
    expect(findRegularPlaces(stops, moved, [])).toHaveLength(1);
    const lastDay = findHome([], [{ ...labelOf('h', 'home', [0, 0]), until: stops[2]!.start }], [], 'UTC').homes; // ends included
    expect(findRegularPlaces(stops, lastDay, [])).toHaveLength(0);
  });

  it('works without a known home', () => {
    const stops = [0, 1, 2].map((i) => stopOf(3000 + i * 10, 0, 130, i));
    expect(findRegularPlaces(stops, [], [])).toHaveLength(1);
  });
});

describe('labels reattach to regular places (LOC-03)', () => {
  const f = fixture('LOC-03-reattach');
  for (const c of f.cases) {
    it(c.name, () => {
      const stops = f.stops.map(([x, y, min]: number[], i: number) => stopOf(x!, y!, min!, i));
      const labels = c.labels.map((l: { id: string; kind: LabelKind; at: XY }) => labelOf(l.id, l.kind, l.at));
      const [place] = findRegularPlaces(stops, [], labels);
      expect(place!.label).toBe(c.expectLinks[0]);
      if (place!.label) expect(place!.evidence.map((e) => e.rule)).toContain('LOC-03');
      // A label always applies, linked or not.
      expect(knownPlaces([], labels).map((p) => p.id).sort()).toEqual(labels.map((l: PlaceLabel) => `label:${l.id}`).sort());
    });
  }
});

describe('learnStations / stationAt (LOC-04 a)', () => {
  const answers = fixture('LOC-04-stations').answers.map((a: { at: XY; placeId: string | null }, i: number) => ({
    start: i * 1000, end: i * 1000 + 600, position: plane(...a.at), placeId: a.placeId,
  }));
  const stations = learnStations(answers);

  it('chains answers 100 m apart into one station; radius at least 120 m', () => {
    expect(stations).toHaveLength(2);
    expect(stations[0]).toMatchObject({ answers: 3, placeIds: ['p1', 'p2'] });
    expect(stations[0]!.radius).toBeGreaterThanOrEqual(120);
    expect(stations[1]).toMatchObject({ answers: 1, radius: 120 });
    expect(stations[0]!.evidence[0]!.rule).toBe('LOC-04');
  });

  it('matches by placeId first, else by position within radius + 150 m', () => {
    const [s] = stations;
    expect(stationAt(stations, plane(2000, 0), 'p2')).toMatchObject({ station: s, by: 'placeId' });
    expect(stationAt(stations, plane(0, 270), null)).toMatchObject({ station: s, by: 'position' });
    expect(stationAt(stations, plane(0, 100 + s!.radius + 160), null)).toBeNull();
    expect(stationAt([], plane(0, 0), 'p1')).toBeNull();
  });
});

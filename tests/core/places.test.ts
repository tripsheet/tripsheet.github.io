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
  visit: null, halt: null, carryMeters: 0, events: [], confidence: 0.9, evidence: [], reviews: [],
});
const near = (a: LatLng | undefined, xy: XY | null, meters = 5) => {
  if (xy === null) return expect(a).toBeUndefined();
  expect(haversineMeters(a!, plane(...xy))).toBeLessThan(meters);
};

describe('findHome (LOC-01)', () => {
  it('takes the first HOME visit (not INFERRED_HOME), ignores night visits, reviews a second HOME place', () => {
    const f = fixture('LOC-01-home-visit');
    const r = findHome(f.visits.map(visitOf), [], 'America/New_York');
    expect(r.home).toMatchObject({ source: 'google_home', confidence: 0.9 });
    near(r.home!.value, f.expectHome);
    expect(r.home!.evidence[0]!.rule).toBe('LOC-01');
    expect(r.warnings).toEqual([]);
    expect(r.reviews).toHaveLength(f.expectReviewsAt.length);
    near(r.reviews[0]!.key.position, f.expectReviewsAt[0]);
    expect(r.reviews[0]!.rule).toBe('LOC-01');
  });

  for (const c of fixture('LOC-01-night-cluster').cases) {
    it(`night cluster: ${c.name}`, () => {
      const r = findHome(c.visits.map(visitOf), [], c.tz);
      if (c.expectHome === null) {
        expect(r.home).toBeNull();
        expect(r.warnings.map((w) => w.code)).toEqual(['LOC_HOME_UNKNOWN']);
        return;
      }
      expect(r.home).toMatchObject({ source: 'night_visits', confidence: 0.7 });
      near(r.home!.value, c.expectHome);
      expect(r.reviews.map((x) => x.question)).toEqual([expect.stringContaining('Is this your home?')]);
    });
  }

  it('critical failure path: nothing found gives null and the warning; a home label fills in at 1.0', () => {
    const f = fixture('LOC-01-home-unknown');
    const one = findHome(f.visits.map(visitOf), [], 'UTC'); // a single night visit is no cluster
    expect(one.home).toBeNull();
    expect(one.warnings).toHaveLength(1);
    expect(one.warnings[0]!.text).toContain('Home was not found');
    const l = f.homeLabel;
    const labeled = findHome(f.visits.map(visitOf), [labelOf(l.id, l.kind, l.at, l.radius)], 'UTC');
    expect(labeled.home).toMatchObject({ source: 'label', confidence: 1 });
    near(labeled.home!.value, l.at);
    expect(labeled.warnings).toEqual([]);
  });

  it('several home labels far apart and no computed home: the first by id stands, the others go to review', () => {
    const r = findHome([], [labelOf('b', 'home', [3000, 0]), labelOf('a', 'home', [0, 0]), labelOf('c', 'home', [50, 0])], 'UTC');
    near(r.home!.value, [0, 0]);
    expect(r.reviews).toHaveLength(1);
    expect(r.reviews[0]).toMatchObject({ rule: 'LOC-01' });
    near(r.reviews[0]!.key.position, [3000, 0]);
  });

  it('Q1 interim: a home label over 150 m from the computed home goes to review, home stays the visit', () => {
    const f = fixture('LOC-01-label-differs');
    for (const c of f.cases) {
      const r = findHome(f.visits.map(visitOf), [labelOf('h', 'home', c.label)], 'UTC');
      expect(r.home!.source, c.name).toBe('google_home');
      expect(r.reviews, c.name).toHaveLength(c.expectReviews);
      if (c.expectReviews) expect(r.reviews[0]!.question).toContain('home label');
    }
  });
});

describe('knownPlaces (LOC-03, LOC-05)', () => {
  it('maps label kinds to tag, applies each label at its own center, leaves home labels to home', () => {
    const home = findHome([], [labelOf('h', 'home', [0, 0])], 'UTC').home;
    const places = knownPlaces(home, [labelOf('b', 'flex_station', [500, 0], 80), labelOf('h', 'home', [0, 0]), labelOf('a', 'work', [900, 0])]);
    expect(places.map((p) => [p.kind, p.id, p.tag])).toEqual([
      ['home', 'home', undefined], ['place', 'label:a', 'work'], ['place', 'label:b', 'flex_station'],
    ]);
    expect(places[2]).toMatchObject({ reach: 80, label: 'label b' });
    expect(knownPlaces(null, [])).toEqual([]);
  });
});

describe('findRegularPlaces (LOC-02)', () => {
  const f = fixture('LOC-02-regular-place');
  const home = findHome([], [labelOf('h', 'home', f.home)], 'UTC').home;
  for (const c of f.cases) {
    it(c.name, () => {
      const stops = c.stops.map(([x, y, min]: number[], i: number) => stopOf(x!, y!, min!, i));
      const places = findRegularPlaces(stops, home, []);
      expect(places).toHaveLength(c.expectPlaces);
      for (const p of places) {
        expect(p.radius).toBe(150);
        expect(p.evidence[0]!.rule).toBe('LOC-02');
        expect(p.stops.length).toBeGreaterThanOrEqual(3);
      }
    });
  }
  it('works without a known home', () => {
    const stops = [0, 1, 2].map((i) => stopOf(3000 + i * 10, 0, 130, i));
    expect(findRegularPlaces(stops, null, [])).toHaveLength(1);
  });
});

describe('labels reattach to regular places (LOC-03)', () => {
  const f = fixture('LOC-03-reattach');
  for (const c of f.cases) {
    it(c.name, () => {
      const stops = f.stops.map(([x, y, min]: number[], i: number) => stopOf(x!, y!, min!, i));
      const labels = c.labels.map((l: { id: string; kind: LabelKind; at: XY }) => labelOf(l.id, l.kind, l.at));
      const [place] = findRegularPlaces(stops, null, labels);
      expect(place!.label).toBe(c.expectLinks[0]);
      if (place!.label) expect(place!.evidence.map((e) => e.rule)).toContain('LOC-03');
      // A label always applies, linked or not.
      expect(knownPlaces(null, labels).map((p) => p.id).sort()).toEqual(labels.map((l: PlaceLabel) => `label:${l.id}`).sort());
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

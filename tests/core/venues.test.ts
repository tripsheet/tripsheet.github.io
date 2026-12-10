import { describe, expect, it } from 'vitest';
import { haversineMeters, type LatLng } from '../../src/core/geo';
import { buildRegistry, learnedCenter, storeMatchMeters, type PickupObservation } from '../../src/core/venues';
import { plane } from '../helpers/dayScenario';

type XY = [number, number];
interface ObsSpec { store: string; order: string; at: XY; from: number; source?: PickupObservation['source']; attach?: PickupObservation['attach']; visitHome?: boolean }
const files = import.meta.glob('../fixtures/synthetic/VEN-*.json', { eager: true, import: 'default' }) as Record<string, any>;
const fixture = (name: string) => files[`../fixtures/synthetic/${name}.json`];
const T0 = Date.UTC(2026, 0, 5, 12);
const obsOf = (o: ObsSpec): PickupObservation => ({
  store: o.store, order: o.order, attach: o.attach ?? 'EVT-01',
  stop: { start: T0 + o.from * 60_000, end: T0 + (o.from + 10) * 60_000 },
  position: plane(...o.at), source: o.source ?? 'dashcam_fix', visitHome: o.visitHome ?? false,
});
const meters = (a: LatLng, xy: XY) => haversineMeters(a, plane(...xy));

describe('buildRegistry: the circle (VEN-01, VEN-02)', () => {
  const f = fixture('VEN-01-circle');
  const reg = buildRegistry(f.obs.map(obsOf), [], (f.homes as XY[]).map((h) => ({ center: plane(...h), reach: 150 })));

  it('folds real stops into mean and radius', () => {
    expect(reg.venues).toHaveLength(1);
    const v = reg.venues[0]!;
    expect(v).toMatchObject({ store: 'Taco', source: 'learned', folded: ['o1', 'o2'], confidence: 0.9 });
    expect(meters(v.center, [1050, 0])).toBeLessThan(1);
    expect(v.radius).toBeCloseTo(50, 0);
    expect(v.evidence[0]!.rule).toBe('VEN-01');
  });

  it('skips with the rule that said so: stacked pickup, interpolated, EVT-07, home, HOME visit, no name', () => {
    const why = Object.fromEntries(reg.skipped.map((s) => [s.order, s.reason]));
    expect(Object.keys(why).sort()).toEqual(['o3', 'o4', 'o5', 'o6', 'o7', 'o8', 'o9']);
    expect(why.o3).toContain('VEN-01');
    expect(why.o4).toContain('VEN-02');
    expect(why.o5).toContain('EVT-07');
    expect(why.o6).toContain('home');
    expect(why.o9).toContain('home'); // the second home (D-38)
    expect(why.o7).toContain('HOME');
    expect(why.o8).toContain('SRC-03');
  });

  it('is a pure function of its inputs (recomputed, no state)', () => {
    expect(buildRegistry([...f.obs].reverse().map(obsOf), [], (f.homes as XY[]).map((h) => ({ center: plane(...h), reach: 150 })))).toEqual(reg);
  });
});

describe('buildRegistry: places of one store (VEN-01, D-51)', () => {
  for (const c of fixture('VEN-01-places').cases) {
    it(c.name, () => {
      const reg = buildRegistry(c.obs.map(obsOf), [], []);
      expect(reg.venues.map((v) => v.folded.length)).toEqual(c.expectPlaces);
      expect(reg.venues.map((v) => v.place)).toEqual(c.expectPlaces.map((_: number, i: number) => i));
      expect(reg.reviews).toEqual([]);
      const main = reg.venues[0]!;
      expect(meters(main.center, c.mainAt)).toBeLessThan(10);
      expect(main.radius).toBeLessThanOrEqual(c.maxRadius);
      // Each place matches locally: no circle reaches the other place.
      for (const v of reg.venues) expect(storeMatchMeters(v)).toBeLessThan(700);
      expect(learnedCenter(reg, 'Taco') !== null).toBe(c.expectCenter);
      expect(buildRegistry([...c.obs].reverse().map(obsOf), [], [])).toEqual(reg);
    });
  }
});

describe('buildRegistry: sites of one store (VEN-01, D-51 amended, issue #164)', () => {
  for (const c of fixture('VEN-01-sites').cases) {
    it(c.name, () => {
      const reg = buildRegistry(c.obs.map(obsOf), [], []);
      expect(reg.venues.map((v) => v.folded.length)).toEqual(c.expectPlaces);
      expect(reg.venues.map((v) => v.site)).toEqual(c.expectSites);
      expect(buildRegistry([...c.obs].reverse().map(obsOf), [], [])).toEqual(reg);
    });
  }
});

describe('buildRegistry: the dashcam wins over nearby Google pins (VEN-01, issue #164)', () => {
  for (const c of fixture('VEN-01-dashcam-wins').cases) {
    it(c.name, () => {
      const reg = buildRegistry(c.obs.map(obsOf), [], []);
      expect(reg.venues.map((v) => v.folded)).toEqual(c.expectFolded);
      expect(reg.skipped.map((s) => s.order)).toEqual(c.expectSkipped);
      if (c.skipNote) expect(reg.skipped[0]!.reason).toContain(c.skipNote);
      // Dropped visits stay matching circles only (design 0024): no place, no site, no center.
      expect(reg.pins.map((p) => p.folded)).toEqual(c.expectSkipped.length ? [c.expectSkipped] : []);
      expect(buildRegistry([...c.obs].reverse().map(obsOf), [], [])).toEqual(reg);
    });
  }
});

describe('learnedCenter: one site only (VEN-03, D-51 amended)', () => {
  for (const c of fixture('VEN-03-center').cases) {
    it(c.name, () => {
      const center = learnedCenter(buildRegistry(c.obs.map(obsOf), [], []), 'Taco');
      expect(center !== null).toBe(c.expectCenter);
      if (c.centerAt) expect(meters(center!.value, c.centerAt)).toBeLessThan(2);
    });
  }
});

describe('buildRegistry: manual venues (VEN-04, VEN-07)', () => {
  const f = fixture('VEN-04-manual-branch');
  const manual = [{ store: f.manual.store, position: plane(...(f.manual.at as XY)) }];
  for (const c of f.cases) {
    it(c.name, () => {
      const reg = buildRegistry(c.obs.map(obsOf), manual, []);
      expect(reg.reviews).toHaveLength(c.expectReviews);
      if (c.expectReviews) expect(reg.reviews[0]).toMatchObject({ rule: 'VEN-04' });
      const v = reg.venues[0]!;
      expect(v).toMatchObject({ source: 'manual', radius: 0, confidence: 1, folded: [] });
      expect(meters(v.center, f.manual.at)).toBeLessThan(0.01); // observations never move it
      expect(storeMatchMeters(v)).toBe(350);
      expect(learnedCenter(reg, 'Taco')).toMatchObject({ confidence: 1 });
    });
  }
  it('a manual venue with no observations is still a venue', () => {
    expect(buildRegistry([], manual, []).venues.map((v) => v.store)).toEqual(['Taco']);
  });
});

describe('buildRegistry: store names (VEN-05)', () => {
  it('keeps two branch names as two venues', () => {
    const reg = buildRegistry(fixture('VEN-05-store-names').obs.map(obsOf), [], []);
    expect(reg.venues.map((v) => v.store)).toEqual(['Taco Place (Main St)', 'Taco Place (Oak Ave)']);
    expect(reg.reviews).toEqual([]);
  });
});

describe('storeMatchMeters (Conventions)', () => {
  it('is max(radius, 200) + 150', () => {
    const base = { store: 's', place: 0, site: 0, center: plane(0, 0), source: 'learned' as const, folded: [], confidence: 1, evidence: [] };
    expect(storeMatchMeters({ ...base, radius: 50 })).toBe(350);
    expect(storeMatchMeters({ ...base, radius: 500 })).toBe(650);
  });
});

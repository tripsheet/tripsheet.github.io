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

describe('buildRegistry: the 5 km cap (VEN-01)', () => {
  it('critical failure path: a pickup 12 km away is not folded, goes to review, the venue is unchanged', () => {
    const f = fixture('VEN-01-cap');
    const reg = buildRegistry(f.obs.map(obsOf), [], []);
    const v = reg.venues[0]!;
    expect(v).toMatchObject({ folded: ['o1'], capped: ['o2'], radius: 0 });
    expect(meters(v.center, [1000, 0])).toBeLessThan(1);
    expect(reg.reviews).toHaveLength(1);
    expect(reg.reviews[0]).toMatchObject({ rule: 'VEN-01' });
    expect(reg.reviews[0]!.question).toContain('12.0 km');
    expect(reg.reviews[0]!.key.start).toBe(obsOf(f.obs[1]).stop.start);
  });
});

describe('buildRegistry: outliers (VEN-03) and learnedCenter', () => {
  for (const c of fixture('VEN-03-outlier').cases) {
    it(c.name, () => {
      const reg = buildRegistry(c.obs.map(obsOf), [], []);
      const v = reg.venues[0]!;
      expect(v.dropped).toEqual(c.expectDropped);
      expect(v.folded).toHaveLength(c.expectFolded);
      if (c.expectCapped) {
        expect(v.capped).toEqual(c.expectCapped);
        expect(reg.reviews).toHaveLength(c.expectCapped.length);
      }
      expect(learnedCenter(reg, 'Taco') !== null).toBe(c.expectCenter);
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
    const base = { store: 's', center: plane(0, 0), source: 'learned' as const, folded: [], dropped: [], capped: [], confidence: 1, evidence: [] };
    expect(storeMatchMeters({ ...base, radius: 50 })).toBe(350);
    expect(storeMatchMeters({ ...base, radius: 500 })).toBe(650);
  });
});

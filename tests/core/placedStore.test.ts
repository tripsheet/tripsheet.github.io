import { describe, expect, it } from 'vitest';
import { haversineMeters } from '../../src/core/geo';
import { buildTimeline, checkTimeline, type Stop, type Trip } from '../../src/core/segment';
import { expandDay, plane, type DayScenario } from '../helpers/dayScenario';
import fixture from '../fixtures/synthetic/VEN-07-placed-store.json';

const scenario = fixture.case as unknown as DayScenario;
const splitOf = (items: readonly { kind: string }[]) => (items as Stop[]).find((s) => s.kind === 'stop' && s.start === s.end && s.events.some((e) => e.kind === 'pickup'))!;
const driveMeters = (items: readonly { kind: string }[]): number[] => (items as Trip[]).filter((t) => t.kind === 'trip' && t.mode === 'drive').map((t) => t.distance?.value ?? 0);

describe('VEN-07: a store placed by hand moves its interpolated pickup stop (design 0055)', () => {
  const pin = plane(fixture.pin[0]!, fixture.pin[1]!);
  const without = buildTimeline(expandDay(scenario));
  const placed = buildTimeline({ ...expandDay(scenario), venues: [{ store: 'Taco', position: pin }] });

  it('main path: the split stop sits at the pin with VEN-07 evidence; SEG-01 holds', () => {
    const s = splitOf(placed.items);
    expect(haversineMeters(s.position.value, pin)).toBeLessThan(1);
    expect(s.position.evidence.map((e) => e.rule)).toContain('VEN-07');
    expect(s.position.source).toBe('interpolated');
    expect(checkTimeline(placed.items)).toEqual([]);
  });

  it('failure path: with no venue the stop stays where interpolation put it', () => {
    const s = splitOf(without.items);
    expect(haversineMeters(s.position.value, pin)).toBeGreaterThan(1000);
    expect(s.position.evidence.map((e) => e.rule)).not.toContain('VEN-07');
    expect(checkTimeline(without.items)).toEqual([]);
  });

  it('regression (miles): the two parts around the split stop are measured to the pin, every other trip and stop stays as it was', () => {
    const a = driveMeters(without.items), b = driveMeters(placed.items);
    expect(b).toHaveLength(a.length);
    expect(without.items.length).toBe(placed.items.length);
    // Without the venue the split stop sits on the drive's line: the two parts add up to the one drive (DIST-05, 4677.0 m).
    expect(a[3]).toBeCloseTo(2338.526, 2); expect(a[4]).toBeCloseTo(2338.474, 2);
    // With the venue 3 km off that line each part is measured to the pin (DIST-05 re-measures the parts; whether the share
    // should follow a moved split stop instead is Q4 of design 0055, not built), so the pair no longer adds up to the old drive.
    expect(b[3]).toBeCloseTo(6694.575, 2); expect(b[4]).toBeCloseTo(6694.526, 2);
    expect(b.slice(0, 3)).toEqual(a.slice(0, 3)); // every earlier drive is untouched
    expect(a.slice(0, 3).map((m) => Math.round(m))).toEqual([3150, 3150, 3150]);
    const at = (items: readonly { kind: string }[]) => (items as Stop[]).filter((x) => x.kind === 'stop' && x !== splitOf(items)).map((x) => [x.start, x.end, x.position.value]);
    expect(at(placed.items)).toEqual(at(without.items)); // no stop but the placed one moves
  });
});

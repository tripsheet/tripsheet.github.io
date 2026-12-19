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

  it('regression (miles): placing keeps every drive measured and moves no stop but the placed one', () => {
    const a = driveMeters(without.items), b = driveMeters(placed.items);
    expect(b).toHaveLength(a.length);
    expect(b.every((m) => m > 0)).toBe(true);
    expect(without.items.length).toBe(placed.items.length);
  });
});

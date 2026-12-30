import { describe, expect, it } from 'vitest';
import { haversineMeters } from '../../src/core/geo';
import type { Stop, Trip } from '../../src/core/items';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { at, expandDay, plane, type DayScenario } from '../helpers/dayScenario';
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
    // With the venue 3 km off that line each part is DIST-03-padded to the pin (D-77 Q4 a: the share runs through the pin,
    // but stays under the straight line, so the floor still applies), so the pair no longer adds up to the old drive.
    expect(b[3]).toBeCloseTo(6694.575, 2); expect(b[4]).toBeCloseTo(6694.526, 2);
    expect(b.slice(0, 3)).toEqual(a.slice(0, 3)); // every earlier drive is untouched
    expect(a.slice(0, 3).map((m) => Math.round(m))).toEqual([3150, 3150, 3150]);
    const at = (items: readonly { kind: string }[]) => (items as Stop[]).filter((x) => x.kind === 'stop' && x !== splitOf(items)).map((x) => [x.start, x.end, x.position.value]);
    expect(at(placed.items)).toEqual(at(without.items)); // no stop but the placed one moves
  });
});

describe('VEN-07, EVT-02: placing answers the EVT-02 question of every stop it moved (D-77 Q1 a)', () => {
  const sparse = fixture.sparse as unknown as DayScenario;
  const learned = fixture.learned as unknown as DayScenario;
  const pin = plane(fixture.pin[0]!, fixture.pin[1]!);
  const evt02 = (items: readonly { kind: string }[]) => splitOf(items).reviews.filter((r) => r.rule === 'EVT-02');
  const placed = buildTimeline({ ...expandDay(sparse), venues: [{ store: 'Taco', position: pin }] });

  it('main path: with the pin the item is gone; the stop and its event take 0.7 with VEN-07 evidence', () => {
    const s = splitOf(placed.items);
    expect(evt02(placed.items)).toEqual([]);
    expect(s.confidence).toBe(0.7);
    expect(s.evidence.map((e) => e.rule)).toContain('VEN-07');
    const e = s.events.find((x) => x.kind === 'pickup')!;
    expect(e.rule).toBe('EVT-02');
    expect(e.confidence).toBe(0.7);
    expect(e.evidence.map((x) => x.rule)).toContain('VEN-07');
    expect(checkTimeline(placed.items)).toEqual([]);
  });

  it('failure path: with no venue (Undo) the item is back and the stop is at 0.5', () => {
    const items = buildTimeline(expandDay(sparse)).items;
    expect(evt02(items)).toHaveLength(1);
    expect(splitOf(items).confidence).toBe(0.5);
  });

  it('a learned center (3 visits, one site) moves the stop and keeps its item', () => {
    const items = buildTimeline(expandDay(learned)).items;
    const s = splitOf(items);
    expect(s.position.evidence.map((e) => e.rule)).toContain('VEN-03');
    expect(evt02(items)).toHaveLength(1);
    expect(evt02(items)[0]!.key.position).toEqual(s.position.value); // the key names the new position
    expect(s.confidence).toBe(0.5);
  });

  it('a placed store with a learned center in the data answers the item too (the pin wins)', () => {
    const items = buildTimeline({ ...expandDay(learned), venues: [{ store: 'Taco', position: pin }] }).items;
    expect(haversineMeters(splitOf(items).position.value, pin)).toBeLessThan(1);
    expect(evt02(items)).toEqual([]);
  });
});

describe('EVT-06 with VEN-07 (issue #450): close pickups are compared at the final positions', () => {
  // A pickup at 12:14 inside a drive of 4 km (a guessed place), and one at 12:16 at the visit where the drive ends.
  const day: DayScenario = {
    google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 15.5], from: [0, 0], to: [6000, 0], points: false }, { visit: [15.5, 60], at: [6000, 0] }],
    orders: [{ pickup: 14, delivery: 40, store: 'Taco' }, { pickup: 16, delivery: 45, store: 'Pho' }],
  };
  const read = (x?: number) => {
    const { items } = buildTimeline({ ...expandDay(day), venues: x === undefined ? [] : [{ store: 'Taco', position: plane(x, 0) }] });
    const later = (items as Stop[]).find((s) => s.kind === 'stop' && s.start === at(15.5))!;
    return { questions: later.reviews.filter((r) => r.rule === 'EVT-06').map((r) => r.question), notes: later.events.flatMap((e) => e.evidence).filter((e) => e.rule === 'EVT-06').map((e) => e.note), confidence: later.confidence };
  };

  it('a pin 200 m from the second stop: the move is plausible, so nothing is asked', () => {
    expect(read().questions).toHaveLength(1);
    const near = read(5800);
    expect(near.questions).toEqual([]);
    expect(near.notes).toEqual([expect.stringContaining('0.12 mi away')]);
    expect(near.confidence).toBeGreaterThan(0.5);
  });

  it('a pin farther away: still asked, with the new distance', () => {
    const far = read(1172);
    expect(far.questions).toEqual([expect.stringContaining('are 3.00 mi apart')]);
    expect(far.notes).toHaveLength(1);
    expect(far.confidence).toBe(0.5);
  });
});

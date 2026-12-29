import { describe, expect, it } from 'vitest';
import { createRouter, mapArea, RoadMapBuilder, type RoadRow } from '../../src/core/roadMap';

// An invented town near 0,0: 0.01 degree is about 1,112 m. A slow street runs straight from A to B; a fast road goes round by the north.
const id = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-0000000${String(n).padStart(5, '0')}`;
const road = (cls: string, pts: [number, number][], ends: [number, number], more: Partial<RoadRow> = {}): RoadRow => ({
  class: cls, geometry: { type: 'LineString', coordinates: pts }, connectors: [{ connector_id: id(ends[0]), at: 0 }, { connector_id: id(ends[1]), at: 1 }], ...more,
});
const A = { lat: 0, lng: 0 }, B = { lat: 0, lng: 0.02 };
const street = (more: Partial<RoadRow> = {}): RoadRow => road('living_street', [[0, 0], [0.02, 0]], [1, 2], more);
const bypass = road('motorway', [[0, 0], [0, 0.005], [0.02, 0.005], [0.02, 0]], [1, 2]);
const route = (rows: RoadRow[], points: { lat: number; lng: number }[] = [], from = A, to = B) => {
  const b = new RoadMapBuilder();
  rows.forEach((r) => b.add(r));
  return createRouter(b.finish())(from, to, points);
};

describe('the fastest route on the road map (D-114)', () => {
  it('takes the fastest road, not the shortest', () => {
    expect(route([street()])!.meters).toBeCloseTo(2224, -1);
    expect(route([street(), bypass])!.meters).toBeCloseTo(2224 + 2 * 556, -1);
  });
  it('a point changes the route only when it lies more than 200 m away', () => {
    const near = { lat: 0.0035, lng: 0.01 }, far = { lat: 0.0001, lng: 0.01 };
    expect(route([street(), bypass], [near])).toMatchObject({ via: 0 });
    const led = route([street(), bypass], [far])!;
    expect(led).toMatchObject({ via: 1, ignored: 0 });
    expect(led.meters).toBeCloseTo(2224, -1);
  });
  it('a point beside the undriven part of a road is not passed', () => {
    const r = route([street()], [{ lat: 0, lng: 0.001 }], { lat: 0, lng: 0.01 }, { lat: 0, lng: 0.015 })!;
    expect(r.via).toBe(1);
    expect(r.meters).toBeGreaterThan(556 + 2 * 800);
  });
  it('ignores a point no road can reach', () => {
    expect(route([street()], [{ lat: 0.05, lng: 0.01 }])).toMatchObject({ via: 0, ignored: 1 });
  });
  it('drives a one-way road only its own way, and no closed road', () => {
    const oneWay = street({ access_restrictions: [{ access_type: 'denied', when: { heading: 'backward' } }] });
    expect(route([oneWay])).not.toBeNull();
    expect(route([oneWay], [], B, A)).toBeNull();
    expect(route([street({ access_restrictions: [{ access_type: 'denied', when: null }] })])).toBeNull();
    expect(route([street({ access_restrictions: [{ access_type: 'denied', when: { mode: ['hgv'] } }] })])).not.toBeNull();
  });
  it('crosses from road to road where they share a connector, in the middle of a line too', () => {
    const cross = { ...street(), connectors: [{ connector_id: id(1), at: 0 }, { connector_id: id(3), at: 0.5 }, { connector_id: id(2), at: 1 }] };
    const side = road('residential', [[0.01, 0], [0.01, 0.01]], [3, 4]);
    expect(route([cross, side], [], A, { lat: 0.01, lng: 0.01 })!.meters).toBeCloseTo(1112 * 2, -1);
  });
  it('skips a broken row instead of spoiling the map', () => {
    const odd = [road('constructor', [[0, 0], [0.02, 0]], [1, 2]), road('primary', [[-180, -80], [180, 80]], [5, 6]), road('primary', [[0, NaN], [0.02, 0]], [1, 2])];
    expect(route([...odd, street()])!.meters).toBeCloseTo(2224, -1);
  });
  it('has no route when a stop has no road within 200 m', () => {
    expect(route([street()], [], A, { lat: 0.01, lng: 0.02 })).toBeNull();
  });
});

describe('the area of the map (design 0078)', () => {
  it('keeps the tiles enough drives touch, and the drives wholly inside them', () => {
    const local = { from: { lat: 0.05, lng: 0.05 }, to: { lat: 0.06, lng: 0.05 }, points: [], meters: 1 };
    const away = { ...local, to: { lat: 0.55, lng: 0.05 } };
    const r = mapArea([local, local, away], 2);
    expect(r.inside).toEqual([local, local]);
    expect(r.boxes).toHaveLength(1);
    expect(r.boxes[0]!.south).toBeCloseTo(-0.02);
    expect(r.boxes[0]!.north).toBeCloseTo(0.12);
  });
});

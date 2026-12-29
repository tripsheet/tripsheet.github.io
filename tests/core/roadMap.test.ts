import { describe, expect, it } from 'vitest';
import { createRouter, mapArea, RoadMapBuilder, simplify, splitWay, unpackLine, wayPoints, type DrawnWay, type RoadRow } from '../../src/core/roadMap';
import { packRoadMap, unpackRoadMap } from '../../src/core/roadMapPack';

// An invented town near 0,0: 0.01 degree is about 1,112 m. A slow street runs straight from A to B; a fast road goes round by the north.
const id = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-0000000${String(n).padStart(5, '0')}`;
const road = (cls: string, pts: [number, number][], ends: [number, number], more: Partial<RoadRow> = {}): RoadRow => ({
  class: cls, geometry: { type: 'LineString', coordinates: pts }, connectors: [{ connector_id: id(ends[0]), at: 0 }, { connector_id: id(ends[1]), at: 1 }], ...more,
});
const A = { lat: 0, lng: 0 }, B = { lat: 0, lng: 0.02 };
const street = (more: Partial<RoadRow> = {}): RoadRow => road('living_street', [[0, 0], [0.02, 0]], [1, 2], more);
const bypass = road('motorway', [[0, 0], [0, 0.005], [0.02, 0.005], [0.02, 0]], [1, 2]);
const build = (rows: RoadRow[]) => {
  const b = new RoadMapBuilder();
  rows.forEach((r) => b.add(r));
  return b.finish();
};
const route = (rows: RoadRow[], points: { lat: number; lng: number }[] = [], from = A, to = B) => createRouter(build(rows))(from, to, points);
/** The street with a side road north from its middle, cut where the ends are; and a point on the side road, 333 m up. */
const crossed: RoadRow = { ...street(), connectors: [{ connector_id: id(1), at: 0 }, { connector_id: id(3), at: 0.5 }, { connector_id: id(2), at: 1 }] };
const up = { lat: 0.003, lng: 0.01 };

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
  it('turning back costs the same at the next junctions as at the point, so the route turns at the point', () => {
    const side = [road('residential', [[0.01, 0], [0.01, 0.0033]], [3, 4]), road('residential', [[0.01, 0.0033], [0.01, 0.0036]], [4, 5])];
    const r = route([crossed, ...side], [up])!;
    expect(r.via).toBe(1);
    expect(r.meters).toBeCloseTo(2224 + 2 * 333.6, -1);
  });
  it('comes back by a short loop at the end of the road, which is no turning back', () => {
    const side = road('residential', [[0.01, 0], [0.01, 0.0031]], [3, 4]), loop = road('residential', [[0.01, 0.0031], [0.0102, 0.0033], [0.0098, 0.0033], [0.01, 0.0031]], [4, 4]);
    expect(route([crossed, side, loop], [up])!.meters).toBeCloseTo(2224 + 2 * 344.7 + 31.4 * 2 + 44.5, -1);
  });
  it('has no route when a stop has no road within 200 m', () => {
    expect(route([street()], [], A, { lat: 0.01, lng: 0.02 })).toBeNull();
  });
});

describe('the way as a line (design 0079, section 4)', () => {
  it('runs from start to end in the order driven, without points that change little', () => {
    const r = route([bypass], [], B, A)!;
    expect(unpackLine(r.line).map((p) => [p.lat, p.lng])).toEqual([[0, 0.02], [0.005, 0.02], [0.005, 0], [0, 0]]);
    const part = unpackLine(route([street()], [], { lat: 0, lng: 0.005 }, { lat: 0, lng: 0.015 })!.line);
    expect(part).toHaveLength(2);
    expect(part[0]!.lng).toBeCloseTo(0.005, 5);
    expect(part[1]!.lng).toBeCloseTo(0.015, 5);
  });
  it('is cut at a share of its length, also at an end, on a corner, and when it has no length', () => {
    const way: DrawnWay = { from: { lat: 0, lng: 0 }, to: { lat: 0, lng: 0.02 }, line: [0, 1000] }; // 0.01 degrees, then 0.01 more
    const cut = (w: DrawnWay, share: number) => splitWay(w, share).map((x) => wayPoints(x).map((p) => Number(p.lng.toFixed(5))));
    expect(cut(way, 0.75)).toEqual([[0, 0.01, 0.015], [0.015, 0.02]]);
    expect(cut(way, 0.5)).toEqual([[0, 0.01], [0.01, 0.01, 0.02]]);
    expect(cut(way, 0)).toEqual([[0, 0], [0, 0.01, 0.02]]);
    expect(cut(way, 1)).toEqual([[0, 0.01, 0.02], [0.02, 0.02]]);
    expect(cut({ from: A, to: A, line: [] }, 0.5)).toEqual([[0, 0], [0, 0]]);
  });
  it('drops a corner nearer than the tolerance and keeps a farther one and a way that turns back', () => {
    const p = (lat: number, lng: number) => ({ lat, lng });
    expect(simplify([p(0, 0), p(0.0001, 0.005), p(0, 0.01)], 20)).toHaveLength(2);
    expect(simplify([p(0, 0), p(0.0003, 0.005), p(0, 0.01)], 20)).toHaveLength(3);
    expect(simplify([p(0, 0), p(0, 0.01), p(0, 0)], 20)).toHaveLength(3);
  });
});

describe('the packed map (design 0079, section 4)', () => {
  const south = road('primary', [[-0.01, -0.02], [-0.005, -0.021], [0, 0]], [7, 1], { speed_limits: [{ max_speed: { value: 45, unit: 'mph' } }] });
  const map = build([crossed, bypass, south, street({ access_restrictions: [{ access_type: 'denied', when: { heading: 'backward' } }] })]), bytes = packRoadMap(map);
  it('reads back as the same map', () => {
    expect(unpackRoadMap(bytes)).toEqual(map);
    expect(unpackRoadMap(packRoadMap(build([])))).toEqual(build([]));
  });
  it('a damaged map is refused with a plain error or is still a sound map, never a crash', () => {
    for (let n = 0; n < bytes.length; n++) expect(() => unpackRoadMap(bytes.slice(0, n))).toThrow('The road map is damaged.');
    expect(() => unpackRoadMap(new Uint8Array([...bytes, 0]))).toThrow('The road map is damaged.');
    for (let i = 0; i < bytes.length; i++) for (const v of [0, 1, 127, 128, 255, bytes[i]! ^ 1]) {
      const b = bytes.slice();
      b[i] = v;
      try {
        const m = unpackRoadMap(b);
        expect([...m.from, ...m.to].every((n) => n >= 0 && n < m.nodes) && [...m.meters].every(Number.isFinite)).toBe(true);
        createRouter(m)(A, B, [up]);
      } catch (e) { expect((e as Error).message).toBe('The road map is damaged.'); }
    }
  });
  it('refuses a line that runs to and fro over a wide box, soon', () => {
    const zigzag = Array.from({ length: 100 }, (_, i): [number, number] => (i % 2 === 0 ? [0, 0] : [0.9, 0.9]));
    expect(() => build([road('primary', zigzag, [1, 2])])).toThrow('The road map is damaged.');
    // The reader has the same guard.
    const wide = { ...map, lat: map.lat.slice(), lng: map.lng.slice() };
    wide.lat[0] = 80e6; wide.lng[0] = 170e6;
    expect(() => unpackRoadMap(packRoadMap(wide))).toThrow('The road map is damaged.');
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

// VEN-06 (design 0063): invented stores and map places around an invented point.
import { describe, expect, it } from 'vitest';
import { rankCandidates, registryCandidates, type MapPlace } from '../../src/core/candidates';
import type { PinCircle } from '../../src/core/venues';

const P = { lat: 40, lng: -90 };
const north = (meters: number) => ({ lat: P.lat + meters / 111_195, lng: P.lng });
const pin = (store: string, meters: number, folded: number): PinCircle => ({ store, center: north(meters), radius: 0, folded: Array.from({ length: folded }, (_, i) => `${store}${i}`), evidence: [] });
const map = (name: string, meters: number, id = 'node/1'): MapPlace => ({ id, kind: 'cafe', name, position: north(meters) });
const names = (stores: PinCircle[], places: MapPlace[]) => rankCandidates(registryCandidates({ venues: [], pins: stores }, P), places, P).map((c) => [c.name, c.confidence]);

describe('VEN-06 candidates', () => {
  it('main path: ranks by confidence (distance band, 3 pickups or more), then distance, then name; both sources in one list', () => {
    expect(names([pin('Taco Town', 90, 3), pin('Pho Place', 40, 1), pin('Far Fries', 300, 2)], [map('Corner Cafe', 20), map('Mid Market', 150, 'way/2')]))
      .toEqual([['Corner Cafe', 0.5], ['Pho Place', 0.5], ['Taco Town', 0.5], ['Mid Market', 0.3], ['Far Fries', 0.2]]);
    expect(names([], [map('B', 20, 'node/2'), map('A', 20)]).map(([n]) => n)).toEqual(['A', 'B']);
  });

  it('a store is listed once with the pickups of all its matching places; one past the match distance (350 m) is left out', () => {
    expect(registryCandidates({ venues: [], pins: [pin('Taco Town', 100, 2), pin('Taco Town', 10, 1), pin('Too Far', 360, 9)] }, P)).toEqual([{ store: 'Taco Town', meters: expect.closeTo(10, 0), pickups: 3 }]);
  });

  it('a map place over 200 m away, or named as a registry store, is dropped', () => {
    expect(names([pin('Taco Town', 90, 1)], [map('TACO TOWN', 85), map('Edge', 205)])).toEqual([['Taco Town', 0.4]]);
  });

  it('a stop with no candidates gives an empty list; a nameless or oversized store is never offered', () => {
    expect(names([], [])).toEqual([]);
    expect(names([pin('', 5, 5), pin('x'.repeat(201), 5, 5)], [])).toEqual([]);
  });
});

// VEN-06 (c), (g), NET-04 (design 0063): the places around a stop, on invented answers.
import { describe, expect, it } from 'vitest';
import { withVenue } from '../../src/app/StopQuestion';
import { MAX_PLACES, keepElements, placesPath, readFuel, readPlaces } from '../../src/services/overpass';

const node = (id: number, tags: object) => ({ type: 'node', id, lat: 40, lon: -90, tags });
const answer = (...elements: object[]): string => JSON.stringify({ version: 0.6, osm3s: { copyright: 'x' }, elements });

describe('VEN-06 (g): the request', () => {
  it('holds only the center of the 0.001 degree cell, never the exact position', () => {
    const path = decodeURIComponent(placesPath({ lat: 40.123456, lng: -90.654321 }));
    expect(path).toContain('around:280,40.123,-90.654');
    expect(path).not.toContain('40.1234');
    expect(placesPath({ lat: 40.12349, lng: -90.6541 })).toBe(placesPath({ lat: 40.123456, lng: -90.654321 }));
  });
});

describe('NET-04: the kept part', () => {
  it('keeps id, position and four tags, and both readers read it as the full answer', () => {
    const full = answer(node(1, { shop: 'bakery', name: 'Bun\u202e  Shop', phone: '555-0100', 'addr:street': 'Invented Road' }),
      { type: 'way', id: 2, center: { lat: 40, lon: -90 }, tags: { amenity: 'fuel' } }, node(3, { shop: 'yes', brand: 'Brandy' }), node(4, { shop: 'shoes' }), node(5, { amenity: 'bench', name: 'Bench' }));
    const kept = keepElements(full)!;
    expect(kept).not.toMatch(/555|Invented|copyright/);
    expect(readPlaces(kept)).toEqual(readPlaces(full));
    expect(readFuel(kept)).toEqual(readFuel(full));
    // An unnamed shop goes, unnamed fuel stays; names are cleaned; an amenity nobody asked for is no place.
    expect(readPlaces(kept)).toEqual({ full: false, places: [
      { id: 'node/1', kind: 'bakery', name: 'Bun Shop', position: { lat: 40, lng: -90 } },
      { id: 'way/2', kind: 'fuel', name: 'Gas station', position: { lat: 40, lng: -90 } },
      { id: 'node/3', kind: 'shop', name: 'Brandy', position: { lat: 40, lng: -90 } },
    ] });
  });

  it('failure path: junk, a malformed element or an unfinished query (`remark`) is a bad answer; a capped one says so', () => {
    for (const t of ['x', '[]', '{}', '{"elements":[1]}', '{"elements":[],"remark":"runtime error: Query timed out"}']) { expect(keepElements(t)).toBeNull(); expect(readPlaces(t)).toBeNull(); }
    expect(readPlaces(answer({ ...node(1, { shop: 'x', name: 'X' }), lat: 'a' }))).toBeNull();
    expect(readPlaces(answer(...Array.from({ length: MAX_PLACES }, (_, i) => node(i + 1, { shop: 'x', name: 'X' }))))!.full).toBe(true);
  });
});

describe('CAN-07 (d): the place goes with the tapped answer', () => {
  it('adds the marked place and nothing else; without a mark the answer is unchanged', () => {
    const offer = { label: 'Refueling', kind: 'gas' as const, value: { start: 1 } };
    expect(withVenue(offer, null)).toBe(offer);
    expect(withVenue(offer, { name: 'A', id: null })).toEqual({ ...offer, value: { start: 1, venue: { name: 'A', id: null } } });
  });
});

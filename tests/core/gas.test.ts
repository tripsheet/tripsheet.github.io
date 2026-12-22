// LOC-04 (b), designs 0005 and 0062: candidate stops and what a suggestion says. Synthetic positions only.
import { describe, expect, it } from 'vitest';
import { gasMayAddMiles, gasStops, suggestGas, type Fuel } from '../../src/core/gas';
import { learnStations } from '../../src/core/places';
import type { Item } from '../../src/core/segment';

const MIN = 60_000;
const P = { lat: 40.05, lng: -90.05 };
const north = (meters: number) => ({ lat: P.lat + meters / 111_195, lng: P.lng });
const stop = (from: number, to: number, o: { type?: string; events?: number[]; visit?: number } = {}): Item => ({
  kind: 'stop', start: from * MIN, end: to * MIN, position: { value: P }, type: { value: o.type ?? 'stop' }, visit: o.visit ?? null,
  events: (o.events ?? []).map((t) => ({ time: t * MIN })),
}) as unknown as Item;
const trip = { kind: 'trip' } as unknown as Item;
const seqs = (items: Item[], unattached: number[] = []): number[] => gasStops(items, unattached.map((t) => ({ time: t * MIN })), [{ placeId: 'g1' }]).map((s) => s.seq);

describe('LOC-04 (b) candidate stops', () => {
  it('takes 3 to 15 min, ends included, and not home; the place id is the visit\'s', () => {
    expect(seqs([stop(0, 3), trip, stop(10, 25), trip, stop(30, 32.9), trip, stop(40, 55.1), trip, stop(60, 66, { type: 'home' })])).toEqual([0, 2]);
    expect(gasStops([stop(0, 6, { visit: 0 })], [], [{ placeId: 'g1' }])[0]!.placeId).toBe('g1');
  });
  it('leaves out a stop with an order event inside or within 2 min, attached to any stop or to none', () => {
    expect(seqs([stop(0, 5), trip, stop(7, 12, { events: [8] })])).toEqual([0]);
    expect(seqs([stop(0, 5), trip, stop(6, 12, { events: [7] })])).toEqual([]); // 2 min after the first stop
    expect(seqs([stop(10, 15)], [8])).toEqual([]);
    expect(seqs([stop(10, 15)], [7.9, 17.1])).toEqual([0]);
  });
});

describe('LOC-04 (b) sources', () => {
  const fuel = (meters: number, name: string | null = 'Fuel Co'): Fuel => ({ id: `node/${Math.round(meters)}`, name, position: north(meters) });
  it('OpenStreetMap: the nearest element within 100 m gives 0.7 and is named with its distance', () => {
    const s = suggestGas({ position: P, placeId: null }, [], [fuel(90), fuel(40)])!;
    expect(s.confidence).toBe(0.7);
    expect(s.evidence).toHaveLength(1);
    expect(s.evidence[0]).toMatchObject({ rule: 'LOC-04' });
    expect(s.evidence[0]!.note).toMatch(/node\/40.*amenity=fuel/);
    expect(s.evidence[0]!.note).toContain('"Fuel Co"');
    expect(suggestGas({ position: P, placeId: null }, [], [fuel(101)])).toBeNull();
  });
  it('a learned station gives 0.85 by place id or position; with both sources both are evidence', () => {
    const stations = learnStations([{ start: 0, end: 1, position: north(200), placeId: 'g1' }]);
    const both = suggestGas({ position: P, placeId: null }, stations, [fuel(40, null)])!;
    expect(both.confidence).toBe(0.85);
    expect(both.evidence.map((e) => e.note.includes('OpenStreetMap'))).toEqual([false, true]);
    expect(both.evidence[0]!.note).toContain('matched by position');
    const far = { lat: P.lat + 1, lng: P.lng };
    expect(suggestGas({ position: far, placeId: 'g1' }, stations, [])!.evidence[0]!.note).toContain("Google's place id");
    expect(suggestGas({ position: far, placeId: null }, stations, [])).toBeNull();
  });
});

describe('REV-06 gasMayAddMiles', () => {
  const drive = (category: string, reviews: object[] = []): Item => ({ kind: 'trip', mode: 'drive', awaiting: null, reviews, category: { value: category }, distance: { value: 1 } }) as unknown as Item;
  const S = stop(0, 5), H = stop(0, 5, { type: 'home' }), offer = { ...S, offerPoint: true } as Item;
  it('is true between two stops that are not home when a drive in or out is not already deductible and clear', () => {
    expect(gasMayAddMiles([S, drive('between_orders'), S, drive('to_pickup'), S], 2)).toBe(false);
    expect(gasMayAddMiles([S, drive('delivery', [{ rule: 'FLX-03' }]), S, drive('to_pickup'), S], 2)).toBe(true);
    expect(gasMayAddMiles([S, drive('flex'), S, drive('commute_to_dash'), S], 2)).toBe(true);
    expect(gasMayAddMiles([S, drive('flex'), S, drive('to_pickup'), offer, drive('commute_to_dash'), S], 2)).toBe(true);
  });
  it('is false next to home, where CLS-14 never acts', () => {
    expect(gasMayAddMiles([H, drive('commute_to_dash'), S, drive('commute_to_dash'), S], 2)).toBe(false);
    expect(gasMayAddMiles([S, drive('commute_from_dash'), S, drive('commute_from_dash'), H], 2)).toBe(false);
  });
});

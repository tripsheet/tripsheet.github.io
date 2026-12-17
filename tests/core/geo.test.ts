import { describe, expect, it } from 'vitest';
import { clusterWithin, distanceText, haversineMeters, parseTimelineLatLng, type LatLng } from '../../src/core/geo';

describe('parseTimelineLatLng (SRC-02)', () => {
  it('parses the degree-sign format used by Google Timeline', () => {
    expect(parseTimelineLatLng('12.3456789°, -45.6789012°')).toEqual({ lat: 12.3456789, lng: -45.6789012 });
  });

  it('rejects malformed or out-of-range input', () => {
    expect(parseTimelineLatLng('12.34, abc')).toBeNull();
    expect(parseTimelineLatLng('95.0°, 10.0°')).toBeNull();
  });
});

describe('haversineMeters', () => {
  it('measures one degree of latitude as about 111.2 km', () => {
    expect(haversineMeters({ lat: 10, lng: 20 }, { lat: 11, lng: 20 })).toBeCloseTo(111_195, -1);
  });
});

describe('clusterWithin (LOC-01, LOC-02, LOC-04 a)', () => {
  const m = (north: number): LatLng => ({ lat: 10 + north / 111_195, lng: 20 });

  it('chains points 100 m apart into one group and keeps a far point apart', () => {
    expect(clusterWithin([m(0), m(5000), m(100), m(200)], 150)).toEqual([[0, 2, 3], [1]]);
  });

  it('gives the same partition for shuffled input', () => {
    const pts = [m(0), m(100), m(200), m(5000), m(5100), m(9000)];
    const order = [4, 0, 5, 2, 3, 1];
    const shuffled = order.map((i) => pts[i]!);
    const sets = (groups: number[][], map: (i: number) => number) =>
      groups.map((g) => g.map(map).sort((a, b) => a - b).join()).sort();
    expect(sets(clusterWithin(shuffled, 150), (i) => order[i]!)).toEqual(sets(clusterWithin(pts, 150), (i) => i));
  });
});

describe('distanceText (OUT-14, issue #230)', () => {
  it('shows feet under 0.1 mi and miles from there, never meters', () => {
    expect(distanceText(20)).toBe('66 ft');
    expect(distanceText(160)).toBe('525 ft');
    expect(distanceText(1114)).toBe('0.69 mi');
    expect(distanceText(1095)).toBe('0.68 mi');
    expect(distanceText(20_000)).toBe('12.4 mi');
  });
});

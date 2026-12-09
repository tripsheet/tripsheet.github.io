import { describe, expect, it } from 'vitest';
import { dist02Applies, dropOutliers, googleMeters, pathMeters, pointsIn, trackMeters, type TimedPoint } from '../../src/core/track';

// Synthetic straight tracks heading north from (10, 20).
const DEG_PER_M = 1 / 111_195;
const track = (n: number, stepSeconds: number, metersPerStep: number): TimedPoint[] =>
  Array.from({ length: n }, (_, i) => ({ lat: 10 + i * metersPerStep * DEG_PER_M, lng: 20, time: i * stepSeconds * 1000 }));
const east = (p: TimedPoint, meters: number): TimedPoint => ({ ...p, lng: p.lng + meters * DEG_PER_M });

describe('dropOutliers (DIST-10)', () => {
  it('drops a single Timeline spike 2 km off at one point a minute', () => {
    const pts = track(5, 60, 600);
    const spike = east(pts[2]!, 2000);
    const { kept, dropped } = dropOutliers([pts[0]!, pts[1]!, spike, pts[3]!, pts[4]!]);
    expect(dropped).toEqual([spike]);
    expect(kept).toEqual([pts[0], pts[1], pts[3], pts[4]]);
  });

  it('drops a single dashcam spike 60 m off a parked car at one fix a second', () => {
    const pts = track(5, 1, 0.5);
    const spike = east(pts[2]!, 60);
    expect(dropOutliers([pts[0]!, pts[1]!, spike, pts[3]!, pts[4]!]).dropped).toEqual([spike]);
  });

  it('keeps fast consistent driving, both ends of a stream and two bad points in a row', () => {
    expect(dropOutliers(track(4, 1, 50)).dropped).toEqual([]);
    const pts = track(4, 60, 600);
    const ends = [east(pts[0]!, 5000), pts[1]!, pts[2]!, east(pts[3]!, 5000)];
    expect(dropOutliers(ends).dropped).toEqual([]);
    const pair = [pts[0]!, east(pts[1]!, 5000), east(pts[2]!, 5000), pts[3]!];
    expect(dropOutliers(pair).dropped).toEqual([]);
  });
});

describe('measuring helpers (design 0011)', () => {
  it('pathMeters adds the steps and is zero for fewer than two points', () => {
    const pts = track(3, 60, 600);
    expect(pathMeters(pts)).toBeCloseTo(1200, 0);
    expect(pathMeters(pts.slice(0, 1))).toBe(0);
  });

  it('pointsIn is inclusive on both ends', () => {
    const pts = track(5, 60, 600);
    expect(pointsIn(pts, 60_000, 180_000).map((p) => p.time)).toEqual([60_000, 120_000, 180_000]);
  });

  it('trackMeters counts only steps between 1 and 60 m/s inside the range (DIST-07 b)', () => {
    const moving = track(5, 1, 10); // 10 m/s
    expect(trackMeters(moving, 0, 4000)).toBeCloseTo(40, 0);
    expect(trackMeters(moving, 1000, 3000)).toBeCloseTo(20, 0);
    expect(trackMeters(track(5, 1, 0.5), 0, 4000)).toBe(0); // parked jitter
    expect(trackMeters(track(3, 1, 100), 0, 2000)).toBe(0); // 100 m/s jump
  });

  it('googleMeters keeps Google, applies DIST-02 and never goes under the straight line (DIST-03)', () => {
    const wp = track(7, 60, 300); // 1800 m of path over 6 min
    const from = { lat: wp[0]!.lat, lng: wp[0]!.lng }, to = { lat: wp[6]!.lat, lng: wp[6]!.lng };
    const leg = { start: 0, end: 360_000, from, to, distanceMeters: 1900 as number | null };
    expect(googleMeters(leg, wp, from, to)).toBe(1900);
    expect(dist02Applies({ ...leg, distanceMeters: 100 }, wp)).toBe(true);
    expect(googleMeters({ ...leg, distanceMeters: 100 }, wp, from, to)).toBeCloseTo(1800, 0);
    expect(dist02Applies(leg, wp)).toBe(false);
    expect(googleMeters({ ...leg, distanceMeters: null }, [], from, to)).toBeCloseTo(1800, 0);
  });
});

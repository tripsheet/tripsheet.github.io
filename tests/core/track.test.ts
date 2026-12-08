import { describe, expect, it } from 'vitest';
import { dropOutliers, type TimedPoint } from '../../src/core/track';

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

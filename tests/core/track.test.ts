import { describe, expect, it } from 'vitest';
import { dropOutliers, type TimedPoint } from '../../src/core/track';

// Synthetic track: a car heading north at about 11 m/s, one point a minute (Timeline spacing).
const DEG_PER_M = 1 / 111_195;
const track = (n: number, stepSeconds: number, metersPerStep: number): TimedPoint[] =>
  Array.from({ length: n }, (_, i) => ({ lat: 10 + i * metersPerStep * DEG_PER_M, lng: 20, time: i * stepSeconds * 1000 }));

describe('dropOutliers (DIST-10)', () => {
  it('drops a single spike and keeps the rest', () => {
    const points = track(5, 60, 660);
    const spike = { ...points[2]!, lng: 20.05 }; // about 5.5 km east and back within two minutes
    const { kept, dropped } = dropOutliers([points[0]!, points[1]!, spike, points[3]!, points[4]!]);
    expect(dropped).toEqual([spike]);
    expect(kept).toEqual([points[0], points[1], points[3], points[4]]);
  });

  it('keeps fast but consistent driving, and the end points of a stream', () => {
    const fast = track(4, 1, 50); // 50 m/s throughout: every step is fast, including neighbor to neighbor
    expect(dropOutliers(fast).dropped).toEqual([]);
    const lastFar = [...track(3, 60, 660), { lat: 10, lng: 20.05, time: 180_000 }];
    expect(dropOutliers(lastFar).dropped).toEqual([]);
  });
});

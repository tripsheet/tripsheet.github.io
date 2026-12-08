import { haversineMeters, type LatLng } from './geo';

/** A GPS point with its time in milliseconds since the epoch (UTC): a dashcam fix or a Timeline path point. */
export interface TimedPoint extends LatLng {
  readonly time: number;
}

/** DIST-10 starting value, to check on golden data. */
export const OUTLIER_SPEED_MPS = 25;

/** Speed of a step in m/s; points must be in time order, and a step under 1 s counts as 1 s. */
const speed = (a: TimedPoint, b: TimedPoint, meters: number): number => meters / Math.max(1, (b.time - a.time) / 1000);

/**
 * DIST-10: drops isolated outliers from one point stream in time order. A point is an outlier when it is
 * farther from each neighbor than the neighbors are from each other and both steps are faster than
 * OUTLIER_SPEED_MPS. One pass against the original neighbors; the dropped points
 * are returned for the audit trail.
 */
export function dropOutliers<T extends TimedPoint>(points: readonly T[]): { kept: T[]; dropped: T[] } {
  const kept: T[] = [];
  const dropped: T[] = [];
  points.forEach((p, i) => {
    const prev = points[i - 1];
    const next = points[i + 1];
    let outlier = false;
    if (prev !== undefined && next !== undefined) {
      const limit = haversineMeters(prev, next);
      const dIn = haversineMeters(prev, p);
      const dOut = haversineMeters(p, next);
      outlier = dIn > limit && dOut > limit &&
        speed(prev, p, dIn) > OUTLIER_SPEED_MPS && speed(p, next, dOut) > OUTLIER_SPEED_MPS;
    }
    (outlier ? dropped : kept).push(p);
  });
  return { kept, dropped };
}

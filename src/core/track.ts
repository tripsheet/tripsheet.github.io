import { haversineMeters, type LatLng } from './geo';

/** A GPS point with its time in milliseconds since the epoch (UTC): a dashcam fix or a Timeline path point. */
export interface TimedPoint extends LatLng {
  readonly time: number;
}

/** DIST-10: speed over which a step to a neighbor is implausible. Starting value, to check on golden data. */
export const OUTLIER_SPEED_MPS = 45;

const speed = (a: TimedPoint, b: TimedPoint): number =>
  haversineMeters(a, b) / Math.max(1, Math.abs(b.time - a.time) / 1000);

/**
 * DIST-10: drops isolated outliers from one point stream in time order. A point is an outlier when the
 * steps to both neighbors are faster than OUTLIER_SPEED_MPS but the step between the neighbors is not.
 * One pass against the original neighbors; the dropped points are returned for the audit trail.
 */
export function dropOutliers<T extends TimedPoint>(points: readonly T[]): { kept: T[]; dropped: T[] } {
  const kept: T[] = [];
  const dropped: T[] = [];
  points.forEach((p, i) => {
    const prev = points[i - 1];
    const next = points[i + 1];
    const outlier =
      prev !== undefined && next !== undefined &&
      speed(prev, p) > OUTLIER_SPEED_MPS && speed(p, next) > OUTLIER_SPEED_MPS &&
      speed(prev, next) <= OUTLIER_SPEED_MPS;
    (outlier ? dropped : kept).push(p);
  });
  return { kept, dropped };
}

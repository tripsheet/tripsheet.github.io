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

// ---- Measuring helpers (design 0011, section 4): SEG rules test distances, and DIST (#72) needs the same ones ----
const FIX_STEP_MIN_MPS = 1;
const FIX_STEP_MAX_MPS = 60;
/** DIST-02: the path must be over this long and `distanceMeters` under this share of it. */
const DIST02_MIN_PATH_METERS = 500;
const DIST02_MAX_RATIO = 0.1;
/** DIST-03: the straight line must be at least this long for the check to run. */
const DIST03_MIN_LINE_METERS = 100;

/** Length of the polyline through the points, meters. */
export function pathMeters(points: readonly LatLng[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += haversineMeters(points[i - 1]!, points[i]!);
  return total;
}

/** Index of the first point with time >= t, in a time-ordered list. */
function lowerBound(points: readonly TimedPoint[], t: number): number {
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid]!.time < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** The points of a time-ordered list whose time lies in [from, to]. */
export function pointsIn<T extends TimedPoint>(points: readonly T[], from: number, to: number): T[] {
  return points.slice(lowerBound(points, from), lowerBound(points, to + 1));
}

/** DIST-07 b: length of the dashcam track over [from, to]; only steps between 1 and 60 m/s count (drops parked jitter and jumps). */
export function trackMeters(fixes: readonly TimedPoint[], from: number, to: number): number {
  let total = 0;
  for (let i = Math.max(1, lowerBound(fixes, from)); i < fixes.length; i++) {
    const a = fixes[i - 1]!, b = fixes[i]!;
    if (b.time > to) break;
    if (a.time < from || b.time <= a.time) continue;
    const meters = haversineMeters(a, b);
    const mps = meters / ((b.time - a.time) / 1000);
    if (mps >= FIX_STEP_MIN_MPS && mps <= FIX_STEP_MAX_MPS) total += meters;
  }
  return total;
}

/** A Google activity as far as its distance is concerned. */
export interface GoogleLeg { start: number; end: number; from: LatLng; to: LatLng; distanceMeters: number | null }

/** DIST-02: true when the round-trip displacement bug applies (at least 2 waypoints, path over 500 m, distance under 10% of it). */
export function dist02Applies(leg: GoogleLeg, points: readonly TimedPoint[]): boolean {
  const waypoints = pointsIn(points, leg.start, leg.end);
  if (leg.distanceMeters === null || waypoints.length < 2) return false;
  const path = pathMeters([leg.from, ...waypoints, leg.to]);
  return path > DIST02_MIN_PATH_METERS && leg.distanceMeters < DIST02_MAX_RATIO * path;
}

/** DIST-03: the straight line must be at least this long, and the trip must have waypoints, for the check to run. */
export const DIST03_MIN_LINE_M = DIST03_MIN_LINE_METERS;

/**
 * DIST-01, DIST-02 on one whole activity: Google's distance, or the waypoint path when the round-trip bug applies.
 * `meters` is null when Google gave no distance and DIST-02 does not apply; `dist02` says the path was used.
 */
export function activityMeters(leg: GoogleLeg, points: readonly TimedPoint[]): { meters: number | null; dist02: boolean } {
  if (dist02Applies(leg, points)) return { meters: pathMeters([leg.from, ...pointsIn(points, leg.start, leg.end), leg.to]), dist02: true };
  return { meters: leg.distanceMeters, dist02: false };
}

/**
 * DIST-01 to DIST-03 for one whole activity between two given ends (the stops): Google's distance, or the
 * waypoint path when DIST-02 says so, never shorter than the straight line between the ends (DIST-03).
 */
export function googleMeters(leg: GoogleLeg, points: readonly TimedPoint[], from: LatLng, to: LatLng): number {
  const waypoints = pointsIn(points, leg.start, leg.end);
  const { meters } = activityMeters(leg, points);
  const line = haversineMeters(from, to);
  // DIST-03
  if (meters === null) return waypoints.length > 0 ? pathMeters([from, ...waypoints, to]) : line;
  if (meters < line && line >= DIST03_MIN_LINE_M && waypoints.length > 0) return pathMeters([from, ...waypoints, to]);
  return meters;
}

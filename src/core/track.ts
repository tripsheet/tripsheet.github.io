import { haversineMeters, type LatLng } from './geo';

/** A GPS point with its time in milliseconds since the epoch (UTC): a dashcam fix or a Timeline path point. */
export interface TimedPoint extends LatLng {
  readonly time: number;
}

/** DIST-10 limit, checked on golden data (design 0016). */
export const OUTLIER_SPEED_MPS = 25;
/** DIST-10 (issue #50): `timelinePath` times are whole minutes, so a step within one minute counts as a minute. */
export const PATH_TIME_STEP_MS = 60_000;
/** DIST-10 bursts (issue #93): a jump into and out of a run must be faster than this (the DIST-07 b ceiling). */
export const BURST_SPEED_MPS = 60;
/** DIST-10 bursts: the longest run of consecutive points tested as one burst. */
export const BURST_MAX_POINTS = 10;

/**
 * DIST-10: drops outliers from one point stream in time order, tested against the original stream; the
 * dropped points are returned for the audit trail.
 * - A single point is an outlier when it is farther from each neighbor than the neighbors are from each
 *   other and both steps are faster than OUTLIER_SPEED_MPS.
 * - A burst (issue #93) is a run of 2 to BURST_MAX_POINTS consecutive points between two anchors: every
 *   point of the run is farther from each anchor than the anchors are from each other, the jump into the
 *   run and the jump out of it are both faster than BURST_SPEED_MPS, and the step between the anchors is
 *   not. Each anchor must be confirmed by its outer neighbor (a step not faster than BURST_SPEED_MPS), so
 *   two bad points with good ones between them never drop the good ones. Its points are dropped.
 * A step shorter than the resolution of the stream's times counts as that resolution: `timeStepMs`, 1 s for dashcam
 * fixes and raw positions, PATH_TIME_STEP_MS for `timelinePath` points.
 */
export function dropOutliers<T extends TimedPoint>(points: readonly T[], timeStepMs = 1000): { kept: T[]; dropped: T[] } {
  const speed = (a: TimedPoint, b: TimedPoint, meters: number): number => meters / (Math.max(timeStepMs, b.time - a.time) / 1000);
  const out = new Set<number>();
  points.forEach((p, i) => {
    const prev = points[i - 1];
    const next = points[i + 1];
    if (prev === undefined || next === undefined) return;
    const limit = haversineMeters(prev, next);
    const dIn = haversineMeters(prev, p);
    const dOut = haversineMeters(p, next);
    if (dIn > limit && dOut > limit &&
      speed(prev, p, dIn) > OUTLIER_SPEED_MPS && speed(p, next, dOut) > OUTLIER_SPEED_MPS) out.add(i);
  });
  // Bursts: anchor a at i - 1, the run i..j, anchor b at j + 1; the shortest run that closes wins.
  const steady = (p: TimedPoint, q: TimedPoint): boolean => speed(p, q, haversineMeters(p, q)) <= BURST_SPEED_MPS;
  for (let i = 2; i < points.length - 3; i++) {
    const a = points[i - 1]!;
    if (steady(a, points[i]!) || !steady(points[i - 2]!, a)) continue;
    for (let j = i + 1; j < i + BURST_MAX_POINTS && j + 2 < points.length; j++) {
      const b = points[j + 1]!;
      if (steady(points[j]!, b) || !steady(a, b) || !steady(b, points[j + 2]!)) continue;
      const limit = haversineMeters(a, b);
      if (points.slice(i, j + 1).every((p) => haversineMeters(a, p) > limit && haversineMeters(p, b) > limit)) {
        for (let k = i; k <= j; k++) out.add(k);
        i = j + 1; // after the loop's i++ the next anchor is b
        break;
      }
    }
  }
  const kept: T[] = [];
  const dropped: T[] = [];
  points.forEach((p, i) => (out.has(i) ? dropped : kept).push(p));
  return { kept, dropped };
}

/** DIST-10 next to silences: a step over 60 s is a silence (DIST-07 a), and at most this far apart is one place (SEG-13 a). */
const SILENCE_MS = 60_000;
const SAME_PLACE_M = 150;

/**
 * DIST-10 next to silences (issue #563), dashcam fixes only, after `dropOutliers`.
 * - Back again: the car is over SAME_PLACE_M from its last fix before a silence, but within the next BURST_MAX_POINTS fixes it
 *   is back there, by a step faster than OUTLIER_SPEED_MPS: the fixes in between are false. The same backwards from the first fix after it.
 * - Islands: the stream is cut where the next fix is over SAME_PLACE_M away after a silence, faster than BURST_SPEED_MPS, or
 *   faster than OUTLIER_SPEED_MPS over more than STEP_MAX_MS. A part of 1 to BURST_MAX_POINTS fixes with a cut on both sides, one of
 *   them faster than BURST_SPEED_MPS, is false, unless it is at the place of the nearest trusted fix before or after it.
 */
export function dropNearSilences<T extends TimedPoint>(points: readonly T[]): { kept: T[]; dropped: T[] } {
  const near = (a: LatLng, b: LatLng): boolean => haversineMeters(a, b) <= SAME_PLACE_M;
  const mps = (a: T, b: T): number => haversineMeters(a, b) / (Math.max(1000, b.time - a.time) / 1000);
  const out = new Set<number>();
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, b = points[i]!;
    if (b.time - a.time <= SILENCE_MS || near(a, b)) continue;
    for (let j = i + 1; j <= i + BURST_MAX_POINTS && j < points.length; j++) {
      if (!near(a, points[j]!)) continue;
      if (mps(points[j - 1]!, points[j]!) > OUTLIER_SPEED_MPS) for (let k = i; k < j; k++) out.add(k);
      break;
    }
    for (let j = i - 2; j >= i - 1 - BURST_MAX_POINTS && j >= 0; j--) {
      if (!near(points[j]!, b)) continue;
      if (mps(points[j]!, points[j + 1]!) > OUTLIER_SPEED_MPS) for (let k = j + 1; k < i; k++) out.add(k);
      break;
    }
  }
  const left = points.filter((_, i) => !out.has(i));
  const parts: { fixes: T[]; trusted: boolean }[] = [];
  const cut = (a: T, b: T): boolean => {
    const dt = b.time - a.time;
    return !near(a, b) && (dt > SILENCE_MS || mps(a, b) > BURST_SPEED_MPS || (dt > STEP_MAX_MS && mps(a, b) > OUTLIER_SPEED_MPS));
  };
  left.forEach((p, i) => { if (i === 0 || cut(left[i - 1]!, p)) parts.push({ fixes: [p], trusted: true }); else parts.at(-1)!.fixes.push(p); });
  parts.forEach((w, i) => {
    const before = parts[i - 1]?.fixes.at(-1), after = parts[i + 1]?.fixes[0];
    if (before === undefined || after === undefined || w.fixes.length > BURST_MAX_POINTS) return;
    w.trusted = mps(before, w.fixes[0]!) <= BURST_SPEED_MPS && mps(w.fixes.at(-1)!, after) <= BURST_SPEED_MPS;
  });
  let at: T | undefined;
  for (const w of parts) if (w.trusted ||= near(at!, w.fixes[0]!)) at = w.fixes.at(-1)!; // the first and the last part are always trusted
  for (const w of [...parts].reverse()) if (w.trusted ||= near(w.fixes.at(-1)!, at!)) at = w.fixes[0]!;
  const bad = new Set<T>([...out].map((i) => points[i]!));
  for (const w of parts) if (!w.trusted) for (const p of w.fixes) bad.add(p);
  return { kept: points.filter((p) => !bad.has(p)), dropped: points.filter((p) => bad.has(p)) };
}

/** DIST-11 starting value, to check on golden data: a path point this close to a raw position adds nothing. */
export const TRACK_MERGE_MS = 60_000;

/**
 * DIST-11: the Timeline track. Every raw position, plus every path point with no position within TRACK_MERGE_MS of
 * it, in time order (a tie puts the position first). Both inputs are in time order. Two pointers: O(n + m).
 */
export function timelineTrack<P extends TimedPoint, Q extends TimedPoint>(points: readonly P[], positions: readonly Q[]): (P | Q)[] {
  if (positions.length === 0) return [...points];
  const lone: P[] = [];
  let lo = 0;
  for (const p of points) {
    while (lo < positions.length && positions[lo]!.time < p.time - TRACK_MERGE_MS) lo++;
    if (lo < positions.length && positions[lo]!.time <= p.time + TRACK_MERGE_MS) continue;
    lone.push(p);
  }
  const out: (P | Q)[] = [];
  let i = 0, j = 0;
  while (i < lone.length || j < positions.length) {
    if (j < positions.length && (i >= lone.length || positions[j]!.time <= lone[i]!.time)) out.push(positions[j++]!);
    else out.push(lone[i++]!);
  }
  return out;
}

// ---- Measuring helpers (design 0011, section 4): SEG rules test distances, and DIST (#72) needs the same ones ----
const FIX_STEP_MIN_MPS = 1;
const FIX_STEP_MAX_MPS = 60;
/** DIST-02: the path must be over this long and `distanceMeters` under this share of it. */
const DIST02_MIN_PATH_METERS = 500;
const DIST02_MAX_RATIO = 0.1;
/** SEG-05: short movement is under both. */
export const SHORT_MS = 5 * 60_000;
export const SHORT_METERS = 500;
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

/** The points of a drive that can be the car's: those in its time, without the ones recorded while the driver moved without the car (`foot`, issue #461). */
export function carPoints<T extends TimedPoint>(t: { start: number; end: number; foot?: readonly { start: number; end: number }[] }, points: readonly T[]): T[] {
  const inside = pointsIn(points, t.start, t.end);
  return t.foot ? inside.filter((p) => !t.foot!.some((f) => p.time >= f.start && p.time <= f.end)) : inside;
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

/** SEG-11: a moving step joins two fixes at most STEP_MAX_MS apart in time, at over MOVING_MPS. */
export const STEP_MAX_MS = 5_000;
export const MOVING_MPS = 2;
/** SEG-11 (D-42), as SEG-04 a: moving steps under this in both track and straight line are GPS noise at one place. */
export const NOISE_METERS = 20;
/** DIST-07 c: moving steps less than this apart are one move. */
const MOVE_PAUSE_MS = 60_000;

/** DIST-07 c (D-123): the car's own moves among the fixes over [from, to], as index ranges; not GPS noise at one place, nor a move with a jump (over DIST-07 b's 60 m/s). */
export function movesIn(fixes: readonly TimedPoint[], from: number, to: number): { first: number; last: number }[] {
  const groups: { first: number; last: number; jump: boolean }[] = [];
  for (let i = Math.max(1, lowerBound(fixes, from) + 1); i < fixes.length && fixes[i]!.time <= to; i++) {
    const a = fixes[i - 1]!, b = fixes[i]!, dt = b.time - a.time;
    const mps = dt > 0 && dt <= STEP_MAX_MS ? haversineMeters(a, b) / (dt / 1000) : 0;
    if (mps <= MOVING_MPS) continue;
    let g = groups.at(-1);
    if (g === undefined || a.time - fixes[g.last]!.time >= MOVE_PAUSE_MS) groups.push(g = { first: i - 1, last: i, jump: false });
    g.last = i;
    g.jump ||= mps > FIX_STEP_MAX_MPS;
  }
  return groups.filter((g) => !g.jump && (trackMeters(fixes, fixes[g.first]!.time, fixes[g.last]!.time) >= NOISE_METERS || haversineMeters(fixes[g.first]!, fixes[g.last]!) >= NOISE_METERS))
    .map(({ first, last }) => ({ first, last }));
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

/** DIST-03: the straight line must be at least this long for the check to run. */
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
 * waypoint path when DIST-02 says so, and with waypoints never shorter than the straight line between the ends
 * (DIST-03; the SEG rules that read this test Google's own distance when there are none, and distance.ts floors the trip).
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

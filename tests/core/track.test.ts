import { describe, expect, it } from 'vitest';
import { dist02Applies, dropNearSilences, dropOutliers, googleMeters, pathMeters, pointsIn, timelineTrack, trackMeters, type TimedPoint } from '../../src/core/track';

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

  it('keeps fast consistent driving, both ends of a stream and the good points between two bad ones', () => {
    expect(dropOutliers(track(4, 1, 50)).dropped).toEqual([]);
    const pts = track(4, 60, 600);
    const ends = [east(pts[0]!, 5000), pts[1]!, pts[2]!, east(pts[3]!, 5000)];
    expect(dropOutliers(ends).dropped).toEqual([]);
    const fixes = track(8, 1, 15);
    const two = [fixes[0]!, east(fixes[1]!, 3000), fixes[2]!, fixes[3]!, fixes[4]!, east(fixes[5]!, 3000), fixes[6]!, fixes[7]!];
    expect(dropOutliers(two).dropped).toEqual([two[1], two[5]]); // single outliers only
  });

  it('drops a burst of consecutive points kilometers off (issue #93)', () => {
    const pts = track(6, 60, 600);
    const pair = [pts[0]!, pts[1]!, east(pts[2]!, 5000), east(pts[3]!, 5000), pts[4]!, pts[5]!];
    expect(dropOutliers(pair).dropped).toEqual([pair[2], pair[3]]);
    const fixes = track(8, 1, 15);
    const burst = [fixes[2]!, fixes[3]!, fixes[4]!].map((p) => east(p, 3000));
    const { kept, dropped } = dropOutliers([fixes[0]!, fixes[1]!, ...burst, fixes[5]!, fixes[6]!, fixes[7]!]);
    expect(dropped).toEqual(burst);
    expect(kept).toEqual([fixes[0], fixes[1], fixes[5], fixes[6], fixes[7]]);
  });

  it('keeps a run that does not come back, or whose jumps are not over 60 m/s', () => {
    const fixes = track(6, 1, 15);
    // A jump that stays: the points after the jump are where the car is.
    const moved = [fixes[0]!, fixes[1]!, ...fixes.slice(2).map((p) => east(p, 3000))];
    expect(dropOutliers(moved).dropped).toEqual([]);
    // Two points 1 km off at one point a minute: about 17 m/s, slower than any jump.
    const pts = track(6, 60, 600);
    const slow = [pts[0]!, pts[1]!, east(pts[2]!, 1000), east(pts[3]!, 1000), pts[4]!, pts[5]!];
    expect(dropOutliers(slow).dropped).toEqual([]);
  });

  it('takes runs of up to 10 points and keeps longer ones', () => {
    const fixes = track(15, 1, 15);
    const ten = [fixes[0]!, fixes[1]!, ...fixes.slice(2, 12).map((p) => east(p, 3000)), fixes[12]!, fixes[13]!];
    expect(dropOutliers(ten).dropped).toEqual(ten.slice(2, 12));
    const eleven = [fixes[0]!, fixes[1]!, ...fixes.slice(2, 13).map((p) => east(p, 3000)), fixes[13]!, fixes[14]!];
    expect(dropOutliers(eleven).dropped).toEqual([]);
  });

  // Streams of 1 s fixes: G good, B 3 km east, W 2 km west. Each case fails if one burst guard is removed.
  const stream = (code: string): TimedPoint[] => {
    const fixes = track(code.length, 1, 15);
    return [...code].map((c, i) => (c === 'B' ? east(fixes[i]!, 3000) : c === 'W' ? east(fixes[i]!, -2000) : fixes[i]!));
  };
  const droppedAt = (code: string): number[] => {
    const pts = stream(code);
    return dropOutliers(pts).dropped.map((p) => pts.indexOf(p));
  };

  it('needs the anchor before a run confirmed by its own neighbor', () => {
    // Without it the lone bad point at 1 anchors a run of the good points 2 and 3.
    expect(droppedAt('GBGGBBGG')).toEqual([1, 4, 5]);
  });

  it('needs the anchor after a run confirmed by its own neighbor', () => {
    // Without it the bad pair at the stream's start anchors a run of the good points 2 and 3.
    expect(droppedAt('BBGGBGG')).toEqual([4]);
  });

  it('needs the two anchors to agree with each other', () => {
    // Two jumps in a row to different places: neither side is trusted.
    expect(droppedAt('GGBBWWW')).toEqual([]);
  });

  it('moves on past a burst to its closing anchor', () => {
    expect(droppedAt('GGBBGGBBGG')).toEqual([2, 3, 6, 7]);
  });
});

describe('dropNearSilences (DIST-10, issue #563)', () => {
  // The car stands at 0 m for 20 fixes, the camera is silent for 10 min, then come the listed fixes: [seconds after the first one, meters east].
  const home = track(1, 1, 0)[0]!;
  const fix = (sec: number, meters: number): TimedPoint => ({ ...east(home, meters), time: sec * 1000 });
  const parked = (from: number, meters: number, n = 20): TimedPoint[] => Array.from({ length: n }, (_, i) => fix(from + i, meters));
  const after = (fixes: [number, number][]): TimedPoint[] => [...parked(0, 0), ...fixes.map(([s, m]) => fix(619 + s, m))];
  const droppedAt = (pts: TimedPoint[]): number[] => {
    const { kept, dropped } = dropNearSilences(pts);
    expect([...kept, ...dropped].sort((a, b) => a.time - b.time)).toEqual(pts);
    return dropped.map((p) => pts.indexOf(p));
  };

  it('drops one false fix after a silence, also when the next good one comes 200 s later (30 m/s)', () => {
    expect(droppedAt([...after([[0, 6000]]), ...parked(620, 0)])).toEqual([20]);
    expect(droppedAt([...after([[0, 6000]]), ...parked(819, 0)])).toEqual([20]);
  });

  it('drops several in a row, at one place or at more', () => {
    expect(droppedAt([...after([[0, 3000], [1, 3000], [2, 3000]]), ...parked(622, 0)])).toEqual([20, 21, 22]);
    expect(droppedAt([...after([[0, 10], [1, 900], [2, 900], [3, -2000], [4, 5000]]), ...parked(624, 0)])).toEqual([21, 22, 23, 24]);
  });

  it('drops first fixes just over 150 m away that settle back in seconds', () => {
    expect(droppedAt([...after([[0, 180], [1, 90], [3, 20]]), ...parked(623, 0)])).toEqual([20]);
  });

  it('drops a false fix before a silence, also when the car moved during the silence', () => {
    expect(droppedAt([...parked(0, 0), fix(20, 3000), ...parked(1200, -7000)])).toEqual([20]);
    expect(droppedAt([...parked(0, 0), fix(20, 6000), ...parked(220, 0)])).toEqual([20]);
  });

  it('keeps a real move during a silence, a short look at another place, and a slow way back (critical failure path)', () => {
    expect(droppedAt([...parked(0, 0), ...parked(620, 5000)])).toEqual([]);
    expect(droppedAt([...parked(0, 0), ...parked(620, 5000, 3), ...parked(1200, 9000)])).toEqual([]);
    expect(droppedAt([...parked(0, 0), ...parked(620, 2000, 3), ...parked(742, 0)])).toEqual([]); // under 17 m/s
    // The camera starts late on a drive and its first fix lags: a jump, but the drive goes on from there.
    expect(droppedAt([...parked(0, 0), fix(620, 5000), ...track(20, 1, 20).map((_, i) => fix(621 + i, 5100 + i * 20))])).toEqual([]);
  });

  it('keeps the good fixes between a silence and a false one, and more than 10 fixes at another place', () => {
    expect(droppedAt([...after([[0, 5], [1, 5], [2, 3000]]), ...parked(1200, -7000)])).toEqual([22]);
    expect(droppedAt([...parked(0, 0), ...parked(620, 4000, 11), ...parked(631, 0)])).toEqual([]);
  });

  it('a stated limit: a short look at a new place goes with the false fix beside it', () => {
    expect(droppedAt([...parked(0, 0), ...parked(620, 5000, 5), fix(625, 12000), ...parked(1200, 9000)])).toEqual([20, 21, 22, 23, 24, 25]);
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

describe('timelineTrack (DIST-11)', () => {
  const t = (sec: number, lat = 10): TimedPoint => ({ lat, lng: 20, time: sec * 1000 });
  it('keeps every position and the path points with no position within 60 s; a tie puts the position first', () => {
    const points = [t(0, 1), t(100, 2), t(200, 3), t(260, 4)];
    const positions = [t(100, 9), t(190, 8)];
    // 0: no position within 60 s -> kept; 100: tie with a position -> dropped; 200: 190 is near -> dropped; 260: 190 is 70 s away -> kept.
    expect(timelineTrack(points, positions).map((p) => p.lat)).toEqual([1, 9, 8, 4]);
  });
  it('without positions the track is the path points', () => {
    expect(timelineTrack([t(0), t(5)], [])).toEqual([t(0), t(5)]);
  });
});

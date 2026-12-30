import { describe, expect, it } from 'vitest';
import type { Fix } from '../../src/core/dashcam';
import { droppedIn, measureInto, measureTrip, type DistCtx } from '../../src/core/distance';
import type { Item, Stop, Trip, WTrip } from '../../src/core/items';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { activityMeters, googleMeters, movesIn, pathMeters, timelineTrack, trackMeters } from '../../src/core/track';
import { at, expandDay, pattern, plane, type DayScenario } from '../helpers/dayScenario';

interface Case extends DayScenario { name: string; expect: string; reviews: string[] }
const files = import.meta.glob('../fixtures/synthetic/DIST-*.json', { eager: true, import: 'default' }) as Record<string, { rule: string; cases?: Case[] }>;
// DIST-10-dashcam.json and DIST-10-timeline-path.json belong to the importer tests (track.test.ts): no `cases`.
import * as seg from '../fixtures/synthetic/SEG-05-short-movement.json';
const all = Object.entries(files).filter(([, f]) => f.cases).flatMap(([path, f]) => f.cases!.map((c) => ({ file: path.split('/').pop()!.replace('.json', ''), ...c })));
const fixture = (file: string, name: string): Case => all.find((c) => c.file === file && c.name.startsWith(name))!;
const run = (file: string, name: string) => buildTimeline(expandDay(fixture(file, name)));
const trips = (items: readonly Item[]) => items.filter((i): i is Trip => i.kind === 'trip');
const reviewsOf = (items: readonly Item[]) => items.flatMap((i) => i.reviews.map((r) => r.rule)).sort();
const drive = (file: string, name: string): Trip => trips(run(file, name).items)[0]!;
/** The distance of a drive, with its value within 1 m of `meters`. */
const expectDistance = (t: Trip, meters: number, source: string, confidence: number): void => {
  expect(t.distance, 'distance').not.toBeNull();
  expect(Math.abs(t.distance!.value - meters), `value ${t.distance!.value} vs ${meters}`).toBeLessThan(1);
  expect(t.distance!.source).toBe(source);
  expect(t.distance!.confidence).toBeCloseTo(confidence, 5);
  expect(t.distance!.evidence.length).toBeGreaterThan(0);
};
const rules = (t: Trip) => t.reviews.map((r) => r.rule);

describe('fixtures: pattern, reviews, SEG-01 and a distance on every drive', () => {
  for (const c of all) {
    it(`${c.file}: ${c.name}`, () => {
      const tl = buildTimeline(expandDay(c));
      expect(pattern(tl.items)).toBe(c.expect);
      expect(reviewsOf(tl.items)).toEqual([...c.reviews].sort());
      expect(checkTimeline(tl.items)).toEqual([]);
      for (const t of trips(tl.items)) expect(t.distance === null, 'null only for a non-drive').toBe(t.mode !== 'drive');
    });
  }
});

describe('DIST-01: Google distance outside dashcam time', () => {
  it('a Google drive keeps its meters, confidence 0.8, no review', () => {
    const t = drive('DIST-01-google-distance', 'a Google drive');
    expectDistance(t, 3300, 'activity', 0.8);
    expect(t.reviews).toEqual([]);
  });
  it('two drives back to back (D-37 Q1) are one trip: the sum', () => {
    const t = drive('DIST-01-google-distance', 'two drives');
    expect(t.activities).toEqual([0, 1]);
    expectDistance(t, 3300, 'activity', 0.8);
  });
});

describe('DIST-02: the round-trip displacement bug', () => {
  it('50 m over a dense 3 km path: the path, DIST-02 evidence, well supported, no review', () => {
    const t = drive('DIST-02-round-trip-bug', '50 m over');
    expect(Math.abs(t.distance!.value - 3000)).toBeLessThan(2);
    expect(t.distance!.source).toBe('activity');
    expect(t.distance!.confidence).toBe(0.7);
    expect(t.distance!.evidence.map((e) => e.rule)).toContain('DIST-02');
    expect(t.reviews).toEqual([]);
  });
  it('2 points over 10 min: the path, but DIST-04 asks and the confidence is 0.5 (critical failure path)', () => {
    const t = drive('DIST-02-round-trip-bug', '2 points');
    expect(Math.abs(t.distance!.value - 3000)).toBeLessThan(2);
    expect(rules(t)).toEqual(['DIST-04']);
    expect(t.distance!.confidence).toBe(0.5);
    expect(t.confidence).toBeLessThanOrEqual(0.5);
    expect(t.reviews[0]!.question).toContain('its route has only 4 points counting both stops (6 route points needed)');
    expect(t.reviews[0]!.low).toBe(true); // D-110: too few points is the only reason
  });
  it('issue #230: the DIST-04 question says what was rejected and why, and what replaced it', () => {
    const q = drive('DIST-02-round-trip-bug', '2 points').reviews[0]!.question;
    expect(q).toMatch(/^The app is not sure how long this drive was: Google's distance for this drive \(164 ft\) is far shorter than the path through its own recorded points, .* so the app used the path through the 2 recorded points between the stops instead, but its route has only 4 points counting both stops .*\. It uses 1\.86 mi\. Until this is settled the drive stays out of the IRS log\.$/);
    // Google gave no distance: with no points the replacement is the straight line; one point is singular.
    const noDistance = (points: [number, number, number][]): string => {
      const day = expandDay({ google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3000, 0] }, { visit: [20, 60], at: [3000, 0] }], points });
      day.facts.activities[0] = { ...day.facts.activities[0]!, distanceMeters: null };
      return trips(buildTimeline(day).items)[0]!.reviews.find((r) => r.rule === 'DIST-04')!.question;
    };
    expect(noDistance([])).toMatch(/^The app is not sure how long this drive was: Google gave no distance for this drive, so the app used the straight line between the stops instead, but its route has only the 2 stops, no recorded points between them \(6 route points needed\)\. It uses 1\.86 mi\./);
    expect(noDistance([[15, 1500, 0]])).toContain('the path through the 1 recorded point between the stops instead, but its route has only 3 points counting both stops (6 route points needed).');
  });
  it('D-79, D-80: 6 route points counting both stops support the path, however sparse in time; 5 do not', () => {
    // 4 recorded points over 40 min (0.1 per minute) plus the 2 stops: no review. 3 recorded points: DIST-04 asks.
    const day = (n: number) => {
      const points = Array.from({ length: n }, (_, k): [number, number, number] => [18 + k * 8, 2400 * (k + 1), 400]);
      return trips(buildTimeline(expandDay({ google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 50], from: [0, 0], to: [12000, 0], meters: 50 }, { visit: [50, 90], at: [12000, 0] }], points })).items)[0]!;
    };
    const six = day(4);
    expect(six.distance!.evidence.map((e) => e.rule)).toContain('DIST-02');
    expect(six.reviews).toEqual([]);
    expect(six.distance!.confidence).toBe(0.7);
    const five = day(3);
    expect(five.reviews.map((r) => r.rule)).toEqual(['DIST-04']);
    expect(five.reviews[0]!.question).toContain('its route has only 5 points counting both stops (6 route points needed)');
    // D-80: a point recorded at a stop's own time merges with that stop: 3 points inside and 1 at the start time make 5 route points.
    const atStop = (() => {
      const points: [number, number, number][] = [[10, 0, 0], [18, 2400, 400], [26, 4800, 400], [34, 7200, 400]];
      return trips(buildTimeline(expandDay({ google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 50], from: [0, 0], to: [12000, 0], meters: 50 }, { visit: [50, 90], at: [12000, 0] }], points })).items)[0]!;
    })();
    expect(atStop.reviews.map((r) => r.rule)).toEqual(['DIST-04']);
    expect(atStop.reviews[0]!.question).toContain('the path through the 3 recorded points between the stops');
    expect(atStop.reviews[0]!.question).toContain('its route has only 5 points counting both stops');
    // D-80: the only point sits at the start time: the path runs through it, but the route has only the 2 stops.
    const d0 = expandDay({ google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3000, 0] }, { visit: [20, 60], at: [3000, 0] }], points: [[10, 0, 0]] });
    d0.facts.activities[0] = { ...d0.facts.activities[0]!, distanceMeters: null };
    const onlyAtStop = trips(buildTimeline(d0).items)[0]!;
    const q0 = onlyAtStop.reviews.find((r) => r.rule === 'DIST-04')!.question;
    expect(q0).toContain('so the app used the path between the stops instead');
    expect(q0).toContain('its route has only the 2 stops, no recorded points between them');
  });
  it('D-40: a dense loop back to the start (straight line 0) takes the path with no review', () => {
    const t = drive('DIST-02-round-trip-bug', 'a dense loop');
    expect(t.distance!.value).toBeGreaterThan(2900);
    expect(t.distance!.confidence).toBe(0.7);
    expect(t.reviews).toEqual([]);
  });
  it('1 waypoint is not enough: Google\'s 50 m stays, and DIST-08 reviews it', () => {
    const t = drive('DIST-02-round-trip-bug', '1 waypoint');
    expectDistance(t, 50, 'activity', 0.5);
    expect(t.distance!.evidence.map((e) => e.rule)).not.toContain('DIST-02');
    expect(rules(t)).toEqual(['DIST-08']);
    expect(t.reviews[0]!.question).toContain('The app is not sure how long this drive was: it averages under 2 mph, so the distance is probably too short. It uses ');
  });
});

describe('DIST-03: the straight-line floor', () => {
  it('Google 300 m between stops 1 km apart: the padded waypoint path, DIST-03 evidence', () => {
    const t = drive('DIST-03-straight-line-floor', 'Google 300 m');
    expect(Math.abs(t.distance!.value - 1000)).toBeLessThan(2);
    expect(t.distance!.source).toBe('points');
    expect(t.distance!.evidence.map((e) => e.rule)).toContain('DIST-03');
    expect(t.reviews).toEqual([]);
  });
  it('a straight line of 90 m is not checked', () => {
    expectDistance(drive('DIST-03-straight-line-floor', 'line 90 m'), 85, 'activity', 0.5);
  });
  it('D-104: without recorded points the straight line is used; a raise over 300 m goes to review (issue #330)', () => {
    const of = (name: string) => drive('DIST-03-straight-line-floor', name);
    const note = (t: Trip) => t.distance!.evidence.find((e) => e.rule === 'DIST-03')!.note;
    const big = of('1.5 km by Google');
    expectDistance(big, 3000, 'points', 0.5);
    expect(big.reviews[0]!.question).toMatch(/^The app is not sure how long this drive was: Google's distance \(0\.93 mi\) is shorter than the straight line between the drive's stops \(1\.86 mi\), so the app used the straight line between the stops instead, but .*\. It uses 1\.86 mi\./);
    expect(rules(of('raised by 310 m'))).toEqual(['DIST-04']);
    // A small raise stands: no review, and the evidence names the change.
    const small = of('raised by 290 m');
    expectDistance(small, 3000, 'points', 0.7);
    expect(small.reviews).toEqual([]);
    expect(note(small)).toContain('raised by 0.18 mi, a small change, so not reviewed');
    expect(note(big)).not.toContain('small change');
    // Issue #311's short drives follow the same threshold.
    const short = of('a drive under 5 min and 500 m');
    expectDistance(short, 600, 'points', 0.7);
    expect(short.reviews).toEqual([]);
  });
  it('a raised drive before a stop that absorbed a drive back: each part counts once (issue #330, SEG-05)', () => {
    // Out to 3400 m, back 400 m to the camera's place at 3000 m: 3800 m in all, on 2900 m by Google for the way out.
    const items = buildTimeline(expandDay({ google: [
      { visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3400, 0], meters: 2900, points: false }, { visit: [20, 30], at: [3400, 0] },
      { drive: [30, 33], from: [3400, 0], to: [3000, 0], meters: 400, points: false }, { visit: [33, 60], at: [3000, 0] },
    ], carStart: 40, carAt: [3000, 0], car: [{ stand: 20 }] })).items;
    expect(trips(items).map((t) => Math.round(t.distance!.value))).toEqual([3000]);
    expect(Math.round((items.at(-1) as Stop).carryMeters)).toBe(800);
  });
  it('a short drive kept for its line is still floored after the camera moves its stop (issue #330)', () => {
    const t = drive('DIST-03-straight-line-floor', 'a short drive kept');
    expectDistance(t, 450, 'points', 0.5);
    expect(rules(t)).toEqual(['DIST-04']);
  });
  it('D-40 keeps the ratio test for DIST-03: a dense path over 1.8 x the line still goes to DIST-04 review', () => {
    const t = drive('DIST-03-straight-line-floor', 'a dense zigzag');
    expect(t.distance!.source).toBe('points');
    expect(t.distance!.value).toBeGreaterThan(1800);
    expect(rules(t)).toEqual(['DIST-04']);
    expect(t.reviews[0]!.low).toBeUndefined(); // D-110: a doubtful ratio is never part of the one answer
    // Issue #230: the question names the rejected distance and why, and the replacement, in miles.
    const q = t.reviews[0]!.question;
    expect(q).toMatch(/^The app is not sure how long this drive was: Google's distance \(0\.19 mi\) is shorter than the straight line between the drive's stops \(0\.62 mi\), so the app used the path through the \d+ recorded points between the stops instead, but .*\. It uses \d\.\d\d mi\. /);
    expect(q).toContain('it is 2.89 times as long as the straight line between the stops (0.62 mi)');
    expect(q).not.toMatch(/\d m\b/);
  });
  it('activityMeters plus DIST-03 is googleMeters', () => {
    const leg = { start: 0, end: 600_000, from: plane(0, 0), to: plane(1000, 0), distanceMeters: 300 };
    const wp = [0, 1, 2, 3].map((k) => ({ ...plane(k * 300, 0), time: k * 150_000 }));
    expect(activityMeters(leg, wp)).toEqual({ meters: 300, dist02: false });
    expect(googleMeters(leg, wp, leg.from, leg.to)).toBeCloseTo(1000, -1);
  });
});

describe('DIST-05: the share runs along the path through a stop VEN-03 moved (D-77 Q4 a)', () => {
  // The drive 70 to 110 min runs (0,0) to (12000,0) on 13000 m of Google distance, with two waypoints (min 72 at 1000 m,
  // min 80 at 7000 m) and a pickup at min 75. Interpolation puts the pickup stop at 3250 m, far from the store at 6000 m.
  const parts = (name: string) => { const ts = trips(run('DIST-05-moved-split-stop', name).items); return ts.slice(-2) as [Trip, Trip]; };
  const rulesOf = (t: Trip) => t.distance!.evidence.map((e) => e.rule);
  const total = 13000;
  it('learned center (3 visits, one site): each part is its path fraction through the store; the parts add up to Google', () => {
    const [a, b] = parts('three visits');
    // Path (0,0) > (1000,0) > store (6000,0) > (7000,0) > (12000,0): 12000 m, the store at 6000 m, so one half each.
    expectDistance(a, total * 6000 / 12000, 'activity', 0.8);
    expectDistance(b, total * 6000 / 12000, 'activity', 0.8);
    expect(a.distance!.value + b.distance!.value).toBeCloseTo(total, 0);
    expect(rulesOf(a)).not.toContain('DIST-03');
    expect(a.distance!.evidence.map((e) => e.note).join(' ')).toContain('along the path through 1 stop moved to a store center (VEN-03)');
    expect(checkTimeline(run('DIST-05-moved-split-stop', 'three visits').items)).toEqual([]);
  });
  it('a store placed by hand: the same, through the pin', () => {
    const [a, b] = parts('two visits and a store placed');
    expectDistance(a, total / 2, 'activity', 0.8);
    expectDistance(b, total / 2, 'activity', 0.8);
    expect(rulesOf(a)).not.toContain('DIST-03');
    expect(checkTimeline(run('DIST-05-moved-split-stop', 'two visits and a store placed').items)).toEqual([]);
  });
  it('failure path: a 2-visit store has no center; the stop stays where interpolation put it and the share follows the path at that time (as before)', () => {
    const [a, b] = parts('two visits: no center');
    // At min 75 the path is 1000 + 3/8 * 6000 = 3250 m of 12000 m.
    expectDistance(a, total * 3250 / 12000, 'activity', 0.8);
    expect(a.distance!.value + b.distance!.value).toBeCloseTo(total, 0);
    expect(a.distance!.evidence.map((e) => e.note).join(' ')).not.toContain('moved to a store center');
    expect(checkTimeline(run('DIST-05-moved-split-stop', 'two visits: no center').items)).toEqual([]);
  });
  it('a waypoint at the pickup\'s own minute does not take the stop\'s place: the share goes to the stop\'s vertex', () => {
    // Parent (0,0) to (10000,0), Google 11000 m (10000 m would put the second part under its straight line, DIST-03: the
    // two lines from the stop already add up to 10050 m); waypoints (2000,0) at min 30, (5000,0) at min 60, (8000,0) at
    // min 90; the store is at (5000,500) and the pickup is at min 60, the waypoint's minute. Path: 2000 + 3000 + 500 (to
    // the store) + sqrt(3000^2 + 500^2) = 3041.381 (to the waypoint at 8000) + 2000 = 10541.381 m. The stop is the vertex at
    // 5500 m: before = 11000 * 5500 / 10541.381 = 5739.3 m, after = 11000 * 5041.381 / 10541.381 = 5260.7 m.
    // (Reading the waypoint instead gave 11000 * 5000 / 10541.381 = 5217.5 m before.)
    const [a, b] = parts('a waypoint at the pickup');
    expectDistance(a, 5739.3, 'activity', 0.8);
    expectDistance(b, 5260.7, 'activity', 0.8);
    expect(a.distance!.value + b.distance!.value).toBeCloseTo(11000, 0);
    expect(rulesOf(a)).not.toContain('DIST-03');
    expect(rulesOf(b)).not.toContain('DIST-03');
  });
  it('two moved stops in one parent: three parts that add up to Google', () => {
    // Google 11000 m. Waypoints (2000,0) min 30, (5000,0) min 60, (8000,0) min 90; Taco at (3000,400), pickup min 40;
    // Burger at (7000,-400), pickup min 70. Legs: 2000; sqrt(1000^2 + 400^2) = 1077.033 (to Taco); sqrt(2000^2 + 400^2) =
    // 2039.608 (to the waypoint at 5000); 2039.608 (to Burger); 1077.033 (to the waypoint at 8000); 2000. Total 10233.282 m;
    // Taco at 3077.033, Burger at 7156.249. Shares of 11000 m: 3077.033 -> 3307.6; 4079.216 -> 4384.8; 3077.033 -> 3307.6.
    const ts = trips(run('DIST-05-moved-split-stop', 'two moved stops').items).slice(-3);
    expect(ts).toHaveLength(3);
    expectDistance(ts[0]!, 3307.6, 'activity', 0.8);
    expectDistance(ts[1]!, 4384.8, 'activity', 0.8);
    expectDistance(ts[2]!, 3307.6, 'activity', 0.8);
    expect(ts.reduce((sum, t) => sum + t.distance!.value, 0)).toBeCloseTo(11000, 0);
    expect(checkTimeline(run('DIST-05-moved-split-stop', 'two moved stops').items)).toEqual([]);
  });
});

describe('DIST-05: a split trip is measured per part', () => {
  it('a 20 min Google drive split by a delivery: equal shares that sum to the total', () => {
    const ts = trips(run('DIST-05-split-per-part', 'a 20 min').items);
    expect(ts).toHaveLength(2);
    ts.forEach((t) => expectDistance(t, 3300, 'activity', 0.8));
    expect(ts[0]!.distance!.value + ts[1]!.distance!.value).toBeCloseTo(6600, 0);
  });
  it('the faster half gets the larger share', () => {
    const ts = trips(run('DIST-05-split-per-part', 'fast second half').items);
    expectDistance(ts[0]!, 2200, 'activity', 0.8);
    expectDistance(ts[1]!, 4400, 'activity', 0.8);
  });
  it('sparse waypoints: the time fraction', () => {
    const ts = trips(run('DIST-05-split-per-part', 'sparse').items);
    ts.forEach((t) => expectDistance(t, 3300, 'activity', 0.8));
  });
  it('a waypoint at the very end of the drive: the leg from it to the end stop is still shared (issue #325)', () => {
    // EVT-03 ends the drive at the second pickup, 32 min, exactly on a point 642 m before the end stop. The last leg turns
    // back, so the last part's straight line is short and DIST-03 does not hide the loss.
    const tl = buildTimeline(expandDay({
      google: [{ visit: [0, 30], at: [0, 0] }, { drive: [30, 33], from: [0, 0], to: [700, 250], meters: 1933, points: false }, { visit: [33, 60], at: [700, 250] }],
      points: [[31, 640, 0], [32, 1291, 0]],
      orders: [{ pickup: 31.4, delivery: 50 }, { pickup: 32, delivery: 55 }],
    }));
    const ts = trips(tl.items);
    expect(ts.map((t) => [t.start, t.end])).toEqual([[at(30), at(31.4)], [at(31.4), at(32)]]);
    // The split at 31.4 min lies 0.4 of the way from 640 m to 1291 m.
    expectDistance(ts[0]!, 900.4, 'activity', 0.8);
    expectDistance(ts[1]!, 1032.6, 'activity', 0.8);
  });
  it('a stay that fills the whole drive: the drives around it have time and never take the total twice (issues #325, #309)', () => {
    const tl = buildTimeline(expandDay({
      google: [{ visit: [0, 30], at: [0, 0] }, { drive: [30, 55], from: [0, 0], to: [700, 0], meters: 3000, points: false }, { visit: [55, 120], at: [700, 0] }],
      points: [[30, 350, 0], [55, 355, 0]],
    }));
    const ts = trips(tl.items);
    // SEG-07: about 350 m at 25 mph on each side, taken from the stay. No point shows the way, so DIST-06 asks.
    expect(ts.map((t) => Math.round((t.end - t.start) / 1000))).toEqual([31, 31]);
    ts.forEach((t) => { expect(t.distance!.value).toBeGreaterThan(1400); expect(rules(t)).toEqual(['DIST-06']); });
    expect(ts.reduce((sum, t) => sum + t.distance!.value, 0)).toBeLessThanOrEqual(3000 + 1e-6);
  });
  it('standing that partly overlaps a DIST-02 activity leaves the whole only outside it (issue #126)', () => {
    // A1 (0-20 min) keeps Google's 2500 m; A2 (20-40 min) is a loop whose 10 m triggers DIST-02, so its path is used.
    const { facts } = expandDay({
      google: [{ drive: [0, 20], from: [0, 0], to: [2000, 0], meters: 2500, points: false }, { drive: [20, 40], from: [2000, 0], to: [2000, 0], meters: 10, points: false }],
      // A point at 20 min: a standing range that ends inside a leg moves the car only after it (issue #135), which is not what this case is about.
      points: [[5, 1000, 0], [10, 2000, 0], [15, 2000, 300], [18, 2000, 0], [20, 2000, 100], [25, 2000, 300], [30, 2000, 0], [35, 3000, 0], [38, 2000, 0]],
    });
    const ctx = ctxOf({ facts });
    const measure = (standing: { start: number; end: number }[]) => {
      const whole = { start: at(0), end: at(40), from: plane(0, 0), to: plane(2000, 0), standing };
      const trip = { ...fakeTrip({ start: at(30), end: at(40), parts: [{ source: 'timeline', start: at(30), end: at(40) }], from: plane(2000, 0), to: plane(2000, 0) }), activities: [0, 1], whole };
      return measureTrip(trip, stopAt(plane(2000, 0)), stopAt(plane(2000, 0)), ctx).distance.value;
    };
    // 20-30 min lies under A2 and stays in the whole; only 10-20 min leaves it.
    expect(measure([{ start: at(10), end: at(30) }])).toBeCloseTo(measure([{ start: at(10), end: at(20) }]), 6);
    expect(measure([{ start: at(10), end: at(30) }])).toBeGreaterThan(measure([]) + 1);
  });

  it('a run trip split by EVT-07: the tracks add up to the unsplit track within one fix step', () => {
    const whole = drive('DIST-05-run-split', 'a run trip, unsplit').distance!;
    const ts = trips(run('DIST-05-run-split', 'the same run split').items);
    expect(ts).toHaveLength(2);
    expect(ts.every((t) => t.distance!.source === 'track')).toBe(true);
    expect(Math.abs(ts[0]!.distance!.value + ts[1]!.distance!.value - whole.value)).toBeLessThanOrEqual(5);
    expect(Math.abs(ts[0]!.distance!.value - 900)).toBeLessThan(10);
  });
});

describe('DIST-06: route unknown, the straight line, one review item', () => {
  it('a SEG-03 gap: the straight line, only the SEG-03 item', () => {
    const t = drive('DIST-06-straight-line', 'a SEG-03 gap');
    expectDistance(t, 2000, 'line', 0.5);
    expect(rules(t)).toEqual(['SEG-03']);
    expect(t.distance!.evidence.find((e) => e.rule === 'DIST-06')!.note).toContain('straight line');
  });
  it('SEG-06 lost movement: the straight line, only the SEG-06 item', () => {
    const t = drive('DIST-06-straight-line', 'SEG-06');
    expectDistance(t, 3000, 'line', 0.5);
    expect(rules(t)).toEqual(['SEG-06']);
  });
  it('a SEG-13 d drive: one DIST-06 item, not two', () => {
    const t = drive('DIST-06-straight-line', 'SEG-13 d');
    expectDistance(t, 2000, 'line', 0.5);
    expect(rules(t)).toEqual(['DIST-06']);
    // Design 0072: the item is made before the drive is measured; its text names the final distance.
    expect(t.reviews[0]!.question).toBe('The app is not sure how long this drive was: the dashcam recorded nothing while the car moved, so the route is unknown. It uses 1.24 mi. Until this is settled the drive stays out of the IRS log. If you did not drive your car then, for example because it was towed, answer that instead.');
    expect(t.reviews[0]!.moved).toBe(true);
  });
  it('a Google drive then lost movement (D-37 Q1 joins them): both parts count, one review item', () => {
    const ts = trips(run('DIST-06-straight-line', 'a Google drive then lost').items);
    expect(ts).toHaveLength(1);
    expectDistance(ts[0]!, 4500, 'points', 0.5);
    expect(rules(ts[0]!)).toEqual(['SEG-06']);
  });
  it('lost movement then a Google drive: both parts count, one review item', () => {
    const ts = trips(run('DIST-06-straight-line', 'lost movement then').items);
    expect(ts).toHaveLength(1);
    expectDistance(ts[0]!, 4500, 'points', 0.5);
    expect(rules(ts[0]!)).toEqual(['SEG-06']);
  });
  it('every route-unknown trip carries exactly one review item, and DIST-08 adds none', () => {
    for (const c of all.filter((x) => x.file === 'DIST-06-straight-line' || x.file === 'SEG-13-moved-150')) {
      for (const t of trips(buildTimeline(expandDay(c)).items)) if (t.route === 'DIST-06') expect(t.reviews, c.name).toHaveLength(1);
    }
    const slow = trips(run('DIST-06-straight-line', 'SEG-13 d').items)[0]!;
    expect(rules(slow)).toEqual(['DIST-06']);
  });
  it('a route-unknown trip that lost its SEG-03 item to a split gets a DIST-06 item (exactly one each)', () => {
    const tl = buildTimeline(expandDay({ ...fixture('DIST-06-straight-line', 'a SEG-03 gap'), orders: [{ pickup: 5, delivery: 35 }] }));
    for (const t of trips(tl.items)) expect(t.reviews.filter((r) => ['SEG-03', 'SEG-06', 'DIST-06'].includes(r.rule)).length).toBeLessThanOrEqual(1);
  });
});

describe('DIST-07: the dashcam distance', () => {
  it('a covered run of 5 km, Google says 4 km: the track wins, 0.95, no review, Google in the evidence', () => {
    const t = drive('DIST-07-covered', 'a run of 5 km');
    expectDistance(t, 5000, 'track', 0.95);
    expect(t.reviews).toEqual([]);
    expect(t.distance!.evidence.some((e) => e.rule === 'DIST-07' && e.note.includes('Google') && e.note.includes('reference only'))).toBe(true);
    // Google's 4 km is itself raised to the straight line between its ends by DIST-03; the reference shows that.
    expect(t.distance!.evidence.find((e) => e.note.includes('reference only'))!.note).toContain('3.11 mi');
  });
  it('D-123: a short move inside the stop before is measured along its track, with no stop of its own (issue #555)', () => {
    const tl = run('DIST-07-covered', 'a short move with a bend');
    const t = trips(tl.items)[0]!;
    expect(t.lead).toHaveLength(1);
    expectDistance(t, 5300, 'track', 0.95); // 150 m east and 150 m north, not the 212 m line, and 5 km
    // 150 m or less from where the car first stood: the straight line, as before.
    const near = drive('DIST-07-covered', 'a short move that ends 140 m away');
    expect(near.lead).toBeUndefined();
    expectDistance(near, 5140, 'track', 0.95);
  });
  it('D-123: the move that brought the car to the stop is not measured again when the camera started on the way (SEG-14 b)', () => {
    const rest = [{ stand: 6 }, { drive: 0.5, north: 200 }, { stand: 6 }, { drive: 10, east: 5000 }, { stand: 6 }];
    const last = (sc: DayScenario): Trip => trips(buildTimeline(expandDay(sc)).items).at(-1)!;
    const fileStart = last({ car: [{ drive: 1, east: 400 }, ...rest] });
    expect(fileStart.lead).toHaveLength(1);
    expectDistance(fileStart, 5200, 'track', 0.95);
    const afterSilence = last({ car: [{ stand: 6 }, { off: 10, east: 3000 }, { drive: 0.5, east: 140 }, ...rest] });
    expect(afterSilence.lead).toHaveLength(1);
    expectDistance(afterSilence, 5200, 'track', 0.95);
  });
  it('DIST-06, D-123: a move nobody recorded with a pickup inside was driven by the user, so "towed" is not offered', () => {
    const car = [{ stand: 6 }, { off: 10, east: 4000 }, { stand: 6 }];
    const items = (sc: DayScenario) => trips(buildTimeline(expandDay(sc)).items).flatMap((t) => t.reviews.filter((r) => r.rule === 'DIST-06'));
    expect(items({ car }).map((r) => r.moved)).toEqual([true]);
    const split = items({ car, orders: [{ pickup: 11, delivery: 21 }] });
    expect(split.map((r) => r.moved)).toEqual([undefined, undefined]);
    expect(split.some((r) => r.question.includes('towed'))).toBe(false);
  });
  it('D-123: GPS noise and a jump at an impossible speed are no move of the car', () => {
    const fixes = (steps: number[]) => { let x = 0; return [0, ...steps].map((d, i) => ({ ...plane(x += d, 0), time: at(0) + i * 1000 })); };
    const move = Array.from({ length: 20 }, () => 10);
    expect(movesIn(fixes([0, 0, ...move, 0, 0]), at(0), at(5))).toEqual([{ first: 2, last: 22 }]);
    expect(movesIn(fixes([0, 5, -5, 0]), at(0), at(5))).toEqual([]);
    expect(movesIn(fixes([0, ...move, 900, 0]), at(0), at(5))).toEqual([]);
  });
  it('a 2 min camera gap: track_gaps, 0.9, no review', () => {
    const t = drive('DIST-07-partly-covered', 'a 2 min');
    expectDistance(t, 6000, 'track_gaps', 0.9);
    expect(t.reviews).toEqual([]);
  });
  it('a 6 min camera gap: DIST-07 review, confidence 0.5 (critical failure path)', () => {
    const t = drive('DIST-07-partly-covered', 'a 6 min');
    expectDistance(t, 6100, 'track_gaps', 0.5);
    expect(rules(t)).toEqual(['DIST-07']);
    expect(t.reviews[0]!.question).toContain('The app is not sure how long this drive was: the dashcam is missing for 6 min of it, and that part is measured through Timeline points or along straight lines. It uses ');
    expect(t.reviews[0]!.question).toContain('missing for 6 min');
    expect(t.confidence).toBeLessThanOrEqual(0.5);
  });
  it('a 4 km stretch drive in a moved silence: the points path, 0.8, SEG-13 review; 2 km: none', () => {
    const big = drive('DIST-07-google-stretch', 'a 4 km');
    expectDistance(big, 4000, 'points', 0.8);
    expect(rules(big)).toEqual(['SEG-13']);
    expect(big.reviews[0]!.question).toContain('The app is not sure how long this drive was: the dashcam recorded nothing during it, so the distance comes from Timeline points. It uses ');
    const small = drive('DIST-07-google-stretch', 'a 2 km');
    expectDistance(small, 2000, 'points', 0.8);
    expect(small.reviews).toEqual([]);
  });
  it('a whole Google activity between two Google visits keeps Google\'s distance', () => {
    const ts = trips(run('DIST-07-google-stretch', 'a drive between two').items);
    expectDistance(ts[1]!, 4300, 'activity', 0.8);
    expect(ts[1]!.reviews).toEqual([]);
  });
});

describe('DIST-08: slow trips', () => {
  it('600 m in 30 min goes to review with confidence 0.5 (critical failure path)', () => {
    const t = drive('DIST-08-slow-trip', '600 m');
    expectDistance(t, 600, 'activity', 0.5);
    expect(rules(t)).toEqual(['DIST-08']);
    expect(t.reviews[0]!.question).toContain('under 2 mph');
    expect(t.confidence).toBeLessThanOrEqual(0.5);
  });
  it('2.5 mph does not', () => {
    expect(drive('DIST-08-slow-trip', '2.5 mph').reviews).toEqual([]);
  });
  it('over 80 mph goes to review with confidence 0.5, whatever measured it; 79 mph does not (issue #563)', () => {
    const t = drive('DIST-08-slow-trip', '81 mph');
    expectDistance(t, 21730, 'activity', 0.5);
    expect(rules(t)).toEqual(['DIST-08']);
    expect(t.reviews[0]!.question).toMatch(/^The app is not sure how long this drive was: it averages over 80 mph, so its distance or its times are probably wrong\. It uses 13\.5 mi\./);
    expect(drive('DIST-08-slow-trip', '79 mph').reviews).toEqual([]);
    // The camera's own track, which is not reviewed otherwise.
    const fast = expandDay({ car: [{ stand: 10 }, { drive: 5, east: 12000 }, { stand: 10 }], carStart: 0, google: [] } as DayScenario);
    expect(trips(buildTimeline(fast).items).map((x) => [x.distance!.source, rules(x)])).toEqual([['track', ['DIST-08']]]);
  });
  // D-40: a slow trip measured by a dense track is real slow movement; a sparse one may be a GPS glitch.
  const standing = (stepS: number) => {
    const pos = plane(0, 0);
    const fixes: Fix[] = Array.from({ length: 600 / stepS + 1 }, (_, i) => ({ ...pos, time: at(0) + i * stepS * 1000, epoch: 0, origin: { fileId: 'f', line: i } }));
    const ctx = ctxOf({ periods: [{ status: 'settled', fixes, droppedFixes: [] }] });
    const trip = fakeTrip({ start: at(0), end: at(10), parts: [{ source: 'dashcam', start: at(0), end: at(10), period: 0, first: 0, last: fixes.length - 1 }], from: pos, to: pos });
    return measureTrip(trip, stopAt(pos), stopAt(pos), ctx);
  };
  it('D-40: a dashcam trip slower than 2 mph with a fix every second is not reviewed; the evidence says why', () => {
    const { distance, reviews } = standing(1);
    expect(distance.source).toBe('track');
    expect(reviews).toEqual([]);
    expect(distance.confidence).toBe(0.95);
    expect(distance.evidence.find((e) => e.rule === 'DIST-08')!.note).toContain('dense track');
  });
  it('D-40: the same trip with a fix every 30 s is too sparse and goes to review', () => {
    const { reviews, distance } = standing(30);
    expect(reviews.map((r) => r.rule)).toEqual(['DIST-08']);
    expect(distance.confidence).toBe(0.5);
  });
});

describe('DIST-10: the count of dropped outliers in the trip evidence', () => {
  it('a dropped Timeline point and a dropped fix inside the trip: DIST-10 with the count 2, no review, confidence unchanged', () => {
    const t = drive('DIST-10-trip-evidence', 'a dropped point and a dropped fix');
    const e = t.evidence.find((x) => x.rule === 'DIST-10')!;
    expect(e.note).toContain('2 outlier points');
    expect(t.reviews).toEqual([]);
    expect(t.confidence).toBe(0.95);
    expectDistance(t, 3000, 'track', 0.95);
  });
  it('dropped points outside the trip (in a stop): no DIST-10 anywhere', () => {
    const t = drive('DIST-10-trip-evidence', 'dropped in the stop only');
    expect(t.evidence.map((e) => e.rule)).not.toContain('DIST-10');
  });
  it('droppedIn counts both streams, ends included, and ignores a period whose clock is not settled', () => {
    const p = (m: number): Fix => ({ ...plane(0, 0), time: at(m), epoch: 0, origin: { fileId: 'f', line: m } });
    const ctx = ctxOf({
      periods: [{ status: 'settled', fixes: [], droppedFixes: [p(5), p(6)] }, { status: 'review', fixes: [], droppedFixes: [p(5)] }],
      dropped: [{ ...plane(0, 0), time: at(5), origin: { fileId: 'g', segment: 0, point: 0 } }],
    });
    expect(droppedIn(ctx, at(5), at(6))).toBe(3);
    expect(droppedIn(ctx, at(5) + 1, at(6) - 1)).toBe(0);
  });
});

describe('SEG-05 carry in the distance', () => {
  it('a built timeline: an absorbed 400 m drive is carried into the next drive\'s distance', () => {
    const c = (seg as unknown as { cases: Case[] }).cases.find((x) => x.name === 'drive carried')!;
    const t = trips(buildTimeline(expandDay(c)).items)[0]!;
    expect(t.carryInMeters).toBeGreaterThan(400);
    expect(t.distance!.evidence.map((e) => e.rule)).toContain('SEG-05');
    expect(t.distance!.value).toBeGreaterThan(3000 + 400);
  });
  it('meters carried into a drive are added, with SEG-05 evidence', () => {
    const tl = run('DIST-01-google-distance', 'a Google drive');
    const items = tl.items;
    const t = items[1] as Trip;
    const carried = { ...t, carryInMeters: 500, from: (items[0] as Stop).position.value, to: (items[2] as Stop).position.value, evidence: [...t.evidence] } as unknown as WTrip;
    const ctx = ctxOf({ facts: expandDay(fixture('DIST-01-google-distance', 'a Google drive')).facts });
    const { distance } = measureTrip(carried, items[0] as Stop, items[2] as Stop, ctx);
    expect(distance.value).toBeCloseTo(3800, 0);
    expect(distance.evidence.some((e) => e.rule === 'SEG-05' && e.note.includes('0.31 mi'))).toBe(true);
    // Design 0072: the question names the distance with the carried meters in it, and says when it is a share of Google's.
    const asks = { ...carried, estimated: true, reviews: [] } as unknown as WTrip;
    measureInto(asks, items[0] as Stop, items[2] as Stop, ctx);
    expect(asks.reviews.map((r) => r.question)).toEqual(["The app is not sure how long this drive was: the app does not know exactly when or where it began or ended, so the distance is a share of Google's distance for a longer movement. It uses 2.36 mi. Until this is settled the drive stays out of the IRS log."]);
  });
});

// ---- small builders for the direct calls ----
function ctxOf(over: { periods?: { status: string; fixes: Fix[]; droppedFixes: Fix[] }[]; dropped?: DistCtx['facts']['droppedPoints']; facts?: DistCtx['facts'] }): DistCtx {
  return {
    facts: over.facts ?? { visits: [], activities: [], points: [], droppedPoints: over.dropped ?? [], positions: [], droppedPositions: [], track: [], stretches: [] },
    periods: (over.periods ?? []) as unknown as DistCtx['periods'], dashcamTime: [], silences: [],
  };
}
function stopAt(p: { lat: number; lng: number }): Stop {
  return { kind: 'stop', start: 0, end: 0, position: { value: p, confidence: 1, evidence: [], source: 'dashcam_fix' } } as unknown as Stop;
}
function fakeTrip(o: Pick<WTrip, 'start' | 'end' | 'parts' | 'from' | 'to'>): WTrip {
  return { kind: 'trip', mode: 'drive', activities: [], route: null, carryInMeters: 0, evidence: [], reviews: [], ...o } as unknown as WTrip;
}

describe('DIST-11: raw positions measure a covered drive (D-54, regression for miles)', () => {
  const pathOf = (c: Case, from: number, to: number) => pathMeters([plane(0, 0), ...c.positions!.filter(([m]) => m >= from && m <= to).map(([, x, y]) => plane(x, y)), plane(3000, 0)]);
  it('a no-dashcam drive with dense positions is the positions path, not Google (3300 m); 0.8, no review, Google in the evidence', () => {
    const c = fixture('DIST-11-positions-drive', 'a no-dashcam drive');
    const t = trips(buildTimeline(expandDay(c)).items)[0]!;
    expectDistance(t, pathOf(c, 10, 30), 'points', 0.8);
    expect(t.distance!.value).toBeGreaterThan(3800); // Google said 3300, the straight line is 3000
    expect(t.reviews).toEqual([]);
    expect(t.distance!.evidence.map((e) => e.rule)).toEqual(['DIST-11', 'DIST-11']);
    expect(t.distance!.evidence[0]!.note).toContain('41 raw positions');
    expect(t.distance!.evidence[1]!.note).toContain('2.05 mi');
  });
  it('a 6 min hole in the positions, or fewer than 3, keeps Google: the same distance as with no positions (critical failure path)', () => {
    for (const name of ['a 6 min hole', 'only 2 positions']) {
      const c = fixture('DIST-11-sparse-positions', name);
      const t = trips(buildTimeline(expandDay(c)).items)[0]!;
      expectDistance(t, 3300, 'activity', 0.8);
      const without = trips(buildTimeline(expandDay({ ...c, positions: [] })).items)[0]!;
      expect(t.distance).toEqual(without.distance);
    }
  });
  it('a split trip: each part is measured through the track on its own range and the parts add up to the drive', () => {
    const base = fixture('DIST-05-split-per-part', 'a 20 min');
    const positions: [number, number, number][] = Array.from({ length: 41 }, (_, k) => [10 + k * 0.5, k * 150, 0]);
    const ts = trips(buildTimeline(expandDay({ ...base, positions })).items);
    expect(ts).toHaveLength(2);
    for (const t of ts) { expect(t.distance!.source).toBe('points'); expect(t.distance!.evidence[0]!.rule).toBe('DIST-11'); expect(t.distance!.confidence).toBe(0.8); }
    expect(Math.abs(ts[0]!.distance!.value + ts[1]!.distance!.value - 6000)).toBeLessThan(5); // not Google's 6600
  });
  it('D-19: a covered dashcam run keeps DIST-07 whatever the positions say', () => {
    const c = fixture('DIST-07-covered', 'a run of 5 km');
    const wild: [number, number, number][] = Array.from({ length: 21 }, (_, k) => [10 + k * 0.5, k * 250, k % 2 === 0 ? 0 : 900]);
    const t = trips(buildTimeline(expandDay({ ...c, positions: wild })).items)[0]!;
    expectDistance(t, 5000, 'track', 0.95);
    expect(t.distance).toEqual(trips(buildTimeline(expandDay(c)).items)[0]!.distance);
  });
  it('DIST-10: dropped positions count in the trip evidence', () => {
    const p = { lat: 10, lng: 20, time: at(15), origin: { fileId: 'g', signal: 1 }, accuracy: 5, source: 'WIFI', speed: null };
    const ctx = ctxOf({ facts: { ...ctxOf({}).facts, droppedPositions: [p] } });
    expect(droppedIn(ctx, at(10), at(20))).toBe(1);
  });
  // DIST-11 (D-54): every branch that measures through the Timeline track reads positions; the dashcam part stays as it was.
  it.each(['DIST-07 c/d join', 'DIST-07 g stretch', 'SEG-03 gap drive', 'DIST-06 mixed'])('%s: the distance runs through the positions off the straight line', (row) => {
    const A = plane(0, 0), B = plane(3000, 0);
    const pos = (min: number, x: number, y: number) => ({ ...plane(x, y), time: at(min), origin: { fileId: 'p', signal: min }, accuracy: 5, source: 'GPS', speed: null });
    const positions = [pos(11, 300, 200), pos(13, 700, 200), pos(26, 2300, 200), pos(28, 2700, 200)];
    const fixes: Fix[] = Array.from({ length: 11 }, (_, k) => ({ ...plane(1000 + k * 100, 0), time: at(15) + k * 10_000, epoch: 0, origin: { fileId: 'd', line: k } } as unknown as Fix));
    const dashEnd = fixes[10]!.time;
    const facts = (over: Partial<DistCtx['facts']>, withPositions: boolean): DistCtx['facts'] => {
      const ps = withPositions ? positions : [];
      return { ...ctxOf({}).facts, positions: ps, track: timelineTrack([], ps), ...over };
    };
    const base = { start: at(10), end: at(30), from: A, to: B };
    const tl = (start: number, end: number) => ({ source: 'timeline' as const, start, end });
    let trip: WTrip, ctxFor: (withPositions: boolean) => DistCtx, expected: number;
    if (row === 'DIST-07 c/d join') {
      trip = fakeTrip({ ...base, parts: [tl(at(10), at(15)), { source: 'dashcam', start: at(15), end: dashEnd, period: 0, first: 0, last: 10 }, tl(dashEnd, at(30))] });
      ctxFor = (w) => ctxOf({ periods: [{ status: 'ok', fixes, droppedFixes: [] }], facts: facts({}, w) });
      expected = pathMeters([A, positions[0]!, positions[1]!, fixes[0]!]) + trackMeters(fixes, at(15), dashEnd) + pathMeters([fixes[10]!, positions[2]!, positions[3]!, B]);
    } else if (row === 'DIST-06 mixed') {
      const act = { start: at(20), end: at(30), from: plane(1500, 0), to: B, distanceMeters: 1500, mode: 'IN_PASSENGER_VEHICLE', origins: [], cut: false };
      trip = { ...fakeTrip({ ...base, parts: [tl(at(10), at(30))] }), activities: [0], route: 'DIST-06' } as WTrip;
      ctxFor = (w) => ctxOf({ facts: facts({ activities: [act] }, w) });
      expected = pathMeters([A, positions[0]!, positions[1]!, act.from]) + 1500;
    } else {
      trip = fakeTrip({ ...base, parts: [tl(at(10), at(30))] });
      ctxFor = (w) => { const c = ctxOf({ facts: facts({}, w) }); return row === 'DIST-07 g stretch' ? { ...c, dashcamTime: [{ start: at(0), end: at(60) }] } : c; };
      expected = pathMeters([A, ...positions, B]);
    }
    const withP = measureTrip(trip, stopAt(A), stopAt(B), ctxFor(true)).distance.value;
    const without = measureTrip(trip, stopAt(A), stopAt(B), ctxFor(false)).distance.value;
    expect(withP).toBeCloseTo(expected, 3);
    expect(withP).toBeGreaterThan(without + 50);
    if (row === 'DIST-07 c/d join') expect(trackMeters(fixes, at(15), dashEnd)).toBeCloseTo(1000, 0); // the dashcam part is the same with or without positions
  });
});

describe('DIST-05, DIST-02: a path anchored at the stops, not at Google\'s displaced points (issue #269)', () => {
  const split = () => run('DIST-05-dist02-split', 'a DIST-02 drive split');
  it('both moving parts get a share; together they are the path from stop to stop', () => {
    const ts = trips(split().items);
    expect(ts).toHaveLength(2);
    ts.forEach((t) => expect(t.distance!.value).toBeGreaterThan(0));
    expect(Math.abs(ts[0]!.distance!.value - 1600)).toBeLessThan(1);
    expect(ts[0]!.distance!.evidence.map((e) => e.rule)).not.toContain('DIST-03');
    const { facts } = expandDay(fixture('DIST-05-dist02-split', 'a DIST-02 drive split'));
    const full = pathMeters([plane(0, 0), ...facts.points.filter((p) => p.time > at(0) && p.time < at(40)), plane(0, 100)]);
    expect(Math.abs(ts[0]!.distance!.value + ts[1]!.distance!.value - full)).toBeLessThan(1);
  });
  it('no part has a 0.0% share (before the fix the first part had 0.0% and a DIST-03 line)', () => {
    for (const t of trips(split().items)) expect(t.distance!.evidence.map((e) => e.note).join(' ')).not.toContain('share 0.0%');
  });
  it('an unsplit DIST-02 drive is the path stop, waypoints, stop; the evidence names the path', () => {
    const c = fixture('DIST-02-round-trip-bug', 'DIST-02 anchored at the stops');
    const { facts } = expandDay(c);
    const t = trips(run('DIST-02-round-trip-bug', 'DIST-02 anchored at the stops').items)[0]!;
    expect(Math.abs(t.distance!.value - pathMeters([plane(0, 0), ...facts.points, plane(3000, 0)]))).toBeLessThan(1);
    const notes = t.distance!.evidence.map((e) => e.note);
    expect(notes.some((n) => /Google's distance/.test(n) && n.includes('far under'))).toBe(true);
    expect(t.distance!.evidence.find((e) => e.rule === 'DIST-01')!.note).toContain('the waypoint path between the stops (DIST-02)');
  });
});

describe('DIST-06 with a DIST-02 activity: the stops join the first and last waypoint (issue #269)', () => {
  // A loop: out along x and back, so the straight line between the stops (0 m) cannot hide a lost join.
  const A = plane(0, 0), B = plane(0, 0);
  const wp = [[500, 0], [1000, 0], [1500, 0], [2000, 0], [1500, 300], [1000, 0], [500, 0]] as const;
  const measure = (trip: [number, number], act: [number, number], wpMinutes: number[]) => {
    const { facts } = expandDay({
      google: [{ drive: act, from: [1000, 0], to: [1000, 0], meters: 10, points: false }],
      points: wpMinutes.map((m, i) => [m, wp[i]![0], wp[i]![1]] as [number, number, number]),
    });
    const t = { ...fakeTrip({ start: at(trip[0]), end: at(trip[1]), parts: [{ source: 'timeline', start: at(trip[0]), end: at(trip[1]) }], from: A, to: B }), activities: [0], route: 'DIST-06' } as WTrip;
    return { got: measureTrip(t, stopAt(A), stopAt(B), ctxOf({ facts })).distance.value, wps: facts.points.map((p) => p as { lat: number; lng: number }) };
  };
  it('an activity strictly inside the trip: stop, waypoints, stop', () => {
    const { got, wps } = measure([0, 40], [10, 30], [12, 14, 16, 18, 20, 22, 24]);
    expect(Math.abs(got - pathMeters([A, ...wps, B]))).toBeLessThan(1);
  });
  it('an activity flush with both trip edges: the joins are not lost', () => {
    const { got, wps } = measure([10, 30], [10, 30], [12, 14, 16, 18, 20, 22, 24]);
    expect(Math.abs(got - pathMeters([A, ...wps, B]))).toBeLessThan(1);
  });
});

import { describe, expect, it } from 'vitest';
import { carAt, haversineMeters } from '../../src/core/geo';
import type { Item, Stop, Trip } from '../../src/core/items';
import { activityMeters, pathMeters, pointsIn } from '../../src/core/track';
import { buildTimeline, checkTimeline, findRuns, overlapsRange, sortRanges, splitTrip, stopType } from '../../src/core/segment';
import { assignVehicles } from '../../src/core/vehicles';
import { at, expandDay, pattern, plane, type DayScenario } from '../helpers/dayScenario';

interface Case extends DayScenario { name: string; expect: string; reviews: string[] }
const files = import.meta.glob('../fixtures/synthetic/SEG-*.json', { eager: true, import: 'default' }) as Record<string, { rule: string; cases: Case[] }>;
const all = Object.entries(files).flatMap(([path, f]) => f.cases.map((c) => ({ file: path.split('/').pop()!.replace('.json', ''), ...c })));

/** `noDistance`: an activity with `meters: NaN` has no Google distance. */
const build = (sc: DayScenario, noDistance = false) => {
  const input = expandDay(sc);
  if (noDistance) for (const a of input.facts.activities) if (Number.isNaN(a.distanceMeters)) a.distanceMeters = null;
  return buildTimeline(input);
};
const reviewsOf = (items: readonly Item[]) => items.flatMap((i) => i.reviews.map((r) => r.rule)).sort();
const stops = (items: readonly Item[]) => items.filter((i): i is Stop => i.kind === 'stop');
const trips = (items: readonly Item[]) => items.filter((i): i is Trip => i.kind === 'trip');
const fixture = (file: string, name: string): Case => all.find((c) => c.file === file && c.name === name)!;
const run = (file: string, name: string) => build(fixture(file, name)).items;

/** SEG-01: the checks every built timeline must pass. */
function assertValid(sc: DayScenario, label: string): void {
  const input = expandDay(sc);
  const tl = buildTimeline(input);
  expect(checkTimeline(tl.items), label).toEqual([]);
  if (tl.items.length === 0) return;
  const times = [
    ...input.facts.visits.flatMap((v) => [v.start, v.end]), ...input.facts.activities.flatMap((a) => [a.start, a.end]),
    ...input.periods.flatMap((p) => (p.fixes.length ? [p.fixes[0]!.time, p.fixes[p.fixes.length - 1]!.time] : [])),
  ];
  expect(tl.items[0]!.start, label).toBe(Math.min(...times));
  expect(tl.items[tl.items.length - 1]!.end, label).toBe(Math.max(...times));
  for (const it of tl.items) {
    expect(it.evidence.length, label).toBeGreaterThan(0);
    expect(it.confidence).toBeGreaterThanOrEqual(0);
    expect(it.confidence).toBeLessThanOrEqual(1);
  }
  // DIST-01 to DIST-08: a drive has a finite distance, no other trip has one, and a measured path is never under
  // the straight line between its stops (design 0014).
  // DIST-05: the pieces of one Google activity never sum to more than its total (carried meters aside).
  const share = new Map<number, number>();
  tl.items.forEach((it, i) => {
    if (it.kind !== 'trip') return;
    if (it.mode === 'drive' && it.distance!.source === 'activity' && it.activities.length === 1) {
      const k = it.activities[0]!;
      share.set(k, (share.get(k) ?? 0) + it.distance!.value - it.carryInMeters);
    }
    if (it.mode !== 'drive') { expect(it.distance, label).toBeNull(); return; }
    const d = it.distance!;
    expect(Number.isFinite(d.value), label).toBe(true);
    expect(d.value, label).toBeGreaterThanOrEqual(0);
    if (d.source === 'track' || d.source === 'track_gaps' || d.source === 'points') {
      const line = haversineMeters((tl.items[i - 1] as Stop).position.value, (tl.items[i + 1] as Stop).position.value);
      expect(d.value, label).toBeGreaterThanOrEqual(line - 1e-6);
    }
  });
  for (const [k, sum] of share) {
    const a = input.facts.activities[k]!;
    const am = activityMeters(a, input.facts.points);
    let total = am.meters!;
    // DIST-02 (issue #269): a bugged activity's total is the path joined to the stops around its trips, not to Google's points.
    if (am.dist02) {
      const idx = tl.items.flatMap((it, i) => it.kind === 'trip' && it.mode === 'drive' && it.distance!.source === 'activity' && it.activities.length === 1 && it.activities[0] === k ? [i] : []);
      total = pathMeters([(tl.items[idx[0]! - 1] as Stop).position.value, ...pointsIn(input.facts.points, a.start, a.end), (tl.items[idx[idx.length - 1]! + 1] as Stop).position.value]);
    }
    expect(sum, `${label}: activity ${k}`).toBeLessThanOrEqual(total + 1e-6);
  }
}

describe('fixtures (SEG-01 invariant on every scenario)', () => {
  for (const c of all) {
    it(`${c.file}: ${c.name}`, () => {
      const tl = build(c);
      expect(pattern(tl.items)).toBe(c.expect);
      expect(reviewsOf(tl.items)).toEqual([...c.reviews].sort());
      assertValid(c, c.name);
    });
  }
});

describe('SEG-01 invariant on 200 seeded days', () => {
  // A small seeded generator (mulberry32); randomness lives in the test only.
  const rng = (seed: number) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const day = (seed: number): DayScenario => {
    const r = rng(seed);
    const pick = (n: number) => Math.floor(r() * n);
    const sc: DayScenario = { car: [], google: [], orders: [], places: [{ kind: 'home', id: 'home', at: [0, 0] }] };
    let t = 0, x = 0;
    if (r() < 0.7) sc.carStart = 0;
    const hasCar = sc.carStart !== undefined;
    for (let k = 0, n = 2 + pick(5); k < n; k++) {
      const kind = pick(9);
      const len = 3 + pick(20);
      if (kind === 0 || kind === 1) { sc.car!.push({ stand: len }); sc.google!.push({ visit: [t, t + len], at: [x, 0] }); t += len; }
      else if (kind === 2) { const d = 1000 + pick(4000); const m = 4 + pick(6); sc.car!.push({ drive: m, east: d }); sc.google!.push({ drive: [t, t + m], from: [x, 0], to: [x + d, 0] }); x += d; t += m; }
      else if (kind === 3) { const d = pick(2) ? 40 : 600; sc.car!.push({ off: len, east: d }); x += d; t += len; }
      else if (kind === 4) { sc.car!.push({ stand: len }); sc.google!.push({ walk: [t + 1, t + 1 + Math.min(len - 2, 6)], from: [x, 0], to: [x + 300, 0] }); t += len; }
      else if (kind === 5) { sc.car!.push({ stand: len }); sc.orders!.push({ pickup: t + 1, delivery: t + len - 1 }); t += len; }
      else if (kind === 6) {
        // A Google drive spanning a silence between two runs.
        const d = 2000 + pick(2000), gap = 5 + pick(10), move = pick(2) ? 100 : 1500;
        sc.car!.push({ drive: 4, east: d }, { off: gap, east: move }, { drive: 4, east: d });
        sc.google!.push({ drive: [t, t + 8 + gap], from: [x, 0], to: [x + 2 * d + move, 0] });
        x += 2 * d + move; t += 8 + gap;
      } else if (kind === 7) {
        // A Google drive straddling the start of the next dashcam time.
        const d = 1500 + pick(3000), lead = 1 + pick(8);
        sc.google!.push({ drive: [t, t + lead + 4], from: [x - d, 0], to: [x, 0] });
        t += lead; sc.car!.push({ stand: 4 + pick(10) }); t += 4;
      } else {
        // A visit with a hole before the next activity.
        const hole = pick(2) ? 2 : 40;
        sc.google!.push({ visit: [t, t + len], at: [x, 0] }, { drive: [t + len + hole, t + len + hole + 8], from: [x + 3000, 0], to: [x + 6000, 0] });
        x += 6000; t += len + hole + 8;
      }
    }
    if (!hasCar) sc.car = [];
    return sc;
  };
  it('checkTimeline, span, confidence and evidence hold', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const sc = day(seed);
      // A scenario with no data at all has nothing to check.
      assertValid(sc, `seed ${seed}`);
    }
  });
});

describe('rule details', () => {
  it('SEG-01: both data ends get zero-length stops', () => {
    const items = run('SEG-01-starts-with-drive', 'google drive first');
    expect(items[0]!.start).toBe(items[0]!.end);
    expect(items[2]!.start).toBe(items[2]!.end);
    expect(stops(run('SEG-01-starts-with-drive', 'dashcam run first')).map((s) => s.position.source)).toEqual(['dashcam_fix', 'dashcam_arrival']);
  });

  it('SEG-02 and SEG-14 e: positions come from visits; the drive wins over a visit', () => {
    const items = run('SEG-02-google-day', 'day');
    expect(stops(items).map((s) => s.position.source)).toEqual(['timeline_visit', 'timeline_visit', 'timeline_visit']);
    expect(stops(items)[1]!.position.value).toEqual(plane(3000, 0));
    const over = run('SEG-02-overlaps', 'drive 30 s into a visit');
    expect(over[0]!.end).toBe(at(9.5));
    expect(run('SEG-02-overlaps', 'nested visit')[0]!.end).toBe(at(60));
  });

  it('SEG-02 Q1 (D-37): same mode is one trip with both activities; a change of mode keeps a zero-length stop', () => {
    const one = run('SEG-02-back-to-back', 'drive then drive');
    expect(trips(one)[0]!.activities).toEqual([0, 1]);
    expect(reviewsOf(one)).toEqual([]);
    const two = run('SEG-02-back-to-back', 'walk then drive');
    expect(two[2]!.start).toBe(two[2]!.end);
  });

  it('SEG-03: a gap trip over raw points moves the stop boundaries, always reviewed', () => {
    const items = run('SEG-03-gap-points', 'points show the move');
    expect(items[0]!.end).toBe(at(32));
    expect(items[2]!.start).toBe(at(38));
    expect(trips(items)[0]).toMatchObject({ mode: 'drive', route: null });
  });

  // SEG-16: two touching visits 2 km apart: the drive takes the straight line at 25 mph (2000 m, 179 s) from the earlier visit.
  it('SEG-16: a gap trip between touching visits takes its time from the earlier visit first, and the evidence says so', () => {
    const items = run('SEG-03-gap-no-points', '2 km: drive');
    const line = haversineMeters(stops(items)[0]!.position.value, stops(items)[1]!.position.value);
    const ms = Math.round((line / (25 * 0.44704)) * 1000);
    expect(ms).toBeGreaterThan(178_500); expect(ms).toBeLessThan(179_500);
    expect(trips(items)[0]).toMatchObject({ mode: 'drive', start: at(30) - ms, end: at(30) });
    expect(stops(items).map((x) => [x.start, x.end])).toEqual([[at(0), at(30) - ms], [at(30), at(50)]]);
    for (const x of [trips(items)[0]!, stops(items)[0]!]) expect(x.evidence.some((e) => e.rule === 'SEG-16'), x.kind).toBe(true);
    expect(stops(items)[1]!.evidence.some((e) => e.rule === 'SEG-16')).toBe(false);
  });

  it('SEG-16: a stop keeps its order events: a pickup 30 s before the seam and a delivery 60 s after bound the drive', () => {
    const items = run('SEG-03-gap-no-points', 'touching visits 2 km apart, a pickup 30 s before the seam and a delivery 60 s after (SEG-16)');
    expect(trips(items)[0]).toMatchObject({ mode: 'drive', start: at(29.5), end: at(31) });
    expect(trips(items)[0]!.distance!.value).toBeCloseTo(2000, -1);
    expect(stops(items)[0]!.events.map((e) => e.kind)).toEqual(['pickup']);
    expect(stops(items)[1]!.events.map((e) => e.kind)).toEqual(['delivery']);
    expect(stops(items).map((x) => [x.start, x.end])).toEqual([[at(0), at(29.5)], [at(31), at(50)]]);
  });

  // SEG-16 with SEG-03 (design 0047): the drive gets a window between the points p and q, so the points inside it are its path.
  it('SEG-16, DIST: a points drive between touching visits measures the path through the points, not the straight line', () => {
    const items = run('SEG-04-merges', 'touching visits 1000 m apart, points between the seam time and the move lie off the straight line (SEG-16)');
    const d = trips(items)[0]!;
    expect(d).toMatchObject({ mode: 'drive', route: null });
    expect(d.end).toBeGreaterThan(d.start);
    const path = 2 * Math.hypot(500, 400);
    expect(d.distance!.value).toBeGreaterThan(1050);
    expect(d.distance!.value).toBeCloseTo(path, -1);
  });

  it('SEG-13 c with SEG-16: a Google stop that gives all its time at a stretch edge next to an open side extends the run, with no DIST-06 drive', () => {
    const sc: DayScenario = { car: [{ stand: 10 }, { drive: 2, east: 1000 }, { off: 10, east: 250 }, { stand: 10 }], google: [{ visit: [20.5, 22], at: [1110, 0] }] };
    const tl = build(sc);
    expect(checkTimeline(tl.items)).toEqual([]);
    expect(tl.items.some((i) => i.reviews.some((r) => r.rule === 'DIST-06'))).toBe(false);
  });

  it('SEG-03: no points means DIST-06 over 800 m, other when shorter, other at home', () => {
    expect(trips(run('SEG-03-gap-no-points', '2 km: drive'))[0]).toMatchObject({ mode: 'drive', route: 'DIST-06' });
    expect(trips(run('SEG-03-gap-no-points', '600 m after 15 min: other'))[0]!.mode).toBe('other');
    expect(trips(run('SEG-03-gap-no-points', 'home exception'))[0]!.mode).toBe('other');
  });

  it('SEG-04: merges keep the earlier arrival', () => {
    expect(run('SEG-04-merges', '5 min 300 m')[0]).toMatchObject({ start: at(0), end: at(30) });
    expect(run('SEG-04-merges', 'home 20 h')[0]).toMatchObject({ start: at(0), end: at(1300) });
    // SEG-04 a tests the straight line between the stops (SEG-14), so a 10 m drive between stops 300 m apart is
    // SEG-05 short movement and its distance is carried (issue #94).
    expect(stops(run('SEG-04-merges', "SEG-04 a: stops 300 m apart, Google's endpoints 5 m (issue #94)"))[0]!.carryMeters).toBeCloseTo(300, 0);
  });

  it('SEG-04 b (D-44, issue #100): stops known to be two places keep the trip between them; unclear ones merge', () => {
    for (const name of ['venue and customer kept', 'two pickups at two venues 300 m apart: kept with a drive (D-44, issue #100)']) {
      const t = trips(run('SEG-04-merges', name));
      expect(t[0], name).toMatchObject({ mode: 'drive', route: 'DIST-06' });
      expect(t[0]!.distance!.value, name).toBeCloseTo(300, -1);
    }
    const viaPoints = trips(run('SEG-04-merges', 'raw points show the move between stops 300 m apart: kept (D-44, issue #100)'))[0]!;
    expect(viaPoints).toMatchObject({ mode: 'drive', route: null });
    expect(viaPoints.distance!.value).toBeCloseTo(300, -1);
    const touching = run('SEG-04-merges', 'touching visits 300 m apart, points inside each near its own center: kept (D-44, PR #109)');
    expect(stops(touching).map((x) => [x.start, x.end])).toEqual([[at(0), at(5)], [at(6.5), at(40)]]);
    // SEG-16: the raw points bound the drive (the point at minute 5), then the later visit gives 30 s.
    expect(trips(touching)[0]!).toMatchObject({ mode: 'drive', start: at(5), end: at(6.5) });
    expect(trips(touching)[0]!.distance!.value).toBeCloseTo(300, -1);
    expect(stops(touching)[1]!.events).toHaveLength(1);
    expect(stops(run('SEG-04-merges', 'one fix at each stay: kept, the stays keep their times (D-44)')).map((x) => [x.start, x.end])).toEqual([[at(0), at(10)], [at(15), at(30)]]);
    expect(run('SEG-04-merges', 'an unclear stop 300 m before a pickup, no points: merged (D-44)')[0]).toMatchObject({ start: at(0), end: at(40) });
  });

  it('SEG-03 and SEG-04 b read raw points the same way (D-44)', () => {
    const near = trips(run('SEG-04-merges', 'a noisy fix near the second stop during the first, then the move: a drive by points (D-44)'))[0]!;
    expect(near).toMatchObject({ mode: 'drive', route: null });
    expect(near.distance!.value).toBeCloseTo(300, -1);
    const far = trips(run('SEG-03-gap-points', 'a noisy fix near the far stop during the first, then the move (D-44)'))[0]!;
    expect(far).toMatchObject({ mode: 'drive', route: null });
    const inside = run('SEG-03-gap-points', 'the last point at the first stop well inside its stay: the stay keeps its time (D-44)');
    expect([inside[0]!.start, inside[0]!.end]).toEqual([at(0), at(30)]);
    expect(trips(inside)[0]).toMatchObject({ mode: 'drive', route: null });
  });

  it('SEG-05 (D-134): an order handed over on foot next to the parked car is one customer stop from the arrival on, however long the walk (issue #589)', () => {
    const day = (over: Partial<DayScenario> = {}, end = 140): DayScenario => ({
      google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3000, 0] }, { walk: [20, 50], from: [3000, 0], to: [3000 + end, 0], meters: 1200 },
        { drive: [50, 60], from: [3000 + end, 0], to: [6000, 0] }, { visit: [60, 90], at: [6000, 0] }],
      orders: [{ pickup: 5, delivery: 49.5 }], ...over,
    });
    const shape = (sc: DayScenario) => { const tl = build(sc); expect(checkTimeline(tl.items)).toEqual([]); return pattern(tl.items); };
    // The delivery at the end of the walk, in its middle (the driver came back to the car), and two of them.
    for (const orders of [[{ pickup: 5, delivery: 49.5 }], [{ pickup: 5, delivery: 35 }], [{ pickup: 4, delivery: 30 }, { pickup: 5, delivery: 45 }]]) {
      const { items } = build(day({ orders }));
      expect(pattern(items)).toBe('S T S T S');
      expect(items[2]).toMatchObject({ kind: 'stop', start: at(20), end: at(50), type: { value: 'customer' }, reviews: [] });
      expect(stops(items)[1]!.events).toHaveLength(orders.length);
      // D-105: the car did not move, so both drives run to and from where it stands.
      expect(haversineMeters(carAt(stops(items)[1]!), plane(3000, 0))).toBeLessThan(1);
    }
    expect(shape(day({}, 190))).toBe('S T S T S');
    expect(shape(day({}, 210))).toBe('S T S T S T S'); // too far from the car
    expect(shape(day({ orders: [{ pickup: 5, delivery: 35 }] }, 210))).toBe('S T S T S T S T S'); // the delivery's guessed place is near, the walk's end is not (D-136)
    expect(shape(day({ orders: [] }))).toBe('S T S T S T S'); // no delivery
    expect(shape(day({ orders: [{ pickup: 49.5, delivery: 75 }] }))).toBe('S T S T S T S'); // a pickup
    // The next order's pickup where the walk ended: the customer stop reaches to the delivery, the store stays a stop of its own.
    const store = build(day({ orders: [{ pickup: 5, delivery: 35 }, { pickup: 55, delivery: 85 }], google: [...day().google!.slice(0, 3), { visit: [50, 60], at: [3140, 0] },
      { drive: [60, 70], from: [3140, 0], to: [6000, 0] }, { visit: [70, 90], at: [6000, 0] }] })).items;
    expect(stops(store).map((x) => [x.type.value, x.start, x.end])).toEqual([['venue', at(0), at(10)], ['customer', at(20), at(35)], ['venue', at(50), at(60)], ['customer', at(70), at(90)]]);
    expect(shape(day({ orders: [{ pickup: 5, delivery: 20 }, { pickup: 4, delivery: 49.5 }] }))).toBe('S T S T S T S'); // the first stop has its own order
    expect(shape(day({ places: [{ kind: 'home', id: 'home', at: [3000, 0] }] }, 0))).not.toBe('S T S T S'); // parked at home
    const g = day().google!;
    expect(shape(day({ google: [{ cycle: [10, 20], from: [0, 0], to: [3000, 0] }, ...g.slice(2)] }))).toBe('S T S T S T S'); // no drive before it
    expect(shape(day({ google: [...g.slice(0, 2), { visit: [20, 26], at: [3000, 0] }, { ...g[2]!, walk: [26, 50] }, ...g.slice(3)] }))).toBe('S T S T S T S'); // a longer stay first
  });

  it('SEG-05 (D-134): the same in a halt of the camera (issue #589)', () => {
    const sc = (delivery: number, x = 2000): DayScenario => ({ car: [{ stand: 10 }, { drive: 5, east: 2000 }, { stand: 20 }, { drive: 5, east: 2000 }, { stand: 10 }],
      google: [{ walk: [16, 30], from: [2000, 0], to: [x, 0], meters: 900 }], orders: [{ pickup: 5, delivery }] });
    const { items } = build(sc(29.5));
    expect(pattern(items)).toBe('S T S T S');
    expect(items[2]).toMatchObject({ type: { value: 'customer' }, reviews: [] });
    expect(items[2]!.evidence.map((e) => e.note)).toContainEqual(expect.stringContaining('a walk of 14 min'));
    expect(pattern(build(sc(45)).items)).toBe('S T S T S T S');
    expect(pattern(build(sc(29.5, 2180)).items)).toBe('S T S T S');
    // Google's walk runs into the next drive: the last point in the halt is its end.
    const late = sc(25);
    late.google = [{ walk: [16, 37], from: [2000, 0], to: [2800, 0], meters: 900 }];
    late.points = [[34, 2020, 0]];
    expect(pattern(build(late).items)).toBe('S T S T S');
    expect(pattern(build(sc(29.5, 2900)).items)).toBe('S T S T S T S'); // ended 900 m from the car
  });

  it('SEG-05: a drive is carried into the next drive; none later means a review naming it', () => {
    const t = trips(run('SEG-05-short-movement', 'drive carried'));
    expect(t[0]!.carryInMeters).toBeGreaterThan(400);
    const none = stops(run('SEG-05-short-movement', 'no later drive'))[0]!;
    expect(none.reviews[0]!).toMatchObject({ rule: 'SEG-05', question: 'A short movement of 0.26 mi at this stop is not in any drive, so its miles are not counted.', key: { position: none.position.value } });
    expect(none.carryMeters).toBeGreaterThan(400);
  });

  it('SEG-05, DIST-03: a drive Google calls short between stops kilometers apart stays a drive with at least the straight line (issue #311)', () => {
    const only = (name: string) => trips(run('SEG-05-short-movement', `${name} (issue #311)`)).map((t) => [t.start, t.end, Math.round(t.distance!.value), t.reviews.map((r) => r.rule).join()]);
    expect(only('a drive of 400 m between visits 3 km apart')).toEqual([[at(35), at(38), 3000, 'DIST-04']]);
    expect(only('the same with recorded points')).toEqual([[at(35), at(38), 3000, '']]);
    expect(only('a drive of 400 m between two dashcam files 3 km apart')).toEqual([[at(35), at(38), 3000, 'DIST-04']]);
    // The last piece of a split drive: its share of Google's distance is no less impossible.
    expect(only('a dwell inside a drive, its last piece 100 m by Google to a visit 2 km on')[1]).toEqual([at(60), at(63), 2000, 'DIST-04']);
    // No usable distance for the cut drive: the line between the stops keeps it.
    expect(only("a drive cut at the dashcam's start after an absorbed one")).toEqual([[at(47), at(50), 900, 'DIST-04']]);
    expect(stops(run('SEG-05-short-movement', 'a drive of 400 m between visits 490 m apart (issue #311)'))[0]!.carryMeters).toBeCloseTo(490, 0);
  });

  it('SEG-05: each part of a move counts once, whichever drive already holds the absorbed part (issue #314)', () => {
    const meters = (name: string) => trips(run('SEG-05-short-movement', `${name} (issue #314)`)).map((t) => Math.round(t.distance!.value));
    expect(meters('3 km across a silence, a short drive, then a visit')).toEqual([1500, 1500]);
    expect(meters('the same with a run after the silence')).toEqual([1500, 4100]);
    expect(meters('a short drive, then a gap drive onward')).toEqual([3000]);
    // Back past the start: 400 m out, then 3400 m from there.
    expect(meters('a short drive, then a gap drive back past the start')).toEqual([3800]);
    // The stop stands where the absorbed drive ended: the drive before, measured to there, holds its 400 m.
    expect(meters('the drive before is measured to the stop by raw positions')).toEqual([3400, 3000]);
    // A split drive's own piece is absorbed: the 312 m it holds are carried whole, none taken as counted before.
    expect(meters('a DIST-02 drive split at an event, its last piece absorbed')).toEqual([9287, 5312]);
    expect(meters('an event splits the drive after an absorbed one')).toEqual([4250]);
    // 0 to 3000, 400 m back to the camera, 3000 on.
    expect(meters('the camera stands back along the way of a gap drive')).toEqual([2600, 3800]);
    // The parts of the 2500 m drive add up to it; the 400 m go to the next drive.
    const [p, q, next] = meters('a split drive before an absorbed one back to the camera');
    expect([p! + q!, next]).toEqual([2500, 3400]);
  });

  it('DIST-05, SEG-05: a parent drive keeps its real ends when its first or last piece is absorbed (issue #316)', () => {
    const meters = (name: string) => trips(run('SEG-05-short-movement', `${name} (issue #316)`)).map((t) => Math.round(t.distance!.value));
    // 2125 of the 2500 m drive, then its other 375 m, the 400 m back to the camera and 3000 m on.
    expect(meters("a split drive's last piece and the short drive after it join one stop")).toEqual([2125, 3775]);
    // 400 m, then the 3000 m drive in two pieces: 420 absorbed, 2580 left.
    expect(meters('a short drive and the first piece of the split drive after it join one stop')).toEqual([3400]);
    // The dashcam side absorbs the last piece (after a dwell) first, the event pass an earlier piece later: 80.9% of 5500 m stays.
    expect(meters("an event's piece before a dwell is absorbed after the drive's last piece")[0]).toBe(4450);
    // The absorbed first 440 m of the 4400 m path carry 10% of 5500 m (issue #318).
    expect(meters("an event's first piece is absorbed after the drive's last piece")[0]).toBe(5000);
  });

  it("DIST-05, SEG-05: an absorbed piece carries its share of Google's distance (issue #318)", () => {
    const meters = (name: string) => trips(run('SEG-05-short-movement', `${name} (issue #318)`)).map((t) => Math.round(t.distance!.value));
    // 85% of 3000 m stays, the other 450 m go to the 5000 m drive.
    expect(meters("Google's distance is over the path of a split drive, its last piece absorbed")).toEqual([2550, 5450]);
    expect(meters('both pieces of a split drive are absorbed')).toEqual([5960]);
    // DIST-11: the kept piece's path runs to the stop and holds the absorbed 375 m; no share of Google's distance is carried.
    expect(meters('raw positions measure the split drive')).toEqual([2500, 5000]);
    // A piece beside a SEG-07 dwell never carries the whole drive: 460 m once, or the 440 m path.
    expect(meters('both pieces around a dwell are absorbed')).toEqual([5460]);
    expect(meters('the same, measured by raw positions')).toEqual([5440]);
    const carried = (name: string) => trips(run('SEG-05-short-movement', `${name} (issue #318)`))[0]!.carryInMeters;
    // The parent ends where the run begins (2900 m), not at the run's far stop: 400 of 2900 to 3100 m of path carry 465 to 497 m.
    expect(carried("the split drive's last piece joins a dashcam run")).toBeGreaterThan(460);
    expect(carried("the split drive's last piece joins a dashcam run")).toBeLessThan(500);
    // DIST-06: no share of a drive whose route is partly unknown; the piece keeps its 440 m path.
    expect(carried('the split drive holds lost movement')).toBeCloseTo(440, 0);
    expect(carried('the same after standing at the first stop')).toBeCloseTo(440, 0);
  });

  it("SEG-04 a, DIST-05: a merged piece of a split drive carries its share of Google's distance (issue #321)", () => {
    const items = (name: string) => run('SEG-05-short-movement', `${name} (issue #321)`);
    // The 3000 m loop goes whole to the 5000 m drive; with no later drive a question names it.
    expect(trips(items('SEG-04 a merges both pieces of a split loop')).map((t) => Math.round(t.distance!.value))).toEqual([8000]);
    const alone = stops(items('the same with no later drive'))[0]!;
    expect(alone.carryMeters).toBeCloseTo(3000, 0);
    expect(alone.reviews.find((r) => r.rule === 'SEG-05')!.question).toContain('1.86 mi');
    // SEG-12: a piece that waits for an answer is never merged, so none of its miles reach the next drive.
    const t = trips(items('the same split loop, waiting for the SEG-12 answer'));
    expect(t.map((x) => x.awaiting)).toEqual(['SEG-12', 'SEG-12', null]);
    expect(t[2]!).toMatchObject({ carryInMeters: 0 });
    expect(t[2]!.distance!.value).toBeCloseTo(5000, 0);
    expect(trips(items('a short drive trimmed by SEG-15, waiting for the SEG-12 answer')).map((x) => [x.awaiting, x.carryInMeters])).toEqual([['SEG-12', 0], [null, 0]]);
  });

  it('SEG-12, SEG-05: a short drive that waits for the SEG-12 answer is never absorbed, so its question stays and its miles reach no counted drive (issue #323)', () => {
    const f = fixture('SEG-05-short-movement', 'a short unsplit drive waiting for the SEG-12 answer (issue #323)');
    const counted = (over: Partial<DayScenario> = {}) => trips(build({ ...f, ...over }).items)
      .map((t) => [t.awaiting, Math.round(t.distance!.value), Math.round(t.carryInMeters), t.reviews.map((r) => r.rule).join()]);
    // Measured by DIST-07 g over camera time: 430 m straight, not Google's 450.
    expect(counted()).toEqual([['SEG-12', 430, 0, 'SEG-12'], [null, 5000, 0, '']]);
    // Answered own car: absorbed as before, its miles in the next drive. Taxi: they carry nowhere.
    const answered = (answer: 'own_car' | 'taxi') => counted({ drives: [{ start: 10, end: 14.5, answer }] });
    expect(answered('own_car')).toEqual([[null, 5450, 450, '']]);
    // The taxi ride did not move the car: the next drive is measured from the stop's position, 5430 m by the straight line, so DIST-04 asks (D-104, D-105).
    expect(answered('taxi')).toEqual([[null, 5430, 0, 'DIST-04']]);
    // An unsplit drive under 20 m carries no meters (SEG-04 a): still noise, with no question.
    expect(trips(run('SEG-05-short-movement', 'noise waiting for the SEG-12 answer (issue #323)')).map((t) => [t.awaiting, t.carryInMeters])).toEqual([[null, 0]]);
  });

  it('SEG-05, SEG-12: a drive waiting for the SEG-12 answer neither takes nor holds the miles of an absorbed drive (issue #323)', () => {
    const f = (name: string) => trips(run('SEG-05-short-movement', `${name} (issue #323)`)).map((t) => [t.awaiting, Math.round(t.carryInMeters)]);
    expect(f('an absorbed drive before a waiting drive')).toEqual([['SEG-12', 0], [null, 450]]);
    expect(f('an absorbed drive after a waiting drive')).toEqual([['SEG-12', 0], [null, 400]]);
  });

  it('SRC-07, SEG-05, SEG-04 a: a drive inside a pending stretch is never absorbed, so its miles reach no counted drive (issue #322)', () => {
    const counted = (name: string, over: Partial<DayScenario> = {}) => trips(build({ ...fixture('SEG-05-short-movement', name), ...over }).items)
      .map((t) => [t.awaiting, Math.round(t.distance!.value), Math.round(t.carryInMeters)]);
    const short = 'a short drive inside a pending stretch (issue #322)';
    expect(counted(short)).toEqual([['SRC-07', 450, 0], [null, 5000, 0]]);
    // Answered, or the stretch elsewhere: absorbed as before, its miles in the next drive.
    expect(counted(short, { pending: [] })).toEqual([[null, 5450, 450]]);
    expect(counted(short, { pending: [[52, 58]] })).toEqual([[null, 5450, 450]]);
    const loop = counted('a split loop inside a pending stretch (issue #322)');
    expect(loop.map(([a]) => a)).toEqual(['SRC-07', 'SRC-07', null]);
    expect(loop[2]).toEqual([null, 5000, 0]);
    // An unsplit drive under 20 m carries no meters (SEG-04 a): still noise.
    expect(counted('noise inside a pending stretch (issue #322)')).toEqual([[null, 5000, 0]]);
  });

  it('SRC-07, SEG-13 d: a short drive inside a pending stretch still does not hide a move across a dashcam silence (issues #307, #322)', () => {
    const c = fixture('SEG-13-moved-short-drive', '3 km, a 3 min drive of 400 m');
    const shape = (items: readonly Item[]) => items.map((i) => [i.kind, i.start, i.end, i.kind === 'trip' && i.distance ? Math.round(i.distance.value) : null]);
    const open = build({ ...c, pending: [[0, 1000]] }).items;
    expect(shape(open)).toEqual(shape(build(c).items));
    expect(trips(open).every((t) => t.awaiting === 'SRC-07')).toBe(true);
    // Between two Google stops of the silence: the stops are one again, and the move drives outside the stretch count as before.
    const between = (x1: number, x2: number, from: number, meters: number): DayScenario => ({
      car: [{ stand: 30 }, { off: 40, east: 3000 }, { stand: 20 }],
      google: [{ visit: [from, 45], at: [x1, 0] }, { drive: [45, 48], from: [x1, 0], to: [x2, 0], meters }, { visit: [48, 60], at: [x2, 0] }],
    });
    for (const [sc, want] of [[between(0, -400, 30, 450), [3000]], [between(2000, 2400, 35, 400), [2000, 1000]]] as const) {
      const waiting = build({ ...sc, pending: [[45, 48]] }).items;
      expect(shape(waiting)).toEqual(shape(build(sc).items));
      expect(trips(waiting).map((t) => [t.awaiting, Math.round(t.distance!.value)])).toEqual(want.map((m) => [null, m]));
    }
    // The same with a run on one side of the silence (issue #327).
    const google = (x: number, to: number, from: number): DayScenario['google'] => [{ visit: [from, 35], at: [x, 0] }, { drive: [35, 38], from: [x, 0], to: [to, 0], meters: 450 }, { visit: [38, 50], at: [to, 0] }];
    const runBefore: DayScenario = { car: [{ stand: 10 }, { drive: 10, east: 5000 }, { off: 40, east: 3000 }, { stand: 20 }], google: google(5000, 4600, 21) };
    const runAfter: DayScenario = { car: [{ stand: 20 }, { off: 40, east: 3000 }, { drive: 10, east: 5000 }, { stand: 10 }], google: google(2600, 3000, 25) };
    for (const sc of [runBefore, runAfter]) expect(shape(build({ ...sc, pending: [[35, 38]] }).items)).toEqual(shape(build(sc).items));
    // No drive is made next to the run: the short drive stays and waits, and its 450 m do not reach the run.
    const beside: DayScenario = { ...runAfter, google: google(0, 400, 21) };
    const kept = trips(build({ ...beside, pending: [[35, 38]] }).items);
    expect(kept.map((t) => t.awaiting)).toEqual(['SRC-07', null]);
    expect(kept[1]!.carryInMeters).toBe(0);
  });

  it('SRC-07, SEG-05: a drive absorbed outside a pending stretch counts past the waiting drive, whole (issue #322)', () => {
    const counted = (sc: DayScenario) => trips(build(sc).items).map((t) => [t.awaiting, Math.round(t.distance!.value), Math.round(t.carryInMeters)]);
    const before: DayScenario = {
      google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 13], from: [0, 0], to: [450, 0], meters: 450, points: false }, { visit: [13, 20], at: [450, 0] },
        { drive: [20, 23], from: [450, 0], to: [900, 0], meters: 450, points: false }, { visit: [23, 40], at: [900, 0] },
        { drive: [40, 50], from: [900, 0], to: [5900, 0], meters: 5000, points: false }, { visit: [50, 60], at: [5900, 0] }],
      pending: [[19, 24]],
    };
    const got = counted(before);
    expect(got.map(([a]) => a)).toEqual(['SRC-07', null]);
    expect(got[0]![2]).toBe(0);
    expect(got[1]).toEqual([null, 5450, 450]);
    // The drive before the stop, measured to it, holds the absorbed 400 m; waiting, it holds none that count.
    const raw = fixture('SEG-05-short-movement', 'the drive before is measured to the stop by raw positions (issue #314)');
    expect(counted(raw).map((x) => x[2])).toEqual([0, 0]);
    const first = trips(build(raw).items)[0]!;
    const waits = counted({ ...raw, pending: [[(first.start - at(0)) / 60_000, (first.start - at(0)) / 60_000 + 1]] });
    expect(waits.map(([a, , c]) => [a, c])).toEqual([['SRC-07', 0], [null, 400]]);
  });

  it("SEG-05: Google's distance for an absorbed piece with no DIST-05 share is asked about, never counted (issue #324)", () => {
    const asked = (name: string) => stops(run('SEG-05-short-movement', `${name} (issue #324)`)).flatMap((s) => s.reviews.filter((r) => r.rule === 'SEG-05').map((r) => ({ q: r.question, key: r.key, confidence: s.confidence })));
    // The 3000 m loop: 750 m before the pickup are carried, the 2250 m over recorded standing are asked about.
    const name = "a merged piece over recorded standing, answered own car, asks about Google's distance";
    const [r, ...more] = asked(name);
    expect(more).toEqual([]);
    expect(r).toMatchObject({ key: { start: at(13), end: at(22) }, confidence: 0.5 });
    expect(r!.q).toBe("1.40 mi of Google's distance around this stop is not counted, because the app cannot tell whether your car drove it.");
    expect(r!.key.position).toBeUndefined(); // REV-08: so the answer to a stop's other SEG-05 item never closes this one
    expect(trips(run('SEG-05-short-movement', `${name} (issue #324)`)).map((t) => Math.round(t.distance!.value))).toEqual([5750]);
    // Lost movement: 11% of 12000 m is Google's, the piece carries its own path of 440 m; 880 m are left.
    expect(asked("an absorbed piece of a drive with lost movement asks about Google's distance")[0]!.q).toContain('0.55 mi');
    // Pickups at 13, 16 and 19: the two pieces with no share, 1800 m together, make one question.
    const both = asked('several merged pieces of one drive ask once');
    expect(both.map((x) => x.key)).toEqual([{ start: at(16), end: at(22) }]);
    expect(both[0]!.q).toContain('1.12 mi');
  });

  it('SEG-05: the uncounted distance of pieces in two stops names the range of the stops, not "this stop" (D-107 (4), issue #430)', () => {
    // One drive of three activities, the middle one without a distance; a pickup 1.12 min in and a delivery 1.1 min before its end.
    const items = build({ google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 14], from: [0, 0], to: [1600, 0], meters: 12_000 }, { drive: [14, 16], from: [1600, 0], to: [2400, 0], meters: NaN },
      { drive: [16, 20], from: [2400, 0], to: [4000, 0], meters: 12_000 }, { visit: [20, 30], at: [4000, 0] }, { drive: [30, 40], from: [4000, 0], to: [9000, 0], meters: 5100 }, { visit: [40, 60], at: [9000, 0] }],
      orders: [{ pickup: 11.12, delivery: 18.9 }] } as DayScenario, true).items;
    const [q, ...more] = items.flatMap((i) => i.reviews.filter((r) => r.rule === 'SEG-05'));
    expect(more).toEqual([]);
    expect(q!.question).toMatch(/^[\d.]+ mi of Google's distance around the stops of 12:10 - 12:20 is not counted, because /);
  });

  it('SRC-06: the overlap statement holds for two and for three recordings (D-107 (4), issue #430)', () => {
    const car = (minutes: number) => [{ stand: minutes }];
    const asked = (more: DayScenario[]) => build({ car: car(30), more }).items.flatMap((i) => i.reviews.filter((r) => r.rule === 'SRC-06').map((r) => r.question));
    const text = (range: string) => `More than one dashcam recording covers ${range}. Where they overlap, the app uses the one that started first.`;
    expect(asked([{ car: car(40), carStart: 10 }])).toEqual([text('12:10 - 12:30')]);
    expect(asked([{ car: car(40), carStart: 10 }, { car: car(40), carStart: 20 }])).toEqual([text('12:10 - 12:30'), text('12:20 - 12:50')]);
  });

  it('SRC-06: the statement says when a recording in a pause of the other one is not used (issue #449)', () => {
    const paused: DayScenario = { car: [{ stand: 15 }, { off: 25 }, { stand: 10 }] };
    const said = (more: DayScenario) => build({ ...paused, more: [more] }).items.flatMap((i) => i.reviews.filter((r) => r.rule === 'SRC-06').map((r) => r.question));
    const text = (range: string) => `Two dashcam recordings overlap at ${range}. The app uses only the one that started first. That one has a pause then, and what the other one recorded in the pause is not used.`;
    expect(said({ carStart: 20, car: [{ stand: 10 }] })).toEqual([text('12:20 - 12:30')]);
    expect(said({ carStart: 10, car: [{ stand: 50 }] })).toEqual([text('12:10 - 12:50')]);
    // The other one has no fix in the pause: nothing is lost there.
    expect(said({ carStart: 5, car: [{ stand: 5 }, { off: 32 }, { stand: 3 }] })[0]).toMatch(/^More than one dashcam recording covers /);
  });

  it('SEG-05 (D-42): a short drive between two stops that each hold a pickup is kept with its own meters, nothing carried', () => {
    const t = trips(run('SEG-05-short-movement', 'two venue stops with their own pickups keep the drive (D-42, issue #98)'));
    expect(t[0]!.distance!.value).toBeGreaterThan(290);
    expect(t.map((x) => x.carryInMeters)).toEqual([0, 0]);
  });

  it('SEG-06: a lost-movement drive uses DIST-06 and a review', () => {
    expect(trips(run('SEG-06-lost-movement', 'points far apart'))[0]).toMatchObject({ mode: 'drive', route: 'DIST-06' });
  });

  it('SEG-06: a lost-movement drive covers only time no visit covers (issue #97)', () => {
    const items = run('SEG-06-lost-movement', 'the drive starts when the visit ends (issue #97)');
    expect([stops(items)[0]!.start, stops(items)[0]!.end]).toEqual([at(0), at(60)]);
    const t = trips(items)[0]!;
    expect(t).toMatchObject({ start: at(60), end: at(90), mode: 'drive', route: 'DIST-06' });
    expect(t.distance!.value).toBeCloseTo(3000, -1);
  });

  it('SEG-06: when touching visits cover all of it, it is still a reviewed drive with its miles, even from home', () => {
    for (const name of ['touching visits cover all of it: still a SEG-06 drive', 'touching visits cover all of it, home at one end: still a SEG-06 drive']) {
      const t = trips(run('SEG-06-lost-movement', name));
      expect(t, name).toHaveLength(1);
      expect(t[0], name).toMatchObject({ mode: 'drive', route: 'DIST-06' });
      expect(t[0]!.distance!.value, name).toBeCloseTo(3000, -1);
    }
  });

  it('SEG-07: the dwell becomes a stop at the mean position inside the trip', () => {
    const items = run('SEG-07-dwell', 'stationary 30 min');
    expect(stops(items)[1]!.position.value.lat).toBeCloseTo(plane(5000, 0).lat, 4);
    expect(stops(items)[1]!.end - stops(items)[1]!.start).toBe(30 * 60_000);
  });

  it('SEG-07: "both end stops" are the stops, not Google\'s activity endpoints (issue #94)', () => {
    const s = stops(run('SEG-07-dwell', "Google's endpoints both at the dwell (issue #94)"))[1]!;
    expect(haversineMeters(s.position.value, plane(5000, 0))).toBeLessThan(5);
  });

  it('SEG-15: a night at home inside one Google drive belongs to the home stop (issue #121)', () => {
    const items = run('SEG-15-edge-dwell', 'night at home at the start of a drive (issue #121)');
    expect(items[0]).toMatchObject({ kind: 'stop', end: at(780) });
    const t = trips(items)[0]!;
    expect([t.start, t.end]).toEqual([at(780), at(800)]);
    // DIST-05: only the drive after the night is measured, not the jitter at home (Google's 400 m is under the
    // straight line, so DIST-03 takes the padded path and DIST-04 sends it to review, as before).
    expect(t.distance!.value).toBeGreaterThan(4990);
    expect(t.distance!.value).toBeLessThan(5100);
    expect(t.evidence.map((e) => e.rule)).toContain('SEG-15');
  });

  it('SEG-15: standing at the destination ends the drive; under 20 min it stays in the drive', () => {
    expect(stops(run('SEG-15-edge-dwell', 'standing at the destination at the end of a drive'))[1]!.start).toBe(at(10));
    expect(trips(run('SEG-15-edge-dwell', 'standing 15 min at the start stays in the drive'))[0]!.start).toBe(at(0));
  });

  it('SEG-15: sparse points at home still make a night (the period runs from the trip\'s edge)', () => {
    expect(trips(run('SEG-15-edge-dwell', 'sparse points at home before the drive'))[0]!.start).toBe(at(785));
  });

  it('SEG-15: with a trusted Google total the trimmed drive takes all of it; the standing carries none (DIST-05, issue #124)', () => {
    const t = trips(run('SEG-15-edge-dwell', "night at home with Google's distance trusted"))[0]!;
    expect(t.start).toBe(at(780));
    expect(t.distance!.source).toBe('activity');
    expect(t.distance!.value).toBeCloseTo(6000, 0);
  });

  it('SEG-15: too sparse a path divides by time without the standing; the trimmed drive takes all of the total (DIST-05)', () => {
    const t = trips(run('SEG-15-edge-dwell', "one waypoint at home with Google's distance trusted (issue #124)"))[0]!;
    expect(t.start).toBe(at(785));
    expect(t.distance!.source).toBe('activity');
    expect(t.distance!.value).toBeCloseTo(6000, 0);
  });

  it('SEG-15 with SEG-07: the pieces of a trimmed drive share all of the trusted total (DIST-05, issue #124)', () => {
    const ts = trips(run('SEG-15-edge-dwell', "night at home, then a dwell on the way, with Google's distance trusted (issue #124)"));
    expect(ts.map((t) => [t.start, t.end])).toEqual([[at(780), at(790)], [at(820), at(830)]]);
    expect(ts.every((t) => t.distance!.source === 'activity')).toBe(true);
    expect(ts[0]!.distance!.value + ts[1]!.distance!.value).toBeCloseTo(6000, 0);
    // Each piece by its own path: 2460 m and 2500 m of the 4960 m the car moved.
    expect(ts[0]!.distance!.value).toBeCloseTo(6000 * 2460 / 4960, -1);
  });

  it('SEG-07: the dwell\'s jitter carries no share of a trusted Google total; the pieces add up to it (DIST-05, issue #126)', () => {
    const ts = trips(run('SEG-07-dwell', "jitter in the dwell, with Google's distance trusted (issue #126)"));
    expect(ts.map((t) => [t.start, t.end])).toEqual([[at(0), at(10)], [at(40), at(50)]]);
    expect(ts.every((t) => t.distance!.source === 'activity')).toBe(true);
    // 2500 m of path each side of the dwell; the ~384 m of jitter inside it leaves the whole.
    expect(ts[0]!.distance!.value).toBeCloseTo(3000, 0);
    expect(ts[1]!.distance!.value).toBeCloseTo(3000, 0);
  });

  // SEG-15 (issue #135): across a gap the departure or arrival is the point away, less the straight line at 25 mph.
  const cityMs = (a: [number, number], b: [number, number]) => Math.round((haversineMeters(plane(...a), plane(...b)) / (25 * 0.44704)) * 1000);

  it('SEG-15: a silent night at home ends shortly before the first point away, not at the last point at home (issue #135)', () => {
    const items = run('SEG-15-edge-dwell', 'the phone falls silent at home overnight; the next point is already away (issue #135)');
    const leave = at(790) - cityMs([40, 0], [3000, 0]);
    expect(items[0]).toMatchObject({ kind: 'stop', end: leave });
    const t = trips(items)[0]!;
    expect([t.start, t.end]).toEqual([leave, at(800)]);
    expect(t.distance!.value).toBeCloseTo(6000, 0);
  });

  it('SEG-15 with SEG-07 across a gap: the first piece keeps the drive out of the gap (DIST-05, issue #135)', () => {
    const ts = trips(run('SEG-15-edge-dwell', "silent night at home, then a dwell on the way, with Google's distance trusted (issue #135)"));
    expect(ts.map((t) => [t.start, t.end])).toEqual([[at(785) - cityMs([40, 0], [1250, 0]), at(790)], [at(820), at(830)]]);
    // 2460 m and 2500 m of the 4960 m the car moved: the car stood until it left, so the gap's leg is the first piece's.
    expect(ts[0]!.distance!.value).toBeCloseTo(6000 * 2460 / 4960, 0);
    expect(ts[0]!.distance!.value + ts[1]!.distance!.value).toBeCloseTo(6000, 0);
  });

  it('SEG-15: a gap with the car standing on both sides cannot place the departure; it stays at the last point at home (issue #135)', () => {
    expect(trips(run('SEG-15-edge-dwell', 'a gap with the car standing on both sides stays as it is (issue #135)'))[0]!.start).toBe(at(240));
  });

  it('SEG-15: after a gap the stop at the destination starts shortly after the last point away (issue #135)', () => {
    const items = run('SEG-15-edge-dwell', 'a gap before the first point at the destination (issue #135)');
    const arrive = at(10) + cityMs([3000, 0], [5000, 20]);
    expect(stops(items)[1]!.start).toBe(arrive);
    expect(trips(items)[0]!.distance!.value).toBeCloseTo(6000, 0);
  });

  it('SEG-15: a gap shorter than the drive at 25 mph keeps the last point at home, with no gap evidence (issue #135)', () => {
    const t = trips(run('SEG-15-edge-dwell', 'a gap too short for the drive keeps the last point at home (issue #135)'))[0]!;
    expect(t.start).toBe(at(240));
    expect(t.evidence.find((e) => e.rule === 'SEG-15')!.note).not.toContain('gap');
  });

  it('SEG-15: the 20 min count to the placed departure; a point only at the trip\'s start places nothing (issue #135)', () => {
    const t = trips(run('SEG-15-edge-dwell', 'standing 3 min, then a gap: the 20 min count to the placed departure (issue #135)'))[0]!;
    expect(t.start).toBe(at(40) - cityMs([20, 0], [3000, 0]));
    expect(t.evidence.find((e) => e.rule === 'SEG-15')!.note).toContain('gap');
    expect(trips(run('SEG-15-edge-dwell', "a point only at the trip's start, then a gap, stays as it is (issue #135)"))[0]!.start).toBe(at(0));
  });

  it('SEG-15: with no point after the one away, its movement is measured toward the destination stop (issue #135)', () => {
    const t = trips(run('SEG-15-edge-dwell', 'the only point away is the last: moving toward the destination stop (issue #135)'))[0]!;
    expect(t.start).toBe(at(790) - cityMs([40, 0], [3000, 0]));
  });

  it('SEG-15: a trimmed SEG-12 drive keeps its question', () => {
    const t = trips(run('SEG-15-edge-dwell', 'a SEG-12 drive keeps its question when trimmed'))[0]!;
    expect(t.start).toBe(at(30));
    expect(t.awaiting).toBe('SEG-12');
    expect(t.reviews.map((r) => r.rule)).toContain('SEG-12');
  });

  // Issue #228, D-68 (design 0046): time the car stood at a known place is part of that stop.
  const home = plane(3000, 0);

  it('SEG-07 a: one point at home, then a gap, near the end of a long drive: a home stop with the gap stretched (issue #228, case 1)', () => {
    const items = run('SEG-07-known-place', 'one point at home, then a gap: a home stop near the end (issue #228, case 1)');
    const arrive = at(38); // the gap before the point at home is 1 min: no stretch
    const leave = at(58) - cityMs([3000, 0], [4550, 0]);
    expect(stops(items)[1]).toMatchObject({ start: arrive, end: leave, type: { value: 'home' } });
    expect(haversineMeters(stops(items)[1]!.position.value, home)).toBeLessThan(2);
    expect(stops(items)[1]!.evidence.map((e) => e.rule)).toContain('SEG-07');
    // The trip out of home leaves when the car left, not at the last point at home.
    expect(trips(items).map((t) => [t.start, t.end])).toEqual([[at(0), arrive], [leave, at(60)]]);
    // Regression (miles): the stay carries no distance; both drives are measured and nothing is lost.
    const miles = trips(items).map((t) => t.distance!.value);
    expect(miles[0]!).toBeGreaterThan(2800);
    expect(miles[1]!).toBeGreaterThan(1500);
    expect(miles[0]! + miles[1]!).toBeLessThan(4830 * 1.1);
  });

  it('SEG-07 a: with a trusted Google total the pieces around a home stay add up to it (DIST-05, issue #228)', () => {
    const ts = trips(run('SEG-07-known-place', "a stay at home with Google's distance trusted: the pieces add up (issue #228, DIST-05)"));
    expect(ts.every((t) => t.distance!.source === 'activity')).toBe(true);
    expect(ts[0]!.distance!.value + ts[1]!.distance!.value).toBeCloseTo(6000, 0);
  });

  it('SEG-07 a: a 17 min drive through home with a stay is split, so it is no detour (issue #228, case 2)', () => {
    const items = run('SEG-07-known-place', 'a 17 min drive through home with a stay: no detour (issue #228, case 2)');
    const arrive = at(1) + cityMs([1000, 0], [3000, 0]);
    const leave = at(15) - cityMs([3000, 0], [4400, 0]);
    // The first point at home is 2000 m after the one before: at 25 mph the car was there only at its own time.
    expect(arrive).toBeGreaterThan(at(3));
    expect(stops(items)[1]).toMatchObject({ start: at(3), end: leave, type: { value: 'home' } });
    expect(leave - at(3)).toBeGreaterThanOrEqual(5 * 60_000);
    expect(trips(items)).toHaveLength(2);
  });

  // Design 0048, issue #237: "No stop here". Cases of SEG-07-known-place with the answer added (the stay of case 1 runs from minute 38 to about 55.7).
  const NS = 'SEG-07-no-stop';
  const noStopCase = (name: string): Case => fixture(NS, name);
  const CASE1 = 'one point at home, then a gap: a home stop near the end (issue #228, case 1)';
  const TRUSTED = "a stay at home with Google's distance trusted: the pieces add up (issue #228, DIST-05)";
  const rejecting = (name: string, start = 38): Case => ({ ...fixture('SEG-07-known-place', name), noStops: [{ start, end: 55.69, at: [3000, 0] }] });

  it('SEG-07: a stay answered No stop here makes no stop; the drive is one trip with the reason (design 0048)', () => {
    const c = rejecting(CASE1);
    const items = build(c).items;
    expect(pattern(items)).toBe('S T S');
    expect(trips(items)[0]).toMatchObject({ start: at(0), end: at(60) });
    expect(reviewsOf(items)).not.toContain('SEG-07');
    expect(trips(items)[0]!.evidence.some((e) => e.rule === 'SEG-07' && e.note.endsWith('by your answer (No stop here)'))).toBe(true);
    assertValid(c, c.name);
  });

  it('SEG-07: an answer 3 min off its stay no longer matches, so the stop and its item come back (design 0048)', () => {
    const items = build(rejecting(CASE1, 41)).items;
    expect(pattern(items)).toBe('S T S T S');
    expect(reviewsOf(items)).toContain('SEG-07');
  });

  it('SEG-07 (miles regression): the joined drive measures as the pieces it replaces and as the drive with no stay (design 0048)', () => {
    const trusted = fixture('SEG-07-known-place', TRUSTED);
    const pieces = trips(build(trusted).items);
    expect(pieces).toHaveLength(2);
    const joined = trips(build(rejecting(TRUSTED)).items);
    expect(joined).toHaveLength(1);
    expect(joined[0]!.distance!.value).toBeCloseTo(pieces[0]!.distance!.value + pieces[1]!.distance!.value, 6);
    expect(joined[0]!.distance!.source).toBe('activity');
    // Case 1, measured from the points: the joined distance equals the drive measured when SEG-07 finds nothing (no known place, so no period).
    const whole = trips(build({ ...fixture('SEG-07-known-place', CASE1), places: [] }).items);
    expect(whole).toHaveLength(1);
    const rejected = trips(build(rejecting(CASE1)).items);
    expect(rejected[0]!.distance).toEqual(whole[0]!.distance);
  });

  it('SEG-08: waypoints inside a stay answered No stop here are not candidates (design 0048)', () => {
    const c = noStopCase('a loop through home with the stay answered No stop here: SEG-08 does not put the stop back (design 0048)');
    expect(reviewsOf(build(c).items)).not.toContain('SEG-08');
    // Without the answer SEG-07 splits at the stay: the fixture really has one.
    expect(reviewsOf(build({ ...c, noStops: [] }).items)).toContain('SEG-07');
  });

  it('SEG-08: an answer that matches no stay blocks nothing; SEG-08 splits as it did (design 0048)', () => {
    const c = { ...fixture('SEG-08-loop', 'loop past a known place'), noStops: [{ start: 9, end: 11, at: [3000, 50] as [number, number] }] };
    expect(reviewsOf(build(c).items)).toContain('SEG-08');
    expect(pattern(build(c).items)).toBe('S T S T S');
  });

  it('SEG-07: with two stays, the longer answered No stop here, the shorter becomes the stop (design 0048)', () => {
    const c = noStopCase('two stays in one drive: the longer is answered No stop here, the shorter becomes the stop (design 0048)');
    const items = build(c).items;
    expect(pattern(items)).toBe('S T S T S');
    const mid = stops(items)[1]!;
    expect(mid.start).toBeGreaterThanOrEqual(at(34));
    expect(haversineMeters(mid.position.value, plane(7000, 0))).toBeLessThan(5);
    expect(build({ ...c, noStops: [] }).items.filter((i) => i.kind === 'stop').some((x) => haversineMeters((x as Stop).position.value, home) < 5)).toBe(true);
  });

  it('SEG-07 a: 4 min at home, and driving past home, stay in the drive; 10 min away from known places too (issue #228)', () => {
    for (const name of ['4 min at home stays in the drive (issue #228)', 'driving past home with points 1 min apart: no stop (issue #228)', 'slow traffic, one waypoint at home, gaps of 3 to 4 min on both sides: no stop (issue #228)', 'a 10 min standstill away from known places stays in the drive (issue #228)']) {
      const items = run('SEG-07-known-place', name);
      expect(pattern(items), name).toBe('S T S');
      expect(trips(items)[0]!.start, name).toBe(at(0));
      expect(trips(items)[0]!.end, name).toBe(at(30));
      expect(trips(items)[0]!.distance!.value, name).toBeGreaterThan(4900);
    }
  });

  it('SEG-15: 5 min at a known place ends the drive; 4 min stays; at the end too (issue #228)', () => {
    const start = run('SEG-15-known-place', '8 min standing at home at the start of a drive is trimmed (issue #228)');
    expect(trips(start)[0]!.start).toBe(at(8));
    expect(trips(run('SEG-15-known-place', '4 min standing at home at the start of a drive stays in the drive (issue #228)'))[0]!.start).toBe(at(0));
    const end = run('SEG-15-known-place', '10 min standing at home at the end of a drive is trimmed (issue #228)');
    // The gap clause counts 5 min here too: the car arrived at 25 mph after the last point away, 10 min before the first at home.
    const arrive = at(10) + cityMs([2500, 0], [4900, 0]);
    expect(trips(end)[0]!.end).toBe(arrive);
    expect(stops(end)[1]!.start).toBe(arrive);
  });

  it('SEG-13 e: the car parked at home across a silence stood there; the trip starts at the first fix (issue #228, case 3, car did not move)', () => {
    const items = run('SEG-13-silence-at-stop', 'parked at home, silent 60 min, the car did not move: the trip starts at the first fix (issue #228, case 3)');
    // The Google drive covers the silence with points at home: the trip starts at the last of them (SEG-13 e 3).
    expect(stops(items)[0]).toMatchObject({ start: at(0), end: at(64.5) });
    expect(trips(items)[0]!.start).toBe(at(64.5));
    // Regression: the run's trip is covered by the camera; no DIST-07 d or DIST-08 item, no hour of Google distance.
    expect(trips(items)[0]!.distance!.source).toBe('track');
    expect(stops(items)[0]!.evidence.map((e) => e.rule)).toContain('SEG-13');
    expect(stops(items)[0]!.confidence).toBeLessThanOrEqual(0.9);
  });

  it('SEG-13 e: after a silence where the car moved 300 m the Google stretch starts at the departure (issue #228, case 3, car moved)', () => {
    const items = run('SEG-13-silence-at-stop', 'parked at home, silent 60 min, the car moved 300 m: the Google stretch starts at the departure (issue #228, case 3)');
    const leave = at(64) - cityMs([5, 0], [290, 0]);
    expect(stops(items)[0]).toMatchObject({ start: at(0), end: leave });
    expect(trips(items)[0]!.start).toBe(leave);
    expect(trips(items)[0]!.end).toBe(at(70));
  });

  it('SEG-13 e: a car that moved 180 m with both sides closed left shortly before the first fix: a short DIST-06 trip, no hour-long one (issue #228)', () => {
    const items = run('SEG-13-silence-at-stop', 'parked at home, silent 60 min, the car moved 180 m, both sides closed: the home stop runs to the departure (issue #228)');
    // The camera needs about 90 s to get GPS (D-43, SEG-13 e 4); 180 m at 25 mph is only 16 s.
    const leave = at(65) - 90_000;
    expect(stops(items)[0]).toMatchObject({ start: at(0), end: leave });
    expect(trips(items)[0]).toMatchObject({ start: leave, end: at(65), route: 'DIST-06' });
    expect(trips(items)[0]!.end).toBeGreaterThan(trips(items)[0]!.start);
  });

  it('SEG-16: no drive of the silence cases carries miles in zero time (issue #228)', () => {
    for (const c of all.filter((x) => x.file === 'SEG-13-silence-at-stop' || x.file === 'SEG-13-moved-single-stop')) {
      for (const t of trips(build(c).items)) if (t.mode === 'drive' && t.distance!.value > 0) expect(t.end, c.name).toBeGreaterThan(t.start);
    }
  });

  it('SEG-13 e (issue #228, Q1): away from known places the standing minimum is 20 min', () => {
    const long = run('SEG-13-silence-at-stop', 'parked at an unlabeled place, silent 30 min, the car did not move: the silence is part of the stop (issue #228, Q1)');
    expect(trips(long)[0]!.start).toBe(at(34.5));
    expect(stops(long)[0]).toMatchObject({ start: at(0), end: at(34.5) });
    expect(trips(run('SEG-13-silence-at-stop', 'parked at an unlabeled place, silent 15 min, the car did not move: under 20 min, D-43 stands (issue #228, Q1)'))[0]!.start).toBe(at(5));
  });

  it('SEG-13 e (4): a moved silence with no Google points starts the trip 90 s before the first fix, or earlier when the line needs it', () => {
    const items = run('SEG-13-silence-at-stop', 'parked at home, silent 60 min, the car moved 3 km, no Google points: the trip starts when the straight line at 25 mph needs it (issue #228)');
    const leave = at(65) - Math.round((3000 / (25 * 0.44704)) * 1000);
    // The run's trip (2 km, open right side) grows back over the silence; the join is the 3 km the car moved.
    expect(trips(items)[0]).toMatchObject({ start: leave, end: at(70) });
    expect(trips(items)[0]!.distance!.value).toBeGreaterThan(4900);
    expect(trips(items)[0]!.distance!.value).toBeLessThan(5600);
  });

  it('SEG-13 e (5): a Google visit at the parking place that ends inside a moved silence keeps its end as the departure (D-43)', () => {
    const items = run('SEG-13-silence-at-stop', 'parked at home, a Google visit ends inside a moved silence: its end is the departure (issue #228, D-43)');
    expect(trips(items)[0]!.start).toBe(at(30));
    expect(stops(items)[0]!.end).toBe(at(30));
  });

  it('SEG-13 e (3): an edge Google drive 3 min before an open first fix keeps its start, at an unknown place and at home (issue #228)', () => {
    for (const n of ["an edge Google drive 3 min before an open first fix keeps Google's start, at an unknown place (issue #228)", "an edge Google drive 3 min before an open first fix keeps Google's start, at home (issue #228)"]) {
      const items = run('SEG-13-silence-at-stop', n);
      expect(trips(items)[0]!.start, n).toBe(at(42));
      expect(stops(items)[0]!.end, n).toBe(at(42));
    }
  });

  it('SEG-13 e (3): a Google drive over the whole silence does not say when the car left: 90 s before the first fix, or when a later Google drive starts (issue #564)', () => {
    const NAME = 'parked at home, silent 60 min, ';
    for (const [n, leave] of [
      ['one Google drive over the whole silence with no points: the trip starts 90 s before the first fix (issue #564)', 63.5],
      ['one Google drive over the whole silence, a point at home at minute 20: the trip starts 90 s before the first fix (issue #564)', 63.5],
      ['a Google drive over the whole silence and one that starts at minute 60: the trip starts at the later one (issue #564)', 60],
    ] as const) {
      const items = run('SEG-13-silence-at-stop', NAME + n);
      expect(stops(items)[0], n).toMatchObject({ start: at(0), end: at(leave) });
      expect(trips(items)[0]!.start, n).toBe(at(leave));
      expect(trips(items)[0]!.reviews, n).toEqual([]); // no DIST-07 or DIST-08 question from the hour at home
      expect(trips(items)[0]!.distance!.value, n).toBeCloseTo(3000, -2);
    }
  });

  it('SEG-13 e (6): a far-side visit with standing time left: the drive runs from the departure to its start (issue #228)', () => {
    const items = run('SEG-13-silence-at-stop', 'parked at home, moved 3 km, a far-side visit starts at minute 50: the drive runs from the departure to it (issue #228)');
    const leave = at(50) - Math.round((3000 / (25 * 0.44704)) * 1000);
    expect(trips(items)[0]).toMatchObject({ start: leave, end: at(50), route: 'DIST-06' });
    expect(trips(items)[0]!.distance!.value).toBeCloseTo(3000, -1);
    expect(stops(items)[0]!.evidence.map((e) => e.note).join(' ')).toContain('known place');
  });

  it('SEG-13 e: a 3 min silence is under the standing minimum: D-43 stands and the trip starts with the silence (issue #228)', () => {
    expect(trips(run('SEG-13-silence-at-stop', 'a 3 min silence at home keeps D-43: the trip starts with the silence (issue #228)'))[0]!.start).toBe(at(5));
  });

  it('SEG-08: the loop is split at a zero-duration stop at the waypoint nearest the place', () => {
    const items = run('SEG-08-loop', 'loop past a known place');
    expect(items[2]).toMatchObject({ kind: 'stop', start: at(10), end: at(10) });
  });

  it('SEG-09: modes map, and a trip over a run is a drive', () => {
    expect(trips(run('SEG-09-modes', 'mode map')).map((t) => t.mode)).toEqual(['drive', 'walk', 'cycle', 'other']);
    expect(trips(run('SEG-09-modes', 'walk over a run'))[0]!.mode).toBe('drive');
  });

  it('SEG-10: types follow the evidence', () => {
    const types = stops(run('SEG-10-types', 'types')).map((s) => s.type.value);
    expect(types[0]).toBe('home');
    expect(types[1]).toBe('venue+customer');
    expect(types[2]).toBe('customer');
    expect(types[3]).toBe('place');
    expect(types[5]).toBe('customer'); // a short home stay with a delivery
  });

  it('SEG-10 stopType: a labeled place never retypes a stop with events', () => {
    const place = [{ kind: 'place' as const, id: 'w', label: 'w', center: plane(0, 0), reach: 150 }];
    const stop = { start: 0, end: 60_000, position: { value: plane(0, 0) } };
    expect(stopType(stop, [], [], place).value).toBe('place');
    expect(stopType(stop, [{ time: 1000, kind: 'delivery', order: 'a' }], [1000], place).value).toBe('customer');
  });

  it('SEG-11: a run inside a visit makes two stops at the car fixes', () => {
    const items = run('SEG-11-visit-split', 'run inside one visit');
    expect(stops(items).map((s) => s.position.source)).toEqual(['dashcam_fix', 'dashcam_arrival']);
    expect(stops(items)[1]!.position.value.lng).toBeCloseTo(plane(3000, 0).lng, 4);
    expect(trips(items)[0]).toMatchObject({ confidence: 0.95, mode: 'drive' });
  });

  it('SEG-11 findRuns: pause rules and the hop', () => {
    const input = expandDay(fixture('SEG-11-runs', '2.5 min pause is one run'));
    expect(findRuns(input.periods, [], []).length).toBe(1);
    const gapped = expandDay({ car: [{ drive: 3, east: 2400 }, { stand: 1.5 }, { drive: 3, east: 2400 }] });
    expect(findRuns(gapped.periods, [], []).length).toBe(1);
    // SEG-11, design 0011: the 1 min test needs a stop or an event; a cross-check without visits does not split.
    expect(findRuns(gapped.periods, [{ start: at(3), end: at(5) }], []).length).toBe(2);
    expect(findRuns(gapped.periods, [], [at(4)]).length).toBe(2);
    // Issue #95: no minimum duration; a short drive with 500 m of track is a run, a shorter track is a hop.
    expect(findRuns(expandDay(fixture('SEG-11-runs', '90 s hop of 1 km is a trip')).periods, [], []).length).toBe(1);
    expect(findRuns(expandDay(fixture('SEG-11-runs', '400 m hop is a stop')).periods, [], [])).toEqual([]);
  });

  it('SEG-11, D-42: a hop between two standstills that each hold an order event is a drive (issue #114)', () => {
    const tl = build(fixture('SEG-11-order-stops', 'two pickups 200 m apart: stop, drive, stop'));
    expect(tl.runs[0]).toMatchObject({ start: at(6), end: at(7.5), orderStops: true });
    const s = stops(tl.items), t = trips(tl.items);
    expect(s[0]!.events.map((e) => e.order)).toEqual(['o0']);
    expect(s[1]!.events.map((e) => e.order)).toEqual(['o1']);
    expect(t[0]!.evidence.some((e) => e.rule === 'SEG-11' && e.note.includes('D-42'))).toBe(true);
    // DIST-07: the move is measured from its fixes, not lost.
    expect(t[0]!.distance).toMatchObject({ source: 'track' });
    expect(t[0]!.distance!.value).toBeCloseTo(200, 0);
    expect(build(fixture('SEG-11-order-stops', 'a long visit between two hops is not swallowed by a drive')).runs.filter((r) => r.orderStops)).toEqual([]);
  });

  it('SEG-11, D-42: a pause under 5 min, noise or an event at the edge does not lose the drive between two order events (issue #554)', () => {
    const moves = (name: string) => build(fixture('SEG-11-order-stops', name)).runs.filter((r) => r.orderStops);
    const tl = build(fixture('SEG-11-order-stops', 'delivery, a hop, a minute at a light under a long visit, a hop, pickup: stop, drive, stop'));
    expect(tl.runs.filter((r) => r.orderStops)).toEqual([expect.objectContaining({ start: at(6), end: at(9.5) })]);
    expect(stops(tl.items).slice(0, 2).map((s) => s.events.map((e) => e.kind))).toEqual([['delivery'], ['pickup']]);
    expect(trips(tl.items)[0]!.distance!.value).toBeCloseTo(400, 0);
    expect(moves('a pause of 6 min between two hops is no traffic: one stop')).toEqual([]);
    expect(moves('GPS noise between a pickup and the hop does not end the standstill')).toHaveLength(1);
    expect(moves('a pickup tapped 5 s into the next run belongs to the stop it left')).toHaveLength(1);
    // An event in a silence the car moved across counts only while one visit shows the car still at the stop.
    expect(moves('a pickup in a moved silence, while one visit still covers the standstill')).toHaveLength(1);
    expect(moves('a pickup in a moved silence after the visit ended does not count')).toEqual([]);
    expect(moves('a pickup in a moved silence, while one visit already covers the standstill after it')).toHaveLength(1);
    expect(moves('a pickup in the last 60 s of the run before the standstill')).toHaveLength(1);
    // A pause that holds an event or a silence is no traffic: the hops around it are not one move.
    expect(moves('a pickup in the pause between two hops keeps its own stop')).toHaveLength(2);
    expect(moves('a silence in the pause between two hops: one stop')).toEqual([]);
  });

  it('SEG-11 b: a walk in a halt sits between two stops of one halt at one position', () => {
    const items = run('SEG-11-halt-walk', 'walk in a halt');
    const s = stops(items);
    expect(s[0]!.halt).toBe(s[1]!.halt);
    expect(s[0]!.position.value).toEqual(s[1]!.position.value);
  });

  it('SEG-11 d: a drive is split where the car stood at its own start or end after being away; the miles stay (D-124)', () => {
    const loop = run('SEG-11-came-back', 'to the store, back to the customer, to the store again');
    expect(stops(loop).map((s) => s.back)).toEqual([undefined, 'end', 'start', undefined]);
    expect(trips(loop).map((t) => Math.round(t.distance!.value / 100))).toEqual([20, 20, 20]);
    expect(stops(loop)[1]!.evidence.map((e) => e.note).join('; ')).toContain('the car stood 60 s where the drive ended later');
    expect(stops(loop)[2]!.evidence.map((e) => e.note).join('; ')).toContain('came back to where the drive had started and stood there 60 s');
    // Longer than the pause that ends a run: no traffic halt here (clause c).
    expect(stops(run('SEG-11-came-back', 'back at the start for 4 min')).map((s) => s.back)).toEqual([undefined, 'start', undefined]);
    for (const name of ['back at the start for 20 s', 'a minute at a light on the way, then the same road back', 'a minute at a light 300 m from the start', 'back near the start, 200 m from it', 'the camera starts mid-road, and the car later stands there']) {
      expect(stops(run('SEG-11-came-back', name)).some((s) => s.back), name).toBe(false);
      expect(trips(run('SEG-11-came-back', name)), name).toHaveLength(1);
    }
  });

  it('SEG-11 c: a halt under N is one trip with evidence and 0.9; at N it is a stop with no review', () => {
    const under = run('SEG-11-traffic-halt', '4 min halt under N');
    expect(trips(under).length).toBe(1);
    expect(trips(under)[0]!.confidence).toBe(0.9);
    const notes = trips(under)[0]!.evidence.map((e) => e.note).join('; ');
    expect(notes).toContain('halt of 4 min 0 s');
    expect(trips(under)[0]!.distance!.value).toBeCloseTo(6000, 0);
    const at = run('SEG-11-traffic-halt', '5 min halt at N');
    expect(trips(at).length).toBe(2);
    expect(trips(at).reduce((m, t) => m + t.distance!.value, 0)).toBeCloseTo(6000, 0);
    expect(reviewsOf(at)).toEqual([]);
  });

  it('SEG-12 a, VEH-04 a: an edge drive answered "own car" carries the answer and goes to a VEH-04 review, never silently to taxi', () => {
    const items = run('SEG-12-edge-drive', 'own car');
    const t = trips(items)[0]!;
    expect(t.evidence.filter((e) => e.rule === 'SEG-12').map((e) => e.note)).toEqual(['the user answered the question about this drive']);
    const v = { id: 'a', name: 'Car', ownership: 'owned' as const, inService: null, line34: null, line35: null, line36: null };
    const periods = [{ id: 'p1', vehicle: 'a', first: '2026-01-01', last: '2026-01-02' }, { id: 'p2', vehicle: 'a', first: '2026-01-10', last: null }];
    const r = assignVehicles(items, { vehicles: [v], periods, defaults: [] }, { timeZone: 'UTC', orderTimes: [], blocks: [], dashcam: [] });
    expect(trips(r.items)[0]).toMatchObject({ mode: 'drive' });
    expect(trips(r.items)[0]!.reviews.map((q) => q.rule)).toContain('VEH-04');
    expect(trips(run('SEG-12-edge-drive', 'straddling drive awaits'))[0]!.evidence.some((e) => e.rule === 'SEG-12' && e.note.startsWith('the user answered'))).toBe(false);
  });

  it('SEG-12 a: a straddling drive awaits, and each answer sets its mode', () => {
    const t = trips(run('SEG-12-edge-drive', 'straddling drive awaits'))[0]!;
    expect(t.awaiting).toBe('SEG-12');
    expect(trips(run('SEG-12-edge-drive', 'own car'))[0]).toMatchObject({ awaiting: null, mode: 'drive' });
    expect(trips(run('SEG-12-edge-drive', 'taxi'))[0]).toMatchObject({ awaiting: null, mode: 'taxi' });
    expect(trips(run('SEG-12-edge-drive', '2 min overhang cut'))[0]!.end).toBe(at(10));
  });

  it('SEG-12 b: a long Google drive with the car standing makes no trip and asks', () => {
    const items = run('SEG-12-not-moved-drive', '14 mi over 40 m');
    expect(trips(items)).toEqual([]);
    expect(reviewsOf(items)).toEqual(['SEG-12']);
    expect(trips(run('SEG-12-not-moved-drive', 'own car'))[0]!.mode).toBe('drive');
  });

  it('SEG-12 c: an answered drive over standing becomes a stretch with the answered mode', () => {
    expect(trips(run('SEG-12-standing-drive', 'taxi'))[0]!.mode).toBe('taxi');
    expect(trips(run('SEG-12-standing-drive', 'own car'))[0]!.mode).toBe('drive');
  });

  it('SEG-12 c: an answered drive holds its own time; an overlapping drive with no answer adds no miles and keeps its question (issue #344)', () => {
    const F = 'SEG-12-standing-drive';
    const built = (name: string) => trips(run(F, `${name} (issue #344)`)).map((t) => [t.mode, t.start, t.end, t.activities, t.distance === null]);
    expect(built('two overlapping drives, the inner one answered taxi')).toEqual([['taxi', at(25), at(40), [1], true]]);
    expect(built('two overlapping drives, the inner one answered other')).toEqual([['other', at(25), at(40), [1], true]]);
    expect(built('two overlapping drives, the inner one answered own car')).toEqual([['drive', at(25), at(40), [1], false]]);
    // 5 km out and back to where the car stood: the answered drive's own path, nothing of the 8 km drive.
    expect(trips(run(F, 'two overlapping drives, the inner one answered own car (issue #344)'))[0]!.distance!.value / 1000).toBeCloseTo(10, 1);
    const asked = stops(run(F, 'two overlapping drives, the inner one answered taxi (issue #344)'))[0]!;
    expect(asked.reviews.map((r) => [r.rule, r.key.start])).toEqual([['SEG-12', at(20)]]);
    // A drive that a moved silence decides (SEG-13) still counts there, but not over the taxi's standing time.
    expect(built('a drive with no answer into a moved silence overlaps a taxi over standing')).toEqual([['taxi', at(15), at(25), [1], true], ['drive', at(30), at(45), [0], false]]);
    expect(built('own car into a moved silence, a drive with no answer reaches 2 min further in')[0]!.slice(0, 2)).toEqual(['drive', at(12)]);
    expect(trips(run(F, 'own car into a moved silence, a drive with no answer reaches 2 min further in (issue #344)')).flatMap((t) => t.activities)).toEqual([1]);
  });

  it('SEG-12, D-90: overlapping drives with different answers over a standing car count nothing, and each answer is asked about (issue #345)', () => {
    const F = 'SEG-12-standing-drive';
    const items = (name: string) => run(F, `${name} (issue #345)`);
    const asked = (name: string) => items(name).flatMap((i) => i.reviews.filter((r) => r.rule === 'SEG-12').map((r) => [r.key.start, r.key.end, r.about?.kind === 'drives' ? r.about.value.answer : null]));
    for (const [name, long, short] of [['own car and taxi', 'own_car', 'taxi'], ['taxi and own car', 'taxi', 'own_car']] as const) {
      expect(trips(items(`overlapping drives, ${name}`)), name).toEqual([]);
      expect(asked(`overlapping drives, ${name}`), name).toEqual([[at(20), at(50), long], [at(25), at(40), short]]);
    }
    // Answers that agree apply as before.
    expect(trips(items('overlapping drives, both own car')).map((t) => [t.mode, t.start, t.end])).toEqual([['drive', at(20), at(50)]]);
    expect(trips(items('overlapping drives, both taxi')).map((t) => [t.mode, t.start, t.end])).toEqual([['taxi', at(20), at(50)]]);
    expect(trips(items('a third drive apart from the disputed two still counts')).map((t) => [t.start, t.end])).toEqual([[at(5), at(15)]]);
    // Two drives that share 2 min both apply, the later from the earlier one's end (Q3, #351). The taxi covers the move, which waits (Q2).
    const far = items('a disputed taxi reaches far into a moved silence');
    expect(trips(far).map((t) => [t.mode, t.start, t.end, t.activities, t.reviews.map((r) => r.rule)])).toEqual([['other', at(20), at(29), [0], []], ['drive', at(30), at(60), [], ['SEG-12']]]);
    expect(trips(far)[1]!.awaiting).toBe('SEG-12');
    expect(trips(far)[1]!.distance!.value / 1000).toBeCloseTo(2.5, 1);
    expect(asked('a disputed taxi reaches far into a moved silence')).toEqual([[at(30), at(60), null]]);
    // SEG-17 (4): the drive with no answer over the taxi time does not extend the run and is asked about; the two answers share 2 min and both apply (Q3).
    const covering = 'a drive with no answer from the run covers a disputed one';
    expect(trips(items(covering)).map((t) => [t.mode, t.start, t.end])).toEqual([['drive', at(0), at(20)], ['taxi', at(22), at(30)], ['drive', at(30), at(45)]]);
    expect(asked(covering)).toEqual([[at(15), at(35), null]]);
    // "A taxi" against "another vehicle" differ too: no miles are at stake, but both are asked about (SEG-17 (3)).
    expect(trips(items('taxi and other in a silence the car did not move across'))).toEqual([]);
    expect(asked('taxi and other in a silence the car did not move across').map((x) => x[2]).sort()).toEqual(['other', 'taxi']);
    // Across a silence the car did move: its 3 km drive waits, because the answer over it is disputed (Q1).
    for (const name of ['own car into a moved silence, a taxi overlaps it over standing', 'taxi into a moved silence, own car overlaps it over standing']) {
      expect(trips(items(name)).map((t) => [t.awaiting, t.start >= at(30), Math.round(t.distance!.value / 100) / 10]), name).toEqual([['SEG-12', true, 3]]);
    }
  });

  it('SEG-12, D-91: a disputed answer at the edge of dashcam time counts nothing on either side of the edge (issue #349)', () => {
    const items = (name: string) => run('SEG-12-edge-drive', `${name} (issue #349)`);
    const built = (name: string) => trips(items(name)).map((t) => [t.mode, t.start, t.end, t.awaiting]);
    const asked = (name: string) => items(name).flatMap((i) => i.reviews.filter((r) => r.rule === 'SEG-12').map((r) => [i.kind, r.key.start, r.key.end, r.about?.kind === 'drives' ? r.about.value.answer : null]));
    const waits = ['drive', at(-10), at(0), 'SEG-12'];
    for (const [name, edge, inner] of [['edge own car, inner taxi', 'own_car', 'taxi'], ['edge taxi, inner own car', 'taxi', 'own_car']] as const) {
      expect(built(name), name).toEqual([waits]);
      expect(asked(name), name).toEqual([['trip', at(-10), at(20), edge], ['stop', at(5), at(15), inner]]);
    }
    expect(built('right edge own car, inner taxi')).toEqual([['drive', at(60), at(70), 'SEG-12']]);
    expect(built('both at the edge')).toEqual([waits]);
    expect(built('the other drive is before the camera')).toEqual([waits]);
    expect(asked('the other drive is before the camera').map((x) => x[0])).toEqual(['trip', 'trip']);
    expect(built('edge drive over the whole range')).toEqual([waits, ['drive', at(20), at(30), 'SEG-12']]);
    // A run that only one of the two drives reaches follows that one's answer (Q6, #407).
    expect(built('edge own car reaches the run')).toEqual([waits, ['drive', at(15), at(25), null]]);
    expect(built('edge taxi reaches the run')).toEqual([waits, ['taxi', at(15), at(25), null]]);
    // The two drives share 1 min: both answers apply, the later drive from the earlier one's end (Q3, #351).
    expect(built('the edge drive is cut off at 2 min')).toEqual([['drive', at(-10), at(0), null], ['taxi', at(2), at(12), null]]);
    expect(built('the same answer')).toEqual([['drive', at(-10), at(20), null]]);
    // An answer nobody disputes still applies under the waiting drive.
    expect(built('a third drive inside the disputed one')[1]).toEqual(['drive', at(-8), at(-2), null]);
    // No miles come back through a drive cut off at the edge, a drive with no answer, or a third answer; every answer is asked about.
    for (const [name, answers] of [
      ['2 min over the left edge, a taxi before the camera', 2], ['2 min over the right edge, a taxi after the camera', 2], ['two drives cut off at the edge, a third own car', 3],
      ['a drive with no answer under the disputed one', 3], ['a disputed taxi over a third drive', 3],
    ] as const) {
      expect(trips(items(name)).filter((t) => t.awaiting !== 'SEG-12'), name).toEqual([]);
      expect(new Set(asked(name).map((x) => x.slice(1).join())).size, name).toBe(answers);
      expect(asked(name), name).toHaveLength(answers);
    }
    // The car's move across a silence waits too (Q1).
    expect(built('into a silence the car moved across')).toEqual([waits, ['drive', at(5), at(30), 'SEG-12']]);
  });

  it('SEG-12, D-92: a disputed answer outside dashcam time counts neither drive and asks about both (issue #355)', () => {
    const items = (name: string) => run('SEG-12-edge-drive', `${name} (issue #355)`);
    const built = (name: string) => trips(items(name)).map((t) => [t.mode, t.start, t.end, t.awaiting]);
    const asked = (name: string) => items(name).flatMap((i) => i.reviews.flatMap((r) => (r.rule === 'SEG-12' && r.about?.kind === 'drives' ? [`${i.kind} ${r.about.value.answer}`] : []))).sort();
    const both = ['trip own_car', 'trip taxi'];
    for (const name of ['both before the camera, own car and taxi', 'both before the camera, taxi and own car', 'no camera record at all', 'a drive with no answer beside them']) {
      expect(built(name), name).toEqual([['drive', at(-10), at(-1), 'SEG-12']]);
      expect(asked(name), name).toEqual(both);
    }
    // A run that only one of the two drives reaches follows that one's answer (Q6, #407).
    for (const [name, mode] of [['into the run at the edge, own car and taxi', 'drive'], ['into the run at the edge, taxi and own car', 'taxi']] as const) {
      expect(built(name), name).toEqual([['drive', at(-10), at(0), 'SEG-12'], [mode, at(0), at(10), null]]);
      expect(asked(name), name).toEqual(both);
    }
    expect(built('between two camera files')[1]).toEqual(['drive', at(8), at(30), 'SEG-12']);
    expect(asked('between two camera files')).toEqual(both);
    expect(built('partly overlapping before the camera')).toEqual([['drive', at(-30), at(-5), 'SEG-12']]);
    expect(asked('partly overlapping before the camera')).toEqual(both);
    // Drives that only touch, or have the same answer, dispute nothing.
    expect(built('touching before the camera')).toEqual([['drive', at(-30), at(-20), null], ['taxi', at(-20), at(-5), null]]);
    expect(built('the same answer before the camera')).toEqual([['drive', at(-10), at(-1), null]]);
  });

  it('SEG-12, D-96: with no camera record a drive with no answer that overlaps a taxi waits and is asked about (issue #376)', () => {
    const items = (name: string) => run('SEG-12-edge-drive', `${name} (issue #376)`);
    const built = (name: string) => trips(items(name)).map((t) => [t.mode, t.start, t.end, t.awaiting]);
    const asked = (name: string) => items(name).flatMap((i) => i.reviews.flatMap((r) => (r.rule === 'SEG-12' && r.about === undefined ? [[i.kind, r.key.start, r.key.end]] : [])));
    const W = 'SEG-12';
    // The taxi has its whole drive; the other one counts nowhere, and its question carries its whole time.
    for (const [name, mode] of [['a taxi inside a drive with no answer', 'taxi'], ['another vehicle inside a drive with no answer', 'other']] as const) {
      expect(built(name), name).toEqual([['drive', at(0), at(20), W], [mode, at(20), at(30), null], ['drive', at(30), at(50), W]]);
      expect(asked(name), name).toEqual([['trip', at(0), at(50)], ['trip', at(0), at(50)]]);
    }
    expect(built('a taxi that starts during a drive with no answer')).toEqual([['drive', at(0), at(20), W], ['taxi', at(20), at(50), null]]);
    // With no time of its own left, the question is on a stop.
    expect(built('a drive with no answer inside a taxi')).toEqual([['taxi', at(0), at(50), null]]);
    expect(asked('a drive with no answer inside a taxi')).toEqual([['stop', at(20), at(30)]]);
    // An own-car answer, or a taxi that only touches the drive, changes nothing.
    expect(built('own car inside a drive with no answer')).toEqual([['drive', at(0), at(50), null]]);
    expect(built('a taxi that only touches a drive with no answer')).toEqual([['drive', at(0), at(30), null], ['taxi', at(30), at(50), null]]);
    // Another drive with no answer does not count the waiting drive's time.
    expect(built('a second drive with no answer beside the waiting one').at(-1)).toEqual(['drive', at(50), at(60), null]);
    expect(built('a disputed taxi inside a drive with no answer')).toEqual([['drive', at(0), at(60), W]]);
    // The run the camera recorded keeps its miles; the drive waits on both sides of a camera file.
    expect(built('past a run at the edge of the camera record')).toEqual([['drive', at(0), at(10), null], ['drive', at(10), at(11), W], ['taxi', at(11), at(20), null], ['drive', at(20), at(30), W]]);
    // Nor does it extend a run back over a silence the car stood in, where only an own-car answer about another drive gives it that time.
    expect(built('a silence before the last run, a taxi past the camera')).toEqual([['drive', at(0), at(10), null], ['drive', at(14), at(19), null], ['drive', at(19), at(45), W], ['taxi', at(45), at(55), null], ['drive', at(55), at(60), W]]);
    expect(built('own car opens the silence before the last run, a taxi past the camera')).toEqual([['drive', at(0), at(19), null], ['drive', at(19), at(45), W], ['taxi', at(45), at(55), null], ['drive', at(55), at(60), W]]);
    // Its distance counts once when a disputed drive cuts it in two.
    expect(trips(items('a disputed taxi inside a drive with no answer'))[0]!.activities).toEqual([0, 1, 2]);
    expect(built('a taxi before a camera file, the drive goes on past it').filter((t) => t[3] === null)).toEqual([['taxi', at(-20), at(-10), null], ['drive', at(2), at(12), null]]);
  });

  it('SEG-12 c: overlapping drives with the same answer are one trip over the time of both (issue #348)', () => {
    const built = (name: string) => trips(run('SEG-12-standing-drive', `${name} (issue #348)`)).map((t) => [t.mode, t.start, t.end, t.activities, t.distance === null ? null : Math.round(t.distance.value / 100) / 10]);
    for (const [answer, mode] of [['own_car', 'drive'], ['taxi', 'taxi'], ['other', 'other']] as const) {
      expect(built(`two drives overlap in part, both ${answer}`).map((t) => t.slice(0, 4)), answer).toEqual([[mode, at(20), at(50), [0, 1]]]);
      expect(built(`a chain of three drives, all ${answer}`).map((t) => t.slice(0, 4)), answer).toEqual([[mode, at(10), at(50), [0, 1, 2]]]);
    }
    // REV-07 (b): each answer keeps its own item.
    expect(trips(run('SEG-12-standing-drive', 'two drives overlap in part, both own_car (issue #348)'))[0]!.reviews.filter((r) => r.rule === 'REV-07').map((r) => r.key.start)).toEqual([at(20), at(30)]);
    // The miles of the shared time count once: the 16 km path, not the sum of the two drives.
    expect(built('one path of 16 km under two own car drives')).toEqual([['drive', at(20), at(50), [0, 1], 16]]);
    // A drive with no time of its own, or a second drive under one answer, adds no item.
    const asked = (name: string) => trips(run('SEG-12-standing-drive', `${name} (issue #348)`)).map((t) => [t.start, t.end, t.reviews.filter((r) => r.rule === 'REV-07').map((r) => [r.key.start, r.key.end])]);
    expect(asked('own car drives that start together, the shorter first')).toEqual([[at(20), at(50), [[at(20), at(50)]]]]);
    expect(asked('one own car answer on two drives a minute apart')).toEqual([[at(20), at(41), [[at(20), at(40)]]]]);
    // At a silence the car moved across: own car is one drive with the move; a taxi stops where the car's own move starts.
    expect(built('two own car drives overlap in part, the later reaches a moved silence').map((t) => t.slice(0, 3))).toEqual([['drive', at(10), at(32)]]);
    expect(built('two taxis overlap in part, the later reaches a moved silence')).toEqual([['taxi', at(10), at(30), [0, 1], null], ['drive', at(30), at(50), [], 3]]);
  });

  it('SEG-17: a shorter answered drive over standing and a longer one with a different answer that reaches a run are both asked about (issue #358)', () => {
    const items = (name: string) => run('SEG-12-standing-drive', `${name} (issue #358)`);
    const built = (name: string) => trips(items(name)).map((t) => [t.mode, t.start, t.end, t.activities]);
    const kept = (name: string) => items(name).flatMap((i) => i.reviews.flatMap((r) => (r.rule === 'REV-07' && r.about?.kind === 'drives' ? [[i.start, r.about.value.answer]] : [])));
    expect(built('a longer own car drive over a run at the edge, a taxi')).toEqual([['drive', at(-20), at(0), [0]], ['drive', at(0), at(10), [0]]]);
    expect(trips(items('a longer own car drive over a run at the edge, a taxi')).map((t) => t.awaiting)).toEqual(['SEG-12', null]);
    // Two answers that differ about drives that share time settle nothing (SEG-17 (3)): the run the own-car drive reaches stays the car's.
    // A shorter own-car drive under a longer taxi or other drive that reaches a run does not count; the run keeps that answer (D-90, D-93, issue #384).
    expect(built('a longer taxi over a run at the edge, an own car drive')).toEqual([['drive', at(-20), at(0), [0]], ['taxi', at(0), at(10), [0]]]);
    expect(trips(items('a longer taxi over a run at the edge, an own car drive')).map((t) => t.awaiting)).toEqual(['SEG-12', null]);
    expect(kept('a longer taxi over a run at the edge, an own car drive')).toEqual([[at(0), 'taxi']]);
    expect(built('a longer own car drive over a run after the standing, a taxi')).toEqual([['drive', at(40), at(50), [0]], ['drive', at(50), at(60), [0]]]);
    expect(built('a longer own car drive inside dashcam time over a run, a taxi')).toEqual([['drive', at(10), at(20), [0]]]);
    // The longer drive's own answer goes to the run, which the camera contradicts (REV-07 c).
    expect(built('a longer taxi inside dashcam time over a run, an own car drive')).toEqual([['taxi', at(10), at(20), [0]]]);
    expect(kept('a longer taxi inside dashcam time over a run, an own car drive')).toEqual([[at(10), 'taxi']]);
    // An own-car drive from before the record and another vehicle's both reach the run: it waits (Q1, #407).
    expect(built('the run keeps the answer of the longer drive').slice(1)).toEqual([['drive', at(0), at(13), [0, 2]]]);
    expect(trips(items('the run keeps the answer of the longer drive'))[1]!.awaiting).toBe('SEG-12');
    expect(kept('the run keeps the answer of the longer drive')).toEqual([]);
    // They share a silence the own-car answer would open: neither has time there (D-90, issue #375).
    expect(built('a longer taxi over a run and a silence the car stood in, an own car drive')).toEqual([['taxi', at(0), at(10), [0]]]);
    expect(kept('a longer taxi over a run and a silence the car stood in, an own car drive')).toEqual([[at(0), 'taxi']]);
    // At a silence's open side the taxi that joins the run keeps its time: it never becomes the car's drive.
    expect(built('a taxi over a run into its open silence, an own car drive after it')).toContainEqual(['taxi', at(20), at(28), [0]]);
    expect(built('a taxi from a run into its open silence inside dashcam time, an own car drive after it')).toContainEqual(['taxi', at(28), at(31), [0]]);
    // The silence its own-car answer opened is still the longer drive's.
    expect(built('a longer own car drive over a run and a silence the car stood in')).toEqual([['drive', at(0), at(10), [0]], ['drive', at(20), at(30), [0]]]);
  });

  it('SEG-12, REV-09: the question about a drive with no answer names its times and what makes the app ask', () => {
    const asked = (file: string, name: string) => [...new Set(run(file, name).flatMap((i) => i.reviews).filter((r) => r.rule === 'SEG-12' && r.about === undefined).map((r) => r.question))];
    const T = '\\d\\d:\\d\\d - \\d\\d:\\d\\d';
    for (const [file, name, why] of [
      ['SEG-12-drive-into-silence', '3 km, no answer', 'the camera saw your car standing'],
      ['SEG-12-drive-into-silence', '0 m, no answer, 4 min into the silence', 'the camera was off and your car did not move'],
      ['SEG-05-short-movement', 'the same split loop, waiting for the SEG-12 answer (issue #321)', 'the camera has no record for part of it'],
      ['SEG-12-standing-drive', 'a drive with no answer from the run covers a disputed one (issue #345)', `you said the drive ${T} at the same time was .+`],
      ['SEG-12-standing-drive', 'drives with no answer from two runs, two disputed answers under them (issue #346)', `(you said the drive ${T} at the same time was .+|your answers about the drives next to it cannot all be right)`],
    ] as const) {
      const got = asked(file, name);
      expect(got.length).toBeGreaterThan(0);
      for (const q of got) expect(q).toMatch(new RegExp(`^Google shows a drive ${T}, but ${why}\\. How did you travel\\?$`));
    }
  });

  it('SEG-12: a question stays when one drive joins the runs on both sides of its halt (issue #346)', () => {
    const items = (name: string) => run('SEG-12-standing-drive', `${name} (issue #346)`);
    const built = (name: string) => trips(items(name)).map((t) => [t.mode, t.start, t.end]);
    const asked = (name: string) => items(name).flatMap((i) => i.reviews.filter((r) => r.rule === 'SEG-12').map((r) => [i.kind, r.key.start, r.key.end, r.about?.kind === 'drives' ? r.about.value.answer : null]));
    const standing = 'own car joins two moved silences to the runs, a drive with no answer over the standing';
    expect(built(standing)).toEqual([['drive', at(0), at(50)]]);
    expect(asked(standing)).toEqual([['stop', at(20), at(30), null]]);
    const opened = 'own car opens a silence between two runs, a drive with no answer in it';
    expect(built(opened)).toEqual([['drive', at(0), at(70)]]);
    expect(asked(opened)).toEqual([['stop', at(35), at(45), null]]);
    expect(asked('own car opens a silence between two runs, two disputed answers in it').map((x) => [x[0], x[3]]).sort()).toEqual([['stop', 'own_car'], ['stop', 'own_car'], ['stop', 'taxi']]); // Q5: the third answer waits too
    // Q5: no drive joins a run over a silence where two answers differ, and each is asked about.
    const under = 'drives with no answer from two runs, two disputed answers under them';
    expect(built(under)).toEqual([['drive', at(0), at(20)], ['drive', at(50), at(70)]]);
    expect(asked(under).sort((x, y) => Number(x[1]) - Number(y[1]))).toEqual([['stop', at(15), at(40), null], ['stop', at(22), at(28), 'own_car'], ['stop', at(25), at(35), 'taxi'], ['stop', at(38), at(60), null]]);
  });

  it('SEG-12 b: an own-car drive over a run that opens a silence disputes a different answer there (D-90, issue #360)', () => {
    const items = (name: string) => run('SEG-12-standing-drive', `${name} (issue #360)`);
    const built = (name: string) => trips(items(name)).map((t) => [t.mode, t.start, t.end, t.awaiting]);
    const asked = (name: string) => items(name).flatMap((i) => i.reviews.flatMap((r) => (r.rule === 'SEG-12' && r.about?.kind === 'drives' ? [[i.kind, i.start, r.about.value.answer]] : [])));
    // Neither answer counts; the run stays the car's drive, and both items are on the stop that holds the silence.
    for (const where of ['in', 'around', 'reaching 2 min into']) {
      const name = `own car over a run and a silence the car stood in, a taxi ${where} the silence`;
      expect(built(name), name).toEqual([['drive', at(0), at(10), null]]);
      expect(asked(name), name).toEqual([['stop', at(10), 'own_car'], ['stop', at(10), 'taxi']]);
    }
    // Drives that share time over the recorded standing settle nothing in the silence either (SEG-17 (3)).
    expect(built('own car over a run and a silence the car stood in, a taxi over the standing before it')).toEqual([['drive', at(0), at(10), null]]);
    // The same answer: nothing is disputed.
    expect(built('own car over a run and a silence the car stood in, a second own car drive in it')).toEqual([['drive', at(0), at(10), null], ['drive', at(20), at(30), null]]);
    // D-91: from before the camera's record the longer drive waits there, and its item is on it.
    const edge = 'own car from before the camera over a run and a silence the car stood in, a taxi in it';
    expect(built(edge)).toEqual([['drive', at(-20), at(0), 'SEG-12'], ['drive', at(0), at(10), null]]);
    expect(asked(edge)).toEqual([['trip', at(-20), 'own_car'], ['stop', at(10), 'taxi']]);
    // At an open side the disputed drive does not extend the run either.
    const open = 'own car from a run into its open silence, a taxi in it';
    expect(built(open)).toEqual([['drive', at(0), at(20), null]]);
    expect(asked(open)).toEqual([['stop', at(20), 'own_car'], ['stop', at(20), 'taxi']]);
  });

  it('SEG-12 b: own car and another answer on drives that both reach a run: the shared silence counts no miles, and the run waits (D-90, Q1, issues #364, #407)', () => {
    const items = (name: string) => run('SEG-12-standing-drive', `${name} (issue #364)`);
    const built = (name: string) => trips(items(name)).map((t) => [t.awaiting ? 'waits' : t.mode, t.start, t.end]);
    const asked = (name: string, rule: string) => items(name).flatMap((i) => i.reviews.flatMap((r) => (r.rule === rule && r.about?.kind === 'drives' ? [[i.kind, i.start, r.about.value.answer]] : [])));
    const both = 'a taxi and an own car drive over a run and a silence the car stood in';
    expect(built(both)).toEqual([['waits', at(0), at(10)]]);
    expect(asked(both, 'SEG-12')).toEqual([['trip', at(0), 'own_car'], ['trip', at(0), 'taxi']]);
    expect(asked(both, 'REV-07')).toEqual([]);
    const other = 'an own car drive and another vehicle over a run and a silence the car stood in';
    expect(built(other)).toEqual([['waits', at(0), at(10)]]);
    expect(asked(other, 'SEG-12')).toEqual([['trip', at(0), 'own_car'], ['trip', at(0), 'other']]);
    // Two runs: each drive has its own, and they share only the silence between.
    expect(built('a taxi over a run into a silence, an own car drive from it over the next run')).toEqual([['taxi', at(0), at(10)], ['drive', at(40), at(60)]]);
    const edge = 'a taxi from before the camera and an own car drive over a run and a silence the car stood in';
    expect(built(edge)).toEqual([['waits', at(-20), at(0)], ['waits', at(0), at(10)]]);
    expect(asked(edge, 'SEG-12').map((x) => x[2]).sort()).toEqual(['own_car', 'taxi']);
    // A taxi that barely reaches the run does not apply to it, and is asked about all the same.
    expect(built('a taxi that reaches 1 min into a run and an own car drive over a silence the car stood in')).toEqual([['drive', at(0), at(10)]]);
    // At a silence's open side the run is not extended over the shared time either.
    const car = (name: string) => trips(items(name)).filter((t) => t.mode === 'drive').map((t) => [t.start, t.end]);
    expect(car('open silence after a run, a taxi from its last minute and own car')).toEqual([[at(0), at(10)]]);
    expect(built('open silence after a run, a taxi from before the camera and own car')).toContainEqual(['waits', at(0), at(10)]);
    expect(car('open silence before a run, a taxi into its first minute and own car')).toEqual([[at(30), at(40)]]);
    expect(built('open silence before a run, a taxi past the camera and own car')).toContainEqual(['waits', at(30), at(40)]);
    expect(built('open silence after a run, a taxi over the run and own car')).toEqual([['waits', at(0), at(10)]]);
    // The drives share time over the standing before the silence: the own-car answer does not open it (SEG-17 (3)).
    expect(built('a taxi over a run that ends before the silence own car opens')).toEqual([['waits', at(0), at(10)]]);
    expect(asked('a taxi over a run that ends before the silence own car opens', 'SEG-12').map((x) => x[2]).sort()).toEqual(['own_car', 'taxi']);
  });

  it('SEG-12 c: an own-car drive over recorded standing does not count under a longer taxi drive that reaches a run (D-90, issue #384)', () => {
    const items = (name: string) => run('SEG-12-standing-drive', `${name} (issue #384)`);
    const built = (name: string) => trips(items(name)).map((t) => [t.mode, t.start, t.end, t.distance === null ? null : Math.round(t.distance.value / 1000)]);
    const asked = (name: string) => items(name).flatMap((i) => i.reviews.flatMap((r) => (r.about?.kind === 'drives' ? [[r.rule, i.kind, i.start, r.about.value.answer]] : [])));
    // Neither answer counts for the standing; both are asked about on the halt's stop, and the run keeps the taxi answer (D-93).
    for (const name of ['own car over standing under a longer taxi from a run']) {
      expect(built(name), name).toEqual([['taxi', at(0), at(20), null]]);
      expect(asked(name).map((x) => x.slice(0, 3)).sort(), name).toEqual([['REV-07', 'trip', at(0)], ['SEG-12', 'stop', at(20)], ['SEG-12', 'stop', at(20)]]);
      expect(asked(name).filter((x) => x[0] === 'SEG-12').map((x) => x[3]).sort(), name).toEqual(['own_car', 'taxi']);
    }
    // Drives that share 2 min: both answers apply (Q3).
    expect(built('own car cut off by a silence under a longer taxi from a run')).toEqual([['taxi', at(0), at(20), null], ['drive', at(45), at(60), 22]]);
    // Each question names its own answer and the other one.
    expect(items('own car over standing under a longer taxi from a run').flatMap((i) => i.reviews.filter((r) => r.rule === 'SEG-12').map((r) => r.question.replace(/\d\d:\d\d - \d\d:\d\d/g, 'T'))).sort())
      .toEqual([['a taxi', 'your own car'], ['your own car', 'a taxi']].map(([x, y]) => `You said the drive T was ${x}, and the drive T at the same time was ${y}. Both cannot be right, so for the time they share neither counts yet. Which one is wrong? The other drive has its own question, at T.`));
    // Both items are on the halt that shows the shared time, not on the stop before the run.
    expect(asked('own car over standing, a longer taxi from a stop before its run').filter((x) => x[0] === 'SEG-12').map((x) => x.slice(1))).toEqual([['stop', at(25), 'taxi'], ['stop', at(25), 'own_car']]);
    // Time shared only in a silence the car moved across that cuts off neither drive: the move waits, with both items, which say
    // that the car moved; the run keeps the taxi answer but the taxi does not take the move (Q1, D-103, issue #393).
    const inMove = 'own car in a moved silence under a longer taxi from a run';
    expect(built(inMove)).toEqual([['taxi', at(0), at(20), null], ['drive', at(20), at(40), 3]]);
    expect(trips(items(inMove))[1]!).toMatchObject({ awaiting: 'SEG-12', confidence: 0.5 });
    expect(asked(inMove).filter((x) => x[0] === 'SEG-12').map((x) => x[3]).sort()).toEqual(['own_car', 'taxi']);
    expect(items(inMove).flatMap((i) => i.reviews.filter((r) => r.rule === 'SEG-12').map((r) => r.question.includes('The camera shows your car moved then')))).toEqual([true, true]);
    expect(items(inMove).flatMap((i) => i.reviews.filter((r) => r.rule === 'SEG-12').map(() => [i.kind, i.start]))).toEqual([['trip', at(20)], ['trip', at(20)]]);
    const intoRun = run('SEG-12-standing-drive', 'own car in a moved silence under a longer taxi into a run (issue #393)');
    expect(trips(intoRun).map((t) => [t.mode, t.start, t.end, t.distance === null ? null : Math.round(t.distance.value / 1000)])).toEqual([['drive', at(20), at(40), 3], ['taxi', at(40), at(60), null]]);
    // An own-car drive anywhere inside the move, not only one that spans it, is about the move.
    const mid = run('SEG-12-standing-drive', 'own car in the middle of a moved silence under a longer taxi from a run (issue #393)');
    expect(trips(mid).map((t) => [t.mode, t.start, t.end])).toEqual([['taxi', at(0), at(20)], ['drive', at(20), at(40)]]);
    // Between two runs both items are on the move that waits.
    const between = run('SEG-12-standing-drive', 'own car in a moved silence between runs, a taxi from before the record (issue #393)');
    expect(between.flatMap((i) => i.reviews.filter((r) => r.rule === 'SEG-12').map(() => [i.kind, i.start]))).toEqual([['trip', at(20)], ['trip', at(20)]]);
    const move = trips(between).find((t) => t.start === at(20))!;
    expect([move.mode, move.awaiting, move.evidence.map((e) => e.rule)]).toEqual(['drive', 'SEG-12', ['SEG-13', 'DIST-06', 'SEG-17']]);
    // A disputed taxi answer does not give the move to the taxi run either.
    const noOwn = run('SEG-12-standing-drive', 'a taxi run, a moved silence, taxi and other disputed over the standing (issue #393)');
    expect(trips(noOwn).map((t) => [t.mode, t.start, t.end])).toEqual([['taxi', at(0), at(20)], ['drive', at(20), at(40)]]);
    // Drives that share 2 min both apply (Q3): the move under the taxi waits, and the own-car drive has only its time and distance outside it (6).
    expect(built('own car cut off by a moved silence under a longer taxi from a run').map((t) => t.slice(0, 3))).toEqual([['taxi', at(0), at(20)], ['drive', at(30), at(45)], ['drive', at(45), at(60)]]);
    // No shared time: both answers apply.
    expect(built('own car over standing after a taxi that ends before it')).toEqual([['taxi', at(0), at(20), null], ['drive', at(30), at(45), 24]]);
  });
  it('SEG-17: a silence where answers differ stays a stop as a whole, also for a third drive (Q5, D-103, issue #385)', () => {
    const items = (name: string) => run('SEG-12-standing-drive', `${name} (issue #385)`);
    const built = (name: string) => trips(items(name)).map((t) => [t.start, t.end, t.awaiting, t.distance === null ? t.mode : Math.round(t.distance.value)]);
    const asked = (name: string) => items(name).flatMap((i) => i.reviews.filter((r) => r.rule === 'SEG-12').map((r) => [i.kind, r.key.start, r.key.end, r.about?.kind === 'drives' ? r.about.value.answer : null]))
      .sort((x, y) => Number(x[1]) - Number(y[1]));
    // A disputed taxi has time in the silence: the own-car answer about another drive there opens nothing. Only the taxi drive reaches the run, so the run is a taxi meanwhile (Q6, #407).
    const before = 'own car opens a silence before a run, a disputed taxi from the silence over the run';
    expect(built(before)[0]).toEqual([at(34), at(44), null, 'taxi']);
    expect(asked(before)).toContainEqual(['stop', at(14), at(20), 'own_car']);
    const after = 'own car opens a silence after a run, a disputed taxi over the run into the silence';
    expect(built(after).slice(1)).toEqual([[at(24), at(34), null, 'taxi']]);
    expect(asked(after)).toContainEqual(['stop', at(47), at(53), 'own_car']);
    // The third answer before, after or right beside the disputed pairs: only the run counts, and every answer is asked about.
    for (const [name, answers] of [['a disputed pair later in it', 3], ['a disputed pair earlier in it', 3], ['two disputed pairs earlier in it', 5]] as const) {
      expect(built(`own car opens a silence, ${name}`), name).toEqual([[at(60), at(70), null, 6000]]);
      expect(asked(`own car opens a silence, ${name}`), name).toHaveLength(answers);
    }
    const far = 'own car opens a silence where a disputed pair ends far away';
    expect(built(far)).toEqual([[at(60), at(70), null, 6000]]);
    // The third answer's question says what it waits for.
    expect(items(far).flatMap((i) => i.reviews.filter((r) => r.question.includes('answers about other drives around that time')).map((r) => r.key.start))).toEqual([at(40)]);
    // A drive with no answer there counts nothing and is asked about.
    const unanswered = 'own car opens a silence, a disputed pair cuts off a drive with no answer into the run';
    expect(built(unanswered)).toEqual([[at(60), at(70), null, 6000]]);
    expect(asked(unanswered)).toContainEqual(['stop', at(50), at(65), null]);
    const inside = trips(run('SEG-12-standing-drive', 'own car opens a silence between two runs, two disputed answers in it (issue #346)'));
    expect(inside.map((t) => [t.start, t.end, Math.round(t.distance!.value)])).toEqual([[at(0), at(20), 12000], [at(50), at(70), 12000]]);
  });

  it('SEG-17: each place by each answer, and the 2 min limit on both sides (design 0067, table)', () => {
    const shown = (name: string) => {
      const items = run('SEG-17-places', name);
      const asked = items.flatMap((i) => i.reviews.filter((r) => r.rule === 'SEG-12' || r.rule === 'REV-07').map((r) => `${r.rule} ${r.about?.kind === 'drives' ? r.about.value.answer : 'no answer'}`)).sort();
      return [trips(items).map((t) => `${t.mode}${t.awaiting ? ' waits' : ''} ${(t.start - at(0)) / 60_000} to ${(t.end - at(0)) / 60_000}`), asked];
    };
    const both = ['SEG-12 own_car', 'SEG-12 taxi'];
    const table: [string, string[], string[]][] = [
      ['standing, own_car', ['drive 20 to 40'], ['REV-07 own_car']], ['standing, taxi', ['taxi 20 to 40'], []], ['standing, other', ['other 20 to 40'], []],
      ['standing, answers differ over 3 min', [], both], ['standing, answers differ over 2 min', ['drive 20 to 32', 'taxi 32 to 45'], ['REV-07 own_car']],
      ['silence, no answer', [], ['SEG-12 no answer']], ['silence, own_car', ['drive 20 to 40'], []], ['silence, taxi', [], []], ['silence, other', [], []],
      ['silence, answers differ over 3 min', [], both], ['silence, answers differ over 2 min', ['drive 20 to 32', 'taxi 32 to 45'], []],
      ['outside, no answer', ['drive -40 to -20'], []], ['outside, own_car', ['drive -40 to -20'], []], ['outside, taxi', ['taxi -40 to -20'], []], ['outside, other', ['other -40 to -20'], []],
      ['outside, answers differ over 3 min', ['drive waits -40 to -15'], both], ['outside, answers differ over 2 min', ['drive -40 to -28', 'taxi -28 to -15'], []],
      // A recorded drive: the taxi answers decide it when they cover half or more, together (Q4); it waits when drives whose answers differ both reach it (Q1).
      ['recorded drive, no answer', ['drive 10 to 50'], []], ['recorded drive, own_car', ['drive 10 to 50'], []],
      ['recorded drive, a taxi over half', ['taxi 10 to 50'], ['REV-07 taxi']], ['recorded drive, a taxi over less than half', ['drive 10 to 50'], ['REV-07 taxi']],
      ['recorded drive, two taxis over half together', ['taxi 10 to 50'], ['REV-07 taxi']],
      ['recorded drive, a taxi over less than half, own car over more', ['drive 10 to 50'], []], ['recorded drive, a taxi over less than half, own car over less', ['drive 10 to 50'], ['REV-07 taxi']],
      ['recorded drive, answers differ over 3 min', ['drive waits 10 to 50'], both], ['recorded drive, answers differ over 2 min', ['drive 10 to 50'], []],
      // "A taxi" against "another vehicle" never makes it wait: the later answer gives the mode, and the app asks which.
      ['recorded drive, a taxi and another vehicle over the same time', ['other 10 to 50'], ['REV-07 other', 'SEG-12 other', 'SEG-12 taxi']],
      ['recorded drive, a taxi, then another vehicle', ['other 10 to 50'], ['REV-07 other', 'REV-07 taxi']],
      // A traffic halt next to a recorded drive that waits is part of that drive.
      ['answers differ on a recorded drive, the next one after a traffic halt has no answer', ['drive waits 5 to 19', 'drive 19 to 29'], both],
      ['answers differ on two recorded drives with a traffic halt between', ['drive waits 5 to 29'], both],
      // The move waits for the disputed taxi, and the drive with no answer beside it is asked about.
      ['a taxi beside a no answer drive on a recorded drive and a move, own car differs on the recorded drive', ['drive waits -14 to 0', 'drive waits 0 to 9', 'drive waits 9 to 24', 'drive 24 to 37'], ['SEG-12 no answer', 'SEG-12 own_car', 'SEG-12 own_car', 'SEG-12 taxi', 'SEG-12 taxi']],
      // A move: it counts with no answer or an own-car answer; it waits for a taxi answer and for answers that differ (Q1, Q2).
      ['move, no answer', ['drive 21 to 39'], []], ['move, own_car', ['drive 21 to 39'], []],
      ['move, taxi (issue #400)', ['drive waits 20 to 40'], ['SEG-12 no answer']], ['move, other', ['drive waits 20 to 40'], ['SEG-12 no answer']],
      ['move, answers differ, own car the longer (issue #350)', ['drive waits 30 to 70'], both], ['move, answers differ, taxi the longer (issue #350)', ['drive waits 30 to 70'], both],
      ['move between two runs, answers differ, own car in its middle (issue #402)', ['taxi 10 to 40', 'drive waits 40 to 60', 'drive 60 to 120'], ['REV-07 taxi', ...both]],
      // 2 min or less has no say (Q3), unless it is over half of the move.
      ['move between two runs, 12 s of a taxi (issue #401)', ['drive 10 to 120'], []],
      ['move between two runs, 2 min of a taxi', ['taxi 0 to 20', 'drive 20 to 40', 'drive 40 to 60'], ['REV-07 taxi']],
      ['move between two runs, 3 min of a taxi', ['taxi 0 to 20', 'drive waits 20 to 40', 'drive 40 to 60'], ['REV-07 taxi', 'SEG-12 no answer']],
      ['short move of 2 min, a taxi over all of it', ['drive waits 20 to 22', 'taxi 22 to 30'], ['SEG-12 no answer']],
      // An undisputed answer about the move itself settles it.
      ['move, an answer about the move itself, taxi', ['taxi 20 to 40'], []], ['move, a taxi and the user answered the move as own car', ['drive 20 to 40'], []],
      // Each way to or from a Google stop is decided on its own; one of at most 150 m is the stop's.
      ['move with a Google stop, a taxi on the way to it', ['drive waits 20 to 35', 'drive 60 to 80'], ['SEG-12 no answer']],
      ['move with a Google stop, a taxi on the way from it', ['drive waits 60 to 80'], ['SEG-12 no answer']],
      ['move, at most 150 m from the Google stop to a run, a taxi over it', ['drive 10 to 14', 'drive 30 to 40'], []],
      // Beside another drive of the car nothing waits but the drives whose answers differ.
      ['move, a taxi, then an own car drive', ['drive 0 to 20', 'taxi 21 to 28', 'drive 28 to 30', 'drive 30 to 60'], []],
      ['move, a taxi, then a drive with no answer', ['taxi 21 to 28', 'drive 28 to 30', 'drive 30 to 39'], []],
      ['move, answers differ, then an own car drive', ['drive waits 22 to 34', 'drive 34 to 40', 'drive 40 to 58'], both],
      // (4): a drive with no answer that shares time with the taxi is not the car's, and is asked about.
      ['move, no answer beside a taxi', ['drive waits 20 to 40'], ['SEG-12 no answer', 'SEG-12 no answer']],
      // A move whose only recorded neighbor is a taxi is part of that trip.
      ['move between a taxi run and standing, a taxi over both', ['taxi 0 to 40'], ['REV-07 taxi']],
      // Issue #352: no drive without time.
      ['three silences, answered drives of every kind (issue #352)', ['drive waits 0 to 28', 'drive waits 28.5 to 40.5', 'drive 52 to 62'], ['SEG-12 no answer', 'SEG-12 other', 'SEG-12 own_car', 'SEG-12 own_car']],
      ['two taxis inside an own car drive over two recorded drives and a silence (issue #352)', ['drive waits 10 to 40', 'drive waits 60 to 120'], ['SEG-12 own_car', 'SEG-12 own_car', 'SEG-12 taxi', 'SEG-12 taxi']],
      // Issue #351: both answers are true; the later drive starts where the earlier one ends.
      ['standing, answers differ over 12 s, the taxi later (issue #351)', ['drive 20 to 30', 'taxi 30 to 50'], ['REV-07 own_car']],
      ['standing, answers differ over 12 s, the taxi first (issue #351)', ['taxi 20 to 30', 'drive 30 to 50'], ['REV-07 own_car']],
      // The shorter drive would have no time left, so the two share time.
      ['standing, a drive of 2 min inside one with a different answer', [], both],
      // (4): a drive with no answer beside a taxi.
      ['outside, no answer beside 3 min of a taxi', ['drive waits -40 to -31', 'taxi -31 to -15'], ['SEG-12 no answer']],
      ['outside, no answer beside 2 min of a taxi', ['drive -40 to -28', 'taxi -28 to -15'], []],
      ['silence after a run, no answer beside 3 min of a taxi', ['drive 2 to 12'], ['SEG-12 no answer']],
      ['silence after a run, no answer beside 2 min of a taxi', ['drive 2 to 25'], []],
      // Q5: the third drive waits as a whole, also its time over the recorded standing.
      ['answers differ in a silence, a third own car drive also over standing', [], ['SEG-12 own_car', ...both]],
      // Its time outside the record counts, and it takes nothing from the silence nor extends a recorded drive.
      ['answers differ in a silence, a third own car drive from before the record', ['drive -10 to 0'], ['SEG-12 own_car', ...both]],
      ['answers differ in a silence, a third own car drive past the record', ['drive 50 to 60'], ['SEG-12 own_car', ...both]],
      ['answers differ in a silence after a run, a third own car drive from the silence before it', ['drive 15 to 25'], ['SEG-12 own_car', ...both]],
      ['answers differ in a silence, a third own car drive half in it', ['drive 18.5 to 20'], ['REV-07 own_car', ...both]],
      // Both apply, so the taxi has no item about the move.
      ['own car and a later taxi share about 1 min in a move', ['drive -3 to 23.3', 'taxi 23.3 to 40'], []],
      // (7): an own-car drive that takes time at an edge does not hide the question about a drive with no answer there, and a waiting drive does not hide an own-car answer (issue #356).
      ['an own car drive at the edge over a drive with no answer (issue #356)', ['drive -10 to 20'], ['SEG-12 no answer']],
      ['an own car drive past the end of the record over a drive with no answer (issue #356)', ['drive 40 to 75'], ['SEG-12 no answer']],
      ['an own car drive at the edge over a drive with no answer that crosses it too (issue #356)', ['drive -15 to 20'], ['SEG-12 no answer']],
      ['an own car drive at the edge over a drive with no answer in a silence (issue #356)', ['drive -10 to 30'], ['SEG-12 no answer']],
      ['an own car drive at the edge over a short drive with no answer in a silence (issue #356)', ['drive -10 to 30'], []],
      ['a drive with no answer at the edge over a taxi (issue #356)', ['drive waits -10 to 5', 'taxi 5 to 15', 'drive waits 15 to 20'], ['SEG-12 no answer', 'SEG-12 no answer']],
      ['a drive with no answer at the edge over an own car drive (issue #356)', ['drive waits -10 to 20'], ['SEG-12 no answer', 'SEG-12 own_car']],
      // (7): a short taxi beside a move keeps its trip, and every answer about a recorded drive that waits is asked about.
      ['a short taxi in a move, a drive with no answer after it (issue #409)', ['drive 0 to 10', 'taxi 10 to 14', 'drive 14 to 30'], []],
      ['answers differ on a recorded drive, another taxi and another own car drive on it (issue #409)', ['drive waits 10 to 70'], ['SEG-12 own_car', 'SEG-12 own_car', 'SEG-12 taxi', 'SEG-12 taxi']],
      ['an own car drive over standing into the first 2 min of a recorded drive that is a taxi (issue #409)', ['taxi 22 to 46'], ['REV-07 taxi', 'SEG-12 own_car']],
      // A counted drive that an own-car drive only touches is not its own: the answer still has its item.
      ['an own car drive from a recorded drive that is a taxi into another own car drive (issue #409)', ['taxi 10 to 30', 'drive 44 to 55'], ['REV-07 own_car', 'REV-07 taxi', 'SEG-12 own_car']],
      ['an own car drive under a drive with no answer, 2 min into a recorded drive (issue #409)', ['drive waits -10 to 29', 'drive 34 to 61'], ['SEG-12 no answer', 'SEG-12 own_car']],
      ['answers differ on a recorded drive, an own car drive from its last 2 min (issue #409)', ['drive waits 10 to 30'], ['SEG-12 own_car', 'SEG-12 own_car', 'SEG-12 taxi']],
      ['no answer beside a taxi in a silence the car did not move across, under 0.5 mi (issue #409)', ['drive 30 to 50'], ['SEG-12 no answer']],
      // An edge drive with no say in a silence leaves it to the answer there.
      ['a taxi from before the record, 2 min into a silence with an own car drive', ['taxi -20 to 4', 'drive 10 to 30'], []],
    ];
    for (const [name, built, asked] of table) expect(shown(name), name).toEqual([built, asked]);
    // What the item says stands against the answer: a drive with no answer, or answers that differ.
    const says = (name: string) => run('SEG-17-places', `${name} (issue #409)`).flatMap((i) => i.reviews.map((r) => r.question));
    expect(says('an own car drive under a drive with no answer, 2 min into a recorded drive')[1]).toMatch(/another drive at the same time still waits for your answer, so this one does not count yet\. First answer the question about \d\d:\d\d - \d\d:\d\d\.$/);
    expect(says('answers differ on a recorded drive, an own car drive from its last 2 min')[2]).toMatch(/your answers about other drives around that time cannot all be right, so this one does not count yet\. First answer the questions about \d\d:\d\d - \d\d:\d\d and /);
    // (6): miles count once. The move waits with its 3 km, and the own-car drive that reaches it by 2 min has only its distance after it, before and after the user answers the move.
    const reach = (name: string) => trips(run('SEG-17-places', `move, an own car drive reaches it by 2 min, a taxi has the rest${name}`)).map((t) => [t.awaiting, t.start, Math.round(t.distance!.value)]);
    expect(reach('')).toEqual([['SEG-12', at(20), 3000], [null, at(35), 353]]);
    expect(reach(', the user answered the move as own car')).toEqual([[null, at(20), 3000], [null, at(35), 353]]);
    // A counted drive that starts inside a waiting one starts where it was itself: of the 2 km the car moved 1600 m count, and the rest waits (300 m of it were the taxi's in the second case).
    const inside = (name: string) => trips(run('SEG-17-places', name)).map((t) => [t.mode === 'drive' ? t.awaiting : t.mode, t.start, t.distance && Math.round(t.distance.value)]);
    expect(inside('move, answers differ, a second own car drive starts inside the disputed one')).toEqual([['SEG-12', at(0), 6000], ['SEG-12', at(10), 400], [null, at(14), 1600]]);
    expect(inside('move, an own car drive starts inside a drive with no answer beside a taxi')).toEqual([[null, at(0), 6000], ['taxi', at(10), null], ['SEG-12', at(13), 100], [null, at(14), 1600]]);
  });

  it('SEG-17 (7): answers that differ about a move are asked about, also when the taxi drive only touches a recorded drive (issue #407)', () => {
    const items = run('SEG-17-places', 'answers differ in a move, the taxi from the last minute of a recorded drive');
    expect(items.flatMap((i) => i.reviews.flatMap((r) => (r.about?.kind === 'drives' ? [r.about.value.answer] : []))).sort()).toEqual(['own_car', 'taxi']);
    expect(trips(items).map((t) => [t.awaiting, t.start, t.end])).toEqual([[null, at(5), at(15)], ['SEG-12', at(15), at(35)], [null, at(35), at(45)]]);
  });

  it('REV-07 (c), OUT-05: every piece of a questioned recorded drive that an order splits keeps the item (issue #407)', () => {
    const pieces = trips(run('SEG-17-places', 'a taxi over less than half of a recorded drive that an order splits'));
    expect(pieces.map((t) => [t.mode, t.start, t.end, t.reviews.filter((r) => r.rule === 'REV-07').length])).toEqual([['drive', at(5), at(12), 1], ['drive', at(12), at(16), 1], ['drive', at(16), at(45), 1]]);
  });

  it('SEG-17 (5), (7): over all cases a recorded drive counts only where its answers let it, and each answer that does not apply to it has an item', () => {
    for (const c of all.filter((x) => x.drives?.length)) {
      const input = expandDay(c);
      const { items, runs } = buildTimeline(input);
      const drives = input.facts.activities.flatMap((a) => {
        const answer = a.mode === 'IN_PASSENGER_VEHICLE' ? input.answers.drives.find((d) => d.start === a.start && d.end === a.end) : undefined;
        return answer ? [{ a, answer }] : [];
      });
      const shared = (x: { start: number; end: number }, y: { start: number; end: number }) => Math.min(x.end, y.end) - Math.max(x.start, y.start);
      const asked = (d: unknown) => items.some((i) => i.reviews.some((r) => r.about?.value === d));
      for (const r of runs) {
        const trip = trips(items).find((t) => t.start <= r.start && t.end >= r.end);
        if (!trip) continue; // cut by another camera period
        const counts = trip.mode === 'drive' && trip.awaiting === null;
        const on = drives.filter(({ a }) => shared(a, r) > 2 * 60_000);
        const own = on.filter(({ answer }) => answer.answer === 'own_car'), taxi = on.filter(({ answer }) => answer.answer !== 'own_car');
        for (const o of own) for (const t of taxi) if (shared(o.a, t.a) > 2 * 60_000) {
          expect(trip.awaiting, c.name).toBe('SEG-12');
          expect([asked(o.answer), asked(t.answer)], c.name).toEqual([true, true]);
        }
        for (const t of taxi) {
          if (2 * shared(t.a, r) >= r.end - r.start) expect(counts, c.name).toBe(false);
          else if (counts && own.length === 0 && !t.answer.keptFacts) expect(asked(t.answer), c.name).toBe(true);
        }
      }
    }
  });

  it('SEG-17 (3), (7): over all cases no counted drive covers time where answers differ, and no own-car answer disappears without an item', () => {
    // SEG-05 absorbs the pieces of this drive and carries their distance (issue #324); and a counted drive with no answer that holds an own-car drive is the car's too.
    const known = /issue #324|own car inside a drive with no answer \(issue #376\)/;
    for (const c of all.filter((x) => x.drives?.length)) {
      const input = expandDay(c);
      const { items, runs, silences } = buildTimeline(input);
      const drives = input.facts.activities.flatMap((a, idx) => {
        const answer = a.mode === 'IN_PASSENGER_VEHICLE' ? input.answers.drives.find((d) => d.start === a.start && d.end === a.end) : undefined;
        return answer ? [{ a, idx, answer }] : [];
      });
      const shared = (x: { start: number; end: number }, y: { start: number; end: number }) => Math.min(x.end, y.end) - Math.max(x.start, y.start);
      const counted = trips(items).filter((t) => t.mode === 'drive' && t.awaiting === null);
      const moves = silences.filter((s) => (s.meters ?? 0) > 150);
      const cutOff = (s: (typeof silences)[number], a: { start: number; end: number }) => (!s.open[0] && a.start < s.start && a.end <= s.start + 3 * 60_000) || (!s.open[1] && a.end > s.end && a.start >= s.end - 3 * 60_000);
      const minutes = 2 * 60_000;
      // (e): no counted drive takes more than 2 min of a move that a taxi or other answer covers, unless the user answered the move itself.
      for (const s of moves) for (const x of drives) {
        if (x.answer.answer === 'own_car' || cutOff(s, x.a) || shared(s, x.a) <= minutes) continue;
        const over = { start: Math.max(s.start, x.a.start), end: Math.min(s.end, x.a.end) };
        const itself = input.answers.drives.some((d) => d.answer === 'own_car' && Math.abs(d.end - s.end) <= minutes && d.start <= over.start + minutes && !input.facts.activities.some((a) => a.start === d.start && a.end === d.end));
        if (!itself) expect(counted.filter((t) => shared(t, over) > minutes), `${c.name}: a move under ${x.answer.answer}`).toEqual([]);
      }
      for (const x of drives) {
        const asked = items.some((i) => i.reviews.some((r) => r.about?.kind === 'drives' && r.about.value === x.answer));
        for (const y of drives) {
          if (x.answer.answer === y.answer.answer || shared(x.a, y.a) <= 2 * 60_000) continue;
          const both = { start: Math.max(x.a.start, y.a.start), end: Math.min(x.a.end, y.a.end) };
          expect(asked, `${c.name}: ${x.answer.answer}`).toBe(true);
          if (runs.some((m) => shared(m, both) > 0)) continue; // a recorded drive (tested above)
          expect(counted.filter((t) => shared(t, both) > 0), c.name).toEqual([]);
        }
        // Q5: an answer whose item says that it waits adds nothing in a silence the car did not move across.
        if (items.some((i) => i.reviews.some((r) => r.about?.value === x.answer && r.question.includes('answers about other drives around that time')))) {
          const still = silences.filter((s) => (s.meters ?? 0) <= 150).map((s) => ({ start: Math.max(s.start, x.a.start), end: Math.min(s.end, x.a.end) }));
          expect(still.filter((s) => s.end > s.start && counted.some((t) => shared(t, s) > 0)), c.name).toEqual([]);
        }
        const applied = counted.some((t) => t.activities.includes(x.idx)) || drives.some((y) => y !== x && y.answer.answer === 'own_car' && y.a.start <= x.a.start && y.a.end >= x.a.end);
        if (x.answer.answer === 'own_car' && !known.test(c.name)) expect(asked || applied, `${c.name}: own car dropped`).toBe(true);
      }
    }
  });

  it('SEG-17 (7): over all cases an item about an answer or a drive is never on a trip that counts, nor twice where nothing waits', () => {
    for (const c of all.filter((x) => x.drives?.length)) {
      const { items } = build(c);
      const on = new Map<string, Item[]>();
      for (const i of items) for (const r of i.reviews) if (r.rule === 'SEG-12') {
        const key = `${r.about?.kind === 'drives' ? r.about.value.answer : 'no answer'} ${r.key.start} ${r.key.end}`;
        on.set(key, [...(on.get(key) ?? []), i]);
      }
      for (const [key, where] of on) {
        expect(where.filter((i) => i.kind === 'trip' && i.awaiting === null), `${c.name}: ${key}`).toEqual([]);
        // On every trip that waits for it, or on one stop.
        if (where.some((i) => i.kind === 'stop')) expect(where, `${c.name}: ${key}`).toHaveLength(1);
      }
    }
  });

  it('SEG-12 b: an own-car drive that reaches no run counts no silence time it shares with a taxi drive over a run (D-90, issue #375)', () => {
    const items = (name: string) => run('SEG-12-standing-drive', `${name} (issue #375)`);
    const built = (name: string) => trips(items(name)).map((t) => [t.mode, t.start, t.end, t.awaiting]);
    const asked = (name: string, rule: string) => items(name).flatMap((i) => i.reviews.flatMap((r) => (r.rule === rule && r.about?.kind === 'drives' ? [[i.kind, i.start, r.about.value.answer]] : [])));
    const both = [['stop', at(0), 'own_car'], ['stop', at(0), 'taxi']];
    // The silence stays a stop with both questions; the run keeps the taxi answer, also when the taxi drive ends inside the record.
    const past = 'own car in an open silence, a taxi over the next run past the camera';
    // Outside the record the disputed taxi drive waits, with its item there.
    expect(built(past)).toEqual([['taxi', at(30), at(40), null], ['drive', at(40), at(45), 'SEG-12']]);
    expect(asked(past, 'SEG-12')).toEqual([['stop', at(0), 'own_car'], ['trip', at(40), 'taxi']]);
    expect(asked(past, 'REV-07')).toEqual([['trip', at(30), 'taxi']]);
    const inside = 'own car in an open silence, a taxi over the next run inside dashcam time';
    expect(built(inside)).toEqual([['taxi', at(30), at(40), null]]);
    expect(asked(inside, 'SEG-12')).toEqual(both);
    const two = 'own car over two silences, two taxis over the next run';
    expect(built(two)).toEqual([['taxi', at(39), at(50), null], ['drive', at(50), at(56), 'SEG-12']]);
    expect(asked(two, 'SEG-12')).toEqual([['stop', at(0), 'own_car'], ['trip', at(50), 'taxi']]); // the second taxi shares 2 min: not disputed (Q3)
    // From before the camera's record the own-car drive waits there (D-91).
    const early = 'own car from before the camera into an open silence, a taxi over the next run';
    expect(built(early)).toEqual([['drive', at(-5), at(0), 'SEG-12'], ['taxi', at(30), at(40), null]]);
    expect(asked(early, 'SEG-12')).toEqual([['trip', at(-5), 'own_car'], ['stop', at(0), 'taxi']]);
    // D-93 needs both drives over a run: here the run the taxi covers only 4 min of stays the car's (D-95).
    const part = 'own car in a silence between two runs, a taxi from the end of one over the other past the camera';
    expect(built(part)).toEqual([['drive', at(0), at(20), null], ['taxi', at(40), at(50), null], ['drive', at(50), at(60), 'SEG-12']]);
    expect(asked(part, 'SEG-12').map((x) => x[2])).toEqual(['own_car', 'taxi']);
    expect(asked(part, 'REV-07')).toEqual([['trip', at(0), 'taxi'], ['trip', at(40), 'taxi']]);
    // The first taxi shares 2 min with the own-car drive (Q3); the other vehicle differs about the move, which waits.
    const third = 'own car over two silences, a taxi over the run before, another vehicle in the silence the car moved across';
    expect(asked(third, 'SEG-12')).toEqual([['trip', at(25), 'own_car'], ['trip', at(25), 'other']]);
    // No shared time: both answers apply.
    expect(built('own car in an open silence that ends before the taxi over the next run')).toEqual([['drive', at(5), at(20), null], ['taxi', at(20), at(30), null], ['taxi', at(30), at(40), null]]);
  });

  it('SEG-13 b: a taxi answer that does not apply to a run does not extend it over a silence as car miles (D-47, issue #370)', () => {
    const built = (name: string) => trips(run('SEG-12-standing-drive', `${name} (issue #370)`)).map((t) => [t.mode, t.start, t.end, t.distance === null ? null : Math.round(t.distance.value / 100) / 10]);
    // The run keeps its own 6 km; the silence stays the stop's.
    expect(built('open silence after a run, a taxi from its last minute')).toEqual([['drive', at(0), at(10), 6]]);
    expect(built('open silence after a run, a taxi from before the camera')).toEqual([['taxi', at(-20), at(0), null], ['taxi', at(0), at(30), null]]);
    expect(built('open silence before a run, a taxi into its first minute')).toEqual([['drive', at(30), at(40), 6]]);
    expect(built('open silence before a run, a taxi past the camera')).toEqual([['taxi', at(15), at(40), null], ['taxi', at(40), at(75), null]]);
    expect(built('open silence before a run, a taxi into the run and a later one past the camera')).toEqual([['taxi', at(15), at(40), null], ['taxi', at(40), at(75), null]]);
    // The taxi covers 3 of the run's 10 min, so the run stays the car's (Q4, #407); an answer that applies to the run still extends it.
    expect(built('open silence after a run, a taxi over the run')).toEqual([['drive', at(0), at(10), 6]]);
    expect(built('open silence between two runs, a taxi from the last minute of one over the other')).toEqual([['drive', at(0), at(10), 6], ['taxi', at(10), at(40), null]]);
    // The taxi covers exactly half of the first run and all of the second (Q4, #407); the other drive shares 2 min with it and counts (Q3).
    expect(built('a taxi over two runs, another drive goes on past the camera').map((t) => t.slice(0, 3))).toEqual([['taxi', at(0), at(40)], ['taxi', at(40), at(41)], ['drive', at(41), at(60)]]);
    expect(built('two taxis over two runs, a drive with no answer in the silence between')).toEqual([['taxi', at(0), at(28), null], ['taxi', at(28), at(48), null]]);
  });

  it('REV-07 c: a taxi drive inside the camera record that covers less than half of its run leaves it to the car, with an item, also when a drive at the edge waits (Q4, issues #386, #407)', () => {
    for (const name of ['a taxi inside the record, an own-car drive past it, a drive with no answer at the edge', 'a taxi inside the record, a drive with no answer at the edge between answered drives past it']) {
      const items = run('SEG-12-standing-drive', `${name} (issue #386)`);
      const first = trips(items)[0]!;
      expect([first.mode, first.start, first.end, first.distance], name).toEqual(['drive', at(0), at(8), expect.objectContaining({ source: 'track' })]);
      expect(first.reviews.map((r) => [r.rule, r.about?.kind === 'drives' ? r.about.value.answer : null]), name).toEqual([['REV-07', 'taxi']]);
      expect(first.evidence.some((e) => e.note.includes('D-95')), name).toBe(true);
    }
  });

  it('SEG-13 d: a silence the car moved across between runs of different modes is a drive, never a stop (issue #383)', () => {
    const built = (name: string) => trips(run('SEG-12-standing-drive', `${name} (issue #383)`)).filter((t) => t.start >= at(0) && t.end <= at(60))
      .map((t) => [t.mode, t.start, t.end, t.distance === null ? null : Math.round(t.distance.value / 1000), t.awaiting, t.reviews.map((r) => r.rule).sort()]);
    // A taxi answer covers the move: it waits for an answer and counts in no total (D-97).
    const waits = ['drive', at(20), at(40), 9, 'SEG-12', ['SEG-12']];
    expect(built('a taxi from before the record over a run and a moved silence, then a car run')).toEqual([['taxi', at(0), at(20), null, null, ['REV-07']], waits, ['drive', at(40), at(60), 12, null, ['REV-07']]]);
    expect(built('a car run, then a taxi over a moved silence and a run past the record')).toEqual([['drive', at(0), at(20), 10, null, ['REV-07']], waits, ['taxi', at(40), at(60), null, null, ['REV-07']]]);
    expect(built('a taxi inside the record over a moved silence between a car run and a run')).toEqual([['drive', at(0), at(20), 10, null, []], waits, ['taxi', at(40), at(60), null, null, ['REV-07']]]);
    // No answer covers the move: the car's drive, in review.
    expect(built('a car run, then a taxi over a run that starts after a moved silence')[1]).toEqual(['drive', at(20), at(40), 9, null, ['DIST-06']]);
    // The user answered the move itself.
    expect(built('a taxi over a moved silence, the move answered own car')[1]).toEqual(['drive', at(20), at(40), 9, null, ['DIST-06']]);
    expect(built('a taxi over a moved silence, the move answered taxi')[1]).toEqual(['taxi', at(20), at(40), null, null, []]);
  });

  it('REV-07 c: a taxi drive that covers a run of 2 min or less applies to it (issue #382)', () => {
    const items = run('SEG-12-standing-drive', 'a taxi over a run of under 2 min at the end of the record (issue #382)');
    const t = trips(items);
    expect(t.map((x) => [x.mode, x.start, x.end, x.distance])).toEqual([['taxi', at(20), at(21.8), null], ['taxi', at(21.8), at(75), null]]);
    expect(t[0]!.reviews.map((r) => [r.rule, r.about?.kind === 'drives' ? r.about.value.answer : null])).toEqual([['REV-07', 'taxi']]);
  });

  it('SEG-13 b, SEG-12 b: a drive with no answer does not extend a run over time answered as a taxi, and is asked about (D-94, issue #373)', () => {
    const items = (name: string) => run('SEG-12-standing-drive', `${name} (issue #373)`);
    const built = (name: string) => trips(items(name)).map((t) => [t.mode, t.start, t.end]);
    const asked = (name: string) => items(name).flatMap((i) => i.reviews.filter((r) => r.rule === 'SEG-12').map((r) => [i.kind, r.key.start, r.key.end]));
    for (const name of ["a taxi from the run's last minute, a drive with no answer from the run", 'a taxi inside the silence, a drive with no answer from the run', 'another vehicle inside the silence, a drive with no answer from the run']) {
      expect(built(name), name).toEqual([['drive', at(0), at(10)]]);
      expect(trips(items(name))[0]!.distance!.value, name).toBeCloseTo(6000, 0);
      expect(asked(name), name).toEqual([['stop', at(7), at(30)]]);
    }
    const next = 'a taxi inside the silence, a drive with no answer into the next run';
    expect(built(next)).toEqual([['drive', at(30), at(40)]]);
    expect(asked(next)).toEqual([['stop', at(11), at(33)]]);
    // Past the camera's record the drive still counts from the run on; only the silence waits.
    const past = 'a taxi inside the silence, a drive with no answer over the next run past the camera';
    expect(built(past)).toEqual([['drive', at(30), at(60)]]);
    expect(asked(past)).toEqual([['stop', at(11), at(60)]]);
    // SEG-12 b: a silence that an own-car answer about another drive opened.
    const opened = 'own car opens the silence after the taxi, a drive with no answer from the run';
    expect(built(opened)).toEqual([['drive', at(0), at(10)], ['taxi', at(12), at(20)], ['drive', at(20), at(28)]]);
    expect(asked(opened)).toEqual([['stop', at(7), at(21)]]);
    // No shared time, or a run the taxi answer applies to: the drive joins the run as before.
    expect(built('a taxi after the drive with no answer from the run')).toEqual([['drive', at(0), at(20)]]);
    expect(asked('a taxi after the drive with no answer from the run')).toEqual([]);
    expect(built('a taxi over the run and the drive with no answer')).toEqual([['taxi', at(0), at(30)]]);
    // Between the car's run and a taxi's it joins neither, so its time stays a stop with the question.
    const between = "a drive with no answer between the car's run and a taxi's";
    expect(built(between)).toEqual([['drive', at(0), at(10)], ['taxi', at(25), at(40)]]);
    expect(asked(between)).toEqual([['stop', at(5), at(32)]]);
    // A drive that also waits before the camera's record is asked about there, once, with its whole time, so an answer to that item applies (issue #377).
    const early = 'a drive with no answer from before the camera over a run, a taxi in the silence after it';
    expect(asked(early)).toEqual([['trip', at(-5), at(35)]]);
    const day = fixture('SEG-12-standing-drive', `${early} (issue #373)`);
    const answered = build({ ...day, drives: [...day.drives!, { start: -5, end: 35, answer: 'taxi' }] }).items;
    expect(answered.flatMap((i) => i.reviews.filter((x) => x.rule === 'SEG-12'))).toEqual([]);
  });

  it('SEG-12 c: an answered drive that reaches just into a silence is built with its own time (issue #304)', () => {
    const F = 'SEG-12-drive-into-silence';
    const span = (name: string) => trips(run(F, name)).map((t) => [t.mode, t.start, t.end]);
    // Own car: the drive and the moved silence are one stretch, so the move is not a second drive.
    expect(span('3 km, own car')).toEqual([['drive', at(12), at(32)]]);
    expect(span('0 m, own car')).toEqual([['drive', at(12), at(32)]]);
    expect(span('3 km, own car, the drive starts at the end of the silence')).toEqual([['drive', at(48), at(68)]]);
    // Taxi or other: the car moved by itself too, so the silence keeps its time and its reviewed drive.
    expect(span('3 km, taxi')).toEqual([['taxi', at(12), at(30)], ['drive', at(30), at(50)]]);
    expect(span('3 km, other')).toEqual([['other', at(12), at(30)], ['drive', at(30), at(50)]]);
    expect(span('0 m, taxi')).toEqual([['taxi', at(12), at(32)]]);
    // Miles: the own car's 3 km counts once, on the answered drive; after a taxi only the car's own move counts.
    const km = (name: string) => trips(run(F, name)).map((t) => (t.distance === null ? null : Math.round(t.distance.value / 100) / 10));
    expect(km('3 km, own car')).toEqual([3]);
    expect(km('3 km, own car, the drive starts at the end of the silence')).toEqual([3]);
    expect(km('3 km, own car, a 40 min silence')).toEqual([3]);
    expect(km('3 km, taxi')).toEqual([null, 3]);
    expect(km('3 km, taxi, 4 min of it before the silence')).toEqual([null, 3]);
    // SEG-05 never absorbs an answered drive, so the car's move is not lost with it.
    for (const name of ['3 km, own car, a 4 min drive of 400 m', '3 km, own car, a 4 min drive of 400 m, then a visit', '3 km, own car, a 4 min drive of 400 m at the end of the silence']) expect(km(name), name).toEqual([3]);
    // REV-07 (b): each answer's item sits on its own drive.
    expect(trips(run(F, '3 km, two own car drives at both ends')).map((t) => t.reviews.filter((r) => r.rule === 'REV-07').map((r) => r.key.start))).toEqual([[at(12)], [at(48)]]);
  });

  it('SEG-12 b: a drive answered own car is built with its own time, also over recorded standing (issue #306)', () => {
    const F = 'SEG-12-drive-into-silence';
    const drives = (name: string) => trips(run(F, name)).map((t) => [t.mode, t.start, t.end, t.reviews.some((r) => r.rule === 'REV-07')]);
    expect(drives('0 m, own car, 4 min into the silence')).toEqual([['drive', at(12), at(34), true]]);
    expect(drives('0 m, own car, from 4 min before the end of the silence')).toEqual([['drive', at(46), at(68), true]]);
    expect(drives('0 m, own car, past a 2 min silence')).toEqual([['drive', at(12), at(32), true]]);
    expect(drives('3 km, own car, 6 min into the silence')).toEqual([['drive', at(12), at(36), true]]);
    // SEG-13 e's departure (minute 68.5 here) never cuts off a drive the user confirmed; no recorded standing under it, so no REV-07 item.
    expect(drives('0 m, own car, inside a 40 min silence with no points')).toEqual([['drive', at(35), at(45), false]]);
    // Miles: the path from the car's place to the drive's end 8 km away and back to the car's place.
    for (const name of ['0 m, own car, 4 min into the silence', '0 m, own car, past a 2 min silence']) expect(trips(run(F, name))[0]!.distance!.value / 1000, name).toBeCloseTo(16, 1);
    // One drive over two silences is one drive.
    expect(drives('0 m, own car, one drive over two silences')).toEqual([['drive', at(12), at(60), true]]);
    // The question about another drive stays, on the stop after the confirmed drive.
    for (const [name, start] of [['0 m, own car into the next silence, whose drive has no answer', 45], ['0 m, own car, a drive with no answer from the end of the silence', 68]] as const) {
      expect(stops(run(F, name))[1]!.reviews.map((r) => [r.rule, r.key.start]), name).toEqual([['SEG-12', at(start)]]);
    }
    // The answer speaks for its own drive only: another drive in the silence is not built and keeps its question (issue #344).
    for (const [name, answered, other] of [['0 m, own car, an overlapping drive in the same silence has no answer', [34, 45, 1], 31], ['0 m, own car, a later drive in the same silence has no answer', [31, 36, 0], 40]] as const) {
      const items = run(F, `${name} (issue #344)`);
      expect(trips(items).map((t) => [t.start, t.end, t.activities]), name).toEqual([[at(answered[0]), at(answered[1]), [answered[2]]]]);
      expect(stops(items).flatMap((s) => s.reviews.map((r) => [r.rule, r.key.start])), name).toEqual([['SEG-12', at(other)]]);
    }
    // A drive that joins a run at the open side of the silence is still built, so the run never swallows the stop or the answered drive (issue #344).
    const kmOf = (name: string) => trips(run(F, `${name} (issue #344)`)).map((t) => [t.start, t.end, Math.round(t.distance!.value / 1000)]);
    expect(kmOf('0 m, own car between two runs, both edge drives join their run')).toEqual([[at(0), at(14), 5], [at(18), at(24), 3], [at(24), at(27), 3], [at(27), at(40), 5]]);
    expect(kmOf('0 m, own car before a run, the edge drive joins the run')).toEqual([[at(22), at(28), 3], [at(28), at(33), 3], [at(33), at(50), 5]]);
    // A taxi has its time over the recorded standing; the silence stays a stop (SEG-17, the table).
    expect(drives('0 m, taxi, 4 min into the silence')).toEqual([['taxi', at(12), at(30), false]]);
  });

  it('SEG-12 c, SEG-13 e: after a taxi the car stands where the camera last saw it until it leaves', () => {
    const items = run('SEG-12-drive-into-silence', '3 km, taxi, the car left 25 min into the silence');
    const waiting = stops(items)[1]!;
    expect(waiting.start).toBe(at(32));
    // 3 km at 25 mph (4.5 min) before the first fix at minute 70.
    expect(waiting.end).toBeGreaterThan(at(65));
    expect(waiting.end).toBeLessThan(at(66));
    expect(waiting.evidence.some((e) => e.rule === 'SEG-13' && e.note.includes('until it left'))).toBe(true);
    expect(haversineMeters(waiting.position.value, plane(0, 0))).toBeLessThan(1);
  });

  it('SEG-12 and D-37: the time between two dashcam files is Google time; its drive is plain', () => {
    const tl = build(fixture('SEG-12-file-gap', 'two files 2 h apart'));
    expect(tl.dashcamTime.length).toBe(2);
    const t = trips(tl.items)[0]!;
    expect(t).toMatchObject({ mode: 'drive', awaiting: null, reviews: [] });
  });

  it('SEG-13: 150 m is a stop, 151 m a stretch; a drive in a stretch has confidence 0.8 and the fixes as evidence', () => {
    expect(pattern(run('SEG-13-moved-150', '150 m'))).toBe('S');
    const t = trips(run('SEG-13-moved-drive', '1.5 mi'))[0]!;
    expect(t.confidence).toBe(0.8);
    expect(t.evidence.some((e) => e.rule === 'SEG-13' && e.note.includes('('))).toBe(true);
  });

  it('SEG-13: a stop where the car did not move across a silence names both fixes at confidence 0.9', () => {
    const s = stops(run('SEG-13-moved-150', '150 m'))[0]!;
    expect(s.evidence.map((e) => e.rule)).toContain('SEG-13');
    expect(s.confidence).toBe(0.9);
  });

  it('SEG-13 d: a walk in a moved silence is replaced by a DIST-06 drive', () => {
    expect(trips(run('SEG-13-moved-no-drive', 'only a walk'))[0]).toMatchObject({ mode: 'drive', route: 'DIST-06' });
  });

  it('SEG-13 d: a short Google drive never hides that the car moved across a silence (issue #307)', () => {
    const F = 'SEG-13-moved-short-drive';
    const meters = (name: string) => trips(run(F, name)).map((t) => Math.round(t.distance!.value));
    const only = trips(run(F, '3 km, a 3 min drive of 400 m'))[0]!;
    expect(only).toMatchObject({ mode: 'drive', route: 'DIST-06', start: at(30), end: at(50) });
    expect(only.evidence.some((e) => e.rule === 'SEG-13' && e.note.includes('only a short drive of 0.25 mi'))).toBe(true);
    // The whole move counts once: the short drive's own meters are not added to it.
    expect(meters('3 km, a 3 min drive of 400 m')).toEqual([3000]);
    expect(meters('3 km, a short drive and a walk')).toEqual([3000]);
    for (const name of ['600 m, a short drive, then a visit', '600 m, a visit, then a short drive', '600 m, two short drives between visits', '600 m, a drive short once its standing is cut']) expect(meters(name), name).toEqual([600]);
    // A drive between two Google stops of the silence 3 km apart shows the move, whatever Google's distance (issue #311).
    expect(trips(run(F, '3 km, a drive of 400 m between visits 3 km apart (issue #311)')).map((t) => [t.route, t.start, t.end, Math.round(t.distance!.value)])).toEqual([[null, at(35), at(38), 3000]]);
    // The first visit joins the camera's stop, which leaves that drive short: the move gets its own drive.
    expect(meters("700 m, a drive of 400 m between visits 650 m apart, the first at the camera's stop (issue #311)")).toEqual([700]);
    // With another drive to show the move, SEG-05 absorbs the short one as before; a drive between two order events (D-42) or one the user answered about is a drive.
    expect(trips(run(F, '200 m, a walk and a drive of 5 m answered own car'))[0]).toMatchObject({ route: null, start: at(45), end: at(58) });
    expect(trips(run(F, '3 km, a short drive, a visit and the real drive'))[0]).toMatchObject({ route: null, start: at(38), end: at(46) });
    expect(trips(run(F, '3 km, a short drive between two order events'))[0]).toMatchObject({ route: null, start: at(35), end: at(38) });
  });

  it('SEG-13 d: a short drive EVT-02 splits never hides that the car moved across a silence (issue #312)', () => {
    const shape = (name: string) => run('SEG-13-moved-short-drive', `${name} (issue #312)`)
      .map((i) => (i.kind === 'trip' ? [i.start, i.end, Math.round(i.distance!.value)] : i.events.map((e) => e.kind).join()));
    // The drive made for the move is split at the delivery instead; the parts add up to the move.
    expect(shape('300 m, a short drive split at an order event')).toEqual(['pickup', [at(30), at(33), 0], 'delivery', [at(33), at(50), 300], '']);
    // The Google stops around the dropped drive are one stop, so the drive runs from it to the camera's next place.
    expect(shape('210 m, a split short drive, then a visit at the first stop')).toEqual(['pickup,delivery', [at(38), at(52.5), 210], '']);
    // Google stops of two places stay two stops: an event during the second stays there.
    const far = fixture('SEG-13-moved-short-drive', "700 m, a drive of 400 m between visits 650 m apart, the first at the camera's stop (issue #311)");
    const apart = build({ ...far, orders: [{ pickup: 5, delivery: 45 }] }).items;
    expect(apart.map((i) => [i.start, i.end])).toEqual([[at(0), at(35)], [at(35), at(38)], [at(38), at(70)]]);
    expect(apart.map((i) => (i.kind === 'stop' ? i.events.map((e) => e.kind).join() : ''))).toEqual(['pickup', '', 'delivery']);
    expect(trips(run('SEG-13-moved-short-drive', '600 m, a drive short once its standing is cut')).map((t) => [t.start, t.end])).toEqual([[at(63), at(66)]]);
    // A SEG-03 gap drive already shows the move: the short drive is absorbed as before.
    expect(shape('900 m, a split short drive, then a gap drive')).toEqual(['pickup,delivery', [at(41.5), at(44.5), 900], '']);
  });

  it('SEG-13 d: the way from the last Google stop to where the camera next saw the car is a drive (issue #332)', () => {
    const last = (name: string) => trips(run('SEG-13-moved-last-part', name)).at(-1)!;
    const seen = (name: string) => { const t = last(name); return [t.mode, t.route, t.start, t.end, t.distance && Math.round(t.distance.value), t.carryInMeters]; };
    expect(seen('410 m, a kept drive and a visit at the first stop')).toEqual(['drive', 'DIST-06', at(42.5), at(54.5), 410, 0]);
    expect(last('410 m, a kept drive and a visit at the first stop').evidence.map((e) => e.rule)).toEqual(['SEG-03', 'SEG-13']);
    // Home up to 800 m away stays a question without miles (D-89); farther away the car did not just park near home.
    expect(seen('3.2 km, a drive to a visit at home 200 m short')).toEqual(['other', null, at(42.5), at(54.5), null, 0]);
    expect(seen('4 km, a drive to a visit at home 1 km short')).toEqual(['drive', 'DIST-06', at(42.5), at(54.5), 1000, 0]);
    // The Google drive already brought the car to the camera's place.
    expect(last("2.8 km, the drive ends at the camera's place, the visit 200 m away")).toMatchObject({ mode: 'other', distance: null });
    // A walk between does not change where that drive ended; lost movement ends at its last point.
    expect(last("2.8 km, the drive ends at the camera's place, a walk to a visit 300 m away")).toMatchObject({ mode: 'other', distance: null });
    expect(last("2.8 km, lost movement ends at the camera's place, the visit 300 m away")).toMatchObject({ mode: 'other', distance: null });
    expect(seen("2.8 km, the drive ends 500 m short, a walk ends at the camera's place")).toEqual(['drive', 'DIST-06', at(56), at(70), 500, 0]);
    // Raw points measure the way.
    expect(last('1.4 km, raw points show the way from home')).toMatchObject({ mode: 'drive', route: null, distance: { source: 'points' } });
    expect(last('1.4 km, raw points show the way from home').distance!.value).toBeGreaterThan(1100);
    // The Google stop after the gap took the camera's place when they merged.
    expect(seen("1.5 km, a visit after the gap joins the camera's stop")).toEqual(['drive', 'DIST-06', at(33.5), at(50), 220, 0]);
    // The absorbed drive's own 480 m count once: 200 m in the gap drive, the rest carried on (SEG-05); all of them while the gap drive waits.
    const km = (name: string) => trips(run('SEG-13-moved-last-part', name)).map((t) => t.distance && Math.round(t.distance.value));
    expect(km('200 m, an absorbed drive longer than the gap')).toEqual([400, 200, 2280]);
    expect(km('200 m, an absorbed drive longer than the gap, a file question over it')).toEqual([400, 200, 2480]);
    expect(seen("300 m, a short drive after the gap joins the camera's stop")).toEqual(['drive', 'DIST-06', at(54), at(65.5), 300, 0]);
    // At most 150 m apart is the same place (SEG-13 a).
    expect(seen('3.1 km, a drive to a visit 140 m short')).toEqual(['other', null, at(42.5), at(54.5), null, 0]);
  });

  it("SEG-13 d: the drives of a moved silence reach from the one camera place to the other (issue #336)", () => {
    const seen = (name: string) => trips(run('SEG-13-moved-walk', name)).map((t) => [t.mode, t.start, t.end, t.mode === 'drive' ? Math.round(t.distance!.value) : null]);
    // A walk after the drive, or before it, does not say how the car got to the camera's place.
    expect(seen('1.5 km, a drive of 600 m, then a walk')).toEqual([['drive', at(40), at(50), 600], ['drive', at(55), at(70), 900]]);
    const last = trips(run('SEG-13-moved-walk', '1.5 km, a drive of 600 m, then a walk'))[1]!;
    expect(last).toMatchObject({ route: 'DIST-06', activities: [], confidence: 0.5 });
    expect(last.evidence.map((e) => e.rule)).toEqual(['SEG-03', 'SEG-13']);
    expect(seen('1.5 km, a walk, then a drive from 800 m on')).toEqual([['drive', at(30), at(45), 800], ['drive', at(50), at(60), 700]]);
    // The Google visit merged into the camera's stop before the silence; the gap after it is the way there.
    expect(seen("1.5 km, a visit at the camera's next place before the drive")[0]).toEqual(['drive', at(50), at(62), 1500]);
    expect(seen('1.5 km, a walk of 850 m, then a visit 50 m short')).toEqual([['drive', at(35), at(42), 600], ['drive', at(42), at(54), 850], ['drive', at(57), at(70), 50]]);
    // Next to a run the camera's place is the run's fix.
    expect(seen('1.5 km, a drive of 600 m, a walk, then the car drives')).toEqual([['drive', at(40), at(50), 600], ['drive', at(55), at(70), 900], ['drive', at(70), at(75), 2000]]);
    expect(seen('the car drives, then 1.5 km, a walk and a drive from 800 m on')).toEqual([['drive', at(20), at(30), 2000], ['drive', at(30), at(45), 800], ['drive', at(50), at(60), 700]]);
  });

  it('SEG-13 d: a walk in a moved silence stays a walk when the car needed no other drive (issue #336)', () => {
    const modes = (name: string) => trips(run('SEG-13-moved-walk', name)).map((t) => t.mode);
    expect(modes('1.5 km, a drive all the way, then a walk away')).toEqual(['drive', 'walk']);
    expect(modes("1.5 km, a walk, then a drive from the camera's place")).toEqual(['walk', 'drive', 'drive']);
    // Home up to 800 m away: most likely the car parked near home (D-89), a question without miles.
    const home = trips(run('SEG-13-moved-walk', '1.5 km, a drive home, then a walk to the car 700 m away'));
    expect(home.map((t) => [t.mode, t.reviews.map((r) => r.rule)])).toEqual([['drive', []], ['walk', ['SEG-03']]]);
    // The user's own answer stays.
    expect(modes('1.5 km, a drive of 600 m, then a taxi')).toEqual(['drive', 'taxi']);
  });

  it('SEG-13 d: only the way the car is missing becomes a drive, never a walk longer than it (issue #336)', () => {
    const km = (name: string) => trips(run('SEG-13-moved-walk', name)).map((t) => (t.mode === 'drive' ? Math.round(t.distance!.value) : t.mode));
    expect(km('lunch on foot, then a drive from 200 m off')).toEqual(['walk', 'walk', 200, 1300]);
    expect(km("a walk far past the camera's place")).toEqual([1300, 'walk', 'walk']);
    expect(km("a gap drive reached the camera's place, then a walk")).toEqual([600, 900, 'walk', 'other']);
    // The whole way, 900 m, over the stop between.
    expect(km('a foot delivery and back')).toEqual([600, 300, 600]);
    expect(km('a walk, a visit, then a gap')).toEqual([600, 300, 600]);
    // Gap drives on the way count toward it: the stop next to one may be where the driver walked.
    expect(km('a walk away, the walk back missing, then a drive')).toEqual(['walk', 1000, 1300]);
    expect(km('a drive, a gap drive on, then a long walk back')).toEqual([1300, 1100, 'walk']);
    expect(km('a walk of 300 m, a gap drive, then a drive')).toEqual([300, 900, 300]);
    // No single leg is the way from 600 m to the camera: no miles, and the longest walk asks.
    expect(km('a walk past the car and back')).toEqual([600, 'walk', 'walk']);
    expect(trips(run('SEG-13-moved-walk', 'a walk past the car and back')).map((t) => t.reviews.length)).toEqual([0, 1, 0]);
  });

  it('SEG-13 d: with no Google drive in the silence the drives still reach the camera\'s places (issue #341)', () => {
    const items = (name: string) => trips(run('SEG-13-moved-walk', `${name} (issue #341)`));
    const km = (name: string) => items(name).map((t) => (t.mode === 'drive' ? Math.round(t.distance!.value) : t.mode));
    // The whole move, 5 km and 3 km.
    expect(km('no Google drive, 5 km, a visit and two walks')).toEqual([700, 4300]);
    expect(items('no Google drive, 5 km, a visit and two walks')[1]).toMatchObject({ route: 'DIST-06', confidence: 0.5, end: at(63) });
    expect(km('no Google drive, 3 km, a walk to the only stop')).toEqual([2600, 400]);
    // Stops off the way may be where the driver walked: no miles over the move, and the walks ask.
    const away = items("no Google drive, 5 km, all walks lead away from the camera's next place");
    expect(away.map((t) => [t.mode, t.reviews.map((r) => r.rule)])).toEqual([['walk', ['SEG-03']], ['drive', ['DIST-06']], ['walk', ['SEG-03']]]);
    // An answer about one way does not add miles on the other.
    const back = (answer: string) => km(`no Google drive, 2.8 km, stops past the camera's next place, the way back answered ${answer}`);
    expect(back('own_car')).toEqual(['walk', 1300, 1100]);
    expect(back('taxi')).toEqual(['walk', 1300, 'taxi']);
    // The user's own answer stays.
    expect(km("no Google drive, 5 km, the walk to the camera is a taxi by the user's answer")).toEqual([700, 'taxi']);
    // With only SEG-03 gap drives the way is measured from the one camera place to the other, on both sides, and one walk asks once.
    expect(km('only a gap drive, 2 km, a walk 300 m from the camera')).toEqual(['walk', 1800, 'walk']);
    expect(km("no Google drive, 1.5 km, stops far past the camera's place")).toEqual(['walk', 1500, 'walk']);
    expect(items('no Google drive, 4 km, walks back between the visits').map((t) => t.reviews.length)).toEqual([0, 1, 1]);
    // Both walks reach the camera's own time, also when one gap drive is all there is between them.
    expect(items('only a gap drive, then a walk to the camera').at(-1)).toMatchObject({ mode: 'drive', start: at(56), end: at(70) });
    // An answer that made the drive for the move a taxi leaves the other way to the car.
    expect(km('the made drive is a taxi, then a walk to the camera')).toEqual(['taxi', 1900]);
    expect(km('a walk, then the made drive is a taxi')).toEqual([1900, 'taxi']);
    // The drives already cover the move: the walk away from it asks nothing, next to a run too.
    for (const name of ['no Google drive, the made drive already covers the move, a walk away first', "no Google drive, 3.4 km, a walk, then drives past the camera's fix that cover the move"]) {
      expect(items(name)[0], name).toMatchObject({ mode: 'walk', reviews: [] });
    }
    // SEG-17 (e): a way next to a run the user answered "other" is not the car's.
    expect(km('no Google drive, a walk to a run answered other')).toEqual([2200, 'walk', 'other']);
    expect(km('no Google drive, a walk after a run answered other').slice(0, 2)).toEqual(['other', 'walk']);
    // A run that took the way next to it ends the silence, wherever it came from.
    expect(km('the car drives to a visit, then only a gap drive and a walk').slice(1)).toEqual([3000, 300]);
  });

  it('SEG-18: a walk between two Google drives of a silence that hides a move of the car asks, without miles (issue #340)', () => {
    const seen = (name: string) => trips(run('SEG-13-moved-walk', `${name} (issue #340)`)).map((t): [string | number, string[]] => [t.mode === 'drive' ? Math.round(t.distance!.value) : t.mode, t.reviews.map((r) => r.rule)]);
    expect(seen('3 km, a walk of 500 m between two drives')).toEqual([[1500, []], ['walk', ['SEG-03']], [1000, []]]);
    // One question about the whole way.
    expect(seen('3 km, two walks between two drives')).toEqual([[1200, []], ['walk', ['SEG-03']], ['walk', []], [800, []]]);
    // A detour on foot: one walk asks.
    expect(seen('3 km, a detour on foot between two drives')).toEqual([[1500, []], ['walk', ['SEG-03']], ['walk', []], [1100, []]]);
    // The second drive began where the first one ended, or at most 150 m away.
    expect(seen('3 km, a walk there and back between two drives').flatMap(([, r]) => r)).toEqual([]);
    expect(seen('3 km, a walk of 140 m between two drives').flatMap(([, r]) => r)).toEqual([]);
    // A movement without a type asks the same.
    expect(seen('3 km, a movement without a type between two drives')).toEqual([[1500, []], ['other', ['SEG-03']], [1000, []]]);
    // A drive that joined a dashcam run is the car's too, on either side.
    expect(seen('a drive that joined the run before, then a walk and a drive')[1]).toEqual(['walk', ['SEG-03']]);
    expect(seen('a drive, a walk, then a drive that joins the run after')[1]).toEqual(['walk', ['SEG-03']]);
    // A gap drive asks about its own part already.
    expect(seen('4 km, a walk of 140 m and a gap drive of 1 km between two drives')[1]).toEqual(['walk', []]);
    expect(seen('4 km, a walk and a taxi between two drives')).toEqual([[1500, []], ['walk', ['SEG-03']], ['taxi', []], [1000, []]]);
  });

  it("SEG-13 d: the new drive leaves the camera's stop its order events (issue #336)", () => {
    const first = run('SEG-13-moved-walk', 'a pickup after the camera went silent');
    expect(stops(first)[0]).toMatchObject({ end: at(33), events: [{ kind: 'pickup' }] });
    const last = run('SEG-13-moved-walk', 'a delivery before the camera woke up');
    expect(stops(last).at(-1)).toMatchObject({ start: at(68), events: [{ kind: 'delivery' }] });
    // EVT-03: an event in the walk's first or last 60 s is the camera stop's too.
    expect(stops(run('SEG-13-moved-walk', 'a pickup just after the walk began'))[0]!.events).toHaveLength(1);
    expect(stops(run('SEG-13-moved-walk', 'a delivery just before the walk ended')).at(-1)!.events).toHaveLength(1);
  });

  it('SEG-13 b: the trip starts at Google departure on an open side', () => {
    expect(trips(run('SEG-13-open-late-start', '90 s before the first moving fix'))[0]!.start).toBe(at(8.5));
  });

  it('SEG-13 b: a 1 min overhang is cut, 4 min stays in the silence', () => {
    const cut = run('SEG-13-closed-late-arrival', '1 min overhang cut');
    expect(trips(cut)[0]!.route).toBe('DIST-06');
    const kept = trips(run('SEG-13-closed-late-arrival', '4 min in the silence'))[0]!;
    expect(kept).toMatchObject({ mode: 'drive', route: null });
    expect(kept.start).toBe(at(10));
  });

  it('SEG-13 not moved with open sides: edge drives extend the runs', () => {
    const items = run('SEG-13-not-moved-open', '80 m');
    const t = trips(items);
    expect(t[0]!.end).toBe(at(8));
    expect(t[1]!.start).toBe(at(12));
  });

  it('SEG-14: a Google visit within 200 m is the stop visit, not at 300 m', () => {
    expect(stops(run('SEG-14-positions', 'visit within 200 m'))[0]!.visit).toBe(0);
    expect(stops(run('SEG-14-positions', 'visit at 300 m'))[0]!.visit).toBeNull();
    expect(stops(run('SEG-14-positions', 'visit within 200 m'))[0]!.position.source).toBe('dashcam_fix');
    expect(stops(run('SEG-14-positions', 'activity end'))[0]!.position).toMatchObject({ source: 'timeline_activity', confidence: 0.7 });
  });
});

describe('SEG-01, SEG-16: drives at touching stops have time (issues #309, #313)', () => {
  const visit = (s: number, e: number, x: number) => ({ visit: [s, e] as [number, number], at: [x, 0] as [number, number] });
  const stay = { drive: [36, 61] as [number, number], from: [4000, 0] as [number, number], to: [4400, 0] as [number, number], meters: 4000 };
  for (const [name, car] of [['inside a dashcam silence', [{ stand: 30 }, { off: 40, east: 3000 }, { stand: 20 }]], ['without a dashcam', []]] as const) {
    it(`SEG-07: a stay that fills a whole Google drive gives the ways to and from it their time, ${name}`, () => {
      const { items } = buildTimeline(expandDay({ car: [...car], google: [visit(5, 36, 0), stay, visit(61, 80, 0)] }));
      expect(checkTimeline(items)).toEqual([]);
      const i = items.findIndex((x) => x.reviews.some((r) => r.rule === 'SEG-07'));
      const [to, stop, from] = items.slice(i - 1, i + 2) as [Trip, Stop, Trip];
      // 4 km and 4.4 km at 25 mph: 358 s and 394 s.
      expect([to.start, stop.start, stop.end, from.end].map((t) => Math.round((t - at(36)) / 1000))).toEqual([0, 358, 1500 - 394, 1500]);
      // No point shows either way: both are asked about.
      for (const t of [to, from]) { expect(t.distance!.value).toBeCloseTo(4200, -1); expect(t.reviews.map((r) => r.rule)).toEqual(['DIST-06']); }
    });
  }
  const day = (sc: DayScenario) => { const { items } = buildTimeline(expandDay(sc)); expect(checkTimeline(items)).toEqual([]); return items; };
  const minutes = (x: Item) => [x.start, x.end].map((t) => Number(((t - at(0)) / 60_000).toFixed(1)));
  const ruleOf = (x: Item) => x.reviews.map((r) => r.rule);
  it('SEG-07: a stay too short for the ways to and from it keeps 5 min and every question', () => {
    const items = day({ google: [visit(5, 36, 0), { ...stay, drive: [36, 52] }, visit(52, 80, 0)] });
    expect(items.map(ruleOf)).toEqual([[], ['DIST-06'], ['SEG-07'], ['DIST-06'], []]);
    expect(items[2]!.end - items[2]!.start).toBe(5 * 60_000);
  });
  it('SEG-07: the stay gives no time across its order events', () => {
    const items = day({ google: [visit(5, 36, 0), stay, visit(61, 80, 0)], orders: [{ pickup: 20, delivery: 37 }] });
    expect(minutes(items[1]!)).toEqual([36, 37]);
    expect((items[2] as Stop).events.map((e) => e.kind)).toEqual(['delivery']);
  });
  it('SEG-07: "No stop here" counts on the stay\'s waypoint times too', () => {
    const items = day({ google: [visit(5, 36, 0), stay, visit(61, 80, 0)], noStops: [{ start: 36, end: 61, at: [4200, 0] }] });
    expect(trips(items).map(minutes)).toEqual([[36, 61]]);
  });
  it('SEG-08: after "No stop here" on the shortened stay the drive is not split at a labeled place there', () => {
    const items = day({
      google: [visit(5, 36, 0), { drive: [36, 61], from: [0, 0], to: [0, 0], meters: 50, points: false }, visit(61, 80, 0)],
      points: [[36, 4000, 0], [48, 4010, 0], [61, 4000, 0]], places: [{ kind: 'place', id: 'p', at: [4000, 0] }],
      noStops: [{ start: 42, end: 55, at: [4003, 0] }],
    });
    expect(trips(items).map(minutes)).toEqual([[36, 61]]);
  });
  it('DIST-05: the piece after the stay still knows that the drive holds lost movement (issue #318)', () => {
    const sc: DayScenario = {
      google: [visit(5, 36, 0), { drive: [36, 72], from: [4000, 0], to: [9000, 0], meters: 9000, points: false }, visit(90, 110, 15000)],
      points: [[36, 4000, 0], [45, 4010, 0], [60, 4000, 0], [62, 4300, 0], [64, 5500, 800], [66, 6500, -300], [68, 7500, -800], [70, 8500, 200], [72, 9000, 500], [90, 15000, 0]],
      orders: [{ pickup: 62, delivery: 100 }],
    };
    const items = day(sc);
    const last = trips(items).at(-1)!;
    expect(ruleOf(last)).toContain('SEG-06');
    // The absorbed piece takes no share of Google's distance: it carries its own path.
    expect(items.flatMap((x) => x.evidence).filter((e) => e.note.startsWith('an absorbed piece of a split drive carries its share'))).toEqual([]);
  });
  // A stay at 4 km reaches one edge of the drive; the rest of the drive leads to 10 km.
  const way: [number, number, number][] = [[36, 4000, 0], [45, 4010, 0], [60, 4000, 0], [62, 4800, 600], [64, 5500, 800], [66, 6500, -300], [68, 7500, -800], [70, 8500, 200], [72, 9000, 500]];
  const back = way.map(([m, x, y]): [number, number, number] => [111 - m, x, y]).reverse();
  it('DIST-05: a Google drive that begins or ends at the stay keeps its whole distance on the other piece', () => {
    const out = trips(day({ google: [visit(5, 36, 0), { drive: [36, 75], from: [4000, 0], to: [10000, 0], meters: 12000, points: false }, visit(75, 100, 10000)], points: way }));
    const home = trips(day({ google: [visit(5, 36, 10000), { drive: [36, 75], from: [10000, 0], to: [4000, 0], meters: 12000, points: false }, visit(75, 100, 0)], points: back }));
    for (const [asked, whole] of [[out[0]!, out[1]!], [home[1]!, home[0]!]] as const) {
      expect(asked.distance!.value).toBeCloseTo(4003, -1); expect(ruleOf(asked)).toEqual(['DIST-06']);
      expect(whole.distance!.value).toBeCloseTo(12000, 0); expect(ruleOf(whole)).toEqual([]);
    }
  });
  it('DIST-05: a Google drive that begins at the stop shares its distance with the way to the stay', () => {
    const [a, b] = trips(day({ google: [visit(5, 36, 0), { drive: [36, 75], from: [0, 0], to: [10000, 0], meters: 12000, points: false }, visit(75, 100, 10000)], points: way }));
    expect(b!.distance!.value).toBeLessThan(8000);
    expect(Math.abs(a!.distance!.value + b!.distance!.value - 12000)).toBeLessThan(20);
  });
  it('SEG-03: a gap drive between two visits at one spot has time, because the first can join a dashcam stop elsewhere', () => {
    const { items } = buildTimeline(expandDay({
      car: [{ stand: 30 }, { off: 60, east: 1500 }, { stand: 20 }], google: [visit(31, 33, 50), visit(33, 35, 50)],
      orders: [{ pickup: 32, delivery: 33 }], places: [{ kind: 'home', id: 'home', at: [0, 0] }],
    }));
    expect(checkTimeline(items)).toEqual([]);
    const t = trips(items)[0]!;
    expect([t.start, t.end]).toEqual([at(33), at(34.5)]);
    expect(t.distance!.value).toBeCloseTo(50, 0);
    expect(t.evidence.map((e) => e.rule)).toContain('SEG-16');
  });
});

describe('checkTimeline (SEG-01)', () => {
  const base = run('SEG-02-google-day', 'day');
  it('names each violation on hand-made broken lists', () => {
    const [a, t, b] = base as [Stop, Trip, Stop];
    expect(checkTimeline([])).toEqual([]);
    expect(checkTimeline([a, t, b])).toEqual([]);
    expect(checkTimeline([t, b]).join()).toContain('first item is not a stop');
    expect(checkTimeline([a, t]).join()).toContain('last item is not a stop');
    expect(checkTimeline([a, b]).join()).toContain('both stops');
    expect(checkTimeline([a, { ...t, start: t.start + 1 }, b]).join()).toContain('gap');
    expect(checkTimeline([a, { ...t, start: t.start - 1 }, b]).join()).toContain('overlap');
    expect(checkTimeline([a, { ...t, end: t.start - 1 }, b]).join()).toContain('ends before it starts');
    expect(checkTimeline([a, { ...t, parts: [] }, b]).join()).toContain('do not tile');
    expect(checkTimeline([{ ...a, confidence: 2 }, t, b]).join()).toContain('confidence');
    expect(checkTimeline([a, { ...t, evidence: [] }, b]).join()).toContain('no evidence');
    // SEG-16: a drive with distance has a positive duration.
    const drive = { ...t, mode: 'drive' as const, distance: { ...t.distance!, value: 500 } };
    expect(checkTimeline([a, { ...drive, end: drive.start, parts: [{ source: 'timeline', start: drive.start, end: drive.start }] }, b]).join()).toContain('in no time');
  });

  it('splitTrip keeps the invariant and cuts the parts at the stop', () => {
    const [a, t, b] = base as [Stop, Trip, Stop];
    const mid = { ...a, start: t.start + 60_000, end: t.start + 120_000 } as Stop;
    const out = splitTrip([a, t, b], 1, mid);
    expect(checkTimeline(out)).toEqual([]);
    expect(pattern(out)).toBe('S T S T S');
    expect(() => splitTrip([a, t, b], 1, { ...mid, end: t.end + 1 })).toThrow();
  });
});

describe('review fixes (design 0011)', () => {
  it('SEG-02: an activity that does not touch the visit keeps its miles behind a reviewed gap trip', () => {
    const after = run('SEG-02-visit-gaps', 'far visit after a drive');
    expect(trips(after).map((t) => [t.mode, t.route])).toEqual([['drive', null], ['drive', 'DIST-06']]);
    const before = run('SEG-02-visit-gaps', 'far visit before a drive');
    expect(trips(before)[0]).toMatchObject({ mode: 'drive', route: 'DIST-06', start: at(10), end: at(70) });
    expect(run('SEG-02-visit-gaps', 'short hole stays with the visit')[0]!.end).toBe(at(11));
  });

  it('SEG-13 b: one Google drive over both runs and a quiet silence makes one trip', () => {
    const items = run('SEG-13-both-edge-drives', 'one drive spans both runs');
    expect(trips(items).length).toBe(1);
    expect(trips(items)[0]).toMatchObject({ start: at(0), end: at(20) });
  });

  it('SEG-12 a: only the overhang on standing counts; a drive reaching a run joins it', () => {
    const left = trips(run('SEG-12-edge-run', 'left: departure before GPS lock'))[0]!;
    expect(left).toMatchObject({ awaiting: null, start: at(9), mode: 'drive' });
    const right = trips(run('SEG-12-edge-run', 'right: arrival after the camera stops'))[0]!;
    expect(right).toMatchObject({ awaiting: null, end: at(18) });
    const long = trips(run('SEG-12-edge-run', 'long overhang stays its own trip'));
    expect(long.map((t) => t.awaiting)).toEqual(['SEG-12', null]);
    const taxi = trips(run('SEG-12-edge-run', 'long overhang answered taxi'));
    expect(taxi.map((t) => t.mode)).toEqual(['taxi', 'taxi']); // it covers most of the run (issue #366)
    expect(taxi[0]!.awaiting).toBeNull();
  });

  it('SEG-12 a: the question about an edge drive carries the whole drive, so its answer applies (issue #377)', () => {
    for (const [name, whole, waits] of [
      ['from before the camera to a minute before the run ends', [-10, 24], [[-10, 5]]],
      ['over the whole record with a run in it', [-10, 50], [[-10, 5], [25, 50]]],
    ] as const) {
      const day = fixture('SEG-12-edge-run', `${name} (issue #377)`);
      const open = trips(build(day).items);
      const waiting = open.filter((t) => t.awaiting === 'SEG-12');
      expect(waiting.map((t) => [t.start, t.end]), name).toEqual(waits.map(([s, e]) => [at(s), at(e)]));
      // Each part asks with one key, so one answer settles all of them.
      for (const t of waiting) expect(t.reviews.filter((r) => r.rule === 'SEG-12').map((r) => r.key), name).toEqual([{ start: at(whole[0]), end: at(whole[1]) }]);
      const { start, end } = waiting[0]!.reviews.find((r) => r.rule === 'SEG-12')!.key;
      for (const answer of ['own_car', 'taxi', 'other'] as const) {
        const after = trips(build({ ...day, drives: [{ start: (start - at(0)) / 60_000, end: (end - at(0)) / 60_000, answer }] }).items);
        // Own car joins the recorded run (SEG-02); another answer applies to the run too (REV-07 c, issue #366).
        expect(after.map((t) => [t.mode, t.awaiting]), `${name}, ${answer}`).toEqual(answer === 'own_car' ? [['drive', null]] : open.map(() => [answer, null]));
        if (answer === 'own_car') expect(after[0], name).toMatchObject({ start: at(whole[0]), end: Math.max(at(whole[1]), at(25)) });
        expect(after.flatMap((t) => t.reviews.filter((r) => r.rule === 'SEG-12')), `${name}, ${answer}`).toEqual([]);
      }
    }
  });

  it('SEG-12: a drive over a whole standing range records the skipped range', () => {
    const t = trips(run('SEG-12-whole-range', 'drive over a whole standing range'))[0]!;
    expect(t.awaiting).toBe('SEG-12');
    expect(t.evidence.some((e) => e.note.includes('not built'))).toBe(true);
  });

  it('SEG-13 d: a moved silence with one Google stop gets a reviewed drive on the far side', () => {
    const near = run('SEG-13-moved-single-stop', 'visit near the right side, 2 km');
    // SEG-13 e (6): the Google stop 2 km on starts at minute 12, so the car had left by then; no standing time is left and D-43 stands.
    expect(trips(near)[0]).toMatchObject({ route: 'DIST-06', start: at(10), end: at(12) });
    expect(trips(near)[0]!.distance!.value).toBeCloseTo(2000, -1);
    expect(trips(run('SEG-13-joins', 'stop and stop'))[0]!.route).toBe('DIST-06');
  });

  it('SEG-16: a Google stop that fills a moved silence gives its time to the drive (stop and stop; visit over the whole 400 m silence; the 150 to 200 m case)', () => {
    const joins = run('SEG-13-joins', 'stop and stop');
    // The departure is 90 s before the first fix (D-68 (3)); the Google visit held only those 90 s and is gone.
    expect(trips(joins)[0]).toMatchObject({ start: at(38.5), end: at(40) });
    expect(trips(joins)[0]!.evidence.some((e) => e.rule === 'SEG-16')).toBe(true);
    const whole = run('SEG-13-moved-single-stop', 'visit over the whole 400 m silence');
    expect(trips(whole)[0]).toMatchObject({ start: at(10), end: at(11.5) });
    expect(stops(whole).find((x) => x.start === at(11.5))!.evidence.some((e) => e.rule === 'SEG-16')).toBe(true);
    const midway = run('SEG-13-silence-at-stop', 'a far-side visit that starts before the last point at the stop drops the departure (issue #228, SEG-16)');
    expect(trips(midway)[0]).toMatchObject({ start: at(63.5), end: at(65) });
  });

  it('SEG-13 c: an empty silence next to an open side extends that run across it', () => {
    const a = run('SEG-13-empty-open-side', 'closed then open');
    expect(trips(a)[0]!.start).toBe(at(10));
    expect(trips(a)[0]!.parts.map((p) => p.source)).toEqual(['timeline', 'dashcam']);
    const b = run('SEG-13-empty-open-side', 'open then closed');
    expect(trips(b)[0]!.end).toBe(at(15));
  });

  it('SEG-07 before SEG-08, and on a Q1-merged trip', () => {
    // Issue #228: a loop with a stay gets SEG-07's stop with real times, not SEG-08's zero-length one.
    // The SEG rules' own items; the DIST-04 items on the sparse synthetic waypoints are DIST tests' business (design 0014).
    expect(reviewsOf(run('SEG-07-dwell', 'loop with a dwell')).filter((r) => !r.startsWith('DIST'))).toEqual(['SEG-07']);
    expect(stops(run('SEG-07-dwell', 'loop with a dwell'))[1]!.end - stops(run('SEG-07-dwell', 'loop with a dwell'))[1]!.start).toBe(50 * 60_000);
    const two = run('SEG-07-dwell', 'two drives with a dwell');
    expect(trips(two)[0]!.activities).toEqual([0, 1]);
    expect(stops(two)[1]!.end - stops(two)[1]!.start).toBe(25 * 60_000);
  });

  it('SEG-12: overlapping settled ranges are trimmed and reviewed', () => {
    const tl = build(fixture('SEG-12-overlapping-ranges', 'two settled periods overlap'));
    expect(tl.dashcamTime).toEqual([{ start: at(0), end: at(20) }, { start: at(20), end: at(30) }]);
    expect(tl.items[0]!.end).toBe(at(30));
  });

  it('SEG-14: the Google stop cut from a visit over the dashcam stop is the same stay', () => {
    const s = stops(run('SEG-14-positions', 'same stay keeps the dashcam position'))[0]!;
    expect(s.position.source).toBe('dashcam_fix');
    expect(s.end).toBe(at(60));
  });

  it('SEG-09: the no-mode review also fires for a dashcam stop with an order event', () => {
    expect(trips(run('SEG-09-modes', 'no mode into a dashcam stop with an event'))[0]!.reviews[0]!.rule).toBe('SEG-09');
  });
});

describe('second review fixes (design 0011)', () => {
  it('SEG-14: a visit 5 km from the dashcam stop is not the same stay; the miles keep a reviewed gap trip', () => {
    const t = trips(run('SEG-14-positions', 'far visit is not the same stay'));
    expect(t.some((x) => x.route === 'DIST-06' && x.mode === 'drive')).toBe(true);
    expect(trips(run('SEG-14-positions', 'far visit is not the same stay')).length).toBe(2);
  });

  it('SEG-16: the camera saw the car standing to the seam, so the far Google visit starts later (D-19)', () => {
    const items = run('SEG-14-positions', 'far visit is not the same stay');
    const drive = trips(items).find((x) => x.route === 'DIST-06' && x.mode === 'drive')!;
    const line = haversineMeters(stops(items)[0]!.position.value, stops(items)[1]!.position.value);
    const ms = Math.round((line / (25 * 0.44704)) * 1000);
    expect(drive).toMatchObject({ start: at(10), end: at(10) + ms });
    expect(ms).toBeGreaterThan(446_000); expect(ms).toBeLessThan(448_000);
    expect(stops(items)[0]!.end).toBe(at(10));
    expect(stops(items)[1]!.start).toBe(drive.end);
    expect(stops(items)[1]!.evidence.some((e) => e.rule === 'SEG-16')).toBe(true);
  });

  it('SEG-03: the camera ending 300 m from home keeps a zero-length other gap trip in review (issue #80, D-46)', () => {
    const items = run('SEG-14-positions', 'camera ends 300 m from home: the seam keeps a reviewed gap trip');
    const t = trips(items)[0]!;
    expect([t.mode, t.end - t.start, t.reviews.map((r) => r.rule)]).toEqual(['other', 0, ['SEG-03']]);
    expect(stops(items)[1]!.type.value).toBe('home');
  });

  it('SEG-02: a hole under 60 s between an activity and a visit counts as touching', () => {
    const items = run('SEG-02-visit-gaps', '12 s hole is touching');
    expect(items[2]!.start).toBe(items[1]!.end);
    expect(trips(items).length).toBe(1);
  });

  it('SEG-12: a run straddling the trim point is clipped, not dropped', () => {
    const tl = build(fixture('SEG-12-overlapping-ranges', 'a run straddles the trim point'));
    expect(tl.items.length).toBe(3);
    expect(trips(tl.items)[0]!.end).toBeGreaterThan(at(15));
  });

  it('SEG-11: a run clipped under 500 m at the trim point stays in the halt (issue #80)', () => {
    const items = run('SEG-12-overlapping-ranges', 'a run clipped under 500 m at the trim point');
    expect(trips(items).map((t) => [t.start, t.end])).toEqual([[at(2), at(8)]]);
    expect(stops(items)[1]!.start).toBe(at(8));
  });
});

describe('GPS acquiring at silence edges (SEG-11, SEG-13, SEG-14, DIST-06, DIST-07; design 0017, D-43)', () => {
  const F = 'SEG-13-gps-acquiring';
  const hop = plane(2000, 300);
  const near = (a: { lat: number; lng: number }, b: { lat: number; lng: number }, m: number) => expect(haversineMeters(a, b)).toBeLessThan(m);

  for (const name of ['home arrival after a silence', 'home arrival in a new file']) {
    it(`${name}: the stop sits at the hop's last fix, typed home, one trip joined to the track`, () => {
      const items = run(F, name);
      expect(pattern(items)).toBe('S T S');
      const last = stops(items)[1]!;
      expect(last.type.value).toBe('home');
      expect(last.position.source).toBe('dashcam_arrival');
      near(last.position.value, hop, 2);
      const t = trips(items)[0]!;
      expect(t.parts.map((p) => p.source)).toEqual(['timeline', 'dashcam']);
      expect(t.evidence.some((e) => e.rule === 'SEG-11' && e.note.includes('GPS acquiring'))).toBe(true);
    });
  }

  it('SEG-11: the 300 m edge run starts at the first fix after the silence and is kept under 500 m', () => {
    const tl = build(fixture(F, 'home arrival after a silence'));
    expect(tl.runs).toHaveLength(1);
    expect(tl.runs[0]).toMatchObject({ start: at(8), end: at(8.5), edge: true });
  });

  it('SEG-11, SEG-13: a stand under 60 s after the silence is not a stop; the Google drive joins the run (no DIST-06)', () => {
    const items = run(F, 'pulling away from a stop sign');
    expect(pattern(items)).toBe('S T S');
    const t = trips(items)[0]!;
    expect(t.start).toBe(at(5.5));
    expect(t.route).toBeNull();
    expect(t.evidence.map((e) => e.rule)).not.toContain('DIST-06');
    expect(items.every((i) => i.end > i.start || i.kind === 'stop')).toBe(true);
  });

  it('D-43 (SEG-13 c, DIST-07 d): no Google drive, the trip starts at the last fix before the silence, joined by a straight line', () => {
    const items = run(F, 'no Google drive: straight join');
    const t = trips(items)[0]!;
    expect(t.start).toBe(at(5));
    expect(t.parts[0]!.source).toBe('timeline');
    expect(t.route).toBeNull();
    expect(t.distance).toMatchObject({ source: 'track_gaps', confidence: 0.9 });
    expect(t.distance!.value).toBeGreaterThan(5990);
    expect(t.distance!.value).toBeLessThan(6100);
  });

  it('D-43: no Google drive but Timeline points, the join follows them', () => {
    const t = trips(run(F, 'no Google drive: join through points'))[0]!;
    const via = haversineMeters(plane(0, 0), plane(1000, 800)) + 500 + haversineMeters(plane(1500, 800), plane(2000, 0));
    expect(t.distance!.source).toBe('track_gaps');
    expect(t.distance!.value).toBeGreaterThan(4000 + via - 20);
    expect(t.distance!.value).toBeLessThan(4000 + via + 60);
  });

  it('SEG-13 b: a visit lagging through an open silence is cut 3 min before the open side; no zero-length trip, no DIST-06', () => {
    const items = run(F, 'visit lags through the silence');
    expect(items.some((i) => i.kind === 'trip' && i.end === i.start)).toBe(false);
    expect(trips(items)[0]!.start).toBe(at(6));
    expect(trips(items)[0]!.route).toBeNull();
  });

  it('SEG-13 b, d: with both sides closed the cut visit leaves a DIST-06 trip of 3 min, not zero', () => {
    const items = run(F, 'closed both sides');
    const t = trips(items)[0]!;
    expect(t.route).toBe('DIST-06');
    expect(t.end - t.start).toBe(3 * 60_000);
  });

  it('SEG-11 critical path: a short move after a quiet silence is not an edge run and stays in the stop', () => {
    const tl = build(fixture(F, 'short move after a quiet silence'));
    expect(tl.runs).toHaveLength(0);
    expect(pattern(tl.items)).toBe('S');
  });

  it('SEG-11, SEG-14 b: 120 m after a moved silence is no edge run; the stop sits where the move ends', () => {
    const tl = build(fixture(F, '120 m after a moved silence'));
    expect(tl.runs).toHaveLength(0);
    expect(pattern(tl.items)).toBe('S T S');
    near(stops(tl.items)[1]!.position.value, plane(2000, 120), 2);
  });

  it('SEG-11 findRuns: lead start, edge run, no edge run at the first fix of a period', () => {
    const periods = (sc: DayScenario) => expandDay(sc).periods;
    const lead = findRuns(periods({ car: [{ stand: 5 }, { off: 3, east: 2000 }, { stand: 0.25 }, { drive: 5, east: 4000 }, { stand: 1 }] }), [], []);
    expect(lead).toHaveLength(1);
    expect(lead[0]).toMatchObject({ start: at(8), edge: true });
    const edge = findRuns(periods({ car: [{ stand: 5 }, { off: 3, east: 2000 }, { drive: 0.5, north: 300 }, { stand: 1 }] }), [], []);
    expect(edge).toHaveLength(1);
    expect(edge[0]).toMatchObject({ start: at(8), end: at(8.5), edge: true });
    // The first fix of a period: no fix before it, so a 300 m move is a hop; a standstill under 60 s still starts at it.
    expect(findRuns(periods({ car: [{ drive: 0.5, north: 300 }, { stand: 1 }] }), [], [])).toHaveLength(0);
    // (no silence before it, so it is not an "edge" run: the evidence would name a silence that was not there)
    const first = findRuns(periods({ car: [{ stand: 0.25 }, { drive: 5, east: 4000 }, { stand: 1 }] }), [], []);
    expect(first[0]).toMatchObject({ start: at(0), edge: false });
    // A run that starts moving needs no edge clause.
    expect(findRuns(periods({ car: [{ stand: 5 }, { drive: 5, east: 4000 }, { stand: 1 }] }), [], [])[0]).toMatchObject({ edge: false });
  });

  it('SEG-13 b: the stop at a pickup after a stand keeps the stop whole; the 3 min cut is only at the right side', () => {
    const tl = build(fixture(F, 'pickup at the parked car after a stand'));
    expect(pattern(tl.items)).toBe('S T S');
    expect(reviewsOf(tl.items)).toEqual(['SEG-19']); // the order is delivered at the same stop
    const [s0, s1] = stops(tl.items);
    expect(s0!.end).toBe(at(5));
    expect([trips(tl.items)[0]!.start, trips(tl.items)[0]!.end]).toEqual([at(5), at(10)]);
    expect([s1!.start, s1!.end]).toEqual([at(10), at(40)]);
    expect(s1!.events).toHaveLength(2);
    expect(trips(tl.items)).toHaveLength(1);
  });

  it('SEG-11: a bad cold fix after a parked silence is no edge run (it ends where the car stood): no unreviewed phantom drive', () => {
    const input = expandDay(fixture(F, 'bad cold fix after a parked silence'));
    expect(findRuns(input.periods, [], [])).toEqual([]);
    const tl = build(fixture(F, 'bad cold fix after a parked silence'));
    // The 250 m across the silence is a SEG-13 a stretch: one reviewed drive with no dashcam miles, not a run's track.
    expect(tl.runs).toHaveLength(0);
    const t = trips(tl.items)[0]!;
    expect(t.route).toBe('DIST-06');
    expect(t.parts.some((p) => p.source === 'dashcam')).toBe(false);
    expect(t.distance).toMatchObject({ source: 'line', value: 0 });
  });

  it('SEG-13 c: a lone Google walk in an open-side silence joins the run trip: track_gaps 0.9, no review', () => {
    const items = run(F, 'lone Google walk in an open-side silence');
    expect(pattern(items)).toBe('S T S');
    const t = trips(items)[0]!;
    expect(t.mode).toBe('drive');
    expect(t.distance).toMatchObject({ source: 'track_gaps', confidence: 0.9 });
    expect(t.distance!.value).toBeGreaterThan(5990);
    expect(t.distance!.value).toBeLessThan(6010);
    expect(reviewsOf(items)).toEqual([]);
  });

  // 2 Hz fixes: the camera at a higher rate must not change where stops sit or how far a lead reaches back.
  const twoHz = (sc: DayScenario) => {
    const inp = expandDay(sc);
    for (const p of inp.periods) {
      const out: typeof p.fixes = [];
      p.fixes.forEach((f, i) => {
        out.push(f);
        const n = p.fixes[i + 1];
        if (n && n.time - f.time === 1000) out.push({ ...f, lat: (f.lat + n.lat) / 2, lng: (f.lng + n.lng) / 2, time: f.time + 500, epoch: f.epoch + 0.5 });
      });
      p.fixes = out;
    }
    return inp;
  };

  it('SEG-14 b: the standing fix of a short stop piece is not searched in the run after it (2 Hz)', () => {
    const tl = buildTimeline(twoHz({
      car: [{ stand: 5 }, { drive: 5, east: 4000 }, { stand: 5 }],
      google: [{ drive: [-5, 4.5], from: [-1000, 0], to: [0, 0] }, { visit: [4.5, 40], at: [4000, 0] }],
    }));
    const piece = stops(tl.items).find((s) => s.start === at(4.5))!;
    near(piece.position.value, plane(0, 0), 2);
  });

  it('SEG-11: a 54 s stand after a silence at 2 Hz (108 fixes) still leads into the run', () => {
    const periods = twoHz({ car: [{ stand: 5 }, { off: 3, east: 2000 }, { stand: 0.9 }, { drive: 5, east: 4000 }, { stand: 1 }] }).periods;
    expect(findRuns(periods, [], [])[0]).toMatchObject({ start: at(8), edge: true });
  });

  it('DIST-07: a 90 s join at the start is a gap now: track_gaps, 0.9, no review', () => {
    const t = trips(run('SEG-13-open-late-start', '90 s before the first moving fix'))[0]!;
    expect(t.distance).toMatchObject({ source: 'track_gaps', confidence: 0.9 });
    expect(t.reviews).toEqual([]);
  });
});

describe('Conventions, SEG-06, DIST-11: raw positions never build (D-54, critical failure path)', () => {
  const dist = import.meta.glob('../fixtures/synthetic/DIST-11-positions-drive.json', { eager: true, import: 'default' }) as Record<string, { cases: Case[] }>;
  const cases = Object.values(dist).flatMap((f) => f.cases);
  const shape = (items: readonly Item[]) => items.map((i) => ({ ...i, ...(i.kind === 'trip' ? { distance: null, evidence: [] } : {}) }));
  it('covers a drive with parked jitter and positions that wander far inside the visit', () => { expect(cases).toHaveLength(2); });
  for (const c of cases) {
    it(`${c.name}: the same stops, trips, times, positions and reviews as with no positions`, () => {
      const withPositions = build(c);
      const without = build({ ...c, positions: [] });
      expect(shape(withPositions.items)).toEqual(shape(without.items));
      expect(pattern(withPositions.items)).toBe('S T S'); // no SEG-06 drive, no SEG-03 gap trip, no SEG-07 dwell in the visit
      expect(reviewsOf(withPositions.items)).toEqual([]);
      const visit = withPositions.items[2]!;
      const plain = without.items[2]!;
      expect([visit.start, visit.end]).toEqual([plain.start, plain.end]); // the trip's ends are not stretched
    });
  }
});

// Issue #267: the binary search must give the answer of the plain scan over every stop.
describe('overlapsRange (SEG-11, issue #267)', () => {
  const bruteForce = (xs: readonly { start: number; end: number }[], s: number, e: number) => xs.some((x) => x.start < e && x.end > s);
  const tables = {
    none: [],
    one: [{ start: 10, end: 20 }],
    // A long stop that contains later short ones: the running maximum matters.
    longThenShort: [{ start: 0, end: 100 }, { start: 10, end: 20 }, { start: 30, end: 40 }],
    // Given out of order.
    shuffled: [{ start: 50, end: 60 }, { start: 0, end: 5 }, { start: 20, end: 30 }, { start: 10, end: 90 }],
    touching: [{ start: 10, end: 20 }, { start: 20, end: 30 }],
    same: [{ start: 10, end: 20 }, { start: 10, end: 20 }],
  };
  const edges = [-5, 0, 4, 5, 6, 9, 10, 11, 19, 20, 21, 29, 30, 31, 40, 49, 50, 60, 61, 89, 90, 100, 101];
  for (const [name, table] of Object.entries(tables)) {
    it(`matches the scan for every query: ${name}`, () => {
      const sorted = sortRanges(table);
      for (const s of edges) for (const e of edges) {
        if (e < s) continue;
        expect(overlapsRange(sorted, s, e), `${name} (${s}, ${e})`).toBe(bruteForce(table, s, e));
      }
    });
  }
  it('treats a stop ending exactly at s or starting exactly at e as no overlap', () => {
    const sorted = sortRanges([{ start: 10, end: 20 }]);
    expect(overlapsRange(sorted, 20, 30)).toBe(false);
    expect(overlapsRange(sorted, 0, 10)).toBe(false);
    expect(overlapsRange(sorted, 19, 30)).toBe(true);
  });
});

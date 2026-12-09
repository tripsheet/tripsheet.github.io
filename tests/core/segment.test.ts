import { describe, expect, it } from 'vitest';
import { buildTimeline, checkTimeline, findRuns, splitTrip, stopType, type Item, type Stop, type Trip } from '../../src/core/segment';
import { at, expandDay, pattern, plane, type DayScenario } from '../helpers/dayScenario';

interface Case extends DayScenario { name: string; expect: string; reviews: string[] }
const files = import.meta.glob('../fixtures/synthetic/SEG-*.json', { eager: true, import: 'default' }) as Record<string, { rule: string; cases: Case[] }>;
const all = Object.entries(files).flatMap(([path, f]) => f.cases.map((c) => ({ file: path.split('/').pop()!.replace('.json', ''), ...c })));

const build = (sc: DayScenario) => buildTimeline(expandDay(sc));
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
    const carStart = r() < 0.7;
    if (carStart) sc.carStart = 0;
    let carEnd = 0;
    for (let k = 0, n = 2 + pick(5); k < n; k++) {
      const kind = pick(6);
      const len = 3 + pick(20);
      if (kind === 0 || kind === 1) { sc.car!.push({ stand: len }); sc.google!.push({ visit: [t, t + len], at: [x, 0] }); t += len; }
      else if (kind === 2) { const d = 1000 + pick(4000); sc.car!.push({ drive: 4 + pick(6), east: d }); const m = (sc.car![sc.car!.length - 1] as { drive: number }).drive; sc.google!.push({ drive: [t, t + m], from: [x, 0], to: [x + d, 0] }); x += d; t += m; }
      else if (kind === 3) { const d = pick(2) ? 40 : 600; sc.car!.push({ off: len, east: d }); x += d; t += len; }
      else if (kind === 4) { sc.car!.push({ stand: len }); sc.google!.push({ walk: [t + 1, t + 1 + Math.min(len - 2, 6)], from: [x, 0], to: [x + 300, 0] }); t += len; }
      else { sc.car!.push({ stand: len }); sc.orders!.push({ pickup: t + 1, delivery: t + len - 1 }); t += len; }
      carEnd = t;
    }
    if (!carStart) { sc.car = []; sc.google = sc.google!.map((g) => g); }
    void carEnd;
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

  it('SEG-03: no points means DIST-06 over 800 m, other when shorter, other at home', () => {
    expect(trips(run('SEG-03-gap-no-points', '2 km: drive'))[0]).toMatchObject({ mode: 'drive', route: 'DIST-06' });
    expect(trips(run('SEG-03-gap-no-points', '600 m after 15 min: other'))[0]!.mode).toBe('other');
    expect(trips(run('SEG-03-gap-no-points', 'home exception'))[0]!.mode).toBe('other');
  });

  it('SEG-04: merges keep the earlier arrival', () => {
    expect(run('SEG-04-merges', '5 min 300 m')[0]).toMatchObject({ start: at(0), end: at(30) });
    expect(run('SEG-04-merges', 'home 20 h')[0]).toMatchObject({ start: at(0), end: at(1300) });
  });

  it('SEG-05: a drive is carried into the next drive; none later means a review naming it', () => {
    const t = trips(run('SEG-05-short-movement', 'drive carried'));
    expect(t[0]!.carryInMeters).toBeGreaterThan(400);
    const none = stops(run('SEG-05-short-movement', 'no later drive'))[0]!;
    expect(none.reviews[0]!.rule).toBe('SEG-05');
    expect(none.carryMeters).toBeGreaterThan(400);
  });

  it('SEG-06: a lost-movement drive uses DIST-06 and a review', () => {
    expect(trips(run('SEG-06-lost-movement', 'points far apart'))[0]).toMatchObject({ mode: 'drive', route: 'DIST-06' });
  });

  it('SEG-07: the dwell becomes a stop at the mean position inside the trip', () => {
    const items = run('SEG-07-dwell', 'stationary 30 min');
    expect(stops(items)[1]!.position.value.lat).toBeCloseTo(plane(5000, 0).lat, 4);
    expect(stops(items)[1]!.end - stops(items)[1]!.start).toBe(30 * 60_000);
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
    const hop = expandDay(fixture('SEG-11-runs', '90 s hop is a stop'));
    expect(findRuns(hop.periods, [], [])).toEqual([]);
  });

  it('SEG-11 b: a walk in a halt sits between two stops of one halt at one position', () => {
    const items = run('SEG-11-halt-walk', 'walk in a halt');
    const s = stops(items);
    expect(s[0]!.halt).toBe(s[1]!.halt);
    expect(s[0]!.position.value).toEqual(s[1]!.position.value);
  });

  it('SEG-11 c: the traffic halt review carries a question and key', () => {
    const s = stops(run('SEG-11-traffic-halt', '6 min halt')).find((x) => x.reviews.length > 0)!;
    expect(s.reviews[0]).toMatchObject({ rule: 'SEG-11', question: 'Traffic or a real stop?' });
    expect(s.confidence).toBe(0.5);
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

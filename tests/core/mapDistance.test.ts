// DIST-12 (design 0079): distances from the road map, on invented days along an invented plane.
import { describe, expect, it } from 'vitest';
import { mapWay, missingWay, type MapInput } from '../../src/core/distance';
import { parseDoorDash } from '../../src/core/doordash';
import { haversineMeters, type LatLng } from '../../src/core/geo';
import { plainMeters, type DroveAnswer, type Item, type Trip } from '../../src/core/items';
import { NO_ANSWERS, runPipeline, type PipelineAnswers } from '../../src/core/pipeline';
import { applyKeptDistances, applyRoadAnswers, keptOffer, roadAnswer, roadPlan, type RoadAnswer } from '../../src/core/road';
import { createRouter, packLine, RoadMapBuilder, routesInside } from '../../src/core/roadMap';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { readSmsFile } from '../../src/core/sms';
import { parseTimeline } from '../../src/core/timeline';
import { buildTracks } from '../../src/worker/days';
import { expandDay, plane, type DayScenario } from '../helpers/dayScenario';

type Route = MapInput['route'];
const line = haversineMeters;
/** An invented map: every way is `k` times the straight line, whatever the points. */
const times = (k: number): Route => (a, b, p) => ({ meters: line(a, b) * k, via: 0, ignored: p.length > 99 ? 1 : 0, line: [] });
const meters = (m: number): Route => () => ({ meters: m, via: 1, ignored: 0, line: [] });
const mapOf = (route: Route): MapInput => ({ release: 'test.0', route });
const drives = (items: readonly Item[]) => items.filter((i): i is Trip => i.kind === 'trip' && i.mode === 'drive');
const seen = (items: readonly Item[]) => drives(items).map((t) => [t.distance!.source, Math.round(t.distance!.value)]);
const plain = (items: readonly Item[]) => drives(items).map((t) => Math.round(plainMeters(t.distance!)));
const asks = (t: Trip) => t.reviews.map((r) => r.rule);
const notes = (t: Trip) => [...t.distance!.evidence, ...t.evidence].map((e) => `${e.rule}: ${e.note}`).join('\n');
const day = (sc: DayScenario, route?: Route) => buildTimeline({ ...expandDay(sc), ...(route ? { map: mapOf(route) } : {}) }).items;

/** One Google drive of 3 km in a straight line. */
const simple: DayScenario = { google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3000, 0], meters: 3300, points: true }, { visit: [20, 40], at: [3000, 0] }] };
/** Google's distance under the straight line and no points: DIST-03, DIST-04. */
const doubted: DayScenario = { google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3000, 0], meters: 1000, points: false }, { visit: [20, 40], at: [3000, 0] }] };

describe('DIST-12: a drive without the camera takes the way on the road map', () => {
  it('takes the way, longer or shorter, and keeps the distance without it', () => {
    for (const k of [1.4, 1.05]) {
      const [t] = drives(day(simple, times(k)));
      expect(t!.distance).toMatchObject({ source: 'map', confidence: 0.8, map: { release: 'test.0', source: 'activity' } });
      expect(t!.distance!.value).toBeCloseTo(3000 * k, 0);
      expect(plainMeters(t!.distance!)).toBeCloseTo(3300, 0);
      expect(t!.distance!.evidence[0]!.rule).toBe('DIST-12');
      expect(t!.distance!.evidence[0]!.note).toMatch(/without the map 2\.05 mi \(DIST-01\)$/);
    }
  });
  it('is never shorter than the straight line', () => {
    expect(seen(day(simple, meters(100)))).toEqual([['map', 3000]]);
  });
  it('gives the route the drive\'s own places and points', () => {
    const got: { from: LatLng; to: LatLng; n: number }[] = [];
    day(simple, (from, to, p) => { got.push({ from, to, n: p.length }); return null; });
    expect(got).toHaveLength(1);
    expect(line(got[0]!.from, plane(0, 0)) + line(got[0]!.to, plane(3000, 0))).toBeLessThan(1);
    expect(got[0]!.n).toBe(21);
  });
  it('no way, or a point outside the map: everything as without it, and the drive says why (critical failure path)', () => {
    const [was] = drives(day(simple));
    for (const [route, why] of [[() => null, 'no way between'], [() => 'outside', 'lies outside the map']] as [Route, string][]) {
      const [t] = drives(day(simple, route));
      expect(t!.distance).toEqual(was!.distance);
      expect(t!.reviews).toEqual(was!.reviews);
      expect(notes(t!)).toContain(why);
    }
  });
  it('a real small map measures it, and only inside its tiles', () => {
    const b = new RoadMapBuilder(), p = plane(0, 0), q = plane(3000, 0), top = plane(1500, 900);
    b.add({ class: 'residential', geometry: { type: 'LineString', coordinates: [[p.lng, p.lat], [top.lng, top.lat], [q.lng, q.lat]] }, connectors: [{ connector_id: '00000001-0000-4000-8000-000000000001', at: 0 }, { connector_id: '00000002-0000-4000-8000-000000000002', at: 1 }] });
    const route = createRouter(b.finish()), tile = '100,200';
    const bare: DayScenario = { google: simple.google!.map((g) => ({ ...g, points: false })) };
    expect(Math.abs(drives(day(bare, routesInside(route, [tile])))[0]!.distance!.value - 2 * Math.hypot(1500, 900))).toBeLessThan(5);
    expect(drives(day(bare, routesInside(route, ['1,1'])))[0]!.distance!.source).toBe('activity');
  });
  it('never touches a drive the camera measured, whole or partly', () => {
    const car: DayScenario = { car: [{ stand: 10 }, { drive: 5, east: 3000 }, { off: 4, east: 2000 }, { drive: 5, east: 3000 }, { stand: 10 }] };
    expect(day(car, times(2))).toEqual(day(car));
  });
});

describe('DIST-12: the questions', () => {
  it('DIST-04 stays on the built drive (EVT-08 reads it), with its confidence; the run takes it away at the end (D-131)', () => {
    const [was] = drives(day(doubted)), [t] = drives(day(doubted, times(1.5)));
    expect([asks(was!), asks(t!)]).toEqual([['DIST-04'], ['DIST-04']]);
    expect(t!.distance!.confidence).toBe(0.5);
    expect(keptOffer(was!), 'D-110').toEqual({ meters: was!.distance!.value });
    expect(keptOffer(t!)).toEqual({ meters: t!.distance!.value, closes: ['DIST-04'] });
  });
  it('DIST-06: an unknown route is routed too, and its question stays', () => {
    const lost: DayScenario = { car: [{ stand: 10 }, { off: 20, east: 5000 }, { stand: 10 }] };
    const [was] = drives(day(lost)), [t] = drives(day(lost, times(1.3)));
    expect(asks(t!)).toEqual(asks(was!));
    expect(asks(t!)).toEqual(['DIST-06']);
    expect(t!.distance).toMatchObject({ source: 'map', confidence: 0.5, map: { source: 'line' } });
    expect(t!.reviews[0]!.question).toContain('The app uses the fastest way on the road map: 4.04 mi.');
  });
  it('DIST-06 is never replaced by a question only the map raises', () => {
    const input = expandDay({ google: [{ visit: [0, 10], at: [0, 0] }, { other: [10, 20], from: [0, 0], to: [5000, 0], meters: 5000, points: true }, { nomode: [20, 30], from: [5000, 0], to: [5100, 0], meters: 3300, points: true }, { visit: [30, 60], at: [5100, 0] }], orders: [{ pickup: 24, delivery: 31 }] });
    const go = (drove: DroveAnswer[], route?: Route) => buildTimeline({ ...input, answers: { ...input.answers, drove }, ...(route ? { map: mapOf(route) } : {}) }).items;
    const open = new Map(go([]).flatMap((i) => i.reviews).filter((r) => ['SEG-03', 'SEG-06', 'SEG-09'].includes(r.rule)).map((r) => [JSON.stringify(r.key), r]));
    const drove = [...open.values()].map((r): DroveAnswer => ({ rule: r.rule as DroveAnswer['rule'], start: r.key.start, end: r.key.end, position: r.key.position!, drove: 'car' }));
    expect(drives(go(drove)).map(asks)).toEqual([['DIST-06'], ['DIST-06']]);
    expect(drives(go(drove, times(1))).map(asks)).toEqual([['DIST-06'], ['DIST-06']]);
  });
  it('DIST-06 is never replaced by DIST-04 on a drive the map measures, which asks nothing in the end (D-131)', () => {
    const input = expandDay({ google: [{ visit: [0, 10], at: [0, 0] }, { other: [10, 20], from: [0, 0], to: [5000, 0], meters: 5000, points: false }, { nomode: [20, 30], from: [5000, 0], to: [8000, 0], meters: 100, points: false }, { visit: [30, 60], at: [8000, 0] }], orders: [{ pickup: 24, delivery: 31 }] });
    const go = (drove: DroveAnswer[], route?: Route) => buildTimeline({ ...input, answers: { ...input.answers, drove }, ...(route ? { map: mapOf(route) } : {}) }).items;
    const drove = go([]).flatMap((i) => i.reviews).filter((r) => r.rule === 'SEG-09').map((r): DroveAnswer => ({ rule: 'SEG-09', start: r.key.start, end: r.key.end, position: r.key.position!, drove: 'car' }));
    expect(drives(go(drove)).map(asks)).toEqual([['DIST-04'], ['DIST-04']]);
    expect(drives(go(drove, times(1.2))).map(asks)).toEqual([['DIST-06'], ['DIST-06']]);
  });
  // 100 m apart by a detour of 1.5 km out and back, in 10 min.
  const loop = (m: number, dense = false): DayScenario => ({ google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [100, 0], meters: m }, { visit: [20, 40], at: [100, 0] }],
    ...(dense ? { positions: Array.from({ length: 121 }, (_, i): [number, number, number] => [10 + i / 12, i / 1.2, 0]) } : {}) });
  it('DIST-08 asks when only the map makes it slow, and marks the question', () => {
    expect(asks(drives(day(loop(3000)))[0]!)).toEqual([]);
    const [t] = drives(day(loop(3000), meters(120)));
    expect(asks(t!)).toEqual(['DIST-08']);
    expect(t!.reviews[0]!.mapOnly).toBe(true);
    expect(t!.distance!.confidence).toBe(0.5);
  });
  it('DIST-08 still asks when only the distance without the map is slow, and says so', () => {
    const [t] = drives(day(loop(200), meters(590)));
    expect(asks(t!)).toEqual(['DIST-08']);
    expect(t!.reviews[0]!.mapOnly).toBeUndefined();
    expect(t!.reviews[0]!.question).toContain('without the road map it averages under 2 mph, so its times or its way may be wrong');
  });
  it('DIST-08: a dense track excuses only the distance it measured', () => {
    expect(asks(drives(day(loop(200, true)))[0]!)).toEqual([]);
    expect(asks(drives(day(loop(200, true), meters(590)))[0]!)).not.toContain('DIST-08'); // issue #565: the detour is asked instead
    expect(asks(drives(day(loop(200, true), meters(120)))[0]!)).toEqual(['DIST-08']);
  });
});

// Minutes from 08:00 UTC, on a line: the day of issue #507. A winding 3600 m drive over 3 km, 400 m more to the pickup at 24 to 40, then 3.1 km on.
const ll = (x: number): string => `10.000000°, ${(20 + x / (111_195 * Math.cos((10 * Math.PI) / 180))).toFixed(6)}°`;
const ms = (m: number): number => Date.UTC(2026, 2, 2, 8) + m * 60_000, time = (m: number): string => new Date(ms(m)).toISOString();
const visit = (a: number, b: number, x: number) => ({ startTime: time(a), endTime: time(b), visit: { topCandidate: { placeId: `p${a}`, semanticType: 'UNKNOWN', placeLocation: { latLng: ll(x) } } } });
const drive = (a: number, b: number, from: number, to: number, m: number, far?: number) =>
  [{ startTime: time(a), endTime: time(b), activity: { start: { latLng: ll(from) }, end: { latLng: ll(to) }, distanceMeters: m, topCandidate: { type: 'IN_PASSENGER_VEHICLE' } } },
    { startTime: time(a), endTime: time(b), timelinePath: Array.from({ length: (b - a) * 2 + 1 }, (_, k) => { const f = k / ((b - a) * 2);
      return { point: ll(far === undefined ? from + (to - from) * f : f < 0.5 ? from + (far - from) * f * 2 : far + (to - far) * (f - 0.5) * 2), time: time(a + k / 2) }; }) }];
const parsed = (segments: unknown[]) => { const t = parseTimeline('in1', JSON.stringify({ semanticSegments: segments })); if (!t.ok) throw new Error('fixture'); return t.file; };
const orders = parseDoorDash('in2', 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n'
  + '2026-03-02 08:14:00,2026-03-02 08:30:00,2026-03-02 08:55:00,Sample Tacos,1,900,Order Delivered\n');
const text = readSmsFile(JSON.stringify({ listSms: [{ adress: '+15550000000', body: 'New Order: Go to Sample Tacos', time: ms(15), type: 1 }] }), 'in3');
if (!orders.ok || !text.ok) throw new Error('fixture does not parse');
const run = (file: ReturnType<typeof parsed>, o: { route?: Route; offer?: boolean; orders?: boolean; answers?: Partial<PipelineAnswers> } = {}) => runPipeline({
  timeline: [file], doordash: o.orders === false ? [] : [orders.file], dashcam: [], sms: o.offer ? [text.file] : [], given: { timeZone: 'UTC', labels: [], flexMarks: [] },
  answers: { ...NO_ANSWERS, ...o.answers }, ...(o.route ? { map: mapOf(o.route) } : {}),
});
type Run = ReturnType<typeof run>;
/** The road distance `m` accepted, or with `keep` the current distance kept, on the n-th drive. */
const checked = (r: Run, n: number, m: number, keep = false): RoadAnswer => {
  const i = r.items.indexOf(drives(r.items)[n]!);
  return roadAnswer(roadPlan(r.items[i]!, r.items[i - 1], r.items[i + 1], r.facts, r.dashcam.periods)!, { ok: true, meters: m, confidence: 1, sent: 2, ignored: 0, empty: 0, routes: [] }, '0'.repeat(64), n, keep);
};
const shortMove = parsed([visit(0, 10, -3000), ...drive(10, 20, -3000, 0, 3600), ...drive(22, 24, 0, 400, 400), visit(24, 40, 400), ...drive(40, 50, 400, 3400, 3100), visit(50, 60, 3400)]);

describe('DIST-04: no question on a drive the map measures (D-131, issue #582)', () => {
  const file = parsed([visit(0, 10, 0), ...drive(10, 20, 0, 3000, 1000).slice(0, 1), visit(20, 60, 3000)]);
  it('the drive counts at once with the way on the map, and the reason and the low confidence stay', () => {
    const [t] = drives(run(file, { route: times(1.5) }).items);
    expect(asks(t!)).toEqual([]);
    expect(t!.distance).toMatchObject({ source: 'map', confidence: 0.5 });
    expect(notes(t!)).toContain('DIST-04: not well supported');
  });
  it('without a map, or where it has no way or finds a detour nothing shows, the drive still asks (critical failure path)', () => {
    for (const route of [undefined, () => null, times(4)] as (Route | undefined)[]) {
      const [t] = drives(run(file, route ? { route } : {}).items);
      expect(t!.distance!.source).not.toBe('map');
      expect(asks(t!)).toContain('DIST-04');
    }
  });
  it('another question about the distance stays', () => {
    const slow = parsed([visit(0, 10, 0), ...drive(10, 80, 0, 3000, 1000).slice(0, 1), visit(80, 100, 3000)]);
    expect(asks(drives(run(slow, { route: times(1.2) }).items)[0]!).filter((r) => r.startsWith('DIST'))).toEqual(['DIST-08']);
  });
});

describe('DIST-12, SEG-05: the meters of an absorbed drive count once', () => {
  const x = times(1.2);
  it('the map runs to the stop\'s position, so the next drive gets none of them; without the map it still does', () => {
    expect(seen(run(shortMove).items)).toEqual([['activity', 3600], ['activity', 3500]]);
    const r = run(shortMove, { route: x });
    expect(seen(r.items)).toEqual([['map', 4080], ['map', 3600]]);
    expect(plain(r.items)).toEqual([3600, 3500]);
  });
  it('no way to where the absorbed drive began: both distances are taken without the map', () => {
    const zero = plane(0, 0);
    const r = run(shortMove, { route: (a, b, p) => (line(b, zero) < 5 ? null : x(a, b, p)) });
    expect(seen(r.items)).toEqual([['map', 4080], ['map', 4000]]);
    expect(plain(r.items)).toEqual([3600, 3500]);
  });
  it('the drive in stays as now: as today', () => {
    const start = plane(-3000, 0);
    const r = run(shortMove, { route: (a, b, p) => (line(a, start) < 5 ? 'outside' : x(a, b, p)) });
    expect(seen(r.items)).toEqual([['activity', 3600], ['map', 4000]]);
  });
  it('a road distance accepted under a SEG-18 "Yes": undoing it gives back only the absorbed meters the map does not hold in the drive before (issue #487)', () => {
    const walk = { startTime: time(40), endTime: time(50), activity: { start: { latLng: ll(3400) }, end: { latLng: ll(4000) }, distanceMeters: 600, topCandidate: { type: 'WALKING' } } };
    const file = parsed([visit(0, 10, 0), ...drive(10, 20, 0, 3000, 3600), ...drive(22, 24, 3000, 3400, 400), visit(24, 40, 3400), walk, visit(50, 60, 4000), ...drive(60, 70, 4000, 8000, 4100), visit(70, 90, 8000)]);
    const go = (route: Route | undefined, yes: boolean, roads: RoadAnswer[] = []) => {
      const of = (kept: PipelineAnswers['kept']) => run(file, { orders: false, ...(route ? { route } : {}), answers: { kept, roads } });
      const q = of([]).items.flatMap((i) => i.reviews).find((r) => r.rule === 'SEG-03')!;
      return of(yes ? [{ rule: 'SEG-03', start: q.key.start, end: q.key.end, position: q.key.position!, drove: 'car' }] : []);
    };
    // The map's way to the stop is 480 m longer than the one to where the absorbed drive began (it holds all 400 m), or only 260 m.
    const near = plane(3000, 0), partly: Route = (a, b, p) => times(line(b, near) < 5 ? 1.2 + 220 / 3000 : 1.2)(a, b, p);
    for (const [route, back] of [[undefined, 5400], [x, 5000], [partly, 5140]] as const) for (const accepted of [undefined, route]) {
      const yes = go(accepted, true), a = checked(yes, drives(yes.items).length - 1, 5000);
      expect(seen(go(route, true, [a]).items).at(-1)).toEqual(['road', 5000]);
      expect(seen(go(route, false, [a]).items).at(-1)).toEqual(['road', back]);
    }
  });
  it('a road distance on the drive in, accepted before or after the map, holds as much as the map', () => {
    for (const from of [run(shortMove), run(shortMove, { route: x })]) {
      expect(seen(run(shortMove, { route: x, answers: { roads: [checked(from, 0, 4300)] } }).items)).toEqual([['road', 4300], ['map', 3600]]);
    }
  });
  it('"Keep D" on the drive in counts as the map', () => {
    // Keeping needs an open question on the page only; the core applies the answer to any drive it fits.
    expect(seen(run(shortMove, { route: x, answers: { roads: [checked(run(shortMove), 0, 4300, true)] } }).items)).toEqual([['activity', 3600], ['map', 3600]]);
  });
  it('a road distance on the next drive keeps the carry it was accepted with, less what one on the drive in holds', () => {
    const before = checked(run(shortMove), 1, 3900);
    expect(seen(run(shortMove, { route: x, answers: { roads: [before] } }).items)[1]).toEqual(['road', 3900]);
    expect(seen(run(shortMove, { route: x, answers: { roads: [checked(run(shortMove), 0, 4300), before] } }).items)[1]).toEqual(['road', 3500]);
    const after = checked(run(shortMove, { route: x }), 1, 3700); // its carry is 0 already
    expect(seen(run(shortMove, { route: x, answers: { roads: [checked(run(shortMove), 0, 4300), after] } }).items)[1]).toEqual(['road', 3700]);
    expect(seen(run(shortMove, { answers: { roads: [after] } }).items)[1], 'the map removed').toEqual(['road', 4100]);
  });
  it('a map that holds none of the absorbed drive: an accepted next drive changes only with its carry', () => {
    // The way to the stop is as long as the way to where the absorbed drive began, so the map holds none of its 400 m; the road distance alone would hold them.
    const end = plane(400, 0);
    const flat: Route = (a, b) => ({ meters: line(a, line(b, end) < 5 ? plane(0, 0) : b) * 1.3, via: 0, ignored: 0, line: [] });
    const into = checked(run(shortMove), 0, 4300);
    const before = checked(run(shortMove, { answers: { roads: [into] } }), 1, 3300); // the road distance held the 400 m
    expect(seen(run(shortMove, { route: flat, answers: { roads: [into, before] } }).items)[1]).toEqual(['road', 3700]);
    const after = checked(run(shortMove, { route: flat, answers: { roads: [into] } }), 1, 3700);
    expect(seen(run(shortMove, { route: flat, answers: { roads: [after] } }).items)[1], 'the first answer removed').toEqual(['road', 3700]);
  });
  it('a next drive the camera measured gets the carry too, and keeps its distance without the map', () => {
    const cam: DayScenario = { google: [{ visit: [0, 10], at: [-3000, 0] }, { drive: [10, 20], from: [-3000, 0], to: [0, 0], meters: 3600, points: true }, { drive: [22, 24], from: [0, 0], to: [400, 0], meters: 400 }, { visit: [24, 40], at: [400, 0] }],
      carStart: 30, carAt: [400, 0], car: [{ stand: 10 }, { drive: 10, east: 3000 }, { stand: 10 }] };
    const was = day(cam), now = day(cam, x);
    expect(seen(was)).toEqual([['activity', 3600], ['track', 3400]]);
    expect(seen(now)).toEqual([['map', 4080], ['track', 3000]]);
    expect(plain(now)).toEqual([3600, 3400]);
    expect(notes(drives(now)[1]!)).toContain('DIST-12: the drive before this one was measured on the road map');
  });
});

describe('DIST-12, EVT-08: an offer splits a drive as without the map', () => {
  it('the parts share the map distance in proportion to their distances without it', () => {
    const was = run(shortMove, { offer: true }), r = run(shortMove, { offer: true, route: times(1.2) });
    expect(drives(r.items)).toHaveLength(3);
    expect(plain(r.items)).toEqual(plain(was.items));
    const [a, b] = drives(r.items).map((t) => t.distance!);
    expect([a!.source, b!.source]).toEqual(['map', 'map']);
    expect(a!.value + b!.value).toBeCloseTo(4080, 0);
    expect(a!.value / b!.value).toBeCloseTo(plainMeters(a!) / plainMeters(b!), 5);
    expect(checkTimeline(r.items)).toEqual([]);
  });
  it('a drive whose carried meters the map changed is split as without it (issue #565)', () => {
    const later = parseDoorDash('in2', 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n2026-03-02 08:44:00,2026-03-02 08:55:00,2026-03-02 09:15:00,Sample Tacos,1,900,Order Delivered\n');
    const offer = readSmsFile(JSON.stringify({ listSms: [{ adress: '+15550000000', body: 'New Order: Go to Sample Tacos', time: ms(45), type: 1 }] }), 'in3');
    if (!later.ok || !offer.ok) throw new Error('fixture');
    const file = parsed([visit(0, 10, -3000), ...drive(10, 20, -3000, 0, 3600), ...drive(22, 24, 0, 400, 400), visit(24, 40, 400), ...drive(40, 50, 400, 3400, 3100), visit(50, 65, 3400), ...drive(65, 75, 3400, 6400, 3100), visit(75, 90, 6400)]);
    const go = (route?: Route) => runPipeline({ timeline: [file], doordash: [later.file], dashcam: [], sms: [offer.file], given: { timeZone: 'UTC', labels: [], flexMarks: [] }, answers: NO_ANSWERS, ...(route ? { map: mapOf(route) } : {}) }).items;
    expect(drives(go())).toHaveLength(4);
    expect(plain(go(times(1.2)))).toEqual(plain(go()));
  });
  it('the parts of a drive the map does not measure still say why', () => {
    const parts = drives(run(shortMove, { offer: true, route: () => 'outside' }).items);
    expect(parts).toHaveLength(3);
    for (const t of parts) expect(notes(t)).toContain('lies outside the map');
  });
  it('a question only the map raises stops no split and goes to both parts', () => {
    const loop = parsed([visit(0, 10, 0), ...drive(10, 20, 0, 100, 3000, 1500), visit(20, 40, 100), ...drive(40, 50, 100, 3100, 3100), visit(50, 60, 3100)]);
    expect(drives(run(loop, { offer: true }).items)).toHaveLength(3);
    const [a, b, c] = drives(run(loop, { offer: true, route: times(1.2) }).items);
    expect(c, 'split').toBeDefined();
    expect([asks(a!), asks(b!)]).toEqual([['DIST-08'], ['DIST-08']]);
    expect(a!.reviews[0]!.key).toEqual(b!.reviews[0]!.key);
  });
});

describe('DIST-12: saved answers', () => {
  const at = (route?: Route) => { const items = day(doubted, route); return { items, i: items.indexOf(drives(items)[0]!) }; };
  const facts = expandDay(doubted).facts;
  const keep = (route?: Route): RoadAnswer => { const { items, i } = at(route); return roadAnswer(roadPlan(items[i]!, items[i - 1], items[i + 1], facts, [])!, { ok: true, meters: 5000, confidence: 1, sent: 2, ignored: 0, empty: 0, routes: [] }, '0'.repeat(64), 0, true); };
  const apply = (a: RoadAnswer, route?: Route): Trip => drives(applyRoadAnswers(at(route).items, [a], facts, []).items)[0]!;
  it('"Keep D" from before the map keeps D in place of the map\'s distance', () => {
    const t = apply(keep(), times(1.5));
    expect(t.distance).toMatchObject({ source: 'points', kept: true, confidence: 1 });
    expect(t.distance!.map).toBeUndefined();
    expect(t.distance!.value).toBeCloseTo(3000, 0);
    expect(t.reviews).toEqual([]);
  });
  it('"Keep D" of a map distance holds while the map reads the same, and asks again for a newer map or none', () => {
    const a = keep(times(1.5));
    expect(a.replaced.rules).toContain('DIST-12');
    expect(apply(a, times(1.5)).distance).toMatchObject({ source: 'map', kept: true });
    expect(asks(apply(a, times(1.7)))).toContain('DIST-09');
    expect(asks(apply(a))).toContain('DIST-09');
    // The map's distance was the straight line: the same number without the map is not the one that was kept.
    const same = apply(keep(times(1)));
    expect(same.reviews.find((r) => r.rule === 'DIST-09')!.question).toContain('came from the road map');
  });
  it('a distance kept with D-110\'s button before the map comes back as a question that names it', () => {
    const { items, i } = at(), t = items[i] as Trip;
    const k = { rule: 'DIST-04' as const, start: t.start, end: t.end, meters: t.distance!.value };
    expect(asks(drives(applyKeptDistances(items, [k]))[0]!)).toEqual([]);
    for (const f of [1, 1.5]) {
      const [now] = drives(applyKeptDistances(at(times(f)).items, [k]));
      expect(asks(now!)).toEqual(['DIST-04']);
      expect(now!.reviews[0]!.question).toContain('You kept 1.86 mi before, but the road map measures this drive now.');
    }
  });
});

describe('DIST-12: a map distance kept without a road check (design 0079, 5)', () => {
  const at = (route?: Route) => { const items = day(doubted, route); return { items, t: drives(items)[0]! }; };
  const more = (items: readonly Item[], rule: string, extra: object = {}): Item[] => items.map((i) => (i.kind === 'trip' ? { ...i, reviews: [...i.reviews, { rule, question: `q ${rule}?`, key: { start: i.start, end: i.end }, ...extra }] } : i));
  const kept = (t: Trip) => ({ rule: 'DIST-04' as const, start: t.start, end: t.end, ...keptOffer(t)! });
  const apply = (items: readonly Item[], k: ReturnType<typeof kept>): Trip => drives(applyKeptDistances(items, [k]))[0]!;

  it('one answer closes every open distance question, and leaves the miles, the confidence and the other questions', () => {
    const items = more(more(at(times(1.5)).items, 'DIST-08'), 'CLS-06'), t = drives(items)[0]!;
    expect(kept(t).closes).toEqual(['DIST-04', 'DIST-08']);
    const got = apply(items, kept(t));
    expect(asks(got)).toEqual(['CLS-06']);
    expect(got.distance).toMatchObject({ value: t.distance!.value, source: 'map', confidence: 0.5 });
    expect(got.distance!.evidence.at(-1)!.note).toContain('kept by you without a road check: 2.80 mi, an estimate');
    expect(got.closed).toEqual([{ rule: 'DIST-04', key: { start: t.start, end: t.end } }]);
  });
  it('a question the user never saw, a newer map or no map: every question stays and one names the old distance (critical failure path)', () => {
    const { items, t } = at(times(1.5)), k = kept(t);
    for (const [now, rules, why] of [
      [more(items, 'DIST-08'), ['DIST-04', 'DIST-08'], 'q DIST-08? You kept 2.80 mi before, but this question was not open then.'],
      [at(times(1.7)).items, ['DIST-04'], 'You kept 2.80 mi before, but this drive changed since.'],
      [at().items, ['DIST-04'], 'You kept 2.80 mi before, but that distance came from the road map, which does not measure this drive now.'],
    ] as const) {
      const got = apply(now, k);
      expect(asks(got)).toEqual(rules);
      expect(got.reviews.filter((r) => r.question.includes(why))).toHaveLength(1);
      expect(got.closed).toBeUndefined();
    }
  });
  it('the same number without the map is not the one that was kept', () => {
    const k = kept(at(times(1)).t); // the straight line, by the map
    expect(asks(apply(at().items, k))).toEqual(['DIST-04']);
  });
  it('covers no drive with an old road answer that no longer fits, or with nothing open about its distance', () => {
    const { items } = at(times(1.5));
    expect(keptOffer(drives(more(items, 'DIST-09', { road: { start: 0, end: 1, meters: 5 } }))[0]!)).toBeNull();
    expect(keptOffer(drives(day(simple, times(1.5)))[0]!)).toBeNull();
  });
  it('each part of a split drive with the map\'s question has an answer of its own', () => {
    const loop = parsed([visit(0, 10, 0), ...drive(10, 20, 0, 100, 3000, 1500), visit(20, 40, 100), ...drive(40, 50, 100, 3100, 3100), visit(50, 60, 3100)]);
    const go = (answers: Partial<PipelineAnswers>) => drives(run(loop, { offer: true, route: times(1.2), answers }).items);
    const parts = go({}).slice(0, 2);
    expect(go({ kept: parts.map(kept) }).slice(0, 2).map(asks)).toEqual([[], []]);
  });
});

describe('DIST-12: CAN-04 tests the distance without the map', () => {
  // 3 km apart with no order near: Google's distance or the map's makes the detour.
  const far = (m: number) => parsed([visit(0, 10, 0), ...drive(10, 25, 0, 3000, m), visit(25, 60, 3000), ...drive(60, 70, 3000, 9000, 6100), visit(70, 90, 9000)]);
  const detour = (m: number, route?: Route) => run(far(m), { orders: false, ...(route ? { route } : {}) }).items.flatMap((i) => [...i.evidence, ...((i as Trip).category?.evidence ?? [])]).filter((e) => e.rule === 'CAN-04').map((e) => e.note);
  it('the map alone makes no detour, and takes none away', () => {
    expect(detour(3300, times(3))).toEqual([]);
    expect(detour(9000)[0]).toContain('distance 5.59 mi is 3.0 times');
    expect(detour(9000, times(1.1))[0]).toContain('distance 5.59 mi without the road map (2.05 mi by it) is 3.0 times');
    // After the last order of the day: the drive that asks names both distances.
    const late = parsed([visit(0, 20, 0), ...drive(20, 28, 0, 3000, 3300), visit(28, 40, 3000), ...drive(40, 50, 3000, 6000, 3300), visit(50, 60, 6000), ...drive(60, 75, 6000, 9000, 9000), visit(75, 85, 9000), ...drive(85, 95, 9000, 15000, 6100), visit(95, 120, 15000)]);
    const asked = run(late, { route: times(1.1) }).items.flatMap((i) => i.reviews).find((r) => r.rule === 'CAN-04');
    expect(asked?.question).toContain('is 2.05 mi by the road map and 5.59 mi without it, and the straight line is 1.86 mi.');
  });
});

describe('DIST-12, SEG-18: the missing way of the car by road', () => {
  const walked = (x: number): DayScenario => ({ google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3000, 0] }, { visit: [20, 30], at: [3000, 0] }, { walk: [30, 45], from: [3000, 0], to: [x, 0] }, { visit: [45, 60], at: [x, 0] },
    { drive: [60, 70], from: [x, 0], to: [8000, 0] }, { visit: [70, 90], at: [8000, 0] }] });
  const build = (drove: DroveAnswer[], route?: Route) => { const input = expandDay(walked(4000)); return buildTimeline({ ...input, answers: { ...input.answers, drove }, ...(route ? { map: mapOf(route) } : {}) }).items; };
  it('"Yes" adds what the question says: the way by road, without the points of the walk', () => {
    const r = build([], times(1.5)).flatMap((i) => i.reviews).find((x) => x.rule === 'SEG-03')!;
    expect(r.question).toContain('"Yes" adds 0.93 mi by road, the other answers add nothing.');
    const seenPoints: number[] = [];
    const items = build([{ rule: 'SEG-03', start: r.key.start, end: r.key.end, position: r.key.position!, drove: 'car' }], (a, b, p) => { if (Math.abs(line(a, b) - 1000) < 5) seenPoints.push(p.length); return times(1.5)(a, b, p); });
    const t = drives(items).find((x) => x.way !== undefined)!;
    expect(t.distance).toMatchObject({ source: 'map', map: { source: 'line' } });
    expect(t.distance!.value).toBeCloseTo(1500, 0);
    expect(new Set(seenPoints)).toEqual(new Set([0]));
    expect(asks(t)).toEqual(['DIST-06']);
  });
  it('beside another answered gap: the shorter by road counts, and the distance without the map stays today\'s', () => {
    // The walk alone is 1000 m, the whole missing way 1500 m; by road the walk is the longer one.
    const input = expandDay({ google: [{ visit: [0, 10], at: [0, 0] }, { drive: [10, 20], from: [0, 0], to: [3000, 0] }, { visit: [20, 30], at: [3000, 0] }, { walk: [30, 40], from: [3000, 0], to: [4000, 0] }, { visit: [40, 45], at: [4000, 0] },
      { visit: [50, 60], at: [4500, 0] }, { drive: [60, 70], from: [4500, 0], to: [8000, 0] }, { visit: [70, 90], at: [8000, 0] }] });
    const route: Route = (a, b) => ({ meters: line(a, b) * (Math.abs(line(a, b) - 1000) < 20 ? 2 : 1.05), via: 0, ignored: 0, line: [] });
    const go = (drove: DroveAnswer[], map: boolean) => buildTimeline({ ...input, answers: { ...input.answers, drove }, ...(map ? { map: mapOf(route) } : {}) }).items;
    const answer = (items: readonly Item[], starts: string, drove: 'car' | 'other'): DroveAnswer => { const r = items.flatMap((i) => i.reviews).find((x) => x.question.startsWith(starts))!; return { rule: 'SEG-03', start: r.key.start, end: r.key.end, position: r.key.position!, drove }; };
    const gap = answer(go([], false), 'Your timeline', 'other');
    const yes = (map: boolean) => { const items = go([gap], map); return drives(go([gap, answer(items, 'Your drive that ended', 'car')], map)).find((t) => t.way !== undefined)!.distance!; };
    expect(yes(false).value).toBeCloseTo(1000, 0);
    expect(yes(true).value).toBeCloseTo(1575, 0);
    expect(plainMeters(yes(true))).toBeCloseTo(1000, 0);
    expect(go([gap], true).flatMap((i) => i.reviews).find((r) => r.question.startsWith('Your drive that ended'))!.question).toContain('"Yes" adds 0.98 mi by road');
  });
  it('inside a dash session (D-137) the way by road counts without a question, but a detour of the map counts the straight line', () => {
    const go = (k: number) => { const items = buildTimeline({ ...expandDay({ ...walked(4000), sessions: [[5, 65]] }), map: mapOf(times(k)) }).items; return drives(items).find((t) => t.way !== undefined)!; };
    expect(go(1.5)).toMatchObject({ reviews: [], distance: { source: 'map' } });
    expect(go(1.5).distance!.value).toBeCloseTo(1500, 0);
    expect(go(4)).toMatchObject({ reviews: [], distance: { source: 'line' } });
    expect(go(4).distance!.value).toBeCloseTo(1000, 0);
    expect(go(4).evidence.some((e) => e.rule === 'DIST-12' && e.note.includes('detour'))).toBe(true);
  });
  it('no way by road: the straight line, as without the map', () => {
    expect(build([], () => null).flatMap((i) => i.reviews).map((r) => r.question)).toEqual(build([]).flatMap((i) => i.reviews).map((r) => r.question));
  });
});

describe('DIST-07 h, DIST-12: the day map draws the way the drive was measured along', () => {
  /** `times(k)` by a corner 500 m north of the middle. */
  const corner = (a: LatLng, b: LatLng): LatLng => ({ lat: (a.lat + b.lat) / 2 + 500 / 111_195, lng: (a.lng + b.lng) / 2 });
  const bent = (k: number): Route => (a, b, p) => ({ ...(times(k)(a, b, p) as { meters: number; via: number; ignored: number }), line: packLine([corner(a, b)]) });
  const tracks = (r: Pick<Run, 'items' | 'facts' | 'dashcam'>) => r.items.flatMap((it, i) => (it.kind === 'trip' && it.mode === 'drive' ? [buildTracks(r as Run).get(i)!] : []));
  const off = (p: [number, number], q: LatLng): number => line({ lat: p[0], lng: p[1] }, q);
  const length = (pts: [number, number][]): number => pts.slice(1).reduce((sum, p, i) => sum + off(pts[i]!, { lat: p[0], lng: p[1] }), 0);

  it('from the place it was measured from, along the way, to the stop; a drive the map does not measure stays as it was', () => {
    const plainRun = run(shortMove), start = plane(-3000, 0), r = run(shortMove, { route: (a, b, p) => (line(a, start) < 5 ? 'outside' : bent(1.2)(a, b, p)) });
    const [first, second] = tracks(r);
    expect(first).toEqual(tracks(plainRun)[0]);
    expect(second!.map((p) => [p.source, p.points.length])).toEqual([['map', 3], ['google', expect.any(Number)]]);
    [plane(400, 0), corner(plane(400, 0), plane(3400, 0)), plane(3400, 0)].forEach((q, i) => expect(off(second![0]!.points[i]!, q)).toBeLessThan(3));
  });
  it('issue #518: beside the way stands the line it had without the map, with every recorded point, those DIST-11 leaves out too', () => {
    const r = run(shortMove, { route: bent(1.2) }), i = r.items.findIndex((x) => x.kind === 'trip' && x.mode === 'drive'), t = r.items[i]!;
    const at = (n: number): LatLng => (r.items[n] as Extract<Run['items'][number], { kind: 'stop' }>).position.value;
    const raw = { ...plane(700, 30), time: t.start + 60_000 }, path = { ...plane(720, 0), time: t.start + 60_000 };
    const g = buildTracks({ ...r, facts: { ...r.facts, track: [raw], points: [path] } } as unknown as Run).get(i)!.find((p) => p.source === 'google')!;
    expect(g.points).toHaveLength(3);
    [at(i - 1), raw, at(i + 1)].forEach((q, k) => expect(off(g.points[k]!, q)).toBeLessThan(3));
    expect(g.dots).toHaveLength(2);
    [raw, path].forEach((q, k) => expect(off(g.dots![k]!, q)).toBeLessThan(3));
    expect(tracks(run(shortMove)).flat().some((p) => p.source === 'google')).toBe(false);
  });
  it('a road distance the user accepted, or a distance kept from before the map, is not drawn along the way', () => {
    const was = tracks(run(shortMove));
    for (const keep of [false, true]) {
      const r = run(shortMove, { route: bent(1.2), answers: { roads: [checked(run(shortMove), 0, 4300, keep)] } });
      expect(tracks(r)[0]).toEqual(was[0]);
      expect(tracks(r)[1]![0]!.source).toBe('map');
    }
  });
  it('EVT-08: the parts of a split drive draw their shares of the one way', () => {
    const whole = tracks(run(shortMove, { route: bent(1.2) }))[0]![0]!.points, r = run(shortMove, { offer: true, route: bent(1.2) });
    const [a, b] = tracks(r).map((t) => t[0]!.points), [x, y] = drives(r.items).map((t) => t.distance!.value);
    expect(a!.at(-1)).toEqual(b![0]);
    expect([a![0], b!.at(-1)]).toEqual([whole[0], whole.at(-1)]);
    expect(length(a!) / length(whole)).toBeCloseTo(x! / (x! + y!), 2);
    expect(length(a!) + length(b!)).toBeCloseTo(length(whole), -1);
  });
  it('holds only the coordinates of a recorded point it starts at, not its time or file', () => {
    const p = { ...plane(0, 0), time: 5, origin: { fileId: 'f' } }, r = mapWay(times(1), p, plane(1000, 0), []);
    expect(r).toMatchObject({ drawn: { from: plane(0, 0) } });
    expect(Object.keys((r as { drawn: { from: LatLng } }).drawn.from)).toEqual(['lat', 'lng']);
  });
  it('SEG-18: the one of the two ways that counts', () => {
    const at = (x: number) => plane(x, 0), way = { from: at(0), to: at(1000), or: { from: at(0), to: at(1500) } };
    const shorter = (m: number) => missingWay((a, b) => ({ meters: line(a, b) > 1200 ? m : 2000, via: 0, ignored: 0, line: [] }), way);
    expect(shorter(1600)).toMatchObject({ meters: 1600, drawn: { to: at(1500) } });
    expect(shorter(2100)).toMatchObject({ meters: 2000, drawn: { to: at(1000) } });
  });
});

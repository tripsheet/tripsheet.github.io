// DIST-09 (design 0004, section 7): the request, the reading of the answer and the accepted answers. Invented data only.
import { describe, expect, it } from 'vitest';
import type { KeptAnswer, Item, Stop, Trip } from '../../src/core/items';
import { applyKeptDistances, applyRoadAnswers, decodePolyline6, keptOffer, matchRoutes, MAX_COORDINATES, MSG_NOT_FOLLOWED, readMatch, roadAnswer, roadPlan, validMatch, type RoadAnswer, type RoadPlan } from '../../src/core/road';
import { buildTimeline } from '../../src/core/segment';
import type { TimedPoint } from '../../src/core/track';
import { expandDay, plane, type DayScenario } from '../helpers/dayScenario';
import * as partly from '../fixtures/synthetic/DIST-07-partly-covered.json';
import shortMoves from '../fixtures/synthetic/SEG-05-short-movement.json';

const T0 = Date.UTC(2026, 0, 5, 12, 0, 0);
const MIN = 60_000;
const pts = (p: readonly TimedPoint[]) => ({ points: p, track: p });
const stop = (minute: number, x: number, until: number): Stop => ({
  kind: 'stop', start: T0 + minute * MIN, end: T0 + until * MIN, position: { value: plane(x, 0), confidence: 0.7, evidence: [], source: 'timeline_visit' },
  type: { value: 'stop', confidence: 0.7, evidence: [], place: null }, visit: null, halt: null, carryMeters: 0, offer: null, offerPoint: false, personal: null,
  events: [], confidence: 0.7, evidence: [], reviews: [],
});
/** A Google drive trip from minute `a` to `b`, measured at `meters` by `source`. */
const trip = (a: number, b: number, meters: number, source: NonNullable<Trip['distance']>['source'] = 'activity', reviews: string[] = []): Trip => ({
  kind: 'trip', start: T0 + a * MIN, end: T0 + b * MIN, mode: 'drive', parts: [{ source: 'timeline', start: T0 + a * MIN, end: T0 + b * MIN }], activities: [0],
  route: null, awaiting: null, carryInMeters: 0, offerAt: null,
  distance: { value: meters, source, confidence: 0.8, evidence: [{ rule: 'DIST-01', note: 'Google' }] },
  category: null, chain: null, vehicle: null, confidence: 0.5, evidence: [],
  reviews: reviews.map((rule) => ({ rule, question: '?', key: { start: T0 + a * MIN, end: T0 + b * MIN } })),
});
/** `n` points evenly along x from 0 to `meters`, strictly inside the minutes [a, b]. */
const line = (n: number, a: number, b: number, meters: number): TimedPoint[] =>
  Array.from({ length: n }, (_, k) => ({ ...plane(((k + 1) / (n + 1)) * meters, 0), time: Math.round(T0 + (a + ((k + 1) / (n + 1)) * (b - a)) * MIN) }));
const params = (plan: RoadPlan) => new URLSearchParams(plan.path!.split('?')[1]);

function encode6(points: [number, number][]): string {
  let out = '', pLat = 0, pLng = 0;
  const one = (v: number): void => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    while (x >= 0x20) { out += String.fromCharCode((0x20 | (x & 0x1f)) + 63); x >>= 5; }
    out += String.fromCharCode(x + 63);
  };
  for (const [lat, lng] of points) {
    const a = Math.round(lat * 1e6), b = Math.round(lng * 1e6);
    one(a - pLat); one(b - pLng); pLat = a; pLng = b;
  }
  return out;
}
/** An invented OSRM answer: one matching over every coordinate, each leg `leg` meters; `nulls` are unmatched coordinates. */
function answer(plan: RoadPlan, leg: number, nulls: number[] = [], split?: number): string {
  let w = 0, m = 0;
  const tracepoints = Array.from({ length: plan.coordinates }, (_, k) => {
    if (nulls.includes(k)) return null;
    if (split !== undefined && k === split) { m = 1; w = 0; }
    return { matchings_index: m, waypoint_index: w++, location: [0, 0], name: '' };
  });
  const count = (mi: number) => tracepoints.filter((t) => t?.matchings_index === mi).length;
  const matching = (mi: number) => ({ confidence: 0.8 - mi * 0.1, distance: 1, duration: 1, weight: 1, weight_name: 'routability', geometry: encode6([[10, 20], [10.001, 20.001]]),
    legs: Array.from({ length: Math.max(0, count(mi) - 1) }, () => ({ distance: leg, duration: 1, weight: 1, summary: '', steps: [] })) });
  return JSON.stringify({ code: 'Ok', matchings: split === undefined ? [matching(0)] : [matching(0), matching(1)], tracepoints });
}

describe('DIST-09 request: thinning and timestamps', () => {
  const from = stop(0, 0, 0), to = stop(100, 40_000, 110);
  const t = trip(0, 100, 30_000);
  const points = line(400, 0, 100, 40_000);
  const plan = roadPlan(t, from, to, pts(points), [])!;

  it('400 points on a whole trip: at most MAX_COORDINATES, both stops kept, spacing at least 100 m', () => {
    expect(plan.path).not.toBeNull();
    expect(plan.coordinates).toBeLessThanOrEqual(MAX_COORDINATES);
    expect(plan.coordinates).toBeGreaterThanOrEqual(MAX_COORDINATES - 2);
    expect(plan.pieces).toEqual([expect.objectContaining({ first: 0, last: plan.coordinates - 1, points: 400 })]);
    expect(plan.gaps).toEqual([]);
    const coords = plan.path!.split('?')[0]!.replace('/match/v1/driving/', '').split(';');
    expect(coords[0]).toBe(`${plane(0, 0).lng.toFixed(5)},${plane(0, 0).lat.toFixed(5)}`); // lng,lat, 5 decimals
    expect(coords.at(-1)).toBe(`${plane(40_000, 0).lng.toFixed(5)},${plane(40_000, 0).lat.toFixed(5)}`);
    const q = params(plan);
    expect(q.get('gaps')).toBe('ignore');
    expect(q.get('tidy')).toBe('false');
    expect(q.get('geometries')).toBe('polyline6');
    const radiuses = q.get('radiuses')!.split(';');
    expect([radiuses[0], radiuses.at(-1), radiuses[1]]).toEqual(['40', '40', '40']);
    expect(plan.path!.length).toBeLessThan(8000);
  });
  it('timestamps are seconds since the first coordinate and strictly increase', () => {
    const ts = params(plan).get('timestamps')!.split(';').map(Number);
    expect(ts[0]).toBe(0);
    expect(ts.at(-1)).toBe(6000);
    for (let i = 1; i < ts.length; i++) expect(ts[i]!).toBeGreaterThan(ts[i - 1]!);
  });
  it('a point in the same second as the end stop is dropped and the stop kept; of two points in one second the later goes', () => {
    const two: TimedPoint[] = [{ ...plane(5000, 0), time: T0 + 10 * MIN }, { ...plane(5200, 0), time: T0 + 10 * MIN + 200 }, { ...plane(39_000, 0), time: T0 + 100 * MIN }];
    const p = roadPlan(t, from, to, pts(two), [])!;
    expect(p.coordinates).toBe(3);
    expect(params(p).get('timestamps')).toBe('0;600;6000');
    expect(p.path).toContain(`${plane(5000, 0).lng.toFixed(5)}`);
    expect(p.path).not.toContain(`${plane(5200, 0).lng.toFixed(5)},`);
  });
  it('raw positions are never sent (Conventions): only path points are waypoints, the track only measures', () => {
    const p = roadPlan(t, from, to, { points: [], track: points }, [])!;
    expect(p.coordinates).toBe(2);
  });
  it('a trip with no recorded points is matched on its two stops', () => {
    const p = roadPlan(t, from, to, pts([]), [])!;
    expect(p.coordinates).toBe(2);
    expect(p.pieces[0]!.points).toBe(0);
  });
  it('no plan for a trip the dashcam covers, a walk, or a trip without both stops (D-19)', () => {
    expect(roadPlan(trip(0, 100, 1, 'track'), from, to, pts(points), [])).toBeNull();
    expect(roadPlan({ ...t, mode: 'walk' }, from, to, pts(points), [])).toBeNull();
    expect(roadPlan(t, undefined, to, pts(points), [])).toBeNull();
  });
});

describe('DIST-09 request: a partly covered trip routes only its gaps (DIST-07 d)', () => {
  const sc = (partly as unknown as { cases: { name: string }[] }).cases.find((c) => c.name.startsWith('a 6 min'))!;
  const input = expandDay(sc as Parameters<typeof expandDay>[0]);
  const items = buildTimeline(input).items;
  const i = items.findIndex((it) => it.kind === 'trip' && it.distance?.source === 'track_gaps');
  const t = items[i] as Trip;
  const plan = roadPlan(t, items[i - 1], items[i + 1], input.facts, input.periods)!;

  it('one piece per gap between two fixes, anchored at fixes (radius 25 m), the track kept', () => {
    expect(i).toBeGreaterThan(0);
    expect(plan.gaps.length).toBe(1);
    expect(plan.pieces.length).toBe(1);
    expect(plan.track).toBeGreaterThan(0);
    expect(plan.kept).toBeGreaterThanOrEqual(plan.track);
    const r = params(plan).get('radiuses')!.split(';');
    expect(r[plan.pieces[0]!.first]).toBe('25');
    expect(r[plan.pieces[0]!.last]).toBe('25');
    // Only the gap's points are sent: the gap is 6 min.
    expect(plan.gaps[0]!.end - plan.gaps[0]!.start).toBeGreaterThan(5 * MIN);
  });
  it('reading: the routed gap replaces its waypoint path; the track stays', () => {
    const r = readMatch(plan, answer(plan, 400));
    expect(r.ok).toBe(true);
    const legs = plan.pieces[0]!.last - plan.pieces[0]!.first;
    if (r.ok) expect(r.meters).toBeCloseTo(Math.max(plan.kept + legs * 400, plan.line) + plan.carry, 6);
  });
});

describe('DIST-09 reading the answer (5.4)', () => {
  const from = stop(0, 0, 0), to = stop(30, 10_000, 40);
  const plan = roadPlan(trip(0, 30, 8000), from, to, pts(line(6, 0, 30, 10_000)), [])!;

  it('Ok: the sum of the legs between the anchors, the confidence, ignored points counted', () => {
    expect(plan.coordinates).toBe(8);
    const text = answer(plan, 2000, [3]);
    expect(validMatch(plan)(text)).toBe(true);
    const r = readMatch(plan, text);
    expect(r).toMatchObject({ ok: true, confidence: 0.8, sent: 8, ignored: 1 });
    if (r.ok) expect(r.meters).toBe(6 * 2000); // 7 matched coordinates, 6 legs, over the 10 km line
    expect(r.routes[0]!.length).toBe(2);
  });
  it('never less than the straight line between the stops', () => {
    const r = readMatch(plan, answer(plan, 1));
    if (r.ok) expect(r.meters).toBeCloseTo(plan.line, 6);
  });
  it('a split inside the piece, a null anchor or a shape error gives no distance (critical failure path)', () => {
    expect(readMatch(plan, answer(plan, 1000, [], 4))).toMatchObject({ ok: false, reason: MSG_NOT_FOLLOWED });
    expect(readMatch(plan, answer(plan, 1000, [0])).ok).toBe(false);
    expect(readMatch(plan, answer(plan, 1000, [7])).ok).toBe(false);
    expect(readMatch(plan, '{"code":"NoMatch"}').ok).toBe(false);
    expect(validMatch(plan)('{"code":"NoMatch"}')).toBe(false);
    expect(validMatch(plan)('not json')).toBe(false);
    expect(validMatch({ coordinates: 9 })(answer(plan, 1))).toBe(false);
  });
  it('polyline6 decodes what it encodes', () => {
    const pts: [number, number][] = [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]];
    expect(decodePolyline6(encode6(pts))).toEqual(pts);
    expect(decodePolyline6('')).toEqual([]);
  });
});

describe('DIST-09 accepted answers (5.5, 5.6)', () => {
  const from = stop(0, 0, 0), to = stop(30, 10_000, 40);
  const t = trip(0, 30, 8000, 'activity', ['DIST-04', 'DIST-08', 'SEG-12']);
  const items: Item[] = [from, t, to];
  const plan = roadPlan(t, from, to, pts([]), [])!;
  const ok = readMatch(plan, answer(plan, 11_000));
  if (!ok.ok) throw new Error('fixture');
  const a: RoadAnswer = roadAnswer(plan, ok, 'a'.repeat(64), T0);

  it('a fitting answer sets the distance, confidence 1, and resolves the distance items only', () => {
    const r = applyRoadAnswers(items, [a], pts([]), []);
    const got = r.items[1] as Trip;
    expect(got.distance).toMatchObject({ value: 11_000, source: 'road', confidence: 1 });
    expect(got.reviews.map((x) => x.rule)).toEqual(['SEG-12']);
    expect(got.evidence.filter((e) => e.rule === 'DIST-09').length).toBe(2);
    expect(r.reviews).toEqual([]);
  });
  it('within 2 min and 200 m it still applies; a boundary moved 3 min gives the stale review', () => {
    const moved = { ...t, start: t.start + 90_000 };
    expect((applyRoadAnswers([from, moved, to], [a], pts([]), []).items[1] as Trip).distance!.source).toBe('road');
    const stale = { ...t, end: t.end + 3 * MIN };
    const r = applyRoadAnswers([from, stale, { ...to, start: to.start + 3 * MIN }], [a], pts([]), []);
    const got = r.items[1] as Trip;
    expect(got.distance!.source).toBe('activity');
    expect(got.reviews.find((x) => x.rule === 'DIST-09')!.question).toMatch(/^This drive changed, so the road distance you accepted \(6\.84 mi\) no longer fits\. The app uses \d+\.\d+ mi now\.$/);
    expect(got.reviews.find((x) => x.rule === 'DIST-09')!.road).toEqual({ start: a.start, end: a.end, meters: 11_000 });
  });
  it('a road distance accepted on a part cut at an offer never applies to the whole drive, also under 2 min and 200 m short of it (issue #487)', () => {
    const offer = t.start + 90_000, whole = { ...t, offerTimes: [offer] };
    for (const part of [{ ...a, start: offer }, { ...a, end: offer + 28 * MIN }]) {
      const on = { ...whole, offerTimes: [part.start === offer ? offer : part.end] };
      const got = applyRoadAnswers([from, on, to], [part], pts([]), []).items[1] as Trip;
      expect(got.distance!.source).toBe('activity');
      expect(got.reviews.map((x) => x.rule)).toContain('DIST-09');
    }
    // An offer inside the drive says nothing about an answer given on the whole of it.
    expect((applyRoadAnswers([from, whole, to], [a], pts([]), []).items[1] as Trip).distance!.source).toBe('road');
  });
  it('a trip the dashcam now covers: not applied, no review, and the answer is obsolete (D-19)', () => {
    const covered = trip(0, 34, 9000, 'track');
    const r = applyRoadAnswers([from, covered, { ...to, start: to.start + 4 * MIN }], [a], pts([]), []);
    expect((r.items[1] as Trip).reviews).toEqual([]);
    expect((r.items[1] as Trip).evidence.map((e) => e.note).join()).toContain('dashcam covers this trip');
    expect(r.obsolete).toEqual([a]);
  });
  it('a drive the dashcam covers is checked whole while DIST-08 asks about its speed, and only then (issue #563)', () => {
    const items = [from, trip(0, 100, 300_000, 'track', ['DIST-08', 'CLS-06']), to];
    const plan = roadPlan(items[1]!, from, to, pts(line(5, 0, 100, 40_000)), [])!;
    expect(plan).toMatchObject({ gaps: [], kept: 0, track: 0 });
    const r = readMatch(plan, answer(plan, 7000));
    if (!r.ok) throw new Error(r.reason);
    const accepted = applyRoadAnswers(items, [roadAnswer(plan, r, 'k', 1)], pts([]), []);
    expect(accepted.items[1]).toMatchObject({ distance: { value: r.meters, source: 'road', confidence: 1 }, reviews: [{ rule: 'CLS-06' }] });
    const kept = applyRoadAnswers(items, [roadAnswer(plan, r, 'k', 1, true)], pts([]), []);
    expect(kept.items[1]).toMatchObject({ distance: { value: 300_000, source: 'track', kept: true }, reviews: [{ rule: 'CLS-06' }] });
    // The question is gone (a new import changed the times): the track counts again and the answer is deleted (D-19).
    const calm = applyRoadAnswers([from, trip(0, 100, 40_000, 'track'), to], [roadAnswer(plan, r, 'k', 1)], pts([]), []);
    expect((calm.items[1] as Trip).distance!.source).toBe('track');
    expect(calm.obsolete).toHaveLength(1);
    // While the drive waits for another answer DIST-08 does not ask yet: the answer is kept for later (critical failure path).
    const waits = applyRoadAnswers([from, { ...trip(0, 100, 300_000, 'track'), awaiting: 'SRC-07' }, to], [roadAnswer(plan, r, 'k', 1)], pts([]), []);
    expect(waits.obsolete).toEqual([]);
  });
  it('an answer over no drive trip is a day-level review', () => {
    const later = { ...a, start: a.start + 600 * MIN, end: a.end + 600 * MIN };
    const r = applyRoadAnswers(items, [later], pts([]), []);
    expect(r.reviews.map((x) => [x.rule, x.question])).toEqual([['DIST-09', 'No drive of your car is at this time now, so the road distance you accepted (6.84 mi) is not used.']]);
  });
  it('the latest of two answers on one trip wins', () => {
    const newer = { ...a, meters: 12_000 };
    expect((applyRoadAnswers(items, [a, newer], pts([]), []).items[1] as Trip).distance!.value).toBe(12_000);
  });
});

describe('DIST-09 "Keep D" after a road check (D-107 (7), design 0072)', () => {
  const from = stop(0, 0, 0), to = stop(30, 10_000, 40);
  const t = trip(0, 30, 8000, 'track_gaps', ['DIST-04', 'DIST-06', 'DIST-07', 'DIST-08', 'SEG-13', 'SEG-03', 'SEG-12']);
  const a: RoadAnswer = { start: t.start, end: t.end, from: from.position.value, to: to.position.value, gaps: [{ start: t.start, end: t.end }], meters: 11_000,
    replaced: { meters: 8000, rules: ['DIST-01'] }, cacheKey: 'a'.repeat(64), fetchedAt: T0, confidence: 0.8, sent: 2, ignored: 0, keep: true };
  const apply = (x: Trip, answers: RoadAnswer[] = [a]) => { const r = applyRoadAnswers([from, x, to], answers, pts([]), []); return { ...r, trip: r.items[1] as Trip }; };

  it('leaves the miles and their source as computed, closes the distance items only, and names both distances', () => {
    const got = apply(t).trip;
    expect(got.distance).toMatchObject({ value: 8000, source: 'track_gaps', confidence: 1, kept: true });
    expect(got.reviews.map((r) => r.rule)).toEqual(['SEG-03', 'SEG-12']);
    expect(got.distance!.evidence.map((e) => e.note)).toContain('kept by you after a road check: 4.97 mi by DIST-01; the road distance was 6.84 mi (37.5%)');
    expect(roadPlan(got, from, to, pts([]), [])).toBeNull(); // settled: Undo first, as for a road distance
  });
  it('a distance the user never saw is not kept: the items stay and one more names both; no older answer steps in (critical failure path)', () => {
    const other = { ...t, distance: { ...t.distance!, value: 9000 } };
    const { keep: _, ...road } = a;
    for (const answers of [[a], [{ ...road, meters: 12_000 }, a]]) {
      const got = apply(other, answers).trip;
      expect(got.distance).toEqual(other.distance);
      expect(got.reviews.slice(0, -1)).toEqual(other.reviews);
      expect(got.reviews.at(-1)).toMatchObject({ rule: 'DIST-09', question: 'This drive changed, so the distance you kept (4.97 mi) no longer fits. The app uses 5.59 mi now.', road: { start: a.start, end: a.end } });
    }
    expect(apply({ ...other, reviews: [] }).trip.reviews.map((r) => r.rule)).toEqual(['DIST-09']); // D-47: said also when nothing is doubted now
    const { reviews } = apply({ ...t, start: t.start + 3 * MIN }).trip; // other times, the same distance
    expect(reviews.at(-1)!.question).toBe('The times or stops of this drive changed after you kept its distance (4.97 mi), so the app asks again.');
    expect(apply({ ...t, distance: { ...t.distance!, value: 8001 } }).trip.distance).toMatchObject({ value: 8001, kept: true }); // reads the same
  });
  it('the dashcam covers the drive now: obsolete; no drive there: a day-level item', () => {
    const covered = apply({ ...t, reviews: [], distance: { ...t.distance!, source: 'track' } });
    expect(covered.obsolete).toEqual([a]);
    expect(covered.trip.evidence.map((e) => e.note)).toEqual(['the distance you kept earlier is not used: the dashcam covers this trip']);
    const gone = apply({ ...t, mode: 'walk' });
    expect(gone.reviews.map((r) => r.question)).toEqual(['No drive of your car is at this time now, so the distance you kept (4.97 mi) is not used.']);
  });
});

describe('DIST-09 the drawn route of a saved answer (issue #266)', () => {
  const answer = (geometry: string) => JSON.stringify({ code: 'Ok', matchings: [{ confidence: 1, distance: 1, geometry, legs: [{ distance: 1 }] }],
    tracepoints: [{ matchings_index: 0, waypoint_index: 0 }, { matchings_index: 0, waypoint_index: 1 }] });
  it('reads the matchings, and gives nothing for unreadable text or a point off the globe', () => {
    expect(matchRoutes(answer('_c`|@_c`|@_ibE_ibE'), 2)).toHaveLength(1);
    expect(matchRoutes('not json', 2)).toEqual([]);
    expect(matchRoutes(answer('_c`|@_c`|@_ibE_ibE'), 3)).toEqual([]);
    expect(matchRoutes(answer('_oov}D?_ibE_ibE'), 2)).toEqual([]); // latitude 100
  });
  it('decodes no more points than asked', () => {
    expect(decodePolyline6('_c`|@_c`|@_ibE_ibE_ibE_ibE', 2)).toHaveLength(2);
  });
});

describe('DIST-09 after an absorbed drive (SEG-05, issue #314)', () => {
  it('routes from where the absorbed drive ended and adds its meters; the answer keeps the stop', () => {
    const from: Stop = { ...stop(0, 0, 10), leave: plane(400, 0) };
    const plan = roadPlan({ ...trip(10, 20, 3000), carryInMeters: 400 }, from, stop(20, 3000, 30), pts([]), [])!;
    expect(plan.path).toContain(`/${plane(400, 0).lng.toFixed(5)},`);
    expect(plan).toMatchObject({ from: plane(0, 0), carry: 400 });
    // The floor never counts the carried meters again: routed 2500 is raised to the 3000 m between the stops, 2800 is not.
    const last = plan.coordinates - 1;
    for (const [routed, total] of [[2500, 3000], [2800, 3200]] as const) {
      const r = readMatch(plan, answer(plan, routed / last));
      expect(r.ok && r.meters).toBeCloseTo(total, -1);
    }
  });
});

describe('DIST-09, SEG-05: the short move at the stop counts once after an accepted road distance (issue #507)', () => {
  // Google measures a winding 3600 m to where the car first came; 400 m on to the stop are absorbed and carried into the next 3000 m drive.
  const measured = (shortMoves as unknown as { cases: DayScenario[] }).cases.find((c) => c.name === 'the drive before is measured to the stop by raw positions (issue #314)')!;
  const sc: DayScenario = { ...measured, positions: [], google: measured.google!.map((g, i) => (i === 1 ? { ...g, meters: 3600 } : g)) };
  const input = expandDay(sc);
  const items = (roads: readonly RoadAnswer[] = [], offerTimes: readonly number[] = []): Item[] =>
    applyRoadAnswers(buildTimeline({ ...input, offerTimes, answers: { ...input.answers, roads } }).items, roads, input.facts, input.periods).items;
  const drives = (l: readonly Item[]): Trip[] => l.filter((i): i is Trip => i.kind === 'trip' && i.mode === 'drive');
  const meters = (l: readonly Item[]): number[] => drives(l).map((t) => Math.round(t.distance!.value));
  /** The answer to a road check of drive `k`, whose road is `routed` meters without the carried ones. */
  const check = (l: readonly Item[], k: number, routed: number, keep = false): RoadAnswer => {
    const i = l.indexOf(drives(l)[k]!), plan = roadPlan(l[i]!, l[i - 1], l[i + 1], input.facts, input.periods)!;
    const r = readMatch(plan, answer(plan, routed / (plan.coordinates - 1)));
    if (!r.ok) throw new Error(r.reason);
    return roadAnswer(plan, r, '0'.repeat(64), 0, keep);
  };
  const into = check(items(), 0, 4000), next = check(items(), 1, 3100);

  it('the next drive no longer carries what the road distance holds, and says so', () => {
    expect(meters(items())).toEqual([3600, 3400]);
    const l = items([into]);
    expect(meters(l)).toEqual([4000, 3000]);
    expect(l.flatMap((i) => i.evidence.map((e) => e.note)).join()).toContain('0.25 mi of an absorbed drive is already in the distance of the drive before this stop');
  });
  it('"Keep the app\'s distance" and an answer that no longer fits change nothing', () => {
    expect(meters(items([check(items(), 0, 4000, true)]))).toEqual([3600, 3400]);
    expect(meters(items([{ ...into, start: into.start - 10 * MIN }]))).toEqual([3600, 3400]);
  });
  it('both drives checked, in either order, and one answer removed again', () => {
    expect(meters(items([next]))).toEqual([3600, 3500]);
    expect(meters(items([into, next]))).toEqual([4000, 3100]);
    const later = check(items([into]), 1, 3100);
    expect(Math.round(later.meters)).toBe(3100);
    expect(meters(items([into, later]))).toEqual([4000, 3100]);
    expect(meters(items([later]))).toEqual([3600, 3500]);
  });
  it('a drive in with a DIST-02 round trip before its last Google drive', () => {
    const g = sc.google!;
    const two = expandDay({ ...sc, google: [{ visit: [0, 2], at: [-3000, 0] }, { drive: [2, 10], from: [-3000, 0], to: [-3000, 0], meters: 0, points: false }, ...g.slice(1)] });
    two.facts.points.push(...[[2, -3000], [6, -4000], [10, -3000]].map(([m, x], k) => ({ ...plane(x!, 0), time: T0 + m! * MIN, origin: { fileId: 'g', segment: 1, point: 900 + k } })));
    two.facts.points.sort((p, q) => p.time - q.time);
    const day = { ...two, facts: { ...two.facts, track: [...two.facts.points] } };
    const plain = buildTimeline(day).items, first = drives(plain)[0]!, i = plain.indexOf(first);
    expect(drives(plain)).toHaveLength(2);
    expect(first.distance!.evidence.map((e) => e.rule)).toContain('DIST-02');
    expect(drives(plain).at(-1)!.carryInMeters).toBeCloseTo(400, 0);
    const a = roadAnswer(roadPlan(first, plain[i - 1], plain[i + 1], day.facts, day.periods)!, { ok: true, meters: 6500, confidence: 1, sent: 2, ignored: 0, empty: 0, routes: [] }, '0'.repeat(64), 0);
    expect(drives(buildTimeline({ ...day, answers: { ...day.answers, roads: [a] } }).items).at(-1)!.carryInMeters).toBe(0);
  });
  it('an answer about the part after an offer point reaches the stop too (EVT-08)', () => {
    const part = { ...into, start: into.start + 5 * MIN };
    const carried = (offerTimes: number[]): number => Math.round(drives(buildTimeline({ ...input, offerTimes, answers: { ...input.answers, roads: [part] } }).items)[1]!.carryInMeters);
    expect([carried([part.start]), carried([])]).toEqual([0, 400]);
  });
});

describe('DIST-04: the distances kept without a road check (D-110, design 0073)', () => {
  const asking = (a: number, b: number, meters: number, rules = ['DIST-04'], low = true): Trip => {
    const t = trip(a, b, meters, 'points', rules);
    return { ...t, reviews: t.reviews.map((r) => (r.rule === 'DIST-04' && low ? { ...r, low: true } : r)) };
  };
  const keep = (t: Trip, meters = t.distance!.value): KeptAnswer => ({ rule: 'DIST-04', start: t.start, end: t.end, meters });
  const rulesOf = (it: Item | undefined): string[] => it!.reviews.map((r) => r.rule);

  it('closes the question and changes neither the distance nor its confidence; other questions stay', () => {
    const t = asking(0, 30, 8000, ['DIST-04', 'CLS-06']);
    const [got] = applyKeptDistances([t], [keep(t)]) as [Trip];
    expect(rulesOf(got)).toEqual(['CLS-06']);
    expect(got.distance).toMatchObject({ value: 8000, source: 'points', confidence: 0.8 });
    expect(got.distance!.evidence.at(-1)!.note).toContain('kept by you without a road check: 4.97 mi, a low estimate');
    expect(got.closed).toEqual([{ rule: 'DIST-04', key: t.reviews[0]!.key }]);
  });

  it('a doubtful ratio, or a distance that changed, keeps the question, which names the old distance (critical failure path)', () => {
    const doubtful = asking(0, 30, 8000, ['DIST-04'], false), changed = asking(0, 30, 9000);
    for (const [t, was] of [[doubtful, 8000], [changed, 8000]] as const) {
      const [got] = applyKeptDistances([t], [keep(t, was)]);
      expect(rulesOf(got)).toEqual(['DIST-04']);
      expect(got!.reviews[0]!.question).toContain('You kept 4.97 mi before, but this drive changed since.');
    }
    expect(keptOffer(doubtful)).toBeNull();
    expect(keptOffer(asking(0, 30, 8000, ['DIST-04', 'DIST-08']))).toBeNull(); // another doubt about the distance
    expect(keptOffer(asking(0, 30, 8000, ['DIST-04', 'CLS-06']))).not.toBeNull();
  });

  it('an answer is about the closest drive only, also when two short drives lie within the 2 min of its times', () => {
    const one = asking(0, 1, 500), two = asking(1, 2, 500);
    expect(applyKeptDistances([one, two], [keep(two)]).map(rulesOf)).toEqual([['DIST-04'], []]);
    // The drive's own answer beats a later one of a neighbour that is gone.
    expect(applyKeptDistances([one], [keep(one), keep(two, 900)]).map(rulesOf)).toEqual([[]]);
  });
});

describe('D-123: a short move inside the stop before a partly covered drive (issue #555)', () => {
  it('its track is kept as measured, and the pieces to route start after it', () => {
    const input = expandDay({ car: [{ stand: 6 }, { drive: 0.5, east: 150 }, { drive: 0.5, north: 150 }, { stand: 6 }, { drive: 5, east: 3000 }, { off: 2, east: 1000 }, { drive: 5, east: 3000 }, { stand: 6 }] });
    const { items } = buildTimeline(input), i = items.findIndex((x) => x.kind === 'trip'), t = items[i] as Trip;
    expect(t.distance).toMatchObject({ source: 'track_gaps' });
    expect(t.distance!.value).toBeCloseTo(7300, 0);
    const plan = roadPlan(t, items[i - 1], items[i + 1], pts([]), input.periods)!;
    expect(plan.kept).toBeCloseTo(6300, 0);
    expect(plan.pieces).toHaveLength(1);
  });
});

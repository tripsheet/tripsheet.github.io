// VEH-03 (a), VEH-04 per-day block, REV-07 (c), SEG-12 (a) period gate (design 0033, D-60) on invented items.
import { describe, expect, it } from 'vitest';
import type { Item, Stop, Trip } from '../../src/core/items';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import type { ClockPeriod } from '../../src/core/dashcam';
import {
  ASSUMED_CAR, assignParts, assignVehicles, piecesOf, drivesKeepingAnswer, vehicleGate, vehiclesOf, withAnswer, type TripVehicleAnswer, type Vehicle, type VehicleContext, type VehicleInput, type VehiclePeriod,
} from '../../src/core/vehicles';
import { expandDay, type DayScenario } from '../helpers/dayScenario';

interface Case extends DayScenario { name: string }
const files = import.meta.glob('../fixtures/synthetic/SEG-12-*.json', { eager: true, import: 'default' }) as Record<string, { cases: Case[] }>;
const all = (file: string, name: string): DayScenario =>
  Object.entries(files).find(([p]) => p.endsWith(`${file}.json`))![1].cases.find((c) => c.name === name)!;

const NY = 'America/New_York';
const ms = (s: string): number => Date.parse(s);
const car = (id: string): Vehicle => ({ id, name: `Car ${id}`, ownership: 'owned', inService: null, line34: null, line35: null, line36: null });
const period = (id: string, vehicle: string, first: string, last: string | null): VehiclePeriod => ({ id, vehicle, first, last });
const stop = (start: number, end: number): Stop => ({
  kind: 'stop', start, end, position: { value: { lat: 1, lng: 1 }, confidence: 1, evidence: [], source: 'visit' } as unknown as Stop['position'],
  type: { value: 'unknown', confidence: 1, evidence: [], place: null } as unknown as Stop['type'], visit: null, halt: null, carryMeters: 0, offer: null, offerPoint: false, personal: null,
  events: [], confidence: 1, evidence: [], reviews: [],
});
const trip = (start: number, end: number, o: Partial<Trip> = {}): Trip => ({
  kind: 'trip', start, end, mode: 'drive', parts: [], activities: [], route: null, awaiting: null, carryInMeters: 0, offerAt: null,
  distance: { value: 1000, confidence: 1, evidence: [], source: 'activity' }, category: null, chain: null, vehicle: null, confidence: 0.95, evidence: [], reviews: [], ...o,
});
function timeline(starts: string[], o: (i: number) => Partial<Trip> = () => ({})): Item[] {
  const out: Item[] = [stop(ms(starts[0]!) - 3_600_000, ms(starts[0]!))];
  starts.forEach((s, i) => { out.push(trip(ms(s), ms(s) + 600_000, o(i)), stop(ms(s) + 600_000, ms(s) + 3_600_000)); });
  return out;
}
const shape = (items: Item[]) => items.map((i) => [i.kind, i.start, i.end]);
const trips = (items: Item[]): Trip[] => items.filter((i): i is Trip => i.kind === 'trip');
const ctx = (dashcam: ClockPeriod[] = [], blocks: VehicleContext['blocks'] = []): VehicleContext => ({ timeZone: NY, orderTimes: [], blocks, dashcam });
const ans = (start: string, end: string, vehicle: string, keptFacts?: string[]): TripVehicleAnswer => ({ start: ms(start), end: ms(end), vehicle, ...(keptFacts ? { keptFacts } : {}) });
/** Runs with answers; asserts that no item's kind, start or end differs from the run without answers (SEG-01 by construction). */
function run(items: Item[], v: VehicleInput | undefined, answers: TripVehicleAnswer[], c = ctx()) {
  const without = assignVehicles(items, v, c);
  const r = assignVehicles(items, v, c, answers);
  expect(shape(r.items)).toEqual(shape(without.items));
  return r;
}

describe('VEH-03 a: veh-answer-matching', () => {
  // Two vehicles in use on every date and no default: every drive asks "Which vehicle?".
  const v: VehicleInput = { vehicles: [car('a'), car('b')], periods: [period('p1', 'a', '2026-03-01', null), period('p2', 'b', '2026-03-01', null)], defaults: [] };
  const items = timeline(['2026-03-05T15:00:00Z', '2026-03-05T17:00:00Z', '2026-03-05T19:00:00Z']);
  it('the latest answer wins on the overlap; a drive starting with the range matches; the answer replaces the question', () => {
    const r = run(items, v, [ans('2026-03-05T14:00:00Z', '2026-03-05T19:10:00Z', 'a'), ans('2026-03-05T17:00:00Z', '2026-03-05T19:10:00Z', 'b')]);
    const t = trips(r.items);
    expect(t.map((x) => x.vehicle?.value)).toEqual(['a', 'b', 'b']);
    expect(t.every((x) => x.reviews.length === 0 && x.vehicle!.confidence === 1)).toBe(true);
    expect(t[0]!.vehicle!.evidence.map((e) => [e.rule, e.note])).toEqual([['VEH-03', 'your answer: Car a'], ['VEH-03', 'without your answer: a question']]);
    expect(trips(assignVehicles(items, v, ctx()).items)[0]!.reviews).toHaveLength(1);
  });
  it('an answer for one drive says nothing about a drive that starts where it ends (issue #436)', () => {
    const touching = [stop(0, 1000), trip(1000, 2000), stop(2000, 2000), trip(2000, 3000), stop(3000, 4000)];
    const both: VehicleInput = { ...v, periods: v.periods.map((p) => ({ ...p, first: '1960-01-01' })) };
    for (const vehicle of ['taxi', 'a']) {
      const t = trips(run(touching, both, [{ start: 1000, end: 2000, vehicle }]).items);
      expect(t[0]!.reviews).toEqual([]);
      expect(t[1]).toMatchObject({ mode: 'drive', vehicle: null, reviews: [{ rule: 'VEH-03', key: { start: 2000, end: 3000 } }] });
    }
    // The whole drive's answer, given before it was split, holds both parts.
    expect(trips(run(touching, both, [{ start: 1000, end: 3000, vehicle: 'taxi' }]).items).map((t) => t.mode)).toEqual(['taxi', 'taxi']);
    // An answer that holds no drive's start any more is shown as lost.
    expect(run([stop(0, 2000), trip(2000, 3000), stop(3000, 4000)], both, [{ start: 1000, end: 2000, vehicle: 'taxi' }]).reviews).toHaveLength(1);
  });
  it('a drive of no duration keeps apart from the drives it touches, and one question about several drives holds it (issue #436)', () => {
    const at = [stop(0, 1000), trip(1000, 2000), stop(2000, 2000), trip(2000, 2000), stop(2000, 2000), trip(2000, 3000), stop(3000, 4000)];
    const taxis = (start: number, end: number): number[] => trips(run(at, v, [{ start, end, vehicle: 'taxi' }]).items).flatMap((t, i) => (t.mode === 'taxi' ? [i] : []));
    expect([taxis(1000, 2000), taxis(2000, 2000), taxis(2000, 3000), taxis(1000, 3000)]).toEqual([[0], [1], [2], [0, 1, 2]]);
    // VEH-04 b asks once; its answer must hold every drive it asks about, also one of no duration at either end.
    const none: VehicleInput = { vehicles: [car('a'), car('b')], periods: [], defaults: [] };
    for (const list of [at.slice(0, 5), at.slice(2)]) {
      const key = run(list, none, []).reviews[0]!.key;
      const r = run(list, none, [{ ...key, vehicle: 'taxi' }]);
      expect(trips(r.items).map((t) => t.mode)).toEqual(['taxi', 'taxi']);
      expect(r.reviews).toEqual([]);
      expect(trips(run(at, none, [{ ...key, vehicle: 'taxi' }]).items).filter((t) => t.mode === 'taxi')).toHaveLength(2);
    }
  });
  it('vehicles set again on the parts of one drive leave the questions about other split drives as they were (issue #436)', () => {
    const point = (t: number): Item => stop(t, t);
    const before = [stop(0, 10), trip(10, 30), stop(30, 40), trip(40, 60), stop(60, 70)];
    const placed = [before[0]!, trip(10, 20, { mode: 'taxi' }), point(20), trip(20, 30, { mode: 'taxi' }), before[2]!, trip(40, 50, { offerAt: 40 }), point(50), trip(50, 60), before[4]!];
    const pieces = piecesOf(placed, before);
    expect(pieces.map((p) => p.length)).toEqual([1, 3, 1, 3, 1]);
    let seen: Item[] = [];
    const r = assignParts(before, pieces, new Set([before[3]!]), (on) => { seen = on; return { items: on.map((i) => (i.kind === 'trip' ? { ...i, mode: 'other', offerAt: null } : i)), reviews: [] }; });
    expect(shape(seen)).toEqual(shape([before[0]!, before[1]!, before[2]!, ...placed.slice(5)]));
    expect(shape(r.items)).toEqual(shape(placed));
    expect(trips(r.items).map((t) => [t.mode, t.offerAt])).toEqual([['taxi', null], ['taxi', null], ['other', 40], ['other', null]]);
  });
  it('D-107 (8): an answer for many drives leaves a drive with its own answer alone, in either order (issue #434)', () => {
    const t = trips(items);
    const own = { start: t[1]!.start, end: t[1]!.end, vehicle: 'taxi' }, many = { start: t[0]!.start, end: t[2]!.end, vehicle: 'a' };
    for (const answers of [[own, many], [many, own]]) {
      const r = trips(run(items, v, answers).items);
      expect(r.map((x) => [x.mode, x.vehicle?.value])).toEqual([['drive', 'a'], ['taxi', undefined], ['drive', 'a']]);
      expect(r.every((x) => x.reviews.length === 0)).toBe(true);
    }
  });
  it('a later answer for the drive itself wins, also when an older one had a shorter range', () => {
    const t = trips(items)[1]!;
    const older = { start: t.start, end: t.end - 60_000, vehicle: 'taxi' }, newer = { start: t.start, end: t.end, vehicle: 'b' };
    expect(trips(run(items, v, [older, newer]).items)[1]!.vehicle?.value).toBe('b');
  });
  it('a correction for one drive holds after the drive gets shorter, against an older answer that also holds its neighbour (issue #434)', () => {
    const at = (end: number): Item[] => [stop(-100, 0), trip(0, 20), stop(20, 25), trip(25, end), stop(end, 200)];
    const older = { start: 0, end: 40, vehicle: 'taxi' }, fix = { start: 25, end: 90, vehicle: 'a' };
    for (const end of [90, 89]) expect(trips(assignVehicles(at(end), v, ctx(), [older, fix]).items).map((x) => x.vehicle?.value ?? x.mode)).toEqual(['taxi', 'a']);
  });
  it('a later wide answer whose vehicle was deleted asks nothing on a drive with its own answer', () => {
    const t = trips(items);
    const own = { start: t[1]!.start, end: t[1]!.end, vehicle: 'b' }, gone = { start: t[0]!.start, end: t[2]!.end, vehicle: 'gone' };
    expect(trips(run(items, v, [own, gone]).items).map((x) => x.reviews.filter((r) => r.answer !== undefined).length)).toEqual([1, 0, 1]);
  });
  it('an answer that only ends where a drive starts does not replace that drive\'s own answer', () => {
    const touching: Item[] = [stop(0, 1000), trip(1000, 2000), stop(2000, 2000), trip(2000, 3000), stop(3000, 4000)];
    const own = { start: 2000, end: 3000, vehicle: 'taxi' }, before = { start: 1000, end: 2000, vehicle: 'a' };
    for (const answers of [[own, before], [before, own]]) expect(trips(assignVehicles(touching, v, ctx(), answers).items).map((x) => x.mode)).toEqual(['drive', 'taxi']);
  });
  it('drivesKeepingAnswer counts the drives an answer for the range leaves alone, not those of the range\'s own answer', () => {
    const t = trips(items), range = { start: t[0]!.start, end: t[2]!.end };
    const own = { start: t[1]!.start, end: t[1]!.end, vehicle: 'taxi' };
    expect(drivesKeepingAnswer([own], v.vehicles, range, t)).toBe(1);
    expect(drivesKeepingAnswer([{ ...range, vehicle: 'a' }], v.vehicles, range, t)).toBe(0);
    expect(drivesKeepingAnswer([{ start: range.start - 1, end: range.end + 1, vehicle: 'a' }], v.vehicles, range, t)).toBe(0);
    // Issue #437: a changed answer keeps its place, so a later own answer that starts before the range counts too, also when the old one's vehicle was deleted.
    const early = { ...own, start: own.start - 1 }, from = { start: own.start, end: range.end };
    for (const vehicle of ['a', 'gone']) expect(drivesKeepingAnswer([{ ...from, vehicle }, early], v.vehicles, from, t)).toBe(1);
  });
  it('taxi and other set the mode, with no vehicle', () => {
    const r = run(items, v, [ans('2026-03-05T14:00:00Z', '2026-03-05T16:00:00Z', 'taxi'), ans('2026-03-05T16:30:00Z', '2026-03-05T18:00:00Z', 'other')]);
    expect(trips(r.items).map((x) => [x.mode, x.vehicle, x.reviews.length])).toEqual([['taxi', null, 0], ['other', null, 0], ['drive', null, 1]]);
  });
  it('a trip split by recomputation keeps the answer on both parts', () => {
    const split = timeline(['2026-03-05T15:00:00Z', '2026-03-05T15:20:00Z']);
    const r = run(split, v, [ans('2026-03-05T14:00:00Z', '2026-03-05T16:00:00Z', 'b')]);
    expect(trips(r.items).map((x) => x.vehicle?.value)).toEqual(['b', 'b']);
  });
});

describe('VEH-04: veh-day-block', () => {
  const v: VehicleInput = { vehicles: [car('a')], periods: [period('p1', 'a', '2026-03-01', '2026-03-02'), period('p2', 'a', '2026-03-10', '2026-03-12')], defaults: [] };
  const camera = { evidence: [{ rule: 'SEG-13', note: 'x' }] };
  const items = timeline(['2026-03-05T15:00:00Z', '2026-03-05T17:00:00Z', '2026-03-05T19:00:00Z'], (i) => (i === 1 ? {} : camera));
  it('two exception trips on one date carry one key; the plain taxi drive between takes the block answer', () => {
    const plain = run(items, v, []);
    const t = trips(plain.items);
    expect(t.map((x) => x.mode)).toEqual(['drive', 'taxi', 'drive']);
    expect(t[0]!.reviews[0]!.key).toEqual({ start: t[0]!.start, end: t[2]!.end });
    expect(t[2]!.reviews[0]).toEqual(t[0]!.reviews[0]);
    const r = run(items, v, [{ start: t[0]!.start, end: t[2]!.end, vehicle: 'a' }]);
    expect(trips(r.items).map((x) => [x.mode, x.vehicle?.value, x.reviews.length])).toEqual([['drive', 'a', 0], ['drive', 'a', 0], ['drive', 'a', 0]]);
  });
  it('a no car block over a taxi drive keeps it taxi and the trip keeps its own confidence', () => {
    const t = trips(run(items, v, []).items);
    const r = run(items, v, [{ start: t[0]!.start, end: t[2]!.end, vehicle: 'taxi' }]);
    expect(trips(r.items)[1]).toMatchObject({ mode: 'taxi', confidence: 0.95 });
  });
});

describe('VEH-03 a: veh-deleted-vehicle and veh-lost-answer', () => {
  const v: VehicleInput = { vehicles: [car('a')], periods: [period('p1', 'a', '2026-03-01', null)], defaults: [] };
  const items = timeline(['2026-03-05T15:00:00Z', '2026-03-05T17:00:00Z']);
  it('an answer naming a deleted vehicle is ignored, the computed value applies, and each trip carries the item', () => {
    const a = ans('2026-03-05T14:00:00Z', '2026-03-05T18:00:00Z', 'gone');
    const r = run(items, v, [a]);
    expect(trips(r.items).map((x) => x.vehicle?.value)).toEqual(['a', 'a']);
    for (const x of trips(r.items)) expect(x.reviews).toMatchObject([{ rule: 'VEH-03', answer: a, key: { start: a.start, end: a.end } }]);
    expect(r.reviews).toEqual([]);
  });
  it('a deleted-vehicle answer still asks when an older valid answer governs the drive; a newer valid one for the drive silences it, one for many drives does not (issue #434)', () => {
    const older = ans('2026-03-05T00:00:00Z', '2026-03-05T23:00:00Z', 'taxi'), gone = ans('2026-03-05T14:00:00Z', '2026-03-05T16:00:00Z', 'gone');
    const asks = trips(run(items, v, [older, gone]).items)[0]!;
    expect(asks).toMatchObject({ mode: 'taxi', reviews: [{ rule: 'VEH-03', answer: gone }] });
    const t = trips(items)[0]!;
    expect(trips(run(items, v, [gone, { start: t.start, end: t.end, vehicle: 'taxi' }]).items)[0]!.reviews).toEqual([]);
    expect(trips(run(items, v, [gone, older]).items)[0]!.reviews).toMatchObject([{ rule: 'VEH-03', answer: gone }]);
  });
  it('three partly overlapping answers: answering the deleted-vehicle question decides the drive that asked, not the third answer (issue #487)', () => {
    const day: Item[] = [stop(-100, 0), trip(0, 10), stop(10, 20), trip(20, 30), stop(30, 40), trip(40, 50), stop(50, 60), trip(60, 70), stop(70, 200)];
    const drive = (answers: TripVehicleAnswer[]): Trip => trips(assignVehicles(day, v, ctx(), answers).items)[1]!;
    // `last` reaches beyond `first` on both sides, so on their drives it gives way to it; `gone` came between them.
    const first = { start: 20, end: 50, vehicle: 'taxi' }, gone = { start: 0, end: 30, vehicle: 'gone' }, last = { start: 20, end: 70, vehicle: 'b' };
    expect(drive([first, gone, last])).toMatchObject({ mode: 'taxi', reviews: [{ rule: 'VEH-03', answer: gone }] });
    const now = drive(withAnswer([first, gone, last], { ...gone, vehicle: 'a' }, trips(day)));
    expect([now.mode, now.vehicle?.value, now.reviews]).toEqual(['drive', 'a', []]);
  });
  it('an answer that contains no drive is one standalone item, never also a deleted item', () => {
    const a = ans('2026-03-06T14:00:00Z', '2026-03-06T18:00:00Z', 'gone');
    const r = run(items, v, [a]);
    expect(r.reviews).toMatchObject([{ rule: 'VEH-03', answer: a }]);
    expect(trips(r.items).every((x) => x.reviews.length === 0)).toBe(true);
  });
});

describe('VEH-03 (a): a vehicle record named like an answer word is not a vehicle', () => {
  it('is ignored when reading vehicles', () => {
    const v: VehicleInput = { vehicles: [car('taxi'), car('a')], periods: [period('p', 'taxi', '2026-03-01', null)], defaults: [] };
    const t = trips(assignVehicles(timeline(['2026-03-05T15:00:00Z']), v, ctx()).items)[0]!;
    expect(t.vehicle?.value).toBe('a'); // the only real vehicle, with no period of its own: VEH-01's one car
    expect(vehiclesOf([car('taxi')])).toEqual([ASSUMED_CAR]);
  });
});

describe('VEH-01 with answers (D-60)', () => {
  const items = timeline(['2026-03-05T15:00:00Z', '2026-03-05T17:00:00Z']);
  const one: VehicleInput = { vehicles: [car('a')], periods: [], defaults: [] };
  it('no car and other still apply under one car, and a vehicle answer naming it changes nothing', () => {
    const r = run(items, one, [ans('2026-03-05T14:00:00Z', '2026-03-05T16:00:00Z', 'taxi'), ans('2026-03-05T16:30:00Z', '2026-03-05T18:00:00Z', 'a')]);
    expect(trips(r.items).map((x) => [x.mode, x.vehicle?.value, x.reviews.length])).toEqual([['taxi', undefined, 0], ['drive', 'a', 0]]);
  });
  it('an answer naming a deleted vehicle is ignored and asks, as in the normal path', () => {
    const a = ans('2026-03-05T14:00:00Z', '2026-03-05T16:00:00Z', 'gone');
    const t = trips(run(items, one, [a]).items);
    expect(t[0]).toMatchObject({ mode: 'drive', vehicle: { value: 'a' }, reviews: [{ rule: 'VEH-03', answer: a }] });
  });
});

describe('REV-07 c: veh-no-car-camera-run', () => {
  const v: VehicleInput = { vehicles: [car('a'), car('b')], periods: [period('p1', 'a', '2026-03-01', null)], defaults: [] };
  const F1 = 'a'.repeat(64), F2 = 'b'.repeat(64);
  const fix = (fileId: string) => ({ origin: { fileId, line: 2 } });
  const dashcam = [{ fixes: [fix(F1), fix(F1), fix(F2)] }] as unknown as ClockPeriod[];
  const part = (first: number, last: number) => [{ source: 'dashcam' as const, start: 0, end: 1, period: 0, first, last }];
  const items = timeline(['2026-03-05T15:00:00Z', '2026-03-05T17:00:00Z'], (i) => ({ parts: i === 0 ? part(0, 1) : part(2, 2) }));
  const range = ['2026-03-05T14:00:00Z', '2026-03-05T18:00:00Z'] as const;
  it('the no car answer applies and REV-07 names the file; a kept file closes it; a second file asks again', () => {
    const open = run(items, v, [ans(...range, 'taxi')], ctx(dashcam));
    expect(trips(open.items).map((x) => x.mode)).toEqual(['taxi', 'taxi']);
    expect(trips(open.items)[0]!.reviews).toMatchObject([{ rule: 'REV-07', facts: [`dashcam:${F1}`, `dashcam:${F2}`] }]);
    const kept = run(items, v, [ans(...range, 'taxi', [`dashcam:${F1}`, `dashcam:${F2}`])], ctx(dashcam));
    expect(trips(kept.items).every((x) => x.reviews.length === 0)).toBe(true);
    const more = run(items, v, [ans(...range, 'other', [`dashcam:${F1}`])], ctx(dashcam));
    expect(trips(more.items)[1]!.reviews.map((r) => r.rule)).toEqual(['REV-07']);
    expect(trips(more.items)[0]!.reviews).toEqual([]);
  });
  it('under VEH-01\'s one car (D-60, design 0038) a no car answer over the camera run is taxi and REV-07 still asks', () => {
    const one: VehicleInput = { vehicles: [car('a')], periods: [], defaults: [] };
    const t = trips(run(items, one, [ans('2026-03-05T14:00:00Z', '2026-03-05T16:00:00Z', 'taxi')], ctx(dashcam)).items);
    expect(t[0]).toMatchObject({ mode: 'taxi', vehicle: null, reviews: [{ rule: 'REV-07', facts: [`dashcam:${F1}`] }] });
    expect(t[1]).toMatchObject({ mode: 'drive', vehicle: { value: 'a' }, reviews: [] });
  });
  it('a vehicle answer over the camera run raises no REV-07', () => {
    expect(trips(run(items, v, [ans(...range, 'a')], ctx(dashcam)).items).every((x) => x.reviews.length === 0)).toBe(true);
  });
});

describe('SEG-12 a: seg12-period-gate (D-60)', () => {
  const sc = all('SEG-12-edge-drive', 'straddling drive awaits');
  const build = (asks?: (t: number) => boolean) => buildTimeline({ ...expandDay(sc), ...(asks ? { seg12Asks: asks } : {}) }).items;
  it('an edge drive on a date no period covers is not awaiting; on a covered date it awaits', () => {
    expect(trips(build((): boolean => false))[0]).toMatchObject({ awaiting: null, mode: 'drive', reviews: [] });
    expect(trips(build((): boolean => true))[0]!.awaiting).toBe('SEG-12');
    expect(trips(build())[0]!.awaiting).toBe('SEG-12');
  });
  it('a gated build keeps SEG-01, and a drive over a whole standing range still asks under the gate (D-60)', () => {
    expect(checkTimeline(build(() => false))).toEqual([]);
    const whole = buildTimeline({ ...expandDay(all('SEG-12-whole-range', 'drive over a whole standing range')), seg12Asks: () => false }).items;
    expect(trips(whole)[0]!.awaiting).toBe('SEG-12');
  });
  it('a gated drive on a date outside the periods then becomes taxi through VEH-04', () => {
    const items = build(() => false);
    const v: VehicleInput = { vehicles: [car('a')], periods: [period('p1', 'a', '2026-01-01', '2026-01-02'), period('p2', 'a', '2026-01-10', null)], defaults: [] };
    const r = assignVehicles(items, v, { timeZone: 'UTC', orderTimes: [], blocks: [], dashcam: [] });
    expect(trips(r.items)[0]!.mode).toBe('taxi');
  });
  it('a (b) drive still asks whatever the gate says', () => {
    const c = all('SEG-12-not-moved-drive', '14 mi over 40 m');
    const items = buildTimeline({ ...expandDay(c), seg12Asks: () => false }).items;
    expect(items.flatMap((i) => i.reviews.map((r) => r.rule))).toEqual(['SEG-12']);
  });
  it('vehicleGate: always true with one car or no period; otherwise by the period of an existing vehicle', () => {
    expect(vehicleGate(undefined, NY)(0)).toBe(true);
    expect(vehicleGate({ vehicles: [car('a'), car('b')], periods: [], defaults: [] }, NY)(0)).toBe(true);
    const g = vehicleGate({ vehicles: [car('a'), car('b')], periods: [period('p', 'a', '2026-03-05', '2026-03-05'), period('q', 'gone', '2026-03-09', null)], defaults: [] }, NY);
    expect([g(ms('2026-03-05T15:00:00Z')), g(ms('2026-03-06T15:00:00Z')), g(ms('2026-03-10T15:00:00Z'))]).toEqual([true, false, false]);
  });
});

it('VEH-03 a, D-123: "no car" and "another vehicle" close the questions about the distance, and only those (issue #555)', () => {
  const at = '2026-03-05T15:00:00Z', end = '2026-03-05T15:10:00Z', key = { start: ms(at), end: ms(end) };
  const items = timeline([at], () => ({ reviews: [{ rule: 'DIST-06', question: 'how long?', key, moved: true as const }, { rule: 'EVT-02', question: 'where?', key }] }));
  for (const vehicle of ['taxi', 'other']) expect(trips(run(items, undefined, [ans(at, end, vehicle)]).items)[0]).toMatchObject({ mode: vehicle, reviews: [{ rule: 'EVT-02' }] });
  expect(trips(run(items, undefined, []).items)[0]!.reviews).toHaveLength(2);
});

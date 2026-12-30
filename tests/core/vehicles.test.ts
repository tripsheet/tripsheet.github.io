// VEH-01 to VEH-04 (design 0032, D-59) on invented items; every case checks SEG-01 against the run without vehicles.
import { distanceText } from '../../src/core/geo';
import { describe, expect, it } from 'vitest';
import type { Item, Stop, Trip } from '../../src/core/items';
import { parseTimeline } from '../../src/core/timeline';
import { NO_ANSWERS, PIPELINE_VERSION, runPipeline } from '../../src/core/pipeline';
import { checkTimeline } from '../../src/core/segment';
import { ASSUMED_CAR, assignVehicles, restateBulk, type OverlapDefault, type Vehicle, type VehicleInput, type VehiclePeriod } from '../../src/core/vehicles';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';

const NY = 'America/New_York';
const ms = (s: string): number => Date.parse(s);
const car = (id: string): Vehicle => ({ id, name: `Car ${id}`, ownership: 'owned', inService: null, line34: null, line35: null, line36: null });
const period = (id: string, vehicle: string, first: string, last: string | null): VehiclePeriod => ({ id, vehicle, first, last });
const dflt = (id: string, vehicle: string, first: string, last: string | null): OverlapDefault => ({ id, vehicle, first, last });
const stop = (start: number, end: number): Stop => ({
  kind: 'stop', start, end, position: { value: { lat: 1, lng: 1 }, confidence: 1, evidence: [], source: 'visit' } as unknown as Stop['position'],
  type: { value: 'unknown', confidence: 1, evidence: [], place: null } as unknown as Stop['type'], visit: null, halt: null, carryMeters: 0, offer: null, offerPoint: false, personal: null,
  events: [], confidence: 1, evidence: [], reviews: [],
});
const trip = (start: number, end: number, o: Partial<Trip> = {}): Trip => ({
  kind: 'trip', start, end, mode: 'drive', parts: [], activities: [], route: null, awaiting: null, carryInMeters: 0, offerAt: null,
  distance: { value: 1000, confidence: 1, evidence: [], source: 'activity' }, category: null, chain: null, vehicle: null, confidence: 0.95, evidence: [], reviews: [], ...o,
});
/** One trip per local start time, stops between, so the timeline alternates (SEG-01). */
function timeline(starts: string[], o: (i: number) => Partial<Trip> = () => ({})): Item[] {
  const out: Item[] = [stop(ms(starts[0]!) - 3_600_000, ms(starts[0]!))];
  starts.forEach((s, i) => {
    out.push(trip(ms(s), ms(s) + 600_000, o(i)), stop(ms(s) + 600_000, ms(s) + 3_600_000));
  });
  return out;
}
const shape = (items: Item[]) => items.map((i) => [i.kind, i.start, i.end]);
const run = (items: Item[], v: VehicleInput | undefined, ctx: { orderTimes?: number[]; blocks?: { start: number; end: number }[] } = {}) =>
  assignVehicles(items, v, { timeZone: NY, orderTimes: ctx.orderTimes ?? [], blocks: ctx.blocks ?? [], dashcam: [] });
const trips = (items: Item[]): Trip[] => items.filter((i): i is Trip => i.kind === 'trip');

describe('VEH-01 one car (D-59)', () => {
  // A dashcam trip, a trip on an order day and a trip awaiting SEG-12: none of them is asked about or made taxi.
  const parts = [{ source: 'dashcam' as const, start: 0, end: 1, period: 0, first: 0, last: 1 }];
  const items = timeline(['2026-03-03T15:00:00Z', '2026-03-04T15:00:00Z', '2026-07-01T15:00:00Z'], (i) => (i === 0 ? { parts } : i === 2 ? { awaiting: 'SEG-12' } : {}));
  const ctx = { orderTimes: [ms('2026-03-04T20:00:00Z')] };
  it('no vehicle entered: every drive trip gets the assumed car, none becomes taxi, no review', () => {
    for (const v of [undefined, { vehicles: [], periods: [period('p', 'a', '2026-01-01', '2026-01-02')], defaults: [] }]) {
      const r = run(items, v, ctx);
      expect(shape(r.items)).toEqual(shape(items));
      expect(trips(r.items).map((t) => [t.mode, t.vehicle?.value, t.reviews.length])).toEqual([['drive', 'my-car', 0], ['drive', 'my-car', 0], ['drive', 'my-car', 0]]);
      expect(trips(r.items)[0]!.vehicle).toEqual({ value: ASSUMED_CAR.id, confidence: 0.95, evidence: [{ rule: 'VEH-01', note: 'only one car: My car' }] });
      expect(r.reviews).toEqual([]);
    }
  });
  it('one entered vehicle without a period is in use on every date', () => {
    const r = run(items, { vehicles: [car('a')], periods: [], defaults: [] }, ctx);
    expect(trips(r.items).map((t) => [t.mode, t.vehicle?.value])).toEqual([['drive', 'a'], ['drive', 'a'], ['drive', 'a']]);
    expect(r.reviews).toEqual([]);
  });
  it('walks and other trips get no vehicle', () => {
    const r = run(timeline(['2026-03-03T15:00:00Z'], () => ({ mode: 'walk' })), undefined);
    expect(trips(r.items)[0]!.vehicle).toBeNull();
  });
  it('a second vehicle with the first car\'s open period keeps every trip on the first car until the new car has a period', () => {
    const v: VehicleInput = { vehicles: [car('a'), car('b')], periods: [period('p1', 'a', '2026-03-03', null)], defaults: [] };
    const r = run(items, v, ctx);
    expect(trips(r.items).map((t) => [t.mode, t.vehicle?.value])).toEqual([['drive', 'a'], ['drive', 'a'], ['drive', 'a']]);
    expect(r.reviews).toEqual([]);
  });
});

describe('VEH-02, VEH-03 b: veh-two-sequential', () => {
  const v: VehicleInput = { vehicles: [car('a'), car('b')], periods: [period('p1', 'a', '2026-03-01', '2026-03-10'), period('p2', 'b', '2026-03-11', null)], defaults: [] };
  it('the switch day changes the car, and a 23:30 local trip on the last day, already the next day in UTC, stays on the first car', () => {
    const items = timeline(['2026-03-10T15:00:00Z', '2026-03-11T03:30:00Z', '2026-03-11T15:00:00Z']);
    const r = run(items, v);
    expect(trips(r.items).map((t) => t.vehicle?.value)).toEqual(['a', 'a', 'b']);
    expect(trips(r.items)[0]!.vehicle).toMatchObject({ confidence: 0.95 });
    expect(trips(r.items)[0]!.vehicle!.evidence[0]!.rule).toBe('VEH-03');
    expect(shape(r.items)).toEqual(shape(items)); // SEG-01
    expect(r.reviews).toEqual([]);
  });
  it('leaves non-drive trips alone', () => {
    const items = timeline(['2026-03-10T15:00:00Z'], () => ({ mode: 'walk', distance: null }));
    expect(trips(run(items, v).items)[0]).toEqual(trips(items)[0]);
  });
});

describe('VEH-02, VEH-03 c and d: veh-overlap-default', () => {
  const periods = [period('p1', 'a', '2026-03-01', null), period('p2', 'b', '2026-03-05', '2026-03-20')];
  const starts = ['2026-03-03T15:00:00Z', '2026-03-06T15:00:00Z', '2026-03-12T15:00:00Z', '2026-03-15T15:00:00Z'];
  it('a default names the car (0.8), a later default replaces it on some dates, and an overlap with no default goes to review', () => {
    const v: VehicleInput = { vehicles: [car('a'), car('b')], periods, defaults: [dflt('d1', 'a', '2026-03-05', '2026-03-20'), dflt('d2', 'b', '2026-03-10', '2026-03-14')] };
    const items = timeline(starts);
    const r = run(items, v);
    const t = trips(r.items);
    expect(t.map((x) => x.vehicle?.value ?? null)).toEqual(['a', 'a', 'b', 'a']);
    expect(t[1]!.vehicle!.confidence).toBe(0.8);
    expect(shape(r.items)).toEqual(shape(items));
    const none = run(items, { ...v, defaults: [] });
    const u = trips(none.items);
    expect(u.map((x) => x.vehicle)).toEqual([{ ...u[0]!.vehicle! }, null, null, null]);
    expect(u[1]!.reviews).toEqual([{ rule: 'VEH-03', question: 'Two or more of your vehicles were in use on this date. Which vehicle was this?', key: { start: u[1]!.start, end: u[1]!.end } }]);
    expect(u[0]!.reviews).toEqual([]);
    expect(u[1]!.mode).toBe('drive');
  });
});

describe('VEH-03 c: a default for a vehicle not in use that day', () => {
  it('goes to review: the latest containing default names a vehicle that does not cover the date', () => {
    const v: VehicleInput = {
      vehicles: [car('a'), car('b'), car('c')],
      periods: [period('p1', 'a', '2026-03-01', null), period('p2', 'b', '2026-03-01', null)],
      defaults: [dflt('d1', 'a', '2026-03-01', null), dflt('d2', 'c', '2026-03-05', '2026-03-10')],
    };
    const t = trips(run(timeline(['2026-03-07T15:00:00Z']), v).items)[0]!;
    expect(t.vehicle).toBeNull();
    expect(t.reviews[0]!.rule).toBe('VEH-03');
  });
});

describe('VEH-04: veh-no-vehicle-day', () => {
  const v: VehicleInput = { vehicles: [car('a')], periods: [period('p1', 'a', '2026-03-01', '2026-03-02'), period('p2', 'a', '2026-03-10', '2026-03-12')], defaults: [] };
  it('inside the declared span a plain drive becomes taxi and keeps its distance', () => {
    const items = timeline(['2026-03-05T15:00:00Z']);
    const t = trips(run(items, v).items)[0]!;
    expect(t).toMatchObject({ mode: 'taxi', vehicle: null, confidence: 0.9 });
    expect(t.distance).toEqual(trips(items)[0]!.distance);
    expect(t.evidence.at(-1)!.rule).toBe('VEH-04');
  });
  it('a trip of lower confidence keeps it', () => {
    expect(trips(run(timeline(['2026-03-05T15:00:00Z'], () => ({ confidence: 0.6 })), v).items)[0]!.confidence).toBe(0.6);
  });
  it('a dashcam trip, a SEG-13 trip, a trip on an order day and a trip on a Flex day go to review and stay drives', () => {
    const parts = [{ source: 'dashcam' as const, start: 0, end: 1, period: 0, first: 0, last: 1 }];
    const items = timeline(['2026-03-05T15:00:00Z', '2026-03-05T17:00:00Z', '2026-03-06T15:00:00Z', '2026-03-07T15:00:00Z'], (i) =>
      i === 0 ? { parts } : i === 1 ? { evidence: [{ rule: 'SEG-13', note: 'x' }] } : {});
    const r = run(items, v, { orderTimes: [ms('2026-03-06T20:00:00Z')], blocks: [{ start: ms('2026-03-07T12:00:00Z'), end: ms('2026-03-07T14:00:00Z') }] });
    const t = trips(r.items);
    expect(t.map((x) => x.mode)).toEqual(['drive', 'drive', 'drive', 'drive']);
    expect(t.map((x) => x.reviews.map((q) => q.question))).toEqual([
      ['No vehicle was in use on 2026-03-05, but the camera recorded a drive. Which vehicle did you use for these drives?'],
      ['No vehicle was in use on 2026-03-05, but the camera recorded a drive. Which vehicle did you use for these drives?'],
      ['No vehicle was in use on 2026-03-06, but you worked that day. Which vehicle did you use for these drives?'],
      ['No vehicle was in use on 2026-03-07, but you worked that day. Which vehicle did you use for these drives?'],
    ]);
    expect(r.reviews).toEqual([]);
  });
  it('a drive the user answered as their own car goes to review, never silently to taxi (SEG-12)', () => {
    const answered = [{ rule: 'SEG-12', note: 'the user answered the question about this drive' }];
    const t = trips(run(timeline(['2026-03-05T15:00:00Z'], () => ({ evidence: answered })), v).items)[0]!;
    expect(t.mode).toBe('drive');
    expect(t.reviews.map((q) => q.question)).toEqual(['No vehicle was in use on 2026-03-05, but you said a drive was your own car. Which vehicle did you use for these drives?']);
  });
  it('a Flex block that crosses midnight covers the second day too', () => {
    const items = timeline(['2026-03-06T15:00:00Z']);
    const r = run(items, v, { blocks: [{ start: ms('2026-03-06T03:00:00Z'), end: ms('2026-03-06T06:00:00Z') }] });
    expect(trips(r.items)[0]!.reviews[0]!.question).toMatch(/you worked that day/);
  });
  it('a trip awaiting SEG-12 stays as it is, with the reason', () => {
    const t = trips(run(timeline(['2026-03-05T15:00:00Z'], () => ({ awaiting: 'SEG-12' })), v).items)[0]!;
    expect(t).toMatchObject({ mode: 'drive', awaiting: 'SEG-12', reviews: [] });
    expect(t.evidence.at(-1)).toEqual({ rule: 'VEH-04', note: 'VEH-04 waits for the SEG-12 answer' });
  });
  it('drives before the first period give one bulk item and stay drives; after the last period, another', () => {
    const items = timeline(['2026-02-01T15:00:00Z', '2026-02-02T15:00:00Z', '2026-03-20T15:00:00Z']);
    const r = run(items, v);
    expect(trips(r.items).map((t) => t.mode)).toEqual(['drive', 'drive', 'drive']);
    const miles = (...at: number[]): string => distanceText(at.reduce((sum, k) => sum + trips(items)[k]!.distance!.value, 0));
    expect(r.reviews.map((x) => [x.rule, x.question, x.key])).toEqual([
      ['VEH-04', `You have 2 drives from Feb 1, 2026 to Feb 2, 2026 (${miles(0, 1)}), before the first date any vehicle was in use. What did you drive?`, { start: trips(items)[0]!.start, end: trips(items)[1]!.end }],
      ['VEH-04', `You have 1 drive on Mar 20, 2026 (${miles(2)}), after the last date any vehicle was in use. What did you drive?`, { start: trips(items)[2]!.start, end: trips(items)[2]!.end }],
    ]);
    expect(shape(r.items)).toEqual(shape(items));
  });
  it('the bulk item counts the drives as they end up: split by EVT-08, with an accepted road distance (DIST-09)', () => {
    const r = run(timeline(['2026-02-01T15:00:00Z', '2026-02-02T15:00:00Z', '2026-03-20T15:00:00Z']), v);
    const [x, y] = trips(r.items);
    const mi = (n: number) => ({ ...x!.distance!, value: n * 1609.344 });
    const half = (x!.start + x!.end) / 2;
    const final = [{ ...x!, end: half, distance: mi(1) }, { ...x!, start: half, distance: mi(2) }, { ...y!, distance: mi(20) }];
    const out = restateBulk(r.reviews, final, v, 'UTC');
    expect(out[0]).toEqual({ ...r.reviews[0], question: 'You have 3 drives from Feb 1, 2026 to Feb 2, 2026 (23.0 mi), before the first date any vehicle was in use. What did you drive?' });
    expect(out[1]).toEqual(r.reviews[1]);
  });
  it('an open period reaches past the data, so there is no "after" item', () => {
    const open: VehicleInput = { vehicles: [car('a')], periods: [period('p1', 'a', '2026-03-01', null)], defaults: [] };
    expect(run(timeline(['2026-03-20T15:00:00Z']), open).reviews).toEqual([]);
  });
  it('with two vehicles and no periods every drive is "before"', () => {
    const r = run(timeline(['2026-03-20T15:00:00Z', '2026-03-21T15:00:00Z']), { vehicles: [car('a'), car('b')], periods: [], defaults: [] });
    expect(r.reviews.map((x) => x.question)).toEqual([expect.stringMatching(/^You have several vehicles but entered no dates for them, so 2 drives \(\d+\.\d\d mi\) have no vehicle\.$/)]);
    expect(trips(r.items).every((t) => t.mode === 'drive' && t.vehicle === null)).toBe(true);
  });
});

describe('runPipeline with vehicles', () => {
  const t = parseTimeline('in1', day);
  if (!t.ok) throw new Error('fixture does not parse');
  const base = { timeline: [t.file], doordash: [], dashcam: [], sms: [], answers: NO_ANSWERS };
  const given = { timeZone: 'UTC', labels: [], flexMarks: [] };
  const none = runPipeline({ ...base, given });
  const strip = (items: Item[]) => items.map((i) => (i.kind === 'trip' ? { ...i, vehicle: null } : i));

  it('is version 81', () => { expect(PIPELINE_VERSION).toBe(81); });
  it('empty vehicles give the assumed car, which only sets the vehicle', () => {
    const r = runPipeline({ ...base, given: { ...given, vehicles: { vehicles: [], periods: [], defaults: [] } } });
    expect(r).toEqual(none);
    expect(none.vehicleReviews).toEqual([]);
    const drives = trips(none.items).filter((x) => x.mode === 'drive');
    expect(drives.length).toBeGreaterThan(0);
    expect(drives.every((x) => x.vehicle?.value === ASSUMED_CAR.id)).toBe(true);
  });
  it('a covering period only sets the vehicle', () => {
    const r = runPipeline({ ...base, given: { ...given, vehicles: { vehicles: [car('a')], periods: [period('p', 'a', '2026-03-02', '2026-03-02')], defaults: [] } } });
    expect(strip(r.items)).toEqual(strip(none.items));
    expect(trips(r.items).filter((x) => x.mode === 'drive').every((x) => x.vehicle?.value === 'a')).toBe(true);
  });
  it('a period on other days around the date turns the plain drive into taxi and keeps SEG-01', () => {
    const v = { vehicles: [car('a')], periods: [period('p1', 'a', '2026-03-01', '2026-03-01'), period('p2', 'a', '2026-03-03', null)], defaults: [] };
    const r = runPipeline({ ...base, given: { ...given, vehicles: v } });
    expect(checkTimeline(r.items)).toEqual([]);
    expect(shape(r.items)).toEqual(shape(none.items));
    expect(trips(r.items).filter((x) => x.mode === 'taxi')).toHaveLength(1);
    expect(trips(r.items).find((x) => x.mode === 'taxi')!.category).toBeNull();
  });
});

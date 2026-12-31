import { describe, expect, it } from 'vitest';
import type { Category } from '../../src/core/golden';
import type { Item, Review, Trip, TripChain, OdometerReading } from '../../src/core/items';
import { buildReport, clearDrive, figuresOf, intervalReviews, rateOn, tripsToPreserve, type Report, type ReportInput, type YearSettings } from '../../src/core/report';
import { utcFromLocal } from '../../src/core/time';
import type { Vehicle, VehiclePeriod } from '../../src/core/vehicles';

const trip = (o: Partial<Record<string, unknown>> = {}): Item => ({
  kind: 'trip', start: 0, end: 1, mode: 'drive', parts: [], awaiting: null, reviews: [],
  category: { value: 'delivery', confidence: 1, evidence: [] },
  distance: { value: 1000, confidence: 1, evidence: [], source: 'line' }, confidence: 1, evidence: [], ...o,
}) as unknown as Item;

describe('OUT-05, D-27 clearDrive', () => {
  it('a drive with a category and a distance and nothing open is clear', () => {
    expect(clearDrive(trip())).toBe(true);
  });
  it('D-27: a trip with an open review item is never clear, whatever its category and distance', () => {
    expect(clearDrive(trip({ reviews: [{ rule: 'CLS-06', question: 'q', key: { start: 0, end: 1 } }] }))).toBe(false);
  });
  it('awaiting an answer, a missing category or distance, a walk and a stop are not clear', () => {
    expect(clearDrive(trip({ awaiting: 'SEG-12' }))).toBe(false);
    expect(clearDrive(trip({ category: null }))).toBe(false);
    expect(clearDrive(trip({ distance: null }))).toBe(false);
    expect(clearDrive(trip({ mode: 'walk' }))).toBe(false);
    expect(clearDrive({ kind: 'stop' } as unknown as Item)).toBe(false);
  });
});

// ---- Design 0034: buildReport (synthetic numbers, America/New_York) ----
const TZ = 'America/New_York';
const utc = (day: string, time = '12:00'): number => utcFromLocal(day, time, TZ)!;
const MI = 1609.344;
interface T { day: string; time?: string; cat?: Category | null; mi?: number; vehicle?: string | null; mode?: Trip['mode']; reviews?: Review[]; awaiting?: Trip['awaiting']; chain?: TripChain | null; rules?: string[] }
/** A synthetic trip; `vehicle` defaults to the one car. */
function tr(o: T): Item {
  const start = utc(o.day, o.time ?? '12:00');
  return {
    kind: 'trip', start, end: start + 600_000, mode: o.mode ?? 'drive', parts: [], activities: [], route: null, awaiting: o.awaiting ?? null, carryInMeters: 0, offerAt: null,
    distance: { value: (o.mi ?? 10) * MI, confidence: 1, evidence: [], source: 'line' },
    category: o.cat === null ? null : { value: o.cat ?? 'delivery', confidence: 1, evidence: [] },
    chain: o.chain ?? null, vehicle: o.vehicle === null ? null : { value: o.vehicle ?? 'car', confidence: 1, evidence: [] },
    confidence: 1, evidence: (o.rules ?? []).map((rule) => ({ rule, note: '' })), reviews: o.reviews ?? [],
  };
}
const review = (rule: string): Review => ({ rule, question: 'q', key: { start: 0, end: 1 } });
const veh = (id: string): Vehicle => ({ id, name: id, ownership: 'owned', inService: null, line34: null, line35: null, line36: null });
const per = (vehicle: string, first: string, last: string | null = null): VehiclePeriod => ({ id: `${vehicle}-${first}`, vehicle, first, last });
const reading = (vehicle: string, day: string, miles: number, time = '00:00'): OdometerReading => ({ id: `${vehicle}-${day}-${time}`, vehicle, at: utc(day, time), miles, source: 'manual', note: '' });
const cents = (x: number): number => Math.round(x * 100) / 100;
const on = (o: Partial<YearSettings> = {}): YearSettings => ({ officeHome: null, officeLost: false, acceptedOrders: false, ...o });
function rep(items: Item[], o: Partial<ReportInput> = {}): Report {
  return buildReport({ items, timeZone: TZ, vehicles: [veh('car')], periods: [], readings: [], explained: [], settings: new Map(), homeUnconfirmed: false, ...o });
}
const yr = (r: Report, y: number) => r.years.find((x) => x.year === y)!;
/** OUT-06: ids are unique and every figure's miles are the sum of its trips. */
function traceHolds(r: Report): void {
  const figs = figuresOf(r);
  expect(new Set(figs.map((f) => f.id)).size).toBe(figs.length);
  for (const f of figs) expect(f.trips.reduce((s, t) => s + t.miles, 0), f.id).toBeCloseTo(f.miles, 6);
}

describe('OUT-04 report-rate-split-2026', () => {
  it('the rate follows the local date, not the UTC date; 2024 at $0.67 (D-61); a year the table lacks has no dollars', () => {
    const r = rep([tr({ day: '2026-06-30', time: '23:30', mi: 100 }), tr({ day: '2026-07-01', time: '00:30', mi: 100 }), tr({ day: '2025-03-01', mi: 100 }), tr({ day: '2024-05-01', mi: 100 }), tr({ day: '2023-02-01', mi: 100 })]);
    const y = yr(r, 2026);
    expect(y.deduction.parts.map((p) => [p.rate.perMile, p.miles, p.dollars])).toEqual([[0.725, 100, 72.5], [0.76, 100, 76]]);
    expect(y.deduction.dollars).toBeCloseTo(148.5, 6);
    expect(yr(r, 2025).deduction.parts.map((p) => [p.rate.perMile, p.dollars])).toEqual([[0.70, 70]]);
    expect(yr(r, 2024).deduction.parts.map((p) => [p.rate.perMile, p.dollars])).toEqual([[0.67, 67]]);
    const early = yr(r, 2023);
    expect(early.business.miles).toBeCloseTo(100, 6);
    expect(early.deduction).toMatchObject({ parts: [], dollars: 0 });
    expect(early.deduction.noRate.miles).toBeCloseTo(100, 6);
    expect(rateOn('2023-02-01')).toBeNull();
    traceHolds(r);
  });
  it('2027 at $0.765 (Notice 2027-2) from January 1; December 31, 2026 keeps $0.76', () => {
    const r = rep([tr({ day: '2026-12-31', mi: 100 }), tr({ day: '2027-01-01', mi: 100 })]);
    expect(yr(r, 2026).deduction.parts.map((p) => [p.rate.perMile, p.dollars])).toEqual([[0.76, 76]]);
    expect(yr(r, 2027).deduction.parts.map((p) => [p.rate.perMile, p.dollars])).toEqual([[0.765, 76.5]]);
    expect(rateOn('2027-12-31')?.source).toBe('Notice 2027-2');
  });
});

describe('OUT-08 report-year-boundary', () => {
  it('a trip at 23:50 on Dec 31 local is in 2025 even though UTC is already 2026', () => {
    const r = rep([tr({ day: '2025-12-31', time: '23:50', mi: 7 }), tr({ day: '2026-01-01', time: '00:10', mi: 3 })]);
    expect(yr(r, 2025).business.miles).toBeCloseTo(7, 6);
    expect(yr(r, 2026).business.miles).toBeCloseTo(3, 6);
    expect(yr(r, 2025).deduction.parts[0]!.rate.perMile).toBe(0.70);
    traceHolds(r);
  });
});

describe('OUT-01, OUT-02, D-27 report-review-excluded', () => {
  it('a trip in review counts in the drive total but never in business miles or the deduction', () => {
    const items = [tr({ day: '2026-03-02', mi: 10 }), tr({ day: '2026-03-02', time: '13:00', mi: 5, reviews: [review('CLS-07')] }), tr({ day: '2026-03-02', time: '14:00', mi: 3, awaiting: 'SEG-12' })];
    const y = yr(rep(items), 2026);
    expect(y.drive.miles).toBeCloseTo(15, 6);
    expect(y.driveInReview.miles).toBeCloseTo(5, 6);
    expect(y.inReview.miles).toBeCloseTo(8, 6);
    expect(y.inReview.trips.map((t) => t.rule).sort()).toEqual(['CLS-07', 'SEG-12']);
    // the log's rows: clear trips of a deductible category
    const logged = items.filter((it) => clearDrive(it)).reduce((s, it) => s + (it as Trip).distance!.value / MI, 0);
    expect(y.business.miles).toBeCloseTo(logged, 6);
    expect(y.deduction.dollars).toBeCloseTo(7.25, 6);
    expect(y.share.value).toBeCloseTo(10 / 15, 6); // one car, no readings: measured denominator, flagged
    expect(y.share.gpsBased).toBe(true);
    expect(rep(items).years[0]!.rows[0]!.inReview.trips.length).toBe(1);
    traceHolds(rep(items));
  });
  it('personal and unclassified trips are only in the drive total', () => {
    const y = yr(rep([tr({ day: '2026-03-02', cat: 'personal', mi: 4 }), tr({ day: '2026-03-02', cat: null, mi: 2 })]), 2026);
    expect(y.drive.miles).toBeCloseTo(6, 6);
    expect(y.business.miles).toBe(0);
    expect(y.commuting.miles).toBe(0);
  });
});

describe('OUT-07 report-taxi-count', () => {
  it('counts taxi trips as a number; only the VEH-04 ones say no vehicle was in use', () => {
    const y = yr(rep([tr({ day: '2026-03-02', mode: 'taxi', rules: ['VEH-04'] }), tr({ day: '2026-03-02', mode: 'taxi', rules: ['SEG-12'] }), tr({ day: '2026-03-02', mode: 'taxi', rules: ['VEH-03'] }), tr({ day: '2026-03-02', mode: 'walk' })]), 2026);
    expect(y.taxi).toMatchObject({ count: 3, noVehicle: 1 });
    expect(y.taxi.trips.every((t) => t.miles === 0)).toBe(true); // OUT-07: a count, never miles
    expect(y.drive.miles).toBe(0);
  });
});

describe('OUT-12, OUT-13 report-out12-out13', () => {
  const settings = (o: Partial<YearSettings>, y = 2026) => new Map([[y, on(o)]]);
  const commute = (chain: TripChain | null, cat: Category = 'commute_to_dash') => tr({ day: '2026-03-02', cat, mi: 10, chain });
  it('a straight chain from the office home counts as business (OUT-12 a); one with a stop or from another home stays commute (b, c)', () => {
    const s = settings({ officeHome: 'h1' });
    const y = yr(rep([commute({ straight: true, homes: ['h1'] }), commute({ straight: false, homes: ['h1'] }), commute({ straight: true, homes: ['h2'] }), commute({ straight: true, homes: [] })], { settings: s }), 2026);
    expect(y.business.miles).toBeCloseTo(20, 6);
    expect(y.fromCommute.miles).toBeCloseTo(20, 6);
    expect(y.business.trips.map((t) => t.rule)).toEqual(['OUT-12', 'OUT-12']);
    expect(y.commuting.miles).toBeCloseTo(20, 6);
    expect(y.rows[0]!.line31.miles).toBeCloseTo(20, 6);
  });
  it('with no setting for the year, a 2025 setting, or a lost office home, commute stays commute', () => {
    const t = [commute({ straight: true, homes: ['h1'] })];
    expect(yr(rep(t), 2026).business.miles).toBe(0);
    expect(yr(rep(t, { settings: settings({ officeHome: 'h1' }, 2025) }), 2026).business.miles).toBe(0);
    expect(yr(rep(t, { settings: settings({ officeHome: 'h1', officeLost: true }) }), 2026)).toMatchObject({ flags: ['office_lost'] });
    expect(yr(rep(t, { settings: settings({ officeHome: 'h1', officeLost: true }) }), 2026).business.miles).toBe(0);
  });
  it('OUT-13 counts commute_accepted; with OUT-12 also on the trip counts once, by OUT-13', () => {
    const t = [commute({ straight: true, homes: ['h1'] }, 'commute_accepted')];
    const off = yr(rep(t, { settings: settings({}) }), 2026);
    expect(off.business.miles).toBe(0);
    expect(off.commuting.miles).toBeCloseTo(10, 6);
    const y = yr(rep(t, { settings: settings({ acceptedOrders: true, officeHome: 'h1' }) }), 2026);
    expect(y.business.miles).toBeCloseTo(10, 6);
    expect(y.business.trips.map((x) => x.rule)).toEqual(['OUT-13']);
    expect(y.fromCommute.miles).toBeCloseTo(10, 6);
    expect(y.commuting.miles).toBe(0);
    traceHolds(rep(t, { settings: settings({ acceptedOrders: true, officeHome: 'h1' }) }));
  });
});

describe('VEH-07, VEH-08 report-veh07-cases', () => {
  const total = (items: Item[], readings: OdometerReading[]) => yr(rep(items, { readings }), 2026).rows[0]!.total;
  it('(a) readings at both ends of the year: the difference, nothing estimated', () => {
    const t = total([tr({ day: '2026-03-02', mi: 30 })], [reading('car', '2026-01-01', 1000), reading('car', '2027-01-01', 1500)]);
    expect(t).toMatchObject({ miles: 500, noReadings: false });
    expect([t.start.case, t.end.case]).toEqual(['a', 'a']);
    expect(t.estimated.miles).toBe(0);
  });
  it('(b) between readings, by the share of measured miles', () => {
    const t = total([tr({ day: '2025-12-25', mi: 10 }), tr({ day: '2026-01-05', mi: 30 })], [reading('car', '2025-12-20', 1000), reading('car', '2026-01-15', 1300), reading('car', '2027-01-01', 2000)]);
    expect(t.start).toMatchObject({ case: 'b', miles: 1075 });
    expect(t.miles).toBeCloseTo(925, 6);
    expect(t.estimated.miles).toBe(0);
  });
  it('(b) with no measured miles, by the share of time', () => {
    const t = total([tr({ day: '2026-06-01', mode: 'taxi' })], [reading('car', '2025-12-31', 1000), reading('car', '2026-01-02', 1100), reading('car', '2027-01-01', 2000)]);
    expect(t.start.miles).toBeCloseTo(1050, 6);
    expect(t.miles).toBeCloseTo(950, 6);
  });
  it('(c) only readings inside the year: both ends are estimates from measured miles, flagged', () => {
    const t = total([tr({ day: '2026-03-01', mi: 10 }), tr({ day: '2026-09-01', mi: 20 })], [reading('car', '2026-06-01', 5000, '12:00')]);
    expect([t.start.case, t.end.case]).toEqual(['c', 'c']);
    expect(t.miles).toBeCloseTo(30, 6);
    expect(t.estimated.miles).toBeCloseTo(30, 6);
    expect(t.noReadings).toBe(false);
  });
  it('(d) no readings: the measured miles, flagged', () => {
    const r = rep([tr({ day: '2026-03-01', mi: 10 }), tr({ day: '2026-09-01', mi: 20 })]);
    const t = yr(r, 2026).rows[0]!.total;
    expect(t).toMatchObject({ noReadings: true });
    expect(t.miles).toBeCloseTo(30, 6);
    expect(t.estimated.miles).toBeCloseTo(30, 6);
    traceHolds(r);
  });
  it('VEH-08: a vehicle with periods has its stretch from the first period start to the end of the last, clipped to the year', () => {
    const r = rep([tr({ day: '2026-03-01', mi: 10 }), tr({ day: '2026-11-01', mi: 99 })], { periods: [per('car', '2026-02-01', '2026-03-31')] });
    const t = yr(r, 2026).rows[0]!.total;
    expect(t.from).toBe(utc('2026-02-01', '00:00'));
    expect(t.to).toBe(utc('2026-04-01', '00:00'));
    expect(t.miles).toBeCloseTo(10, 6); // the November trip is outside the stretch
  });
});

describe('OUT-03 report-share', () => {
  const full = [reading('a', '2026-01-01', 1000), reading('a', '2027-01-01', 1400)];
  it('the denominator is the odometer total; an unassigned trip inside a covered stretch is not added', () => {
    const r = rep([tr({ day: '2026-03-02', vehicle: 'a', mi: 100 }), tr({ day: '2026-03-03', vehicle: null, cat: 'personal', mi: 10 })], { vehicles: [veh('a')], periods: [per('a', '2026-01-01')], readings: full });
    const s = yr(r, 2026).share;
    expect(s.denominator).toBeCloseTo(400, 6);
    expect(s.value).toBeCloseTo(0.25, 6);
    expect(s.gpsBased).toBe(false);
    expect(s.unassignedAdded.trips).toEqual([]);
    traceHolds(r);
  });
  it('an unassigned trip inside a stretch of a vehicle without readings is added, and the share is GPS-based', () => {
    const r = rep([tr({ day: '2026-03-02', vehicle: 'a', mi: 100 }), tr({ day: '2026-03-02', time: '13:00', vehicle: 'b', cat: 'personal', mi: 50 }), tr({ day: '2026-03-03', vehicle: null, cat: 'personal', mi: 10 })],
      { vehicles: [veh('a'), veh('b')], periods: [per('a', '2026-01-01'), per('b', '2026-01-01')], readings: full });
    const s = yr(r, 2026).share;
    expect(s.unassignedAdded.miles).toBeCloseTo(10, 6);
    expect(s.denominator).toBeCloseTo(460, 6);
    expect(s.value).toBeCloseTo(100 / 460, 6);
    expect(s.gpsBased).toBe(true);
    traceHolds(r);
  });
  it('an unassigned trip outside every stretch is added', () => {
    const r = rep([tr({ day: '2026-03-03', vehicle: null, cat: 'personal', mi: 10 }), tr({ day: '2026-08-02', vehicle: 'a', mi: 100 })], { vehicles: [veh('a')], periods: [per('a', '2026-06-01')], readings: [reading('a', '2026-06-01', 1000), reading('a', '2027-01-01', 1400)] });
    expect(yr(r, 2026).share.unassignedAdded.miles).toBeCloseTo(10, 6);
  });
  it('no drive at all: no share', () => {
    expect(yr(rep([tr({ day: '2026-03-03', mode: 'taxi' })]), 2026).share.value).toBeNull();
  });
});

describe('OUT-10 report-part-v', () => {
  const readings = [reading('a', '2026-01-01', 1000), reading('a', '2027-01-01', 1300), reading('b', '2026-01-01', 5000), reading('b', '2027-01-01', 5100)];
  const base = (): Item[] => [
    tr({ day: '2026-03-02', vehicle: 'a', mi: 200.4 }), tr({ day: '2026-03-03', vehicle: 'a', cat: 'commute_to_dash', mi: 50.3 }),
    tr({ day: '2026-03-04', vehicle: 'b', mi: 120 }), tr({ day: '2026-03-05', vehicle: null, mi: 7 }),
  ];
  const input = { vehicles: [veh('a'), veh('b')], periods: [per('a', '2026-01-01'), per('b', '2026-01-01')], readings };
  it('line 32 is the total minus lines 30 and 31 on whole miles; a negative one is shown, not clamped', () => {
    const r = rep(base(), input);
    const y = yr(r, 2026);
    const [a, b] = y.rows;
    expect([a!.line30.miles, a!.line31.miles, a!.total.miles]).toEqual([expect.closeTo(200.4, 6), expect.closeTo(50.3, 6), 300]);
    expect(a!.line32).toBe(300 - 200 - 50);
    expect(b!.line32).toBe(100 - 120); // negative, not clamped
    expect(y.unassigned!.line30.miles).toBeCloseTo(7, 6);
    expect(a!.line30.miles + b!.line30.miles + y.unassigned!.line30.miles).toBeCloseTo(y.business.miles, 6);
    traceHolds(r);
  });
  it('trips in review are in neither line 30 nor 31, so they fall into line 32, and the row counts them', () => {
    const r = rep([...base(), tr({ day: '2026-03-06', vehicle: 'a', mi: 40, reviews: [review('CLS-09')], cat: 'unknown' })], input);
    const a = yr(r, 2026).rows[0]!;
    expect(a.line32).toBe(50);
    expect(a.inReview.trips.length).toBe(1);
    expect(a.drive.miles).toBeCloseTo(290.7, 6);
  });
  it('a vehicle with a stretch but no trips in the year still has a row; the Unassigned line is absent without unassigned trips', () => {
    const r = rep([tr({ day: '2026-03-02', vehicle: 'a', mi: 5 })], input);
    const y = yr(r, 2026);
    expect(y.rows.map((x) => x.vehicle.id)).toEqual(['a', 'b']);
    expect(y.rows[1]!.line30.miles).toBe(0);
    expect(y.unassigned).toBeNull();
  });
});

describe('OUT-09 report-out09', () => {
  const car = { vehicles: [veh('car')] };
  it('factor = odometer / drive; an out-of-band interval keeps it and the adjusted figure is provisional; adjusted dollars at the trip rate', () => {
    const items = [tr({ day: '2026-01-10', mi: 80 }), tr({ day: '2026-01-11', cat: 'personal', mi: 20 }), tr({ day: '2026-02-10', mi: 10 })];
    const r = rep(items, { ...car, readings: [reading('car', '2026-01-01', 1000), reading('car', '2026-02-01', 1200)] });
    const iv = r.intervals[0]!;
    expect(iv).toMatchObject({ odometer: 200, ratio: expect.closeTo(0.5, 6), factor: expect.closeTo(2, 6), gap: false, check: true });
    expect(iv.drive.miles).toBeCloseTo(100, 6);
    expect(iv.business.miles).toBeCloseTo(80, 6);
    const y = yr(r, 2026);
    expect(y.adjusted.business.miles).toBeCloseTo(160 + 10, 6); // the February trip is after the last reading: factor 1
    expect(y.adjusted.dollars).toBeCloseTo(cents(170 * 0.725), 6);
    expect(y.adjusted.provisional).toBe(true);
    expect(y.business.miles).toBeCloseTo(90, 6); // the primary figure is untouched
    traceHolds(r);
  });
  it('an interval spanning a gap between the vehicle periods uses factor 1 and is not provisional', () => {
    const r = rep([tr({ day: '2026-01-07', mi: 10 }), tr({ day: '2026-01-22', mi: 10 })], {
      ...car, periods: [per('car', '2026-01-01', '2026-01-10'), per('car', '2026-01-20')], readings: [reading('car', '2026-01-05', 1000), reading('car', '2026-01-25', 1400)],
    });
    expect(r.intervals[0]).toMatchObject({ gap: true, factor: 1, check: true });
    expect(yr(r, 2026).adjusted.provisional).toBe(false);
    expect(yr(r, 2026).adjusted.business.miles).toBeCloseTo(20, 6);
  });
  it('an interval with no drive miles has no factor', () => {
    const r = rep([], { ...car, readings: [reading('car', '2026-02-01', 1000), reading('car', '2026-03-01', 1100)] });
    expect(r.intervals[0]).toMatchObject({ factor: null, drive: { miles: 0 } });
  });
  it('commuting miles of the alternative row take the same factors; line 32 there is total minus both', () => {
    const r = rep([tr({ day: '2026-01-10', mi: 80 }), tr({ day: '2026-01-11', cat: 'commute_to_dash', mi: 20 })], { ...car, readings: [reading('car', '2026-01-01', 1000), reading('car', '2026-02-01', 1200), reading('car', '2027-01-01', 1300)] });
    const row = yr(r, 2026).rows[0]!;
    expect(row.alternative.line30.miles).toBeCloseTo(160, 6);
    expect(row.alternative.line31.miles).toBeCloseTo(40, 6);
    expect(row.alternative.line32).toBe(300 - 160 - 40);
    expect(row.alternative.provisional).toBe(true);
    expect(row.line32).toBe(300 - 80 - 20); // the primary row is untouched
  });
  it('over a stretch fully inside readings, the scaled trips add up to the VEH-08 total (design 0001 step 6)', () => {
    const items = [tr({ day: '2026-02-01', mi: 30 }), tr({ day: '2026-05-01', mi: 40 }), tr({ day: '2026-09-01', mi: 25 }), tr({ day: '2026-11-01', mi: 5 })];
    const r = rep(items, { ...car, readings: [reading('car', '2026-01-01', 100), reading('car', '2026-06-01', 260), reading('car', '2027-01-01', 400)] });
    const y = yr(r, 2026);
    expect(y.adjusted.business.miles).toBeCloseTo(y.rows[0]!.total.miles, 6);
    expect(y.rows[0]!.total.miles).toBe(300);
  });
});

// ---- Design 0040: VEH-09 interval items and the "explained" answer ----
describe('VEH-09, OUT-09 report-out09-explained', () => {
  const car = { vehicles: [veh('car')] };
  const items = [tr({ day: '2026-01-10', mi: 80 }), tr({ day: '2026-01-11', cat: 'personal', mi: 20 }), tr({ day: '2026-02-10', mi: 10 })];
  const readings = [reading('car', '2026-01-01', 1000), reading('car', '2026-02-01', 1200)];
  const answer = { vehicle: 'car', from: utc('2026-01-01', '00:00'), to: utc('2026-02-01', '00:00'), answer: 'explained' as const };
  const input = (explained: ReportInput['explained']): ReportInput => ({ items, timeZone: TZ, ...car, periods: [], readings, explained, settings: new Map(), homeUnconfirmed: false });

  it('an explained interval uses factor 1, is not provisional and leaves every primary figure as without the answer', () => {
    const without = buildReport(input([])), withIt = buildReport(input([answer]));
    expect(withIt.intervals[0]).toMatchObject({ explained: true, inReview: false, factor: 1, check: true, gap: false });
    const y = yr(withIt, 2026);
    expect(y.adjusted.business.miles).toBeCloseTo(80 + 10, 6); // measured, unscaled
    expect(y.adjusted.provisional).toBe(false);
    expect(y.rows[0]!.alternative.provisional).toBe(false);
    // Everything but the odometer-adjusted figure is the same: line 31, share and deduction included.
    const primary = (r: Report): unknown => { const { adjusted: _a, intervals: _i, rows, ...rest } = yr(r, 2026) as unknown as Record<string, unknown> & { rows: Record<string, unknown>[] }; return { ...rest, rows: rows.map(({ alternative: _x, ...row }) => row) }; };
    expect(primary(withIt)).toEqual(primary(without));
    expect(intervalReviews(withIt, input([answer]))).toEqual([]);
    traceHolds(withIt);
  });
  it('D-63: a computed answer keeps the computed factor, is not in review or provisional and gives no item; on a high ratio it counts for nothing', () => {
    const low = { ...answer, answer: 'computed' as const };
    const r = buildReport(input([low]));
    expect(r.intervals[0]).toMatchObject({ answer: 'computed', explained: false, inReview: false, factor: expect.closeTo(2, 6), check: true });
    expect(yr(r, 2026).adjusted.provisional).toBe(false);
    expect(yr(r, 2026).rows[0]!.alternative.provisional).toBe(false);
    expect(yr(r, 2026).adjusted.business.miles).toBeCloseTo(170, 6); // 80 mi x 2 in the interval, 10 mi outside it
    expect(intervalReviews(r, input([low]))).toEqual([]);
    const high = (rs: OdometerReading[]): ReportInput => ({ ...input([low]), readings: rs });
    const rs = [reading('car', '2026-01-01', 1000), reading('car', '2026-02-01', 1050)]; // odometer 50, drives 100: ratio 2
    const h = buildReport(high(rs));
    expect(h.intervals[0]).toMatchObject({ answer: null, inReview: true });
    expect(yr(h, 2026).adjusted.provisional).toBe(true);
  });
  it('unanswered stays provisional with exactly one VEH-09 item keyed to both reading times, and no default', () => {
    const r = buildReport(input([]));
    expect(yr(r, 2026).adjusted.provisional).toBe(true);
    expect(r.intervals[0]).toMatchObject({ explained: false, inReview: true });
    const reviews = intervalReviews(r, input([]));
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ rule: 'VEH-09', key: { start: answer.from, end: answer.to }, odometer: { answer, interval: { odometer: 200, trips: 2 } } });
    expect(reviews[0]!.question).toMatch(/went up 200 mi from .* to .*, but the app counts only 100 mi of drives\. Were the missing miles yours\? Your answer changes only the odometer-adjusted figure\.$/);
  });
  it('an answer one ms off matches nothing: the factor stays computed and one stale item with no interval appears', () => {
    const off = { ...answer, to: answer.to + 1 };
    const r = buildReport(input([off]));
    expect(r.intervals[0]).toMatchObject({ explained: false, factor: expect.closeTo(2, 6) });
    const reviews = intervalReviews(r, input([off]));
    expect(reviews.map((x) => x.odometer!.interval === null)).toEqual([false, true]);
    expect(reviews[1]).toMatchObject({ rule: 'VEH-09', key: { start: off.from, end: off.to }, odometer: { answer: off } });
    expect(reviews[1]!.question).toMatch(/^The readings of .* changed, so your answer about .* to .* no longer applies\.$/);
    const gone = input([{ ...off, vehicle: 'gone' }]);
    expect(intervalReviews(buildReport(gone), gone)[1]!.question).toMatch(/^You deleted the vehicle of your odometer answer about .*, so the answer no longer applies\.$/);
  });
  it('in band, under 100 mi and gap intervals give no item; high ratio asks the other question', () => {
    const run = (its: Item[], rs: OdometerReading[], more: Partial<ReportInput> = {}) => {
      const i: ReportInput = { items: its, timeZone: TZ, ...car, periods: [], readings: rs, explained: [], settings: new Map(), homeUnconfirmed: false, ...more };
      return intervalReviews(buildReport(i), i);
    };
    expect(run([tr({ day: '2026-01-10', mi: 190 })], readings)).toEqual([]); // ratio 0.95
    expect(run([tr({ day: '2026-01-10', mi: 10 })], [reading('car', '2026-01-01', 1000), reading('car', '2026-02-01', 1050)])).toEqual([]); // under 100 mi
    expect(run([tr({ day: '2026-01-07', mi: 10 })], [reading('car', '2026-01-05', 1000), reading('car', '2026-01-25', 1400)], { periods: [per('car', '2026-01-01', '2026-01-10'), per('car', '2026-01-20')] })).toEqual([]);
    const high = run([tr({ day: '2026-01-10', mi: 250 })], readings);
    expect(high[0]!.question).toMatch(/^The app counts 250 mi in .* from .* to .*, but its odometer went up only 200 mi\. Check the readings, and whether some drives were in another vehicle\./);
    expect(run([], readings)[0]!.question).toMatch(/went up 200 mi .*, but the app counts no drives in it yet\. If you drove these miles, .* only closes this question\.$/);
  });
  it('the dashcam share counts track and track_gaps trips only', () => {
    const withSource = (source: string, mi: number): Item => { const t = tr({ day: '2026-01-10', mi }) as Trip; return { ...t, distance: { ...t.distance!, source } } as Item; };
    const its = [withSource('track', 10), withSource('track_gaps', 20), withSource('line', 40), withSource('google', 5)];
    const r = buildReport({ items: its, timeZone: TZ, ...car, periods: [], readings, explained: [], settings: new Map(), homeUnconfirmed: false });
    expect(r.intervals[0]!.dashcam).toBeCloseTo(30, 6);
  });
  it('DIST-09: an accepted road distance counts only its kept dashcam track', () => {
    const t = tr({ day: '2026-01-10', mi: 12 }) as Trip;
    const road = { ...t, distance: { ...t.distance!, source: 'road', track: 5 * 1609.344 } } as Item;
    const whole = { ...t, distance: { ...t.distance!, source: 'road' } } as Item;
    const r = buildReport({ items: [road, whole], timeZone: TZ, ...car, periods: [], readings, explained: [], settings: new Map(), homeUnconfirmed: false });
    expect(r.intervals[0]!.dashcam).toBeCloseTo(5, 6);
  });
});

// ---- Design 0087: round trips that may have been in another vehicle (issue #567) ----
describe('VEH-09 round trips in another vehicle', () => {
  const HOME = { lat: 40, lng: -75 }, LOT = { lat: 40.1, lng: -75 }, SHOP = { lat: 40.2, lng: -75 }, FAR = { lat: 40.3, lng: -75 };
  type P = typeof HOME;
  const halt = (start: number, end: number, at: P, o: object = {}): Item => ({ kind: 'stop', start, end, position: { value: at, confidence: 1, evidence: [] }, type: { value: 'stop', place: null }, events: [], reviews: [], ...o }) as unknown as Item;
  /** Stops of 30 min joined by drives of 10 min: the first stop, then each drive's miles and the stop it ends at. */
  const chain = (day: string, first: P, legs: [mi: number, to: P, drive?: object, stop?: object][]): Item[] => {
    let t = utc(day, '08:00');
    const out = [halt(t - 1_800_000, t, first)];
    for (const [mi, to, drive, stop] of legs) {
      out.push({ ...tr({ day, mi }), start: t, end: t + 600_000, ...drive } as Item, halt(t + 600_000, t + 2_400_000, to, stop));
      t += 2_400_000;
    }
    return out;
  };
  // Three usual months at 0.98 of 200 mi, then April: 200 odometer mi, of which 136 + 20 the car's own and 60 the loop's.
  const months = ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01', '2026-05-01'];
  const usual = [1, 2, 3].flatMap((m) => chain(`2026-0${m}-10`, HOME, [[196, SHOP]]));
  const readings = months.map((d, i) => reading('car', d, 1000 + i * 200));
  const loop = (drive: object = {}, stop: object = {}, back: P = LOT, mi = 30): Item[] =>
    [...chain('2026-04-10', HOME, [[10, LOT], [30, FAR, {}, stop], [mi, back, drive], [10, HOME]]), ...chain('2026-04-12', HOME, [[176, SHOP]])];
  const ask = (april: Item[], rs = readings, before = usual) => {
    const i: ReportInput = { items: [...before, ...april], timeZone: TZ, vehicles: [veh('car')], periods: [], readings: rs, explained: [], settings: new Map(), homeUnconfirmed: false };
    const all = intervalReviews(buildReport(i), i);
    return all.find((r) => r.key.start === utc('2026-04-01', '00:00'));
  };
  const start = utc('2026-04-10', '08:40'), end = utc('2026-04-10', '09:30');

  it('names the loop from the place where the car was left, with the excess against the usual ratio', () => {
    const r = ask(loop())!;
    expect(r.odometer!.round).toMatchObject({ usual: expect.closeTo(0.98, 6), from: 3, excess: expect.closeTo(60, 6) });
    expect(r.odometer!.round!.found).toEqual([{ start, end, seq: usual.length + 3, drives: 2, miles: expect.closeTo(60, 6) }]);
    expect(r.question).toMatch(/^The app counts 256 mi in car from .*, but its odometer went up only 200 mi\. One round trip comes to about the extra miles\. If it was in another vehicle, choose it below/);
  });
  it('names overlapping round trips, the closest first', () => {
    const items = [...chain('2026-04-10', HOME, [[0.5, LOT], [30, FAR], [30, LOT], [0.5, HOME]]), ...chain('2026-04-12', HOME, [[195, SHOP]])];
    const r = ask(items)!;
    expect(r.odometer!.round!.found.map((x) => [x.drives, Math.round(x.miles)])).toEqual([[2, 60], [4, 61]]);
    expect(r.question).toContain('2 round trips each come to about the extra miles. If one of them was in another vehicle');
  });
  it.each<[string, Item[]]>([
    ['an order event inside', loop({}, { events: [{ kind: 'delivery' }] })],
    ['a drive the dashcam recorded', loop({ parts: [{ source: 'dashcam' }] })],
    ['a drive the user already gave a vehicle', loop({ vehicle: { value: 'car', confidence: 1, evidence: [{ rule: 'VEH-03', note: 'your answer: car' }] } })],
    ['ends far apart', loop({}, {}, SHOP)],
    ['miles off by more than the tolerance', loop({}, {}, LOT, 36)],
  ])('names nothing with %s, and the question stays as before', (_name, items) => {
    // The 36 mi case: 6 more miles in the loop, and 6 more in the excess unless the last drive gives them back.
    const r = ask(_name.startsWith('miles') ? items.map((x) => (x.kind === 'trip' && x.distance!.value === 176 * MI ? { ...x, distance: { ...x.distance!, value: 170 * MI } } : x)) : items)!;
    expect(r.odometer!.round).toBeUndefined();
    expect(r.question).toMatch(/Check the readings, and whether some drives were in another vehicle\./);
  });
  it('names nothing with fewer than 3 usual intervals', () => {
    expect(ask(loop(), readings.slice(1), usual)!.odometer!.round).toBeUndefined();
  });
  it('names nothing while the excess is within the tolerance, however short a loop is', () => {
    const high = [1, 2, 3].flatMap((m) => chain(`2026-0${m}-10`, HOME, [[206, SHOP]])); // usual ratio 1.03
    const april = [...chain('2026-04-10', HOME, [[0.5, FAR], [0.5, HOME]]), ...chain('2026-04-12', HOME, [[206, SHOP]])]; // excess 1 mi
    const r = ask(april, readings, high)!;
    expect(r.question).toMatch(/^The app counts 207 mi/);
    expect(r.odometer!.round).toBeUndefined();
  });
  it('names the round trip of an interval whose odometer did not move', () => {
    const still = [...readings.slice(0, 4), reading('car', '2026-05-01', 1600)];
    const r = ask(chain('2026-04-10', HOME, [[60, FAR], [60, HOME]]), still)!;
    expect(r.odometer!.round!.found).toMatchObject([{ drives: 2, miles: expect.closeTo(120, 6) }]);
  });
});

describe('STO-13, VEH-09 an interval across the seam', () => {
  it('about 50 fractional trips, half of them preserved: the interval, its factor and the year equal the full run to the last bit', () => {
    const days = Array.from({ length: 50 }, (_, i) => `2026-0${1 + Math.floor(i / 10)}-${String(1 + (i % 10) * 2).padStart(2, '0')}`);
    const items = days.map((day, i) => tr({ day, mi: 3.1 + i * 0.37 + (i % 7) / 13 }));
    const readings = [reading('car', '2026-01-01', 1000, '00:00'), reading('car', '2026-06-30', 1900, '00:00')];
    const full = rep(items, { readings, periods: [per('car', '2026-01-01')] });
    const at = utc('2026-03-01', '00:00');
    const base = { readings, periods: [per('car', '2026-01-01')] };
    const kept = tripsToPreserve({ items, timeZone: TZ, vehicles: [veh('car')], periods: base.periods, readings, explained: [], settings: new Map(), homeUnconfirmed: false }, at);
    expect(kept.length).toBeGreaterThan(10);
    const cut = rep(items.filter((it) => it.start >= at), { ...base, preserved: { at, trips: kept } });
    for (const [n, iv] of full.intervals.entries()) {
      expect(cut.intervals[n]!.factor).toBe(iv.factor);
      expect(cut.intervals[n]!.drive.miles).toBe(iv.drive.miles);
      expect(cut.intervals[n]!.business.miles).toBe(iv.business.miles);
    }
  });

  it('P2-6: a reading added after the removal, before the old last reading, leaves its intervals and the year start (VEH-07) as in the full run', () => {
    const days = Array.from({ length: 50 }, (_, i) => (i < 20 ? `2025-12-${String(2 + i).padStart(2, '0')}` : i < 30 ? `2026-01-${String(5 + i - 20).padStart(2, '0')}` : `2026-0${3 + Math.floor((i - 30) / 10)}-${String(3 + ((i - 30) % 10)).padStart(2, '0')}`));
    const items = days.map((day, i) => tr({ day, mi: 2.3 + i * 0.41 + (i % 5) / 7 }));
    const base = { periods: [per('car', '2025-12-01')], vehicles: [veh('car')], timeZone: TZ, explained: [], settings: new Map(), homeUnconfirmed: false };
    const before = [reading('car', '2025-12-01', 1000), reading('car', '2026-02-20', 1500), reading('car', '2026-06-30', 1900)];
    const added = [before[0]!, reading('car', '2026-01-10', 1200), before[1]!, before[2]!]; // added before the old last reading before the seam
    const at = utc('2026-03-01', '00:00');
    const kept = tripsToPreserve({ ...base, items, readings: before }, at); // taken at the removal, with the readings of that day
    const full = buildReport({ ...base, items, readings: added });
    const cut = buildReport({ ...base, items: items.filter((it) => it.start >= at), readings: added, preserved: { at, trips: kept } });
    expect(cut.intervals.length).toBe(full.intervals.length);
    for (const [n, iv] of full.intervals.entries()) {
      expect(cut.intervals[n]!.drive.miles, `interval ${n} drive`).toBe(iv.drive.miles);
      expect(cut.intervals[n]!.factor, `interval ${n} factor`).toBe(iv.factor);
    }
    const total = (r: Report) => yr(r, 2026).rows[0]!.total;
    expect(total(cut).start).toEqual(total(full).start);
    expect(total(cut).miles).toBe(total(full).miles);
  });
});

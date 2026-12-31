// Which trips may enter a report (design 0027; OUT-05, OUT-01, D-27). Pure.
import { saidOwnCar } from './drove';
import { carAt, haversineMeters } from './geo';
import { DEDUCTIBLE, type Category } from './golden';
import { BOTH_RIGHT } from './answer-words';
import type { PreservedTrip } from './history';
import type { Distance, Inferred, Item, Review, Trip, IntervalAnswer, IntervalFacts, OdometerReading, RoundTrip, RoundTrips } from './items';
import { utcFromLocal } from './time';
import { answeredVehicle, covers, dateOf, localText, milesText, onlyCar, questionRange, type DateText, type Vehicle, type VehiclePeriod } from './vehicles';

/** A trip that passed `clearDrive`: its category and distance are set. */
export type ClearDrive = Trip & { category: Inferred<Category>; distance: Distance };

/**
 * OUT-05, OUT-01, D-27: a drive trip with a category and a distance, not awaiting an answer, with no open review item.
 * The one test behind the day totals and the IRS log; a trip with an open item is never in it.
 */
export function clearDrive(it: Item): it is ClearDrive {
  return it.kind === 'trip' && it.mode === 'drive' && it.awaiting === null && it.reviews.length === 0
    && it.category !== null && it.distance !== null;
}

// ---- Design 0034: the report (OUT-01 to OUT-04, OUT-06 to OUT-10, OUT-12, OUT-13, VEH-07 to VEH-09). Pure. ----
const METERS_PER_MILE = 1609.344;

/** OUT-10 line 31: the five commute categories. */
export const COMMUTE: readonly Category[] = ['commute_to_dash', 'commute_accepted', 'commute_from_dash', 'commute_to_flex', 'commute_from_flex'];

export interface Rate { first: DateText; last: DateText; perMile: number; source: string }
/** OUT-04: the one place the dated rate table lives. Q1 (open): no year outside it gets a rate. */
export const RATES: readonly Rate[] = [
  { first: '2024-01-01', last: '2024-12-31', perMile: 0.67, source: 'Notice 2024-08' }, // D-61
  { first: '2025-01-01', last: '2025-12-31', perMile: 0.70, source: 'IRS standard mileage rate, 2025' },
  { first: '2026-01-01', last: '2026-06-30', perMile: 0.725, source: 'Notice 2026-10' },
  { first: '2026-07-01', last: '2026-12-31', perMile: 0.76, source: 'Announcement 2026-11, 2026-29 I.R.B. 49' },
  { first: '2027-01-01', last: '2027-12-31', perMile: 0.765, source: 'Notice 2027-2' },
];
/** OUT-04: the rate of a local date, or null when the table lacks it. */
export function rateOn(date: DateText): Rate | null {
  return RATES.find((r) => r.first <= date && date <= r.last) ?? null;
}

/**
 * OUT-06: one trip's part of a figure (`seq`: index in the items); `rule` is the clause that counted it. STO-13: `seq` -1 and rule
 * `STO-13` is one line for `count` trips from removed history (before the seam), whose miles are summed.
 */
export interface TraceRef { seq: number; rule: string; miles: number; factor?: number; rate?: number; count?: number }
export interface Figure { id: string; miles: number; trips: TraceRef[] }

export interface YearSettings { officeHome: string | null; officeLost: boolean; acceptedOrders: boolean }
export interface ReportInput {
  items: readonly Item[]; timeZone: string;
  vehicles: readonly Vehicle[];
  periods: readonly VehiclePeriod[]; readings: readonly OdometerReading[];
  /** VEH-09 (design 0040): the stored "explained" answers, any order. */
  explained: readonly IntervalAnswer[];
  settings: ReadonlyMap<number, YearSettings>;
  homeUnconfirmed: boolean;
  /** STO-13: the counted trips before the seam of a removal, which stand in for the removed ones in the odometer rules (VEH-07, VEH-09, OUT-09). */
  preserved?: { at: number; trips: readonly PreservedTrip[] } | null;
}
export interface OdoValue { at: number; miles: number; case: 'a' | 'b' | 'c' | 'd'; readings: string[] }
export interface OdometerTotal {
  miles: number; from: number; to: number; start: OdoValue; end: OdoValue;
  estimated: Figure;
  noReadings: boolean;
}
export interface Interval {
  id: string; vehicle: string; from: OdometerReading; to: OdometerReading;
  odometer: number; drive: Figure; business: Figure;
  ratio: number | null; factor: number | null; gap: boolean; check: boolean;
  /** VEH-09 (D-63): the answer in force: `computed` counts only while the ratio is below 0.75. */
  answer: 'explained' | 'computed' | null;
  /** VEH-09 (design 0040): the user answered "explained" (factor 1). */
  explained: boolean;
  /** OUT-09: still in VEH-09 review: `check`, no gap, not explained. */
  inReview: boolean;
  /** VEH-09: miles of its counted trips whose distance comes from the dashcam (DIST-07 c or d). */
  dashcam: number;
}
export interface PartVRow {
  vehicle: Vehicle; drive: Figure; line30: Figure; fromCommute: Figure; line31: Figure;
  total: OdometerTotal; line32: number; inReview: Figure;
  alternative: { line30: Figure; line31: Figure; line32: number; provisional: boolean };
}
export interface YearReport {
  year: number;
  drive: Figure; driveInReview: Figure;
  /** DIST-12: the release of the road map that measured a drive of `drive`, for the credit; null when none did. */
  mapRelease: string | null;
  inReview: Figure;
  business: Figure; fromCommute: Figure; byCategory: Partial<Record<Category, Figure>>;
  commuting: Figure;
  deduction: { parts: { rate: Rate; miles: number; dollars: number }[]; dollars: number; noRate: Figure };
  share: { value: number | null; denominator: number; unassignedAdded: Figure; gpsBased: boolean };
  adjusted: { business: Figure; dollars: number; provisional: boolean };
  taxi: { count: number; noVehicle: number; trips: TraceRef[] };
  rows: PartVRow[]; unassigned: { drive: Figure; line30: Figure; line31: Figure; inReview: Figure } | null;
  flags: ('home_unconfirmed' | 'office_lost')[];
}
export interface Report { years: YearReport[]; intervals: Interval[] }

// ---- helpers ----
const fig = (id: string): Figure => ({ id, miles: 0, trips: [] });
const put = (f: Figure, r: TraceRef): void => {
  f.miles += r.miles;
  // STO-13: the trips of removed history are one line of a figure.
  const one = r.seq < 0 ? f.trips.find((t) => t.seq < 0) : undefined;
  if (one) { one.miles += r.miles; one.count = (one.count ?? 1) + 1; } else f.trips.push(r.seq < 0 ? { ...r, rule: 'STO-13', count: 1 } : r);
};
const cents = (x: number): number => Math.round(x * 100) / 100;
/** The first index of `sorted` that is >= x. */
function lowerBound(sorted: readonly number[], x: number): number {
  let lo = 0, hi = sorted.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m]! < x) lo = m + 1; else hi = m; }
  return lo;
}
const addDays = (d: DateText, n: number): DateText => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)) + n)).toISOString().slice(0, 10);

/** VEH-09, DIST-09: the dashcam miles of a counted trip of `miles`. */
const dashcamMiles = (d: Distance, miles: number): number =>
  d.source === 'track' || d.source === 'track_gaps' ? miles : d.source === 'road' ? Math.min(miles, (d.track ?? 0) / METERS_PER_MILE) : 0;

/** One counted drive trip (OUT-01) with what the report decided about it. */
interface Counted {
  seq: number; date: DateText; year: number; start: number; vehicle: string | null; miles: number;
  open: string | null; category: Category | null;
  /** OUT-02: business (line 30), commute (line 31) or neither; `rule` is the clause that counted a business trip. */
  kind: 'business' | 'commute' | null; rule: string; fromCommute: boolean;
  iv: Interval | null;
  /** VEH-09: the miles of it that come from the dashcam: all of a DIST-07 c or d trip, only the kept track of an accepted road distance (DIST-09). */
  dashcam: number;
}
interface VAcc { drive: Figure; line30: Figure; fromCommute: Figure; line31: Figure; inReview: Figure; alt30: Figure; alt31: Figure; /** OUT-09: a trip of it sits in an interval still in review. */ provisional: boolean }
interface Acc {
  year: number; drive: Figure; driveInReview: Figure; mapRelease: string | null; inReview: Figure; business: Figure; fromCommute: Figure;
  byCategory: Partial<Record<Category, Figure>>; commuting: Figure; noRate: Figure; unassignedAdded: Figure; adjusted: Figure;
  taxi: { count: number; noVehicle: number; trips: TraceRef[] };
  veh: Map<string, VAcc>; unassigned: VAcc; hasUnassigned: boolean;
  parts: Map<string, { rate: Rate; miles: number; dollars: number }>; adjParts: Map<string, number>;
  provisional: boolean;
}
const vacc = (p: string): VAcc => ({
  drive: fig(`${p}/drive`), line30: fig(`${p}/line30`), fromCommute: fig(`${p}/fromCommute`), line31: fig(`${p}/line31`),
  inReview: fig(`${p}/inReview`), alt30: fig(`${p}/alt30`), alt31: fig(`${p}/alt31`), provisional: false,
});

/** OUT-01 to OUT-13 and the odometer rules: every figure of every tax year, with the trips behind it. */
export function buildReport(input: ReportInput): Report { return analyze(input).report; }

/**
 * STO-13: the counted drive trips a removal at `at` must keep: every one before `at` that has a vehicle (a few numbers each), so
 * readings added or removed later stay exact (VEH-07, VEH-09, OUT-09), including trips an earlier removal kept.
 */
export function tripsToPreserve(input: ReportInput, at: number): PreservedTrip[] {
  return analyze(input).pool
    .filter((c) => c.vehicle !== null && c.start < at)
    .map((c) => ({ vehicle: c.vehicle!, start: c.start, miles: c.miles, dashcam: c.miles > 0 && c.dashcam >= c.miles, business: c.kind === 'business' })) // STO-13 keeps a flag: a road trip's track part is not kept
    .sort((a, b) => (a.vehicle < b.vehicle ? -1 : a.vehicle > b.vehicle ? 1 : a.start - b.start));
}

function analyze(input: ReportInput): { report: Report; pool: Counted[] } {
  const { items, timeZone } = input;
  const date = dateOf(timeZone);
  const known = new Set(input.vehicles.map((v) => v.id));
  const periods = input.periods.filter((p) => known.has(p.vehicle));
  const only = onlyCar(input.vehicles, periods);
  const settingsOf = (y: number): YearSettings => input.settings.get(y) ?? { officeHome: null, officeLost: false, acceptedOrders: false };
  const accs = new Map<number, Acc>();
  const acc = (y: number): Acc => {
    let a = accs.get(y);
    if (a === undefined) {
      a = {
        year: y, drive: fig(`${y}/drive`), driveInReview: fig(`${y}/driveInReview`), mapRelease: null, inReview: fig(`${y}/inReview`),
        business: fig(`${y}/business`), fromCommute: fig(`${y}/fromCommute`), byCategory: {}, commuting: fig(`${y}/commuting`),
        noRate: fig(`${y}/noRate`), unassignedAdded: fig(`${y}/unassignedAdded`), adjusted: fig(`${y}/adjusted`),
        taxi: { count: 0, noVehicle: 0, trips: [] }, veh: new Map(), unassigned: vacc(`${y}/u`), hasUnassigned: false,
        parts: new Map(), adjParts: new Map(), provisional: false,
      };
      accs.set(y, a);
    }
    return a;
  };

  // ---- 5.1: sort each trip. One predicate per bucket (T6.64). ----
  const counted: Counted[] = [];
  items.forEach((it, seq) => {
    if (it.kind !== 'trip') return;
    const d = date(it.start), y = Number(d.slice(0, 4));
    if (it.mode === 'taxi') { // OUT-07: a count; VEH-04 evidence says no vehicle was in use
      const a = acc(y);
      a.taxi.count++;
      if (it.evidence.some((e) => e.rule === 'VEH-04')) a.taxi.noVehicle++;
      a.taxi.trips.push({ seq, rule: 'OUT-07', miles: 0 }); // OUT-07: a count, never miles
      return;
    }
    if (it.mode !== 'drive') return;
    const miles = (it.distance?.value ?? 0) / METERS_PER_MILE;
    if (it.awaiting !== null) { // OUT-01: a trip awaiting an answer is out of every total but stays visible
      put(acc(y).inReview, { seq, rule: it.awaiting, miles });
      return;
    }
    if (it.distance === null) return;
    const vehicle = it.vehicle !== null && known.has(it.vehicle.value) ? it.vehicle.value : null;
    counted.push({ seq, date: d, year: y, start: it.start, vehicle, miles, open: it.reviews[0]?.rule ?? null, category: it.category?.value ?? null, kind: null, rule: '', fromCommute: false, iv: null, dashcam: dashcamMiles(it.distance, miles) });
    if (it.distance.source === 'map') acc(y).mapRelease = it.distance.map?.release ?? null; // DIST-12: one map measures every drive
    const c = counted[counted.length - 1]!;
    if (c.open !== null || c.category === null) return;
    const s = settingsOf(y), cat = c.category;
    if ((DEDUCTIBLE as readonly string[]).includes(cat)) { c.kind = 'business'; c.rule = 'OUT-02'; }
    else if (cat === 'commute_accepted' && s.acceptedOrders) { c.kind = 'business'; c.rule = 'OUT-13'; c.fromCommute = true; } // OUT-13 first: counted once
    else if (COMMUTE.includes(cat)) {
      const chain = it.chain;
      if (s.officeHome !== null && !s.officeLost && chain !== null && chain.straight && (chain.homes.length === 0 || chain.homes.includes(s.officeHome))) {
        c.kind = 'business'; c.rule = 'OUT-12'; c.fromCommute = true; // OUT-12 (a), (b), (c)
      } else c.kind = 'commute';
    }
  });

  // STO-13: the odometer rules read one partition: before the seam from the preserved trips, from the seam on from this run. A run's
  // trip with a vehicle before the seam is context only (a cut leaves it partial).
  const pool: Counted[] = [];
  {
    const pre = input.preserved ?? null;
    for (const c of counted) {
      if (pre !== null && c.vehicle !== null && c.start < pre.at) continue;
      pool.push(c);
    }
    for (const t of pre?.trips ?? []) {
      if (!known.has(t.vehicle)) continue;
      const d = date(t.start);
      pool.push({ seq: -1, date: d, year: Number(d.slice(0, 4)), start: t.start, vehicle: t.vehicle, miles: t.miles, open: null, category: null, kind: t.business ? 'business' : null, rule: 'STO-13', fromCommute: false, iv: null, dashcam: t.dashcam ? t.miles : 0 });
    }
    // The full run adds trips in item order (start order), and float sums depend on the order: so does this pool (the sort is stable).
    pool.sort((a, b) => a.start - b.start);
  }

  // ---- 5.5: intervals (VEH-09) over the same counted trips ----
  const readingsOf = new Map<string, OdometerReading[]>();
  for (const r of input.readings) if (known.has(r.vehicle)) readingsOf.set(r.vehicle, [...(readingsOf.get(r.vehicle) ?? []), r]);
  for (const l of readingsOf.values()) l.sort((a, b) => a.at - b.at);
  const answered = new Map(input.explained.map((a) => [intervalKey(a), a.answer] as const)); // VEH-09: vehicle and both times exactly
  const intervals: Interval[] = [];
  const ivsOf = new Map<string, Interval[]>();
  for (const v of input.vehicles) {
    const rs = readingsOf.get(v.id) ?? [];
    const ps = periods.filter((p) => p.vehicle === v.id);
    const list: Interval[] = [];
    for (let n = 0; n + 1 < rs.length; n++) {
      const r1 = rs[n]!, r2 = rs[n + 1]!;
      const id = `interval/${v.id}/${n}`;
      list.push({ id, vehicle: v.id, from: r1, to: r2, odometer: r2.miles - r1.miles, drive: fig(`${id}/drive`), business: fig(`${id}/business`), ratio: null, factor: null, gap: hasGap(ps, date(r1.at), date(r2.at)), check: false, answer: answered.get(`${v.id}/${r1.at}/${r2.at}`) ?? null, explained: false, inReview: false, dashcam: 0 });
    }
    ivsOf.set(v.id, list);
    intervals.push(...list);
  }
  for (const c of pool) {
    if (c.vehicle === null) continue;
    const rs = readingsOf.get(c.vehicle) ?? [];
    const k = lowerBound(rs.map((r) => r.at), c.start + 1) - 1; // the last reading at or before the start
    if (k < 0 || k >= rs.length - 1) continue;
    const iv = ivsOf.get(c.vehicle)![k]!;
    c.iv = iv;
    put(iv.drive, { seq: c.seq, rule: 'OUT-01', miles: c.miles });
    iv.dashcam += c.dashcam;
    if (c.kind === 'business') put(iv.business, { seq: c.seq, rule: c.rule, miles: c.miles });
  }
  for (const iv of intervals) {
    const drive = iv.drive.miles;
    iv.ratio = iv.odometer === 0 ? null : drive / iv.odometer;
    iv.check = Math.max(iv.odometer, drive) >= 100 && (iv.odometer === 0 || iv.ratio! < 0.75 || iv.ratio! > 1.03); // VEH-09
    if (iv.answer === 'computed' && !lowRatio(iv)) iv.answer = null; // VEH-09 (D-63): missed trips cannot explain measuring more than the odometer
    iv.explained = iv.answer === 'explained';
    iv.inReview = iv.check && !iv.gap && iv.answer === null; // OUT-09, VEH-09 (D-63): either answer closes the item
    iv.factor = iv.gap || iv.explained ? 1 : drive === 0 ? null : iv.odometer / drive; // OUT-09: gap or explained (D-24)
  }

  // ---- 5.2, 5.5: the figures of each trip ----
  for (const c of counted) {
    const a = acc(c.year);
    const v = c.vehicle === null ? a.unassigned : a.veh.get(c.vehicle) ?? (a.veh.set(c.vehicle, vacc(`${c.year}/v/${c.vehicle}`)), a.veh.get(c.vehicle)!);
    if (c.vehicle === null) a.hasUnassigned = true;
    put(a.drive, { seq: c.seq, rule: 'OUT-01', miles: c.miles });
    put(v.drive, { seq: c.seq, rule: 'OUT-01', miles: c.miles });
    if (c.open !== null) { // OUT-01, OUT-02: in the drive total, in no business or commuting figure
      put(a.driveInReview, { seq: c.seq, rule: c.open, miles: c.miles });
      put(a.inReview, { seq: c.seq, rule: c.open, miles: c.miles });
      put(v.inReview, { seq: c.seq, rule: c.open, miles: c.miles });
      continue;
    }
    if (c.kind === null) continue;
    const factor = c.iv?.factor ?? 1;
    const bad = c.iv !== null && c.iv.inReview; // OUT-09: still in review
    if (c.kind === 'commute') {
      put(a.commuting, { seq: c.seq, rule: 'OUT-10', miles: c.miles });
      put(v.line31, { seq: c.seq, rule: 'OUT-10', miles: c.miles });
      put(v.alt31, { seq: c.seq, rule: 'OUT-10', miles: c.miles * factor, factor });
      if (bad) v.provisional = true;
      continue;
    }
    const rate = rateOn(c.date);
    const ref: TraceRef = { seq: c.seq, rule: c.rule, miles: c.miles, ...(rate ? { rate: rate.perMile } : {}) };
    put(a.business, ref);
    put(v.line30, ref);
    const cat = c.category!;
    put(a.byCategory[cat] ??= fig(`${c.year}/business/${cat}`), ref);
    if (c.fromCommute) { put(a.fromCommute, ref); put(v.fromCommute, ref); }
    put(a.adjusted, { ...ref, miles: c.miles * factor, factor });
    put(v.alt30, { ...ref, miles: c.miles * factor, factor });
    if (bad) { a.provisional = true; v.provisional = true; }
    if (rate === null) put(a.noRate, ref);
    else {
      const p = a.parts.get(rate.first) ?? { rate, miles: 0, dollars: 0 };
      p.miles += c.miles;
      a.parts.set(rate.first, p);
      a.adjParts.set(rate.first, (a.adjParts.get(rate.first) ?? 0) + c.miles * factor);
    }
  }

  // ---- 5.3: the odometer (VEH-07, VEH-08), per vehicle ----
  const midnight = (d: DateText): number => utcFromLocal(d, '00:00', timeZone) ?? utcFromLocal(d, '01:00', timeZone) ?? Date.parse(`${d}T00:00:00Z`);
  interface Series { starts: number[]; prefix: number[]; list: Counted[] }
  const seriesOf = new Map<string, Series>();
  for (const v of input.vehicles) {
    const list = pool.filter((c) => c.vehicle === v.id).sort((x, y) => x.start - y.start);
    const prefix = [0];
    for (const c of list) prefix.push(prefix[prefix.length - 1]! + c.miles);
    seriesOf.set(v.id, { starts: list.map((c) => c.start), prefix, list });
  }
  /** The measured miles of a vehicle's trips starting in [a, b). */
  const M = (s: Series, a: number, b: number): number => (b <= a ? 0 : s.prefix[lowerBound(s.starts, b)]! - s.prefix[lowerBound(s.starts, a)]!);
  const stretchOf = (vid: string, year: number): { from: number; to: number } | null => {
    const yStart = midnight(`${year}-01-01`), yEnd = midnight(`${year + 1}-01-01`);
    if (only?.id === vid) return { from: yStart, to: yEnd }; // VEH-08 (design 0034): VEH-01's one car, the whole year
    const ps = periods.filter((p) => p.vehicle === vid);
    if (ps.length === 0) return null;
    const first = ps.reduce((m, p) => (p.first < m ? p.first : m), ps[0]!.first);
    const end = ps.some((p) => p.last === null) ? yEnd : midnight(addDays(ps.reduce((m, p) => (p.last! > m ? p.last! : m), ps[0]!.last!), 1));
    const from = Math.max(midnight(first), yStart), to = Math.min(end, yEnd);
    return from < to ? { from, to } : null;
  };
  const totalOf = (vid: string, year: number, id: string): OdometerTotal => {
    const s = seriesOf.get(vid)!, rs = readingsOf.get(vid) ?? [];
    const st = stretchOf(vid, year);
    const estimated = fig(`${id}/estimated`);
    const yStart = midnight(`${year}-01-01`);
    if (st === null) {
      const z: OdoValue = { at: yStart, miles: 0, case: 'd', readings: [] };
      return { miles: 0, from: yStart, to: yStart, start: z, end: z, estimated, noReadings: rs.length === 0 };
    }
    const take = (a: number, b: number): void => { // VEH-07 (c), (d): the trips standing in for readings
      for (let k = lowerBound(s.starts, a); k < s.list.length && s.list[k]!.start < b; k++) put(estimated, { seq: s.list[k]!.seq, rule: 'VEH-07', miles: s.list[k]!.miles });
    };
    if (rs.length === 0) { // VEH-07 (d)
      take(st.from, st.to);
      const end = M(s, st.from, st.to);
      return { miles: end, from: st.from, to: st.to, start: { at: st.from, miles: 0, case: 'd', readings: [] }, end: { at: st.to, miles: end, case: 'd', readings: [] }, estimated, noReadings: true };
    }
    const value = (t: number): OdoValue => {
      const i = lowerBound(rs.map((r) => r.at), t); // first reading at or after t
      const hit = rs[i];
      if (hit !== undefined && hit.at === t) return { at: t, miles: hit.miles, case: 'a', readings: [hit.id] }; // VEH-07 (a)
      if (i === 0) return { at: t, miles: rs[0]!.miles - M(s, t, rs[0]!.at), case: 'c', readings: [rs[0]!.id] };
      if (i === rs.length) { const l = rs[i - 1]!; return { at: t, miles: l.miles + M(s, l.at, t), case: 'c', readings: [l.id] }; }
      const r1 = rs[i - 1]!, r2 = rs[i]!, all = M(s, r1.at, r2.at); // VEH-07 (b)
      const share = all > 0 ? M(s, r1.at, t) / all : (t - r1.at) / (r2.at - r1.at);
      return { at: t, miles: r1.miles + (r2.miles - r1.miles) * share, case: 'b', readings: [r1.id, r2.id] };
    };
    const start = value(st.from), end = value(st.to);
    take(st.from, Math.min(st.to, rs[0]!.at));
    take(Math.max(st.from, rs[rs.length - 1]!.at), st.to);
    return { miles: end.miles - start.miles, from: st.from, to: st.to, start, end, estimated, noReadings: false };
  };

  // ---- 5.4, 5.6: shares, rows (OUT-03, OUT-10) and the year reports ----
  const years: YearReport[] = [...accs.values()].sort((x, y) => x.year - y.year).map((a): YearReport => {
    const y = a.year;
    const rows: PartVRow[] = [];
    const stretches = new Map<string, { from: number; to: number } | null>();
    for (const v of input.vehicles) {
      const st = stretchOf(v.id, y);
      stretches.set(v.id, st);
      if (st === null && !a.veh.has(v.id)) continue;
      const own = a.veh.get(v.id) ?? vacc(`${y}/v/${v.id}`);
      const total = totalOf(v.id, y, `${y}/v/${v.id}`);
      const l30 = Math.round(own.line30.miles), l31 = Math.round(own.line31.miles), l33 = Math.round(total.miles);
      const a30 = Math.round(own.alt30.miles), a31 = Math.round(own.alt31.miles);
      rows.push({
        vehicle: v, drive: own.drive, line30: own.line30, fromCommute: own.fromCommute, line31: own.line31, total, line32: l33 - l30 - l31, inReview: own.inReview,
        alternative: { line30: own.alt30, line31: own.alt31, line32: l33 - a30 - a31, provisional: own.provisional },
      });
    }
    // OUT-03: an unassigned trip is added unless every vehicle whose stretch holds its start has readings on both sides.
    for (const c of counted) {
      if (c.year !== y || c.vehicle !== null) continue;
      const holders = input.vehicles.filter((v) => { const st = stretches.get(v.id); return st !== undefined && st !== null && st.from <= c.start && c.start < st.to; });
      const inside = holders.length > 0 && holders.every((v) => { const rs = readingsOf.get(v.id) ?? []; return rs.some((r) => r.at <= c.start) && rs.some((r) => r.at > c.start); });
      if (!inside) put(a.unassignedAdded, { seq: c.seq, rule: 'OUT-03', miles: c.miles });
    }
    const denominator = rows.reduce((s, r) => s + r.total.miles, 0) + a.unassignedAdded.miles;
    const gpsBased = rows.some((r) => r.total.estimated.miles > 0) || a.unassignedAdded.trips.length > 0;
    const parts = [...a.parts.values()].sort((p, q) => (p.rate.first < q.rate.first ? -1 : 1)).map((p) => ({ rate: p.rate, miles: p.miles, dollars: cents(p.miles * p.rate.perMile) }));
    const adjDollars = [...a.adjParts].reduce((s, [first, m]) => s + cents(m * a.parts.get(first)!.rate.perMile), 0);
    const s = settingsOf(y);
    return {
      year: y, drive: a.drive, driveInReview: a.driveInReview, mapRelease: a.mapRelease, inReview: a.inReview, business: a.business, fromCommute: a.fromCommute,
      byCategory: a.byCategory, commuting: a.commuting,
      deduction: { parts, dollars: parts.reduce((t, p) => t + p.dollars, 0), noRate: a.noRate },
      share: { value: denominator > 0 ? a.business.miles / denominator : null, denominator, unassignedAdded: a.unassignedAdded, gpsBased },
      adjusted: { business: a.adjusted, dollars: adjDollars, provisional: a.provisional },
      taxi: a.taxi, rows,
      unassigned: a.hasUnassigned ? { drive: a.unassigned.drive, line30: a.unassigned.line30, line31: a.unassigned.line31, inReview: a.unassigned.inReview } : null,
      flags: [...(input.homeUnconfirmed ? ['home_unconfirmed' as const] : []), ...(s.officeLost ? ['office_lost' as const] : [])],
    };
  });
  return { report: { years, intervals }, pool };
}

/** OUT-09: the interval spans a gap when some local date from its first reading's to its last one's lies inside the periods' hull but in none of them. */
function hasGap(ps: readonly VehiclePeriod[], d1: DateText, d2: DateText): boolean {
  if (ps.length === 0) return false;
  const lo = ps.reduce((m, p) => (p.first < m ? p.first : m), ps[0]!.first);
  const open = ps.some((p) => p.last === null);
  const hi = open ? null : ps.reduce((m, p) => (p.last! > m ? p.last! : m), ps[0]!.last!);
  for (let d = d1; d <= d2; d = addDays(d, 1)) {
    if (d >= lo && (hi === null || d <= hi) && !ps.some((p) => covers(p, d))) return true;
  }
  return false;
}

/** OUT-06: every figure of the report, for the trace lookup by id. The taxi list of a year is one too (`<year>/taxi`). */
export function figuresOf(r: Report): Figure[] {
  const out: Figure[] = [];
  for (const y of r.years) {
    out.push(y.drive, y.driveInReview, y.inReview, y.business, y.fromCommute, ...Object.values(y.byCategory), y.commuting, y.deduction.noRate, y.share.unassignedAdded, y.adjusted.business);
    out.push({ id: `${y.year}/taxi`, miles: 0, trips: y.taxi.trips });
    for (const w of y.rows) out.push(w.drive, w.line30, w.fromCommute, w.line31, w.total.estimated, w.inReview, w.alternative.line30, w.alternative.line31);
    if (y.unassigned) out.push(y.unassigned.drive, y.unassigned.line30, y.unassigned.line31, y.unassigned.inReview);
  }
  for (const iv of r.intervals) out.push(iv.drive, iv.business);
  return out;
}

/** VEH-09 (D-63): some drive miles, below 0.75 of the odometer's; only then is "not explained" offered (with none there is no factor to keep). */
export const lowRatio = (iv: { ratio: number | null }): boolean => iv.ratio !== null && iv.ratio > 0 && iv.ratio < 0.75;

const intervalKey = (a: { vehicle: string; from: number; to: number }): string => `${a.vehicle}/${a.from}/${a.to}`;

/** VEH-09 (design 0087): the least odometer miles and number of the other intervals that tell a vehicle's usual ratio. */
const USUAL_MIN_MILES = 100, USUAL_MIN_INTERVALS = 3;
/** VEH-09 (design 0087): a round trip ends this near its start, and its miles are this near the extra ones: 2 mi or 1% of the odometer miles, the larger. */
const ROUND_TRIP_METERS = 150, FIT_MILES = 2, FIT_SHARE = 0.01;

/**
 * VEH-09 (design 0087): the round trips that may have been in another vehicle, for an interval that counts more miles than its
 * odometer shows: drives in a row that end where they started and whose miles come to about the extra ones. Null when none fits.
 */
function roundTrips(iv: Interval, intervals: readonly Interval[], items: readonly Item[]): RoundTrips | null {
  const ratios = intervals.filter((x) => x !== iv && x.vehicle === iv.vehicle && !x.check && !x.gap && x.odometer >= USUAL_MIN_MILES).map((x) => x.ratio!).sort((a, b) => a - b);
  if (ratios.length < USUAL_MIN_INTERVALS) return null;
  const mid = ratios.length >> 1;
  const usual = ratios.length % 2 === 1 ? ratios[mid]! : (ratios[mid - 1]! + ratios[mid]!) / 2;
  const excess = iv.drive.miles - usual * iv.odometer, fit = Math.max(FIT_MILES, FIT_SHARE * iv.odometer);
  if (excess <= fit) return null; // else any short drive would fit
  // The drives the ratio counts, but not those the camera recorded (it is in the user's own car) or the user spoke about.
  const milesOf = new Map(iv.drive.trips.filter((r) => {
    if (r.seq < 0) return false; // STO-13: removed history
    const t = items[r.seq] as Trip;
    return !t.parts.some((p) => p.source === 'dashcam') && !answeredVehicle(t) && !saidOwnCar(t);
  }).map((r) => [r.seq, r.miles] as const));
  const found: RoundTrip[] = [];
  for (const seq of milesOf.keys()) {
    const from = items[seq - 1];
    if (from?.kind !== 'stop' || from.end <= from.start) continue;
    const drives: Item[] = [];
    let miles = 0;
    for (let i = seq; i + 1 < items.length; i += 2) {
      const t = items[i]!, to = items[i + 1]!, own = milesOf.get(i);
      if (t.kind !== 'trip' || to.kind !== 'stop' || (own === undefined && t.mode !== 'walk')) break;
      if (own !== undefined) {
        drives.push(t);
        miles += own;
        if (miles > excess + fit) break;
        if (miles >= excess - fit && to.end > to.start && haversineMeters(carAt(from), carAt(to)) <= ROUND_TRIP_METERS) found.push({ ...questionRange(drives), seq, drives: drives.length, miles });
      }
      if (to.events.length > 0) break; // no order event inside
    }
  }
  const off = (r: RoundTrip): number => Math.abs(r.miles - excess);
  return found.length === 0 ? null : { usual, from: ratios.length, excess, found: found.sort((a, b) => off(a) - off(b) || a.start - b.start) };
}

/**
 * VEH-09 (design 0040), REV-05: one review per interval still in review (key = both reading times), and one per stored
 * answer that matches no interval. Computed from the report's intervals; nothing is stored.
 */
export function intervalReviews(report: Report, input: ReportInput): Review[] {
  const name = (id: string): string => input.vehicles.find((v) => v.id === id)?.name ?? 'a deleted vehicle';
  const at = (ms: number): string => localText(ms, input.timeZone);
  const ivs = new Map(report.intervals.map((iv) => [intervalKey({ vehicle: iv.vehicle, from: iv.from.at, to: iv.to.at }), iv] as const));
  const out: Review[] = [];
  for (const iv of report.intervals) {
    if (!iv.inReview) continue;
    const who = name(iv.vehicle), o = milesText(iv.odometer), m = milesText(iv.drive.miles);
    const span = `from ${at(iv.from.at)} to ${at(iv.to.at)}`;
    const round = lowRatio(iv) || iv.ratio === 0 ? null : roundTrips(iv, report.intervals, input.items);
    const n = round?.found.length ?? 0;
    const only = 'Your answer changes only the odometer-adjusted figure.';
    // No drive at all is a statement (REV-09 g): "my trips are missing" is no stored answer there (D-63), so the text says what to do.
    const question = iv.ratio === 0
      ? `The odometer of ${who} went up ${o} mi ${span}, but the app counts no drives in it yet. If you drove these miles, import the files for that time and answer the open questions about its drives. Your answer here only closes this question.`
      : iv.ratio !== null && iv.ratio < 0.75
        ? `The odometer of ${who} went up ${o} mi ${span}, but the app counts only ${m} mi of drives. Were the missing miles yours? ${only}`
        : n > 0 ? `The app counts ${m} mi in ${who} ${span}, but its odometer went up only ${o} mi. ${n === 1 ? 'One round trip comes to about the extra miles. If it' : `${n} round trips each come to about the extra miles. If one of them`} was in another vehicle, choose it below, and its miles are not counted. If not, check the readings. "${BOTH_RIGHT}" changes only the odometer-adjusted figure.`
        : `The app counts ${m} mi in ${who} ${span}, but its odometer went up only ${o} mi. Check the readings, and whether some drives were in another vehicle. ${only}`;
    out.push({
      rule: 'VEH-09', question, key: { start: iv.from.at, end: iv.to.at },
      odometer: { answer: { vehicle: iv.vehicle, from: iv.from.at, to: iv.to.at, answer: 'explained' }, interval: factsOf(iv), ...(round === null ? {} : { round }) },
    });
  }
  for (const a of input.explained) {
    const iv = ivs.get(intervalKey(a));
    // VEH-09: only an answer that matches no interval is stale. D-63: a "computed" answer on an interval no longer below 0.75 is
    // no answer; an open item carries its Undo, and out of review it changes nothing.
    if (iv !== undefined) continue;
    out.push({
      rule: 'VEH-09', key: { start: a.from, end: a.to }, odometer: { answer: a, interval: null },
      question: input.vehicles.some((v) => v.id === a.vehicle) ? `The readings of ${name(a.vehicle)} changed, so your answer about ${at(a.from)} to ${at(a.to)} no longer applies.`
        : `You deleted the vehicle of your odometer answer about ${at(a.from)} to ${at(a.to)}, so the answer no longer applies.`,
    });
  }
  return out;
}

const factsOf = (iv: Interval): IntervalFacts => ({
  vehicle: iv.vehicle, from: iv.from, to: iv.to, odometer: iv.odometer, measured: iv.drive.miles, trips: iv.drive.trips.length,
  dashcam: iv.dashcam, ratio: iv.ratio, factor: iv.factor,
});

// Vehicles, odometer readings and their write checks (design 0032; VEH-01 to VEH-06). Pure: no DOM, storage or clock.
import { SEG12_ANSWERED, type Evidence, type Item, type Review, type Trip } from './segment';
import { utcFromParts } from './time';

/** A local calendar date `YYYY-MM-DD` (OUT-08's time zone). */
export type DateText = string;
export type YesNo = 'yes' | 'no' | null;
/** VEH-01. */
export interface Vehicle {
  id: string; name: string; ownership: 'owned' | 'rented'; inService: DateText | null; line34: YesNo; line35: YesNo; line36: YesNo;
}
/** VEH-02: first and last local date, both included; a null `last` is still in use. */
export interface VehiclePeriod { id: string; vehicle: string; first: DateText; last: DateText | null }
/** VEH-02: the overlap default, a local date range plus a vehicle. */
export interface OverlapDefault { id: string; vehicle: string; first: DateText; last: DateText | null }
export const ODOMETER_SOURCES = ['photo', 'service_record', 'manual'] as const;
/** VEH-05: `at` is epoch ms UTC. */
export interface OdometerReading { id: string; vehicle: string; at: number; miles: number; source: (typeof ODOMETER_SOURCES)[number]; note: string }
/** The pipeline's vehicle input, each list in save order, latest last (STO-02). */
export interface VehicleInput { vehicles: readonly Vehicle[]; periods: readonly VehiclePeriod[]; defaults: readonly OverlapDefault[] }

/** VEH-01 (D-59): the car the app assumes while the user has entered no vehicle; stored once the user writes to it. */
export const ASSUMED_CAR: Vehicle = { id: 'my-car', name: 'My car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null };
/** VEH-01 (D-59): the stored vehicles, or the assumed car when there are none. */
export const vehiclesOf = (stored: readonly Vehicle[]): readonly Vehicle[] => (stored.length > 0 ? stored : [ASSUMED_CAR]);
/** VEH-01 (D-59): the vehicle in use on every date: the only vehicle, while no vehicle has an in-use period. */
export function onlyCar(vehicles: readonly Vehicle[], periods: readonly VehiclePeriod[]): Vehicle | null {
  return vehicles.length === 1 && !periods.some((p) => p.vehicle === vehicles[0]!.id) ? vehicles[0]! : null;
}

export const MAX_VEHICLE_NAME = 200;
export const MAX_NOTE = 500;
const MAX_MILES = 10_000_000;
export const MAX_ID = 100;
/** A record's id: 1 to 100 characters (the worker makes UUIDs). */
export const isId = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= MAX_ID;
/** OUT-12, OUT-13: the tax years a setting may name; one range for the worker and the vault import. */
export const isSettingYear = (y: unknown): y is number => typeof y === 'number' && Number.isInteger(y) && y >= 1900 && y <= 2100;
const AT_MIN = Date.UTC(1900, 0, 1), AT_MAX = Date.UTC(2101, 0, 1);
/** VEH-05: a reading's instant is a real one, between the years 1900 and 2100. */
export const isReadingInstant = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= AT_MIN && v < AT_MAX;

export function isRealDate(s: unknown): s is DateText {
  if (typeof s !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m !== null && utcFromParts(Number(m[1]), Number(m[2]), Number(m[3])) !== null;
}

// ---- Write checks: null when fine, otherwise a fixed message ----

/** VEH-01. `others` are the stored vehicles; the one with the same id is the record being edited. */
export function checkVehicle(v: { id?: string; name: string; inService: unknown }, others: readonly Vehicle[]): string | null {
  const name = v.name.trim();
  if (name.length < 1 || name.length > MAX_VEHICLE_NAME) return 'Give the vehicle a name.';
  if (others.some((o) => o.id !== v.id && o.name.trim() === name)) return 'Another vehicle already has this name.';
  if (v.inService !== null && !isRealDate(v.inService)) return 'The date placed in service is not a real date.';
  return null;
}

/** VEH-02: a period or an overlap default. */
export function checkRange(r: { vehicle: string; first: unknown; last: unknown }, vehicles: readonly Vehicle[]): string | null {
  if (!isRealDate(r.first) || (r.last !== null && !isRealDate(r.last))) return 'Enter real dates.';
  if (r.last !== null && (r.first as string) > (r.last as string)) return 'The last day cannot be before the first day.';
  if (!vehicles.some((x) => x.id === r.vehicle)) return 'This vehicle no longer exists.';
  return null;
}

/** VEH-05: miles as shown on the odometer. */
export function checkMiles(m: unknown): boolean {
  return typeof m === 'number' && Number.isFinite(m) && m >= 0 && m < MAX_MILES && Math.abs(m * 10 - Math.round(m * 10)) < 1e-6;
}

/** VEH-05: the fields of a reading other than its place in the order. */
export function checkReading(r: { vehicle: string; miles: unknown; source: unknown; note: unknown }, vehicles: readonly Vehicle[]): string | null {
  if (!checkMiles(r.miles)) return 'Miles must be a number of at least 0 with at most one decimal.';
  if (!(ODOMETER_SOURCES as readonly unknown[]).includes(r.source)) return 'Pick where the reading comes from.';
  if (typeof r.note !== 'string' || r.note.length > MAX_NOTE) return `The note can have at most ${MAX_NOTE} characters.`;
  if (!vehicles.some((x) => x.id === r.vehicle)) return 'This vehicle no longer exists.';
  return null;
}

/** "Mar 3, 2026, 2:15 PM", built by hand so the text does not depend on the ICU version's spaces. */
export function localText(ms: number, timeZone: string): string {
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(ms)) {
    if (x.type !== 'literal') p[x.type] = x.value;
  }
  return `${p.month} ${p.day}, ${p.year}, ${p.hour}:${p.minute} ${p.dayPeriod}`;
}
const milesText = (m: number): string => m.toLocaleString('en-US', { maximumFractionDigits: 1 });

interface Timed { at: number; miles: number }
/**
 * VEH-06: by time, one vehicle's readings never decrease and no two share an instant. The first problem, with the
 * reading that comes later in time (`later`, its index in the input) and the one before it. Equal values pass.
 */
function firstConflict<T extends Timed>(list: readonly T[]): { kind: 'same' | 'order'; index: number; later: T; earlier: T } | null {
  const sorted = list.map((r, index) => ({ r, index })).sort((x, y) => x.r.at - y.r.at || x.index - y.index);
  for (let i = 1; i < sorted.length; i++) {
    const earlier = sorted[i - 1]!, later = sorted[i]!;
    if (later.r.at === earlier.r.at) return { kind: 'same', index: later.index, later: later.r, earlier: earlier.r };
    if (later.r.miles < earlier.r.miles) return { kind: 'order', index: later.index, later: later.r, earlier: earlier.r };
  }
  return null;
}

/**
 * VEH-06: the new reading against the vehicle's stored ones, by time. `stored` may hold the reading being edited
 * (same id); it is dropped first.
 */
export function checkOdometerOrder(r: OdometerReading, stored: readonly OdometerReading[], vehicleName: string, timeZone: string): string | null {
  const c = firstConflict([...stored.filter((s) => s.vehicle === r.vehicle && s.id !== r.id), r]);
  if (c === null) return null;
  const other = c.later === r ? c.earlier : c.later;
  if (c.kind === 'same') return `Not saved: ${vehicleName} already has a reading at ${localText(other.at, timeZone)} (${milesText(other.miles)} mi).`;
  return c.later === r
    ? `Not saved: the odometer cannot go down. The reading at ${localText(other.at, timeZone)} shows ${milesText(other.miles)} mi, more than this one.`
    : `Not saved: the odometer cannot go down. The later reading at ${localText(other.at, timeZone)} shows ${milesText(other.miles)} mi, less than this one.`;
}

/** VEH-06 for a whole list (vault import): the first problem of any vehicle's readings, with the input index of the offending row, or null. */
export function readingsConflict(readings: readonly { vehicle: string; at: number; miles: number }[]): { kind: 'same' | 'order'; index: number } | null {
  const by = new Map<string, { r: Timed; index: number }[]>();
  readings.forEach((r, index) => by.set(r.vehicle, [...(by.get(r.vehicle) ?? []), { r, index }]));
  let first: { kind: 'same' | 'order'; index: number } | null = null;
  for (const list of by.values()) {
    const c = firstConflict(list.map((x) => ({ ...x.r, index: x.index })));
    if (c !== null && (first === null || c.later.index < first.index)) first = { kind: c.kind, index: c.later.index };
  }
  return first;
}

// ---- VEH-02: overlap ranges ----
export interface OverlapRange { first: DateText; last: DateText | null; vehicles: string[]; /** The vehicle of the latest stored default covering the whole range. */ default: string | null }

const DAY_MS = 86_400_000;
const dayNumber = (d: DateText): number => Date.parse(`${d}T00:00:00Z`) / DAY_MS;
const dayText = (n: number): DateText => new Date(n * DAY_MS).toISOString().slice(0, 10);

/**
 * VEH-02: the maximal date ranges inside `period` where periods of two or more different vehicles, `period`'s own
 * among them, cover each date; each range has a constant set of vehicles. `periods` are the stored ones; the one with
 * `period`'s id is left out. `defaults` are in save order, latest last; a range also ends where the default in force changes. Periods of one vehicle never make an overlap.
 */
export function overlapRanges(period: { id?: string; vehicle: string; first: DateText; last: DateText | null }, periods: readonly VehiclePeriod[], defaults: readonly OverlapDefault[]): OverlapRange[] {
  const others = periods.filter((p) => p.id !== period.id && p.vehicle !== period.vehicle);
  const lo = dayNumber(period.first), hi = period.last === null ? Infinity : dayNumber(period.last) + 1; // hi is exclusive
  const cuts = new Set<number>([lo, hi]);
  const bounds = [...others, ...defaults].flatMap((p) => [dayNumber(p.first), p.last === null ? Infinity : dayNumber(p.last) + 1]);
  for (const c of bounds) if (c > lo && c < hi) cuts.add(c); // a default's edges cut too, so each range has one default
  const sorted = [...cuts].sort((a, b) => a - b);
  const out: { from: number; to: number; vehicles: string[]; def: string | null }[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const from = sorted[i]!, to = sorted[i + 1]!;
    const vehicles = [...new Set(others.filter((p) => dayNumber(p.first) <= from && (p.last === null || dayNumber(p.last) + 1 > from)).map((p) => p.vehicle))].sort();
    if (vehicles.length === 0) continue;
    const set = [period.vehicle, ...vehicles].sort();
    // VEH-03 c reads the latest default containing the date; one that names no covering vehicle is no default.
    const latest = defaults.filter((d) => dayNumber(d.first) <= from && (d.last === null || dayNumber(d.last) + 1 > from)).at(-1);
    const def = latest !== undefined && set.includes(latest.vehicle) ? latest.vehicle : null;
    const prev = out.at(-1);
    if (prev && prev.to === from && prev.vehicles.join('/') === set.join('/') && prev.def === def) prev.to = to;
    else out.push({ from, to, vehicles: set, def });
  }
  return out.map((r) => ({ first: dayText(r.from), last: r.to === Infinity ? null : dayText(r.to - 1), vehicles: r.vehicles, default: r.def }));
}

// ---- VEH-02 to VEH-04: the vehicle of each drive trip ----
export interface VehicleContext {
  timeZone: string;
  /** Every DoorDash order event (SRC-04), epoch ms. */
  orderTimes: readonly number[];
  /** The Flex blocks' spans (SES-04). */
  blocks: readonly { start: number; end: number }[];
}

const VEH_CONFIDENCE_ONE = 0.95; // VEH-03 b, and VEH-01's only car
const VEH_CONFIDENCE_DEFAULT = 0.8; // VEH-03 c
const TAXI_CONFIDENCE_CAP = 0.9; // VEH-04 a
const HOW_TO_RESOLVE = 'Until per-trip answers exist, add or extend an in-use period, or set a default vehicle, on the Vehicles and settings screen.';
const BULK_QUESTION = 'No vehicle entered for these dates: add a vehicle, or mark as no car';

function dateOf(timeZone: string): (ms: number) => DateText {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (ms) => {
    const p: Record<string, string> = {};
    for (const x of f.formatToParts(ms)) p[x.type] = x.value;
    return `${p.year}-${p.month}-${p.day}`;
  };
}
const covers = (r: { first: DateText; last: DateText | null }, d: DateText): boolean => r.first <= d && (r.last === null || d <= r.last);
const span = (r: { first: DateText; last: DateText | null }): string => `${r.first} to ${r.last ?? 'still in use'}`;

/**
 * VEH-01 to VEH-04: sets the vehicle of each drive trip from the in-use periods and overlap defaults, on its local start
 * date (a date text, so the last day counts in full). It changes only fields of drive trips (mode, vehicle, confidence,
 * evidence, reviews) and never adds, removes or moves an item, so SEG-01 holds. With one vehicle and no period (VEH-01,
 * the assumed car when none is entered) every drive trip gets that vehicle. `reviews` are the two VEH-04 b bulk items.
 * VEH-03 a, the answers, is not built yet.
 */
export function assignVehicles(items: Item[], input: VehicleInput | undefined, ctx: VehicleContext): { items: Item[]; reviews: Review[] } {
  const vehicles = vehiclesOf(input?.vehicles ?? []);
  const byId = new Map(vehicles.map((v) => [v.id, v]));
  const periods = (input?.periods ?? []).filter((p) => byId.has(p.vehicle));
  const only = onlyCar(vehicles, periods);
  if (only !== null) { // VEH-01: one car, in use on every date; no VEH-04 taxi and no vehicle review
    const vehicle = { value: only.id, confidence: VEH_CONFIDENCE_ONE, evidence: [{ rule: 'VEH-01', note: `only one car: ${only.name}` }] };
    return { items: items.map((it) => (it.kind === 'trip' && it.mode === 'drive' ? { ...it, vehicle } : it)), reviews: [] };
  }
  const date = dateOf(ctx.timeZone);
  const defaults = input?.defaults ?? [];
  const orderDays = new Set(ctx.orderTimes.map(date));
  const blockDays = ctx.blocks.map((b) => ({ first: date(b.start), last: date(b.end) }));
  const lo = periods.reduce<DateText | null>((m, p) => (m === null || p.first < m ? p.first : m), null);
  const open = periods.some((p) => p.last === null);
  const hi = open ? null : periods.reduce<DateText | null>((m, p) => (m === null || p.last! > m ? p.last! : m), null);
  const note = (rule: string, text: string): Evidence => ({ rule, note: text });
  const bulk: { before: Trip[]; after: Trip[] } = { before: [], after: [] };

  const out = items.map((it): Item => {
    if (it.kind !== 'trip' || it.mode !== 'drive') return it;
    const d = date(it.start);
    const live = periods.filter((p) => covers(p, d));
    const ids = [...new Set(live.map((p) => p.vehicle))];
    if (ids.length === 1) { // VEH-03 b
      const p = live[0]!;
      return { ...it, vehicle: { value: p.vehicle, confidence: VEH_CONFIDENCE_ONE, evidence: [note('VEH-03', `${byId.get(p.vehicle)!.name} is the only vehicle in use on ${d} (period ${span(p)})`)] } };
    }
    if (ids.length > 1) {
      const names = ids.map((id) => byId.get(id)!.name).join(', ');
      const def = defaults.filter((x) => covers(x, d)).at(-1);
      if (def !== undefined && ids.includes(def.vehicle)) { // VEH-03 c
        return { ...it, vehicle: { value: def.vehicle, confidence: VEH_CONFIDENCE_DEFAULT, evidence: [note('VEH-03', `${names} were in use on ${d}; the default for these dates is ${byId.get(def.vehicle)!.name} (${span(def)})`)] } };
      }
      // VEH-03 d: no default, so no guess.
      const review: Review = { rule: 'VEH-03', question: 'Two or more of your vehicles were in use on this date. Which vehicle was this?', key: { start: it.start, end: it.end } };
      return { ...it, reviews: [...it.reviews, review], evidence: [...it.evidence, note('VEH-03', `${names} were in use on ${d} and no default covers it. ${HOW_TO_RESOLVE}`)] };
    }
    // VEH-04: no vehicle in use.
    if (it.awaiting === 'SEG-12') return { ...it, evidence: [...it.evidence, note('VEH-04', 'VEH-04 waits for the SEG-12 answer')] };
    if (lo !== null && d >= lo && (hi === null || d <= hi)) {
      const camera = it.parts.some((x) => x.source === 'dashcam') || it.evidence.some((e) => e.rule === 'SEG-13');
      // SEG-12: the user said this was their own car with the camera off; that is never silently turned into a taxi.
      const told = it.evidence.some((e) => e.rule === 'SEG-12' && e.note === SEG12_ANSWERED);
      const worked = orderDays.has(d) || blockDays.some((b) => b.first <= d && d <= b.last);
      if (camera || told || worked) {
        const why = camera ? 'the camera recorded this drive' : told ? 'you said this was your own car' : 'you worked that day';
        const review: Review = { rule: 'VEH-04', question: `No vehicle was in use on this date, but ${why}. Which vehicle was this?`, key: { start: it.start, end: it.end } };
        return { ...it, reviews: [...it.reviews, review], evidence: [...it.evidence, note('VEH-04', `no vehicle was in use on ${d}. ${HOW_TO_RESOLVE}`)] };
      }
      return { ...it, mode: 'taxi', confidence: Math.min(it.confidence, TAXI_CONFIDENCE_CAP), evidence: [...it.evidence, note('VEH-04', `no vehicle was in use on ${d}, so this was not your car`)] };
    }
    const t = { ...it, evidence: [...it.evidence, note('VEH-04', `no vehicle entered for ${d}`)] };
    (lo === null || d < lo ? bulk.before : bulk.after).push(t);
    return t;
  });
  const reviews = [bulk.before, bulk.after].filter((l) => l.length > 0)
    .map((l): Review => ({ rule: 'VEH-04', question: BULK_QUESTION, key: { start: l[0]!.start, end: l.at(-1)!.end } }));
  return { items: out, reviews };
}

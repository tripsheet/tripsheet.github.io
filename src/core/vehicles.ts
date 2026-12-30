// Vehicles, odometer readings and their write checks (design 0032; VEH-01 to VEH-06). Pure: no DOM, storage or clock.
import type { ClockPeriod } from './dashcam';
import { saidOwnCar } from './drove';
import { asksDistance } from './road';
import type { Evidence, Item, Review, Trip } from './segment';
import { distanceText } from './geo';
import { dateIn, listed, rangeIn, utcFromParts } from './time';

/** A local calendar date `YYYY-MM-DD` (OUT-08's time zone). */
export type DateText = string;
export type YesNo = 'yes' | 'no' | null;
/** VEH-01. */
export interface Vehicle {
  id: string; name: string; ownership: 'owned' | 'rented'; inService: DateText | null; line34: YesNo; line35: YesNo; line36: YesNo;
  /** LOC-08 (design 0075): the most miles between two refuels, as the user entered it; absent: learned. */
  refuelMiles?: number;
}
/** VEH-02: first and last local date, both included; a null `last` is still in use. */
export interface VehiclePeriod { id: string; vehicle: string; first: DateText; last: DateText | null }
/** VEH-02: the overlap default, a local date range plus a vehicle. */
export interface OverlapDefault { id: string; vehicle: string; first: DateText; last: DateText | null }
export const ODOMETER_SOURCES = ['photo', 'service_record', 'manual'] as const;
/** VEH-05: `at` is epoch ms UTC. */
export interface OdometerReading { id: string; vehicle: string; at: number; miles: number; source: (typeof ODOMETER_SOURCES)[number]; note: string }
/** VEH-09 (D-63): an answer about one interval, keyed to the vehicle and both reading times (design 0040); `computed` = "not explained, keep the computed factor". */
export interface IntervalAnswer { vehicle: string; from: number; to: number; answer: 'explained' | 'computed' }
/** VEH-09 (design 0040): an interval without its figures, small enough for the queue. */
export interface IntervalFacts {
  vehicle: string; from: OdometerReading; to: OdometerReading;
  odometer: number; measured: number; trips: number; dashcam: number;
  ratio: number | null; factor: number | null;
}
/** The pipeline's vehicle input, each list in save order, latest last (STO-02). */
export interface VehicleInput { vehicles: readonly Vehicle[]; periods: readonly VehiclePeriod[]; defaults: readonly OverlapDefault[] }

/** VEH-01 (D-59): the car the app assumes while the user has entered no vehicle; stored once the user writes to it. */
export const ASSUMED_CAR: Vehicle = { id: 'my-car', name: 'My car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null };
/** VEH-01 (D-59): the stored vehicles, or the assumed car when there are none. */
export function vehiclesOf(stored: readonly Vehicle[]): readonly Vehicle[] {
  const usable = stored.filter((v) => !RESERVED_VEHICLE_WORDS.includes(v.id)); // VEH-03 (a): an old vault may hold a record named like an answer word; it is not a vehicle
  return usable.length > 0 ? usable : [ASSUMED_CAR];
}
/** VEH-01 (D-59): the vehicle in use on every date: the only vehicle, while no vehicle has an in-use period. */
export function onlyCar(vehicles: readonly Vehicle[], periods: readonly VehiclePeriod[]): Vehicle | null {
  return vehicles.length === 1 && !periods.some((p) => p.vehicle === vehicles[0]!.id) ? vehicles[0]! : null;
}

export const MAX_VEHICLE_NAME = 200;
/** VEH-01, LOC-08: whole miles from 100 to 2,000. */
export const isRefuelMiles = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 2000;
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
export function checkVehicle(v: { id?: string; name: string; inService: unknown; refuelMiles?: unknown }, others: readonly Vehicle[]): string | null {
  const name = v.name.trim();
  if (name.length < 1 || name.length > MAX_VEHICLE_NAME) return 'Give the vehicle a name.';
  if (others.some((o) => o.id !== v.id && o.name.trim() === name)) return 'Another vehicle already has this name.';
  if (v.inService !== null && !isRealDate(v.inService)) return 'The date placed in service is not a real date.';
  if (v.refuelMiles !== undefined && !isRefuelMiles(v.refuelMiles)) return 'The most miles between two refuels must be a whole number from 100 to 2,000.';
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
export const milesText = (m: number): string => m.toLocaleString('en-US', { maximumFractionDigits: 1 });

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

// ---- VEH-03 (a): trip vehicle answers (design 0033) ----
/**
 * VEH-03 (a), STO-02: the user's answer for the drives `holds` finds in `start` to `end` (epoch ms UTC).
 * `vehicle` is a vehicle id, `taxi` ("no car") or `other`. `keptFacts` are REV-07's kept facts, `dashcam:<sha256>` each.
 */
export interface TripVehicleAnswer { start: number; end: number; vehicle: string; keptFacts?: string[] }
/** VEH-03 (a): the two words an answer may use instead of a vehicle id; a vehicle record's id may not be one. */
export const RESERVED_VEHICLE_WORDS: readonly string[] = ['taxi', 'other'];
const isReserved = (v: string): boolean => RESERVED_VEHICLE_WORDS.includes(v);

// ---- VEH-02 to VEH-04: the vehicle of each drive trip ----
export interface VehicleContext {
  timeZone: string;
  /** Every DoorDash order event (SRC-04), epoch ms. */
  orderTimes: readonly number[];
  /** The Flex blocks' spans (SES-04). */
  blocks: readonly { start: number; end: number }[];
  /** The dashcam periods a trip's parts point into; REV-07 (c) names the files of a run. */
  dashcam: readonly ClockPeriod[];
}

const VEH_CONFIDENCE_ONE = 0.95; // VEH-03 b, and VEH-01's only car
const VEH_CONFIDENCE_DEFAULT = 0.8; // VEH-03 c
const TAXI_CONFIDENCE_CAP = 0.9; // VEH-04 a
/** VEH-04 b, REV-09: the bulk question about the drives before or after every in-use period, or with no period entered at all. */
function bulkQuestion(drives: readonly Trip[], lo: DateText | null, timeZone: string): string {
  const n = `${drives.length} ${drives.length === 1 ? 'drive' : 'drives'}`;
  const known = drives.flatMap((t) => (t.distance === null ? [] : [t.distance.value]));
  const miles = known.length === 0 ? '' : ` (${known.length < drives.length ? 'at least ' : ''}${distanceText(known.reduce((sum, m) => sum + m, 0))})`;
  if (lo === null) return `You have several vehicles but entered no dates for them, so ${n}${miles} ${drives.length === 1 ? 'has' : 'have'} no vehicle.`;
  const side = dateOf(timeZone)(drives[0]!.start) < lo ? 'before' : 'after';
  const first = dateIn(drives[0]!.start, timeZone), last = dateIn(drives.at(-1)!.start, timeZone);
  return `You have ${n} ${first === last ? `on ${first}` : `from ${first} to ${last}`}${miles}, ${side} the ${side === 'before' ? 'first' : 'last'} date any vehicle was in use. What did you drive?`;
}

const NO_PERIOD_NOTE = 'no vehicle entered for ';
const firstDate = (periods: readonly VehiclePeriod[]): DateText | null => periods.reduce<DateText | null>((m, p) => (m === null || p.first < m ? p.first : m), null);
/** VEH-04 b: the bulk items worded from the final drives, after EVT-08 split them and DIST-09 set the accepted road distances. Keys stay. */
export function restateBulk(reviews: readonly Review[], items: readonly Item[], input: VehicleInput | undefined, timeZone: string): Review[] {
  const ids = new Set(vehiclesOf(input?.vehicles ?? []).map((v) => v.id));
  const lo = firstDate((input?.periods ?? []).filter((p) => ids.has(p.vehicle)));
  return reviews.map((r) => {
    if (r.rule !== 'VEH-04') return r;
    const drives = items.filter((it): it is Trip => it.kind === 'trip' && it.mode === 'drive' && it.vehicle === null && holds(r.key, it)
      && it.evidence.some((e) => e.rule === 'VEH-04' && e.note.startsWith(NO_PERIOD_NOTE)));
    return drives.length === 0 ? r : { ...r, question: bulkQuestion(drives, lo, timeZone) };
  });
}

export function dateOf(timeZone: string): (ms: number) => DateText {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (ms) => {
    const p: Record<string, string> = {};
    for (const x of f.formatToParts(ms)) p[x.type] = x.value;
    return `${p.year}-${p.month}-${p.day}`;
  };
}
export const covers = (r: { first: DateText; last: DateText | null }, d: DateText): boolean => r.first <= d && (r.last === null || d <= r.last);
const span = (r: { first: DateText; last: DateText | null }): string => `${r.first} to ${r.last ?? 'still in use'}`;
/** VEH-03 (a): of answers in save order, those that may match a trip: `taxi`, `other` or a vehicle in `vehicles`. */
export const validAnswers = <T extends TripVehicleAnswer>(answers: readonly T[], vehicles: readonly Vehicle[]): T[] =>
  answers.filter((a) => isReserved(a.vehicle) || vehicles.some((v) => v.id === a.vehicle));
type Range = { start: number; end: number };
/**
 * VEH-03 (a) (issue #436): whether a range is about drive `t`: it contains the drive's start. A range that only ends where the drive
 * starts is about the drive before it. A drive of no duration shares its instant with its neighbours' ends, so it is held only by its
 * own range or by one that reaches past the instant on both sides; `questionRange` reaches 1 ms past such a drive, which holds no other drive.
 */
export function holds(a: Range, t: Range): boolean {
  if (t.start === t.end) return (a.start < t.start && t.end < a.end) || (a.start === t.start && a.end === t.end);
  return a.start <= t.start && (t.start + 1 < a.end || t.end <= a.end);
}
/** VEH-04: the range of one question about several drives in time order: the first one's start to the last one's end, holding each of them. */
function questionRange(drives: readonly Range[]): Range {
  const first = drives[0]!, last = drives.at(-1)!;
  if (drives.length === 1) return { start: first.start, end: first.end };
  return { start: first.start === first.end ? first.start - 1 : first.start, end: last.start === last.end ? last.end + 1 : last.end };
}
/**
 * VEH-03 (a), D-107 (8): whether a later answer leaves drive `t` to an earlier one that also holds its start. The later one wins,
 * unless it covers more than this drive and its range holds the earlier one's: an answer for many drives does not replace a
 * drive's own answer. (A new VEH-04 question's range runs from one open drive to another, so it always holds the answers given in between.)
 */
function yieldsTo(later: Range, earlier: Range, t: Range): boolean {
  const own = later.start >= t.start && later.end <= t.end;
  const wider = later.start <= earlier.start && later.end >= earlier.end && (later.start !== earlier.start || later.end !== earlier.end);
  return !own && wider;
}
/** VEH-03 (a): the one of the valid answers (save order) that applies to a drive; the queue and the day view read it too (design 0038). */
export function answerFor<T extends TripVehicleAnswer>(valid: readonly T[], t: Range): T | undefined {
  const held = valid.filter((a) => holds(a, t));
  // Against every earlier one, not only the best so far: with three partly overlapping answers the winner would depend on the one between them (issue #487).
  return held.filter((a, i) => !held.slice(0, i).some((b) => yieldsTo(a, b, t))).at(-1);
}
/**
 * VEH-03 (a) (issue #437): whether a new answer for a range that already has one takes the old one's place in the save order. It does,
 * unless the range is exactly one trip: the question asked about the drives that follow the old answer, and a drive's own later answer stays later.
 */
export const keepsPlace = (range: Range, trips: readonly Trip[]): boolean => !trips.some((t) => t.mode !== 'walk' && t.start === range.start && t.end === range.end);
/** STO-02, VEH-03 (a): the answers in save order after `put` is saved: in the place of the one with its range (`keepsPlace`), else last. */
export function withAnswer(answers: readonly TripVehicleAnswer[], put: TripVehicleAnswer, trips: readonly Trip[]): TripVehicleAnswer[] {
  const same = (a: Range): boolean => a.start === put.start && a.end === put.end;
  return answers.some(same) && keepsPlace(put, trips) ? answers.map((a) => (same(a) ? put : a)) : [...answers.filter((a) => !same(a)), put];
}
/** D-107 (8): how many drives in `range` keep their own answer when one is saved for the whole range; `answers` are all the stored ones, in save order. */
export function drivesKeepingAnswer(answers: readonly TripVehicleAnswer[], vehicles: readonly Vehicle[], range: Range, trips: readonly Trip[]): number {
  const whole: TripVehicleAnswer = { start: range.start, end: range.end, vehicle: 'other' }; // which answer it is does not matter
  const all = validAnswers(withAnswer(answers, whole, trips), vehicles);
  return trips.filter((t) => isVehicleTrip(t) && holds(range, t) && answerFor(all, t) !== whole).length;
}

/**
 * SEG-12 (a), VEH-02 (design 0033, 5.3): whether a Google drive at the edge of camera time may ask, by its start. Always true
 * under VEH-01's one car or while no vehicle has a period; otherwise true when a period of an existing vehicle covers the local date.
 */
export function vehicleGate(input: VehicleInput | undefined, timeZone: string): (t: number) => boolean {
  const vehicles = vehiclesOf(input?.vehicles ?? []);
  const ids = new Set(vehicles.map((v) => v.id));
  const periods = (input?.periods ?? []).filter((p) => ids.has(p.vehicle));
  if (onlyCar(vehicles, periods) !== null || periods.length === 0) return () => true;
  const date = dateOf(timeZone);
  return (t) => { const d = date(t); return periods.some((p) => covers(p, d)); };
}

/** VEH-03 (a): a drive trip as VEH-03 reads it: mode `drive`, or made `taxi` or `other` by VEH-03 or VEH-04 (told by its evidence). */
export const isVehicleTrip = (t: Trip): boolean =>
  t.mode === 'drive' || ((t.mode === 'taxi' || t.mode === 'other') && t.evidence.some((e) => e.rule === 'VEH-03' || e.rule === 'VEH-04'));

/** VEH-03 (a), design 0033, 5.5: the local start dates, ascending, of the trips in `range` that VEH-03 reads as drive trips. */
export function answerDates(trips: readonly Trip[], range: { start: number; end: number }, timeZone: string): DateText[] {
  const date = dateOf(timeZone);
  return [...new Set(trips.filter((t) => isVehicleTrip(t) && holds(range, t)).map((t) => date(t.start)))].sort();
}

const nextDay = (d: DateText): DateText => dayText(dayNumber(d) + 1);

/**
 * VEH-03 (a), design 0033, 5.5: the vehicle's in-use periods after the dates are added: a period ending the day before (or
 * starting the day after) a date grows to it, else a one-day period is added; consecutive dates chain. Returns only the
 * changed or new periods. `dates` are ascending and unique; `newId` makes the id of a new period.
 */
export function extendPeriods(vehicle: string, dates: readonly DateText[], periods: readonly VehiclePeriod[], newId: () => string): VehiclePeriod[] {
  const mine = periods.filter((p) => p.vehicle === vehicle).map((p) => ({ ...p }));
  const changed = new Set<string>();
  for (const d of dates) {
    if (mine.some((p) => covers(p, d))) continue;
    const after = mine.find((p) => p.last !== null && nextDay(p.last) === d);
    const before = mine.find((p) => p.first === nextDay(d));
    if (after !== undefined) { after.last = d; changed.add(after.id); }
    else if (before !== undefined) { before.first = d; changed.add(before.id); }
    else { const p = { id: newId(), vehicle, first: d, last: d }; mine.push(p); changed.add(p.id); }
  }
  return mine.filter((p) => changed.has(p.id));
}

/** The reasons of a VEH-04 exception, in the order the question lists them. */
interface Why { camera: boolean; told: boolean; worked: boolean }
const reasonsText = (w: Why): string => {
  const l = [w.camera && 'the camera recorded a drive', w.told && 'you said a drive was your own car', w.worked && 'you worked that day'].filter((x): x is string => x !== false);
  return l.length < 3 ? l.join(' and ') : `${l[0]}, ${l[1]} and ${l[2]}`;
};

/**
 * VEH-01 to VEH-04: sets the vehicle of each drive trip from the answers (VEH-03 a), the in-use periods and the overlap
 * defaults, on its local start date (a date text, so the last day counts in full). It changes only fields of drive trips
 * (mode, vehicle, confidence, evidence, reviews) and never adds, removes or moves an item, so SEG-01 holds. With one
 * vehicle and no period (VEH-01, the assumed car when none is entered) every drive trip gets that vehicle; answers still apply (D-60).
 * `reviews` are the items with no carrier trip: the two VEH-04 b bulk items and VEH-03's lost answers.
 */
export function assignVehicles(items: Item[], input: VehicleInput | undefined, ctx: VehicleContext, answers: readonly TripVehicleAnswer[] = []): { items: Item[]; reviews: Review[] } {
  const vehicles = vehiclesOf(input?.vehicles ?? []);
  const byId = new Map(vehicles.map((v) => [v.id, v]));
  const periods = (input?.periods ?? []).filter((p) => byId.has(p.vehicle));
  const only = onlyCar(vehicles, periods);
  const note = (rule: string, text: string): Evidence => ({ rule, note: text });
  const nameOf = (v: string): string => (v === 'taxi' ? 'no car' : v === 'other' ? 'another vehicle' : byId.get(v)?.name ?? 'a deleted vehicle');
  // VEH-03 (a): an answer naming a vehicle that no longer exists is ignored for matching.
  const valid = validAnswers(answers, vehicles);
  const validSet = new Set(valid);
  const ignored = answers.filter((a) => !validSet.has(a));
  // The drive trips by start, sorted once, so "does this answer hold a drive" looks only at those starting in its range.
  const drives = items.filter((it): it is Trip => it.kind === 'trip' && it.mode === 'drive').sort((x, y) => x.start - y.start);
  const containsDrive = (a: TripVehicleAnswer): boolean => {
    let lo = 0, hi = drives.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (drives[m]!.start < a.start) lo = m + 1; else hi = m; }
    for (; lo < drives.length && drives[lo]!.start <= a.end; lo++) if (holds(a, drives[lo]!)) return true;
    return false;
  };
  const lost = new Set(answers.filter((a) => !containsDrive(a)));
  /** The answer that governs each drive trip (by item index), found once. */
  const gov = new Map<number, TripVehicleAnswer>();
  items.forEach((it, i) => { if (it.kind === 'trip' && it.mode === 'drive') { const g = answerFor(valid, it); if (g !== undefined) gov.set(i, g); } });
  const answerReview = (a: TripVehicleAnswer, question: string, extra: Partial<Review> = {}): Review =>
    ({ rule: 'VEH-03', question, key: { start: a.start, end: a.end }, answer: a, ...extra });
  // VEH-03 (a): a stored answer that matches no drive is shown once, with no carrier trip.
  const lostReviews = answers.filter((a) => lost.has(a)).map((a) =>
    answerReview(a, `Your vehicle answer for ${localText(a.start, ctx.timeZone)} to ${localText(a.end, ctx.timeZone)} no longer matches any drive.`));

  const date = dateOf(ctx.timeZone);
  const defaults = input?.defaults ?? [];
  const orderDays = new Set(ctx.orderTimes.map(date));
  const blockDays = ctx.blocks.map((b) => ({ first: date(b.start), last: date(b.end) }));
  const lo = firstDate(periods);
  const open = periods.some((p) => p.last === null);
  const hi = open ? null : periods.reduce<DateText | null>((m, p) => (m === null || p.last! > m ? p.last! : m), null);
  const bulk: { before: Trip[]; after: Trip[] } = { before: [], after: [] };
  /** VEH-04 exception trips by local date, for the per-day block (design 0033, 5.2). */
  const exceptions = new Map<DateText, { at: number[]; why: Why }>();

  const pass = items.map((it, idx): Item => {
    if (it.kind !== 'trip' || it.mode !== 'drive') return it;
    const d = date(it.start);
    const live = periods.filter((p) => covers(p, d));
    const ids = [...new Set(live.map((p) => p.vehicle))];
    let t: Item; // the value without an answer (VEH-03 b to d, VEH-04)
    let tag: 'exception' | 'before' | 'after' | null = null;
    if (only !== null) { // VEH-01: one car, in use on every date; no VEH-04 taxi and no vehicle review. D-60: answers still apply below.
      t = { ...it, vehicle: { value: only.id, confidence: VEH_CONFIDENCE_ONE, evidence: [note('VEH-01', `only one car: ${only.name}`)] } };
    } else if (ids.length === 1) { // VEH-03 b
      const p = live[0]!;
      t = { ...it, vehicle: { value: p.vehicle, confidence: VEH_CONFIDENCE_ONE, evidence: [note('VEH-03', `${byId.get(p.vehicle)!.name} is the only vehicle in use on ${d} (period ${span(p)})`)] } };
    } else if (ids.length > 1) {
      const names = ids.map((id) => byId.get(id)!.name).join(', ');
      const def = defaults.filter((x) => covers(x, d)).at(-1);
      if (def !== undefined && ids.includes(def.vehicle)) { // VEH-03 c
        t = { ...it, vehicle: { value: def.vehicle, confidence: VEH_CONFIDENCE_DEFAULT, evidence: [note('VEH-03', `${names} were in use on ${d}; the default for these dates is ${byId.get(def.vehicle)!.name} (${span(def)})`)] } };
      } else { // VEH-03 d: no default, so no guess.
        const review: Review = { rule: 'VEH-03', question: 'Two or more of your vehicles were in use on this date. Which vehicle was this?', key: { start: it.start, end: it.end } };
        t = { ...it, reviews: [...it.reviews, review], evidence: [...it.evidence, note('VEH-03', `${names} were in use on ${d} and no default covers it`)] };
      }
    } else if (it.awaiting === 'SEG-12') { // VEH-04: no vehicle in use
      t = { ...it, evidence: [...it.evidence, note('VEH-04', 'VEH-04 waits for the SEG-12 answer')] };
    } else if (lo !== null && d >= lo && (hi === null || d <= hi)) {
      const camera = it.parts.some((x) => x.source === 'dashcam') || it.evidence.some((e) => e.rule === 'SEG-13');
      // SEG-12: the user said this was their own car with the camera off; that is never silently turned into a taxi.
      const told = saidOwnCar(it);
      const worked = orderDays.has(d) || blockDays.some((b) => b.first <= d && d <= b.last);
      if (camera || told || worked) {
        tag = 'exception'; // VEH-04: the review is added after the answers, one block per date, below.
        t = { ...it, evidence: [...it.evidence, note('VEH-04', `no vehicle was in use on ${d}`)] };
      } else {
        t = { ...it, mode: 'taxi', confidence: Math.min(it.confidence, TAXI_CONFIDENCE_CAP), evidence: [...it.evidence, note('VEH-04', `no vehicle was in use on ${d}, so this was not your car`)] };
      }
    } else {
      tag = lo === null || d < lo ? 'before' : 'after';
      t = { ...it, evidence: [...it.evidence, note('VEH-04', `${NO_PERIOD_NOTE}${d}`)] };
    }
    const a = gov.get(idx);
    if (a !== undefined) {
      const was = t.kind === 'trip' && t.vehicle !== null ? nameOf(t.vehicle.value) : t.kind === 'trip' && t.mode === 'taxi' ? 'no car' : 'a question';
      const ev = [note('VEH-03', `your answer: ${nameOf(a.vehicle)}`), note('VEH-03', `without your answer: ${was}`)];
      if (!isReserved(a.vehicle)) return { ...it, vehicle: { value: a.vehicle, confidence: 1, evidence: ev } };
      // D-123: it was not the user's car, so how long the drive was matters no more.
      return { ...it, mode: a.vehicle === 'taxi' ? 'taxi' : 'other', vehicle: null, evidence: [...it.evidence, ...ev], reviews: it.reviews.filter((r) => !asksDistance(r)) };
    }
    if (tag === 'before' || tag === 'after') bulk[tag].push(t as Trip);
    else if (tag === 'exception') {
      const g = exceptions.get(d) ?? { at: [], why: { camera: false, told: false, worked: false } };
      g.at.push(idx);
      g.why.camera ||= it.parts.some((x) => x.source === 'dashcam') || it.evidence.some((x) => x.rule === 'SEG-13');
      g.why.told ||= saidOwnCar(it);
      g.why.worked ||= orderDays.has(d) || blockDays.some((b) => b.first <= d && d <= b.last);
      exceptions.set(d, g);
    }
    return t;
  });
  // VEH-04: one question per local date, on each of that date's exception trips (design 0033, 5.2).
  const out = [...pass];
  for (const [d, g] of exceptions) {
    const review: Review = { rule: 'VEH-04', question: `No vehicle was in use on ${d}, but ${reasonsText(g.why)}. Which vehicle did you use for these drives?`, key: questionRange(g.at.map((i) => pass[i]!)) };
    for (const i of g.at) out[i] = { ...(pass[i] as Trip), reviews: [...(pass[i] as Trip).reviews, review] };
  }
  // VEH-04 b: the bulk items are built from the trips as they stand.
  const reviews = (['before', 'after'] as const).filter((side) => bulk[side].length > 0)
    .map((side): Review => ({ rule: 'VEH-04', question: bulkQuestion(bulk[side], lo, ctx.timeZone), key: questionRange(bulk[side]) }));

  // VEH-03 (a): deleted vehicle (an ignored answer the drive would follow if its vehicle still existed), then REV-07 (c).
  const factsOf = new Map<number, string[]>(); // dashcam facts of each trip under a no car or other answer, read once
  const allFacts = new Map<TripVehicleAnswer, Set<string>>(); // and their union per answer
  for (const [i, g] of gov) {
    if (!isReserved(g.vehicle)) continue;
    const f = dashcamFacts(items[i] as Trip, ctx.dashcam);
    factsOf.set(i, f);
    const u = allFacts.get(g) ?? new Set<string>();
    f.forEach((x) => u.add(x));
    allFacts.set(g, u);
  }
  /** REV-09 (e): the times of the recorded drives an answer covers, the same text on each of them. */
  const recordedText = (a: TripVehicleAnswer): string => {
    const at = [...gov].filter(([i, g]) => g === a && (factsOf.get(i)?.length ?? 0) > 0).map(([i]) => items[i]!);
    return listed([...at.slice(0, 3).map((t) => rangeIn(t, ctx.timeZone, a.start)), ...(at.length > 3 ? [`${at.length - 3} more`] : [])]);
  };
  const finish = out.map((it, i): Item => {
    if (it.kind !== 'trip' || items[i]!.kind !== 'trip' || (items[i] as Trip).mode !== 'drive') return it;
    const extra: Review[] = [];
    const mine = gov.get(i);
    for (const a of ignored) {
      if (!holds(a, it)) continue;
      // Not asked where the drive follows another answer whichever vehicle the ignored one names.
      if (mine !== undefined && answerFor(answers.filter((x) => x === a || validSet.has(x)), it) !== a) continue;
      extra.push(answerReview(a, `You answered that these drives were in ${nameOf(a.vehicle)}, which you deleted. Which vehicle was it?`));
    }
    const facts = factsOf.get(i) ?? [];
    if (mine !== undefined && facts.length > 0) {
      const kept = new Set(mine.keptFacts ?? []);
      if (facts.some((f) => !kept.has(f))) { // REV-07 (c), D-19, D-47 (3)
        extra.push({ rule: 'REV-07', question: `You said ${nameOf(mine.vehicle)}, but the camera recorded your car driving ${recordedText(mine)}. Is your answer still right?`, key: { start: mine.start, end: mine.end }, answer: mine, facts: [...allFacts.get(mine)!].sort() });
      }
    }
    return extra.length === 0 ? it : { ...it, reviews: [...it.reviews, ...extra], evidence: [...it.evidence, ...(extra.some((r) => r.rule === 'REV-07') ? [note('REV-07', 'the camera recorded this drive (D-19)')] : [])] };
  });
  return { items: finish, reviews: [...reviews, ...lostReviews] };
}

/** VEH-03 (a): the answer holds the drive's start and ends before the drive does. */
const endsInside = (a: Range, t: Range): boolean => holds(a, t) && a.end < t.end;
/** VEH-03 (a): the answer starts or ends inside the drive, so it may be about one part of it. */
export const partOnly = (a: Range, t: Range): boolean => endsInside(a, t) || (t.start < a.start && a.start < t.end);

/** EVT-08: for each item of `before`, the items it became when offer points were placed: itself, or the parts of a split drive and the points between them. */
export function piecesOf(placed: readonly Item[], before: readonly Item[]): Item[][] {
  let k = 0;
  return before.map((it) => {
    const out = [placed[k++]!];
    while (out.at(-1)!.end < it.end) out.push(placed[k++]!, placed[k++]!);
    return out;
  });
}
/**
 * VEH-03 (a), EVT-08 (issue #436): the items after offer points were placed, with the vehicles set by `assign` on the parts of the
 * drives in `split` and on every other drive whole. `before` are the items without vehicles, `pieces` what each became. A drive
 * split with no answer about one part keeps in its parts what it got as a whole.
 */
export function assignParts(before: readonly Item[], pieces: readonly Item[][], split: ReadonlySet<Item>, assign: (items: Item[]) => { items: Item[]; reviews: Review[] }): { items: Item[]; reviews: Review[] } {
  const r = assign(before.flatMap((it, i) => (split.has(it) ? pieces[i]! : [it])));
  let k = 0;
  const items = pieces.flatMap((p, i) => {
    const cut = split.has(before[i]!);
    const mine = r.items.slice(k, k += cut ? p.length : 1);
    if (!cut && p.length > 1) return p;
    return mine.map((it, x): Item => { const at = p[x]!; return it.kind === 'trip' && at.kind === 'trip' ? { ...it, offerAt: at.offerAt } : at; });
  });
  return { items, reviews: r.reviews };
}

/** REV-07 (c): the fact keys of the camera files a trip's dashcam parts read. */
function dashcamFacts(t: Trip, periods: readonly ClockPeriod[]): string[] {
  const ids = new Set<string>();
  for (const p of t.parts) {
    if (p.source !== 'dashcam') continue;
    for (let i = p.first; i <= p.last; i++) { const f = periods[p.period]?.fixes[i]; if (f !== undefined) ids.add(`dashcam:${f.origin.fileId}`); }
  }
  return [...ids].sort();
}

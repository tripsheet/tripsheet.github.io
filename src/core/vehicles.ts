// Vehicles, odometer readings and their write checks (design 0032; VEH-01 to VEH-06). Pure: no DOM, storage or clock.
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

export const MAX_VEHICLE_NAME = 200;
export const MAX_NOTE = 500;
const MAX_MILES = 10_000_000;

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

/**
 * VEH-06: the new reading against the vehicle's stored ones, by time. `stored` may hold the reading being edited
 * (same id); it is dropped first. Equal values pass.
 */
export function checkOdometerOrder(r: OdometerReading, stored: readonly OdometerReading[], vehicleName: string, timeZone: string): string | null {
  const others = stored.filter((s) => s.vehicle === r.vehicle && s.id !== r.id).sort((a, b) => a.at - b.at);
  const same = others.find((s) => s.at === r.at);
  if (same) return `Not saved: ${vehicleName} already has a reading at ${localText(same.at, timeZone)} (${milesText(same.miles)} mi).`;
  const before = others.filter((s) => s.at < r.at).at(-1);
  if (before && before.miles > r.miles) {
    return `Not saved: the odometer cannot go down. The reading at ${localText(before.at, timeZone)} shows ${milesText(before.miles)} mi, more than this one.`;
  }
  const after = others.find((s) => s.at > r.at);
  if (after && after.miles < r.miles) {
    return `Not saved: the odometer cannot go down. The later reading at ${localText(after.at, timeZone)} shows ${milesText(after.miles)} mi, less than this one.`;
  }
  return null;
}

/** VEH-06 for a whole list (vault import): the first problem of any vehicle's readings, or null. */
export function readingsConflict(readings: readonly { vehicle: string; at: number; miles: number }[]): 'same' | 'order' | null {
  const by = new Map<string, { at: number; miles: number }[]>();
  for (const r of readings) by.set(r.vehicle, [...(by.get(r.vehicle) ?? []), r]);
  for (const list of by.values()) {
    list.sort((a, b) => a.at - b.at);
    for (let i = 1; i < list.length; i++) {
      if (list[i]!.at === list[i - 1]!.at) return 'same';
      if (list[i]!.miles < list[i - 1]!.miles) return 'order';
    }
  }
  return null;
}

// ---- VEH-02: overlap ranges ----
export interface OverlapRange { first: DateText; last: DateText | null; vehicles: string[]; /** The vehicle of the latest stored default covering the whole range. */ default: string | null }

const DAY_MS = 86_400_000;
const dayNumber = (d: DateText): number => Date.parse(`${d}T00:00:00Z`) / DAY_MS;
const dayText = (n: number): DateText => new Date(n * DAY_MS).toISOString().slice(0, 10);

/**
 * VEH-02: the maximal date ranges inside `period` where periods of two or more different vehicles, `period`'s own
 * among them, cover each date; each range has a constant set of vehicles. `periods` are the stored ones; the one with
 * `period`'s id is left out. `defaults` are in save order, latest last. Periods of one vehicle never make an overlap.
 */
export function overlapRanges(period: { id?: string; vehicle: string; first: DateText; last: DateText | null }, periods: readonly VehiclePeriod[], defaults: readonly OverlapDefault[]): OverlapRange[] {
  const others = periods.filter((p) => p.id !== period.id && p.vehicle !== period.vehicle);
  const lo = dayNumber(period.first), hi = period.last === null ? Infinity : dayNumber(period.last) + 1; // hi is exclusive
  const cuts = new Set<number>([lo, hi]);
  for (const p of others) {
    for (const c of [dayNumber(p.first), p.last === null ? Infinity : dayNumber(p.last) + 1]) if (c > lo && c < hi) cuts.add(c);
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  const out: { from: number; to: number; vehicles: string[] }[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const from = sorted[i]!, to = sorted[i + 1]!;
    const vehicles = [...new Set(others.filter((p) => dayNumber(p.first) <= from && (p.last === null || dayNumber(p.last) + 1 > from)).map((p) => p.vehicle))].sort();
    if (vehicles.length === 0) continue;
    const set = [period.vehicle, ...vehicles].sort();
    const prev = out.at(-1);
    if (prev && prev.to === from && prev.vehicles.join('/') === set.join('/')) prev.to = to;
    else out.push({ from, to, vehicles: set });
  }
  return out.map((r) => {
    const first = dayText(r.from), last = r.to === Infinity ? null : dayText(r.to - 1);
    const covering = defaults.filter((d) => d.first <= first && (d.last === null || (last !== null && d.last >= last))).at(-1);
    // VEH-03 c reads the latest default containing the date; one that names no covering vehicle is no default.
    return { first, last, vehicles: r.vehicles, default: covering && r.vehicles.includes(covering.vehicle) ? covering.vehicle : null };
  });
}

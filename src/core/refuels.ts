// Missed refuels (LOC-08, design 0075): the refuels the app knows, the miles between them and which stretches are too long or too short.
// Pure. It changes no item, category or miles; the review queue asks from its result (src/worker/refuels.ts).
import { gasAnswerAt, stopKey } from './classify';
import type { FuelPayment } from './fuel';
import { METERS_PER_MILE, type LatLng } from './geo';
import { keptKeyMatches, type KeptAnswer, type Item, type Trip } from './items';
import type { GasYes } from './places';
import type { Vehicle } from './vehicles';

/** Starting values (LOC-08). */
const VISIT_MS = 30 * 60_000;
export const SHORT_MILES = 60;
const LEARN_STRETCHES = 5;
const LEARN_FACTOR = 1.5;

/** (a): refuels at one visit. */
export interface Visit {
  vehicle: string;
  /** Its first tap, else the arrival at its stop; `last`: its last one. */
  time: number; last: number;
  /** The items it lies on, in time order. */
  seqs: number[];
  /** The user answered "gas station" there. */
  confirmed: boolean;
  /** At least one payment, not only an answer. */
  paid: boolean;
  /** The "not a refuel" answers that take the whole visit away; null when a tap has neither a stop nor a place to answer about. */
  denials: KeptAnswer[] | null;
}
/** (a): one refuel, before those of one visit are joined. */
export type Refuel = Omit<Visit, 'last' | 'denials' | 'seqs'> & { seq: number; denial: KeptAnswer | null };
/** (c): `entered`: the user's own number, else learned from `from` stretches. */
export interface Limit { miles: number; entered: boolean; from: number }
/** (b): two visits in a row of one vehicle. */
export interface Stretch {
  vehicle: string; a: Visit; b: Visit; miles: number; drives: number;
  /** A drive in between still waits for an answer, or has no distance or vehicle. */
  unknown: boolean;
  limit: Limit | null;
  kind: 'long' | 'short' | null;
}

const isDrive = (it: Item | undefined): it is Trip => it?.kind === 'trip' && it.mode === 'drive';

/** (a): the vehicle at an item: of the drive itself, else of the nearest drive before it, else after it. */
export function vehicleAt(items: readonly Item[], seq: number): string | null {
  const at = items[seq];
  if (isDrive(at)) return at.vehicle?.value ?? null;
  for (const step of [-1, 1]) {
    for (let i = seq + step; i >= 0 && i < items.length; i += step) {
      const it = items[i];
      if (isDrive(it)) return it.vehicle?.value ?? null;
    }
  }
  return null;
}

const median = (values: readonly number[]): number => {
  const s = [...values].sort((a, b) => a - b), mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

export interface RefuelInput {
  items: readonly Item[]; payments: readonly FuelPayment[]; vehicles: readonly Vehicle[];
  /** Applied answers only for LOC-08's questions (STO-16); every saved one for the list on a LOC-04 question. */
  yes: readonly GasYes[]; kept: readonly KeptAnswer[];
  /** STO-13: refuels before it are ignored. */
  from: number | null;
}

export type Way = Pick<Stretch, 'miles' | 'drives' | 'unknown'>;
/** (b): a vehicle's drives in a time range; a drive that holds an end of the range counts by its share of time. */
export function drivenBetween(items: readonly Item[]): (vehicle: string, start: number, end: number) => Way {
  const drives = items.filter(isDrive);
  return (vehicle, start, end) => {
    let meters = 0, count = 0, unknown = false;
    // The first drive not over before `start`; the drives are in time order.
    let lo = 0, hi = drives.length;
    while (lo < hi) { const mid = (lo + hi) >> 1, d = drives[mid]!; if (d.end <= start && d.start < start) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < drives.length; i++) {
      const d = drives[i]!;
      if (d.start >= end) break;
      if (d.awaiting !== null || d.distance === null || d.vehicle === null) { unknown = true; continue; }
      if (d.vehicle.value !== vehicle) continue;
      meters += d.distance.value * (d.end > d.start ? (Math.min(d.end, end) - Math.max(d.start, start)) / (d.end - d.start) : 1);
      count++;
    }
    return { miles: meters / METERS_PER_MILE, drives: count, unknown };
  };
}

/** LOC-08 (a) to (c), (e): every stretch, in time order per vehicle. */
export const refuelStretches = (input: RefuelInput): Stretch[] => readRefuels(input).stretches;

/** LOC-08 (a) to (c): every single refuel in time order, and the stretches between visits. */
export function readRefuels({ items, payments, vehicles, yes, kept, from }: RefuelInput): { refuels: Refuel[]; stretches: Stretch[] } {
  const noStop = kept.filter((k) => k.rule === 'LOC-04'), noTap = kept.filter((k) => k.rule === 'LOC-07');
  const known = new Set(vehicles.map((v) => v.id));
  const all: Refuel[] = [];
  type Key = { start: number; end: number; position: LatLng };
  const add = (seq: number, time: number, key: Key | null, rule: 'LOC-04' | 'LOC-07', confirmed: boolean, paid: boolean): void => {
    if (from !== null && time < from) return;
    if (key !== null && rule === 'LOC-04' && noStop.some((k) => keptKeyMatches(k, key))) return;
    const vehicle = vehicleAt(items, seq);
    if (vehicle !== null && known.has(vehicle)) all.push({ vehicle, time, seq, confirmed, paid, denial: key === null ? null : { rule, ...key } });
  };
  const paidStops = new Set<number>();
  for (const p of payments) {
    const it = p.seq === null ? undefined : items[p.seq];
    if (it === undefined) continue;
    const tap: Key | null = p.position === null ? null : { start: p.time, end: p.time, position: p.position };
    if (tap !== null && noTap.some((k) => keptKeyMatches(k, tap))) continue; // also where newer files put a stop at the tap
    if (p.atStop && it.kind === 'stop') {
      paidStops.add(p.seq!);
      add(p.seq!, p.time, { start: it.start, end: it.end, position: it.position.value }, 'LOC-04', gasAnswerAt(yes, it) !== null, true);
    } else add(p.seq!, p.time, tap, 'LOC-07', tap !== null && yes.some((y) => keptKeyMatches(y, tap)), true);
  }
  if (yes.length > 0) {
    items.forEach((it, seq) => {
      if (it.kind !== 'stop' || paidStops.has(seq) || gasAnswerAt(yes, it) === null) return;
      const { start, end } = stopKey(it);
      add(seq, start, { start, end, position: it.position.value }, 'LOC-04', true, false);
    });
  }
  all.sort((x, y) => x.time - y.time);

  const between = drivenBetween(items);
  const out: Stretch[] = [];
  for (const v of vehicles) {
    const visits: Visit[] = [];
    const stretches: Stretch[] = [];
    for (const { seq, denial, ...r } of all) {
      if (r.vehicle !== v.id) continue;
      const before = visits.at(-1);
      const way = before === undefined ? null : between(v.id, before.last, r.time);
      if (before !== undefined && (before.seqs.includes(seq) && items[seq]!.kind === 'stop' || r.time - before.last <= VISIT_MS || (way!.miles === 0 && !way!.unknown))) {
        before.last = r.time;
        if (!before.seqs.includes(seq)) before.seqs.push(seq);
        before.confirmed ||= r.confirmed;
        before.paid ||= r.paid;
        if (denial === null) before.denials = null;
        else if (before.denials?.some((d) => d.rule === denial.rule && d.start === denial.start && d.end === denial.end) === false) before.denials.push(denial);
        continue;
      }
      const visit: Visit = { ...r, last: r.time, seqs: [seq], denials: denial === null ? null : [denial] };
      visits.push(visit);
      if (before !== undefined) stretches.push({ vehicle: v.id, a: before, b: visit, ...way!, limit: null, kind: null });
    }
    // (c): the user's number, else what the vehicle's own stretches show.
    const usual = stretches.filter((s) => s.miles >= SHORT_MILES && !s.unknown).map((s) => s.miles);
    const limit: Limit | null = v.refuelMiles !== undefined ? { miles: v.refuelMiles, entered: true, from: 0 }
      : usual.length >= LEARN_STRETCHES ? { miles: LEARN_FACTOR * median(usual), entered: false, from: usual.length } : null;
    for (const s of stretches) {
      s.limit = limit;
      s.kind = limit !== null && s.miles > limit.miles ? 'long' : s.miles < SHORT_MILES && !s.unknown ? 'short' : null;
    }
    out.push(...stretches);
  }
  return { refuels: all, stretches: out };
}

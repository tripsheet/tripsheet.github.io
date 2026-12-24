// Fuel payments (design 0065; LOC-07): which Google Pay taps are fuel, their card statement rows, and where each lies on the
// timeline. Pure. It changes no item: the marks, the suggestion (LOC-04 b) and the question are read from its result, and only
// the user's answer changes a stop type or a category (D-33 (2), D-87).
import type { FuelRow } from './card';
import { orderEvents, type Order } from './doordash';
import { distanceText, haversineMeters, type LatLng } from './geo';
import type { Tap } from './gpay';
import type { Evidence, Item } from './segment';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 3_600_000;
/** Step 3: a pickup confirmation from 1 min before the tap to 5 min after it. */
const WINDOW_BEFORE_MS = 1 * MINUTE_MS;
const WINDOW_AFTER_MS = 5 * MINUTE_MS;
/** Step 3: a store amount has at least this many taps in the order window, and they are at least half of its taps. */
const STORE_TAPS = 5;
/** Steps 4 and 10: a tap this close in time and place is at a stop. */
const STOP_MS = 2 * MINUTE_MS;
const STOP_METERS = 250;
const PAIRED_AT_ONE_STOP = 0.9;
const PAIRED = 0.75;
const UNPAIRED = 0.7;

export interface FuelPayment {
  time: number; cents: number; position: LatLng | null;
  /** The item the mark is on: the stop that holds the tap, else the item holding its time; null outside the data. */
  seq: number | null;
  atStop: boolean;
  /** The card statement row it pairs with; `merchant` is untrusted text. */
  row: { date: string; cents: number; merchant: string } | null;
  confidence: number; evidence: Evidence[];
  /** Step 10: asks whether to add a gas station stop. */
  ask: boolean;
}

/** Step 3 (D-88): the taps that pay for an order, never fuel. */
function orderPayments(taps: readonly Tap[], orders: readonly Order[]): Set<Tap> {
  const pickups = orderEvents(orders).filter((e) => e.kind === 'pickup').map((e) => e.time);
  const inWindow = new Set<Tap>();
  let k = 0; // taps and pickups run in time order
  for (const t of taps) {
    while (k < pickups.length && pickups[k]! < t.time - WINDOW_BEFORE_MS) k++;
    if (k < pickups.length && pickups[k]! <= t.time + WINDOW_AFTER_MS) inWindow.add(t);
  }
  const amounts = new Map<number, { all: number; near: number }>();
  for (const t of taps) {
    const a = amounts.get(t.cents) ?? { all: 0, near: 0 };
    a.all++;
    if (inWindow.has(t)) a.near++;
    amounts.set(t.cents, a);
  }
  const store = (cents: number): boolean => { const a = amounts.get(cents)!; return a.near >= STORE_TAPS && a.near * 2 >= a.all; };
  return new Set(taps.filter((t) => inWindow.has(t) || store(t.cents)));
}

interface Where { seq: number | null; atStop: boolean; meters: number | null; camera: boolean; ask: boolean }

/** Step 4: the stop holding the tap, else the item holding its time; step 10: whether it lies inside a drive. */
function locate(items: readonly Item[], ends: readonly number[], t: Tap): Where {
  let lo = 0, hi = ends.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ends[mid]! < t.time - STOP_MS) lo = mid + 1; else hi = mid; }
  let best: { seq: number; late: number; meters: number | null } | null = null;
  let holder: number | null = null, stopNear = false;
  for (let i = lo; i < items.length && items[i]!.start <= t.time + STOP_MS; i++) {
    const it = items[i]!;
    if (holder === null && it.start <= t.time && t.time <= it.end) holder = i;
    if (it.kind !== 'stop' || it.offerPoint) continue; // EVT-08 c: an offer point holds nothing
    stopNear = true;
    const meters = t.position === null ? null : haversineMeters(it.position.value, t.position);
    if (meters !== null && meters > STOP_METERS) continue;
    const late = Math.max(0, it.start - t.time, t.time - it.end);
    if (best === null || late < best.late || (late === best.late && (meters ?? 0) < (best.meters ?? 0))) best = { seq: i, late, meters };
  }
  if (best !== null) return { seq: best.seq, atStop: true, meters: best.meters, camera: false, ask: false };
  const it = holder === null ? undefined : items[holder];
  const drive = it?.kind === 'trip' && it.mode === 'drive';
  const camera = drive && it.parts.some((p) => p.source === 'dashcam');
  return { seq: holder, atStop: false, meters: null, camera, ask: drive && !camera && !stopNear && t.position !== null };
}

/** One payment as the user made it: its taps (a failed one and its retry). */
type Payment = Tap[];

/** Step 5: taps within 2 min and 250 m are one payment; a tap with no place joins by time. */
function paymentsOf(taps: readonly Tap[]): Payment[] {
  const out: Payment[] = [];
  for (const t of taps) {
    let same: Payment | undefined;
    for (let i = out.length - 1; i >= 0 && same === undefined; i--) {
      const last = out[i]![out[i]!.length - 1]!;
      if (t.time - last.time > STOP_MS) continue;
      if (t.position === null || last.position === null || haversineMeters(t.position, last.position) <= STOP_METERS) same = out[i];
      else if (i === 0 || t.time - out[i - 1]![0]!.time > STOP_MS) break;
    }
    if (same) same.push(t); else out.push([t]);
  }
  return out;
}

/**
 * Step 5: one row to one payment, and only where there is no choice: exactly one payment on the row's date, or, with none on it,
 * exactly one a day either side. The amount never decides (a pre-authorization can be below the charge). Two rows that claim the
 * same payment pair with nothing. `doubts` says why an unpaired payment stayed so.
 */
function pair(taps: readonly Tap[], rows: readonly FuelRow[], dayOf: (ms: number) => number) {
  const payments = paymentsOf(taps);
  const byDay = new Map<number, Payment[]>();
  for (const p of payments) {
    const d = dayOf(p[0]!.time);
    byDay.set(d, [...(byDay.get(d) ?? []), p]);
  }
  const rowOf = new Map<Payment, FuelRow>();
  const doubts = new Map<Payment, string[]>();
  const claimed = new Set<Payment>();
  const doubt = (p: Payment, text: string): void => { if (!doubts.get(p)?.includes(text)) doubts.set(p, [...(doubts.get(p) ?? []), text]); };
  const dated = rows.map((row) => ({ row, day: Date.parse(`${row.date}T00:00:00Z`) / DAY_MS }));
  // The same date first, then the days next to it.
  for (const pass of [
    { rows: dated.filter((r) => byDay.has(r.day)), candidates: (day: number) => byDay.get(day)! },
    { rows: dated.filter((r) => !byDay.has(r.day)), candidates: (day: number) => [day - 1, day + 1].flatMap((d) => byDay.get(d) ?? []).filter((p) => !claimed.has(p)) },
  ]) {
    const claims = new Map<Payment, FuelRow[]>();
    for (const { row, day } of pass.rows) {
      const found = pass.candidates(day);
      if (found.length === 1) claims.set(found[0]!, [...(claims.get(found[0]!) ?? []), row]);
      else for (const p of found) doubt(p, `a fuel purchase on ${row.date} could be any of ${found.length} payments, so it is paired with none`);
    }
    for (const [p, by] of claims) {
      claimed.add(p);
      if (by.length === 1) rowOf.set(p, by[0]!);
      else doubt(p, `${by.length} fuel purchases could be this payment, so none is paired`);
    }
  }
  for (const p of rowOf.keys()) doubts.delete(p);
  const paymentOf = new Map<Tap, Payment>(payments.flatMap((p) => p.map((t) => [t, p] as const)));
  return { paymentOf, rowOf, doubts };
}

/** LOC-07: every fuel tap, in time order. `items` are the final timeline; `taps` and `rows` are merged (SRC-07). */
export function fuelPayments(items: readonly Item[], taps: readonly Tap[], rows: readonly FuelRow[], orders: readonly Order[], timeZone: string): FuelPayment[] {
  if (taps.length === 0) return [];
  const orderTaps = orderPayments(taps, orders);
  const format = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' });
  const dayOf = (ms: number): number => {
    const p: Record<string, number> = {};
    for (const x of format.formatToParts(ms)) if (x.type !== 'literal') p[x.type] = Number(x.value);
    return Date.UTC(p.year!, p.month! - 1, p.day!) / DAY_MS;
  };
  const ends = items.map((i) => i.end);
  // Step 6: every tap that is not an order payment is a fuel tap.
  const fuel = taps.filter((t) => !orderTaps.has(t)).map((tap) => ({ tap, where: locate(items, ends, tap) }));
  const { paymentOf, rowOf, doubts } = pair(fuel.map((f) => f.tap), rows, dayOf);

  const whereOf = new Map(fuel.map((f) => [f.tap, f.where]));
  const asked: Tap[] = [];
  return fuel.map(({ tap, where }): FuelPayment => {
    const payment = paymentOf.get(tap)!;
    const row = rowOf.get(payment) ?? null;
    // Step 8: every tap of this payment (a failed one and its retry) is at this one stop.
    const oneStop = row !== null && where.atStop && tap.position !== null
      && payment.every((t) => { const w = whereOf.get(t)!; return w.atStop && w.seq === where.seq; });
    const confidence = row === null ? UNPAIRED : oneStop ? PAIRED_AT_ONE_STOP : PAIRED;
    const note = (text: string): Evidence => ({ rule: 'LOC-07', note: text });
    const evidence = [note(`a Google Pay tap of $${tap.cents / 100}${tap.failed ? ' (a failed attempt)' : ''}, not an order payment${
      where.atStop ? where.meters === null ? ', at the time of this stop (no place recorded)' : `, ${distanceText(where.meters)} from this stop` : ''} (confidence ${confidence})`)];
    if (row !== null) evidence.push(note(`a fuel purchase at "${row.merchant}" on ${row.date} (card statement, SRC-13)`));
    for (const d of doubts.get(payment) ?? []) evidence.push(note(d));
    if (where.camera) evidence.push(note('the camera showed the car moving at this tap, so it adds no stop'));
    // Step 10: one question for taps of one moment and place.
    const ask = where.ask && !asked.some((a) => Math.abs(a.time - tap.time) <= STOP_MS && haversineMeters(a.position!, tap.position!) <= STOP_METERS);
    if (ask) asked.push(tap);
    return {
      time: tap.time, cents: tap.cents, position: tap.position, seq: where.seq, atStop: where.atStop,
      row: row === null ? null : { date: row.date, cents: row.cents, merchant: row.merchant }, confidence, evidence, ask,
    };
  });
}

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
  /** Step 10: asks "Add a gas station stop?". */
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
  const rowsByDay = new Map<number, FuelRow[]>();
  for (const r of rows) {
    const d = Date.parse(`${r.date}T00:00:00Z`) / DAY_MS;
    rowsByDay.set(d, [...(rowsByDay.get(d) ?? []), r]);
  }
  const ends = items.map((i) => i.end);
  // Steps 5 and 6: every tap that is not an order payment is a fuel tap; it pairs with a row of its local date or a day either side.
  const fuel = taps.filter((t) => !orderTaps.has(t)).map((tap) => {
    const day = dayOf(tap.time);
    const near = [day, day - 1, day + 1].flatMap((d) => rowsByDay.get(d) ?? []);
    return { tap, where: locate(items, ends, tap), row: near[0] ?? null, rows: near };
  });
  const tapsOf = new Map<FuelRow, Where[]>();
  for (const f of fuel) for (const r of f.rows) tapsOf.set(r, [...(tapsOf.get(r) ?? []), f.where]);

  const asked: Tap[] = [];
  return fuel.map(({ tap, where, row }): FuelPayment => {
    // Step 8: stops are counted, not taps (a failed tap and its retry).
    const oneStop = row !== null && where.atStop && tap.position !== null && tapsOf.get(row)!.every((w) => w.atStop && w.seq === where.seq);
    const confidence = row === null ? UNPAIRED : oneStop ? PAIRED_AT_ONE_STOP : PAIRED;
    const note = (text: string): Evidence => ({ rule: 'LOC-07', note: text });
    const evidence = [note(`a Google Pay tap of $${tap.cents / 100}${tap.failed ? ' (a failed attempt)' : ''}, not an order payment${
      where.atStop ? where.meters === null ? ', at the time of this stop (no place recorded)' : `, ${distanceText(where.meters)} from this stop` : ''} (confidence ${confidence})`)];
    if (row !== null) evidence.push(note(`a fuel purchase at "${row.merchant}" on ${row.date} (card statement, SRC-13)`));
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

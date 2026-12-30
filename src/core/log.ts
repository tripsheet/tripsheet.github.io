// The IRS mileage log of a tax year (design 0035; OUT-05, LOC-06, D-27, D-62). Pure.
// Names and stores are file or user text: the log keeps their visible characters as plain strings, and `logCsv` neutralizes formulas.
import { storeOf } from './doordash';
import { haversineMeters, type LatLng } from './geo';
import type { Category } from './golden';
import type { Figure, YearReport } from './report';
import type { Item, Stop } from './segment';
import { visibleText } from './text';
import { isoWeek } from './time';
import { dateOf, type DateText } from './vehicles';
import { venuesNear, type Registry } from './venues';

/** How a row's destination was named (LOC-06, design 0035 5.2). `picked`, `picked_map`: the user's own pick, from the registry or from OpenStreetMap (design 0063). */
export type Named = 'store' | 'customer' | 'gas' | 'cancelled_store' | 'picked' | 'picked_map' | 'home' | 'label' | 'flex_customer';
export type LogRule = 'OUT-02' | 'OUT-12' | 'OUT-13';
export interface LogRow {
  seq: number; date: DateText; monday: DateText;
  destination: string; named: Named;
  /** LOC-06: the first offer point (EVT-08) or short personal stop (CAN-07 e) skipped for the destination; null when none. */
  via: number | null;
  /** LOC-06 (a), design 0061: the position of the stop that names a `customer` or `gas` row (a joined row's last trip); null for any other row. */
  at: LatLng | null;
  category: Category; rule: LogRule; purpose: string; miles: number;
  /** CAN-07 (e), design 0050 5.3: the seqs of the later trips joined into this row through short personal stops; [] for a plain row. */
  joined: number[];
}
export interface LogNames {
  /** LOC-06: the name of each labeled place, by its `KnownPlace.id` (`label:<id>`). */
  labels: ReadonlyMap<string, string>;
  registry: Pick<Registry, 'venues' | 'pins'>;
}
/** LOC-06 (c), design 0061: the kept part of a reverse-geocoder answer. */
export interface Place { city: string | null; neighborhood: string | null }
export interface Log {
  year: number; rows: LogRow[]; total: { miles: number; trips: number };
  weeks: { monday: DateText; miles: number; trips: number }[];
  byCategory: { category: Category; purpose: string; miles: number; trips: number }[];
}

/**
 * OUT-05: the business purpose of a log row, in plain words, by category. Commute categories reach the log only
 * through OUT-12 or OUT-13.
 */
export const PURPOSE: Readonly<Partial<Record<Category, string>>> = {
  to_pickup: 'Drive to DoorDash pickup',
  delivery: 'DoorDash delivery',
  between_orders: 'Between DoorDash orders',
  flex: 'Amazon Flex',
  refuel: 'Refuel during deliveries',
  cancelled_order: 'Drive to DoorDash pickup (order cancelled)',
  between_gigs: 'Between orders', // Kirill, 2026-12-12 (design 0035 Q1 a): no gig-specific wording
  commute_to_dash: 'Drive to first DoorDash pickup',
  commute_from_dash: 'Drive back after DoorDash deliveries',
  commute_to_flex: 'Drive to Amazon Flex block',
  commute_from_flex: 'Drive back after Amazon Flex block',
  commute_accepted: 'Drive to DoorDash pickup after an accepted offer',
};
/** Design 0050 Q4 (a), Kirill 2026-12-18: a `cancelled_order` trip with no known venue near its end, and the name at the very end of the data. */
const NO_VENUE_STORE = 'DoorDash store';

/** SEG-11 d, D-124: two stops this close are one place, when the drives between them are at least this long. */
const SAME_PLACE_METERS = 50;
const OUT_AND_BACK_METERS = 1000;
/** How many items away a stop at the same place is looked for, to name a stop where the car came back. */
const SAME_PLACE_ITEMS = 20;
const isShort = (it: Item | undefined): boolean => it?.kind === 'stop' && it.personal === 'short';
const samePlace = (a: Stop, b: Stop): boolean => haversineMeters(a.position.value, b.position.value) <= SAME_PLACE_METERS;
/** D-124: the car was at this stop's place before on the same way: at the stop the way started from, or at one passed through since. */
function wasHere(items: readonly Item[], seq: number): boolean {
  const it = items[seq];
  if (it?.kind !== 'stop') return false;
  let meters = 0;
  for (let i = seq - 1; i >= 0; i--) {
    const x = items[i]!;
    if (x.kind === 'trip') { meters += x.distance?.value ?? 0; continue; }
    if (meters >= OUT_AND_BACK_METERS && samePlace(x, it)) return true;
    if (!isShort(x) && !x.offerPoint) return false;
  }
  return false;
}
/** D-124: a short personal stop that keeps its drives apart: joined, they would be one row that is at one place twice. */
const keepsApart = (items: readonly Item[], seq: number): boolean => {
  const it = items[seq];
  return it?.kind === 'stop' && isShort(it) && (it.back !== undefined || wasHere(items, seq) || wasHere(items, seq + 2));
};
/** CAN-07 (e): a stop whose drives the log joins. */
const joins = (items: readonly Item[], seq: number): boolean => isShort(items[seq]) && !keepsApart(items, seq);
/** D-124: for a stop where the car came back, the nearest stop with an order event at the same place; undefined when none. */
function samePlaceAs(items: readonly Item[], seq: number): Stop | undefined {
  const it = items[seq];
  if (it?.kind !== 'stop' || (it.back === undefined && !keepsApart(items, seq))) return undefined;
  for (let n = 1; n <= SAME_PLACE_ITEMS; n++) for (const s of [items[seq - n], items[seq + n]]) if (s?.kind === 'stop' && s.events.length > 0 && samePlace(s, it)) return s;
  return undefined;
}
/** True for a stop the log names past: an offer point (EVT-08 c) or a short personal stop (CAN-07 e). */
const passedThrough = (items: readonly Item[], seq: number): boolean => { const it = items[seq]; return it?.kind === 'stop' && (it.offerPoint || joins(items, seq)); };

/**
 * LOC-06, OUT-05, design 0035 5.2 and design 0050 5.3: the destination of the trip at `seq`. The stop E after the trip is
 * first moved past offer points and short personal stops (the first one skipped goes to `via`); then, first match wins:
 * a `refuel` trip, a pickup, a delivery, a `cancelled_order` trip, a home, a labeled place, a `flex` trip; for any other stop
 * the category's generic name ("DoorDash customer" for a delivery, else "DoorDash store"), never a later stop's name. A file's or the
 * user's name is taken by its visible characters (OUT-05, issue #290); with none it names nothing.
 */
function destinationOf(items: readonly Item[], seq: number, category: Category, names: LogNames): { destination: string; named: Named; via: number | null; at: LatLng | null } {
  let e = seq + 1, via: number | null = null;
  const skip = (): boolean => {
    if (items[e + 2]?.kind !== 'stop') return false;
    via ??= e; e += 2;
    return true;
  };
  while (passedThrough(items, e) && skip()) { /* LOC-06: named by the stop after */ }
  {
    const end = items[e] as Stop | undefined;
    // SEG-11 d (D-124): a stop where the car came back is the place of the stop the drive had started or ended at, and takes its name.
    const first = end?.events[0] ?? samePlaceAs(items, e)?.events[0];
    const here = end?.position.value ?? null;
    if (category === 'refuel') return { destination: 'Gas station', named: 'gas', via, at: here };
    const store = first?.kind === 'pickup' ? visibleText(storeOf(first.order)) : '';
    if (store !== '') return { destination: store, named: 'store', via, at: null };
    if (first?.kind === 'delivery') return { destination: 'DoorDash customer', named: 'customer', via, at: here };
    if (category === 'cancelled_order' && end !== undefined) {
      const pick = visibleText(end.picked?.name ?? '');
      if (end.picked !== undefined && pick !== '') return { destination: pick, named: end.picked.id === null ? 'picked' : 'picked_map', via, at: null }; // D-85: the pick wins
      const v = venuesNear(names.registry, end.position.value)[0]; // as CLS-07 matched it
      return { destination: visibleText(v?.store ?? '') || NO_VENUE_STORE, named: 'cancelled_store', via, at: null }; // Q4 (a): no venue, "DoorDash store"
    }
    if (end?.type.value === 'home') return { destination: 'Home', named: 'home', via, at: null };
    const label = end?.type.place != null ? visibleText(names.labels.get(end.type.place) ?? '') : '';
    if (end?.type.value === 'place' && label !== '') return { destination: label, named: 'label', via, at: null };
    if (category === 'flex') return { destination: 'Amazon Flex customer', named: 'flex_customer', via, at: null };
    // Nothing names this stop: the category's generic name, never a later unrelated stop's (a pickup whose order names no store stays "DoorDash store").
    return category === 'delivery' ? { destination: 'DoorDash customer', named: 'customer', via, at: here } : { destination: NO_VENUE_STORE, named: 'store', via, at: null };
  }
}

/** OUT-05 (design 0035): the log rows are exactly the year's OUT-02 business figure, so its total is the report's. */
export function buildLog(y: YearReport, items: readonly Item[], names: LogNames, timeZone: string): Log {
  const date = dateOf(timeZone);
  const rows: LogRow[] = y.business.trips.map((ref) => {
    const it = items[ref.seq]!;
    if (it.kind !== 'trip' || it.category === null) throw new Error(`log: item ${ref.seq} is not a categorized trip`);
    const category = it.category.value;
    const purpose = PURPOSE[category];
    if (purpose === undefined) throw new Error(`log: no OUT-05 purpose for ${category}`);
    const d = date(it.start);
    return { seq: ref.seq, date: d, monday: isoWeek(d).monday, ...destinationOf(items, ref.seq, category, names), category, rule: ref.rule as LogRule, purpose, miles: ref.miles, joined: [] };
  });
  rows.sort((a, b) => a.seq - b.seq);
  // CAN-07 (e), design 0050 5.3: a row whose trip ends at a short personal stop joins the row of the next drive trip (the report's year holds
  // both); repeated while the end is such a stop. The first trip gives the date and week, the last one the rest; miles are summed unrounded.
  const joined: LogRow[] = [];
  for (const r of rows) {
    const head = joined[joined.length - 1];
    const tail = head === undefined ? -1 : head.joined[head.joined.length - 1] ?? head.seq;
    if (head !== undefined && joins(items, tail + 1) && r.seq === tail + 2) {
      joined[joined.length - 1] = { ...head, destination: r.destination, named: r.named, via: r.via, at: r.at, category: r.category, rule: r.rule, purpose: r.purpose, miles: head.miles + r.miles, joined: [...head.joined, r.seq] };
    } else joined.push(r);
  }
  rows.length = 0;
  rows.push(...joined);
  const total = { miles: 0, trips: rows.length };
  const weeks = new Map<DateText, Log['weeks'][number]>();
  for (const r of y.business.trips) total.miles += r.miles; // same refs, same order as the report: equal to y.business.miles
  for (const r of rows) {
    const w = weeks.get(r.monday) ?? { monday: r.monday, miles: 0, trips: 0 };
    w.miles += r.miles; w.trips++; weeks.set(r.monday, w);
  }
  return {
    year: y.year, rows, total,
    weeks: [...weeks.values()].sort((a, b) => (a.monday < b.monday ? -1 : 1)),
    // OUT-05: the report's own per-category figures, so the log cannot drift from it
    byCategory: (Object.entries(y.byCategory) as [Category, Figure][])
      .map(([category, f]) => ({ category, purpose: PURPOSE[category]!, miles: f.miles, trips: f.trips.length })).sort((a, b) => b.miles - a.miles),
  };
}

/**
 * LOC-06 (d), design 0061: the destination with the looked-up place. Only `customer` and `gas` rows take one; with no city the generic
 * name stays. `destination` itself stays generic, so totals and the core are unchanged.
 */
export function withPlace(row: Pick<LogRow, 'destination' | 'named'>, place: Place | undefined): string {
  if (place === undefined || place.city === null || (row.named !== 'customer' && row.named !== 'gas')) return row.destination;
  return place.neighborhood !== null && row.named === 'customer' ? `${row.destination}, ${place.city}, ${place.neighborhood}` : `${row.destination}, ${place.city}`;
}

/** Design 0035 5.4: a cell a spreadsheet would run as a formula (also after leading spaces or a line break) gets a leading quote; then RFC 4180 quoting. */
export function csvCell(text: string): string {
  const safe = /^(\s*[=+\-@]|[\t\r\n])/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** OUT-05, design 0035 5.4: the log rows as CSV, UTF-8 with a byte order mark and CRLF; no totals lines. */
export function logCsv(rows: readonly LogRow[]): string {
  const lines = [['Date', 'Destination', 'Business purpose', 'Miles'], ...rows.map((r) => [r.date, r.destination, r.purpose, r.miles.toFixed(1)])];
  return `﻿${lines.map((l) => l.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

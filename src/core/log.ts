// The IRS mileage log of a tax year (design 0035; OUT-05, LOC-06, D-27, D-61). Pure.
// Names and stores are file or user text: the log keeps them as plain strings, and `logCsv` neutralizes formulas.
import { storeOf } from './doordash';
import type { Category } from './golden';
import type { Figure, YearReport } from './report';
import type { Item, Stop } from './segment';
import { isoWeek } from './time';
import { dateOf, type DateText } from './vehicles';
import { venuesNear, type Registry } from './venues';

/** How a row's destination was named (LOC-06, design 0035 5.2). */
export type Named = 'store' | 'customer' | 'gas' | 'cancelled_store' | 'home' | 'label' | 'unnamed';
export type LogRule = 'OUT-02' | 'OUT-12' | 'OUT-13';
export interface LogRow {
  seq: number; date: DateText; monday: DateText;
  destination: string; named: Named;
  /** LOC-06: the offer point (EVT-08) the trip ended at, skipped for its chain's destination; null when none. */
  via: number | null;
  category: Category; rule: LogRule; purpose: string; miles: number;
}
export interface LogNames {
  /** LOC-06: the name of each labeled place, by its `KnownPlace.id` (`label:<id>`). */
  labels: ReadonlyMap<string, string>;
  registry: Pick<Registry, 'venues' | 'pins'>;
}
export interface Log {
  year: number; rows: LogRow[]; total: { miles: number; trips: number };
  weeks: { monday: DateText; miles: number; trips: number }[];
  byCategory: { category: Category; purpose: string; miles: number; trips: number }[];
}

/**
 * OUT-05: the business purpose of a log row, in plain words, by category. Commute categories reach the log only
 * through OUT-12 or OUT-13. The unnamed destinations below wait for Kirill (design 0035 Q1 b): the recommended
 * texts until he answers.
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
/** LOC-06 (design 0035 Q1 b): a business trip's end with no order event, no home and no label. */
const UNNAMED = { flex: 'Amazon Flex customer', other: 'Stop during DoorDash deliveries' } as const;

/** LOC-06, design 0035 5.2: the destination of the trip at `seq`, first match wins. */
function destinationOf(items: readonly Item[], seq: number, category: Category, names: LogNames): { destination: string; named: Named; via: number | null } {
  // LOC-06: a trip ending at an offer point (EVT-08) is named by its chain's destination.
  let e = seq + 1, via: number | null = null;
  while ((items[e] as Stop | undefined)?.offerPoint === true && items[e + 2]?.kind === 'stop') { via ??= e; e += 2; }
  const end = items[e] as Stop | undefined;
  const first = end?.events[0];
  if (category === 'refuel') return { destination: 'Gas station', named: 'gas', via };
  if (first?.kind === 'pickup' && storeOf(first.order) !== '') return { destination: storeOf(first.order), named: 'store', via };
  if (first?.kind === 'delivery') return { destination: 'DoorDash customer', named: 'customer', via };
  if (category === 'cancelled_order' && end !== undefined) {
    const v = venuesNear(names.registry, end.position.value)[0]; // as CLS-07 matched it
    if (v) return { destination: v.store, named: 'cancelled_store', via };
  }
  if (end?.type.value === 'home') return { destination: 'Home', named: 'home', via };
  const label = end?.type.place != null ? names.labels.get(end.type.place) : undefined;
  if (end?.type.value === 'place' && label !== undefined) return { destination: label, named: 'label', via };
  return { destination: category === 'flex' ? UNNAMED.flex : UNNAMED.other, named: 'unnamed', via };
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
    return { seq: ref.seq, date: d, monday: isoWeek(d).monday, ...destinationOf(items, ref.seq, category, names), category, rule: ref.rule as LogRule, purpose, miles: ref.miles };
  });
  rows.sort((a, b) => a.seq - b.seq);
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

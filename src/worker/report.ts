// The yearly report's data and trace pages (design 0034; OUT-01 to OUT-13, VEH-07 to VEH-09).
// `readReport` and `readTrace` take sqlite-wasm databases, so Node tests run them. Nothing is stored: the report is computed when shown.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { haversineMeters } from '../core/geo';
import type { HomeResult } from '../core/places';
import { buildLog } from '../core/log';
import type { Registry } from '../core/venues';
import { buildReport, figuresOf, type Figure, type Report, type ReportInput, type TraceRef, type YearSettings } from '../core/report';
import type { Item, Trip } from '../core/segment';
import { vehiclesOf, type OdometerReading } from '../core/vehicles';
import { readAnswers, readVaultInputs, readYearSettings } from '../storage/vault';
import { computedAt, localDate, outputOf, readItems, readWorkDays } from './days';
import type { FigureCount, LogPage, ReportIndex, ReportYearIndex, TracePage, TraceRow } from './protocol';
import { readQueue } from './queue';
import { localParts } from './setup';

const HOME_RADIUS_METERS = 150; // OUT-12, LOC-01
/** OUT-06: rows in one trace page. */
export const TRACE_PAGE = 200;

/** The report's input from the vault and the working DB (design 0034, 5.7). */
function inputOf(vault: Database, work: Database, items: readonly Item[]): ReportInput {
  const inputs = readVaultInputs(vault);
  const homes = outputOf<HomeResult>(work, 'home')?.homes ?? [];
  const office = readYearSettings(vault, 'homeOffice'), accepted = readYearSettings(vault, 'acceptedOrders');
  const settings = new Map<number, YearSettings>();
  for (const y of new Set([...office.keys(), ...accepted.keys()])) {
    const o = office.get(y);
    // OUT-12: the office home is the home nearest the stored position within 150 m; none means the year counts as no.
    const near = o?.on === true
      ? homes.map((h) => ({ id: h.id, m: haversineMeters(h.value, o.office) })).filter((h) => h.m <= HOME_RADIUS_METERS).sort((a, b) => a.m - b.m)[0]
      : undefined;
    settings.set(y, { officeHome: near?.id ?? null, officeLost: o?.on === true && near === undefined, acceptedOrders: accepted.get(y)?.on === true });
  }
  return {
    items, timeZone: inputs.timeZone, vehicles: vehiclesOf(inputs.vehicles.vehicles), periods: inputs.vehicles.periods,
    readings: readAnswers(vault, ['odometer']).map((r) => r.value as OdometerReading), settings,
    homeUnconfirmed: homes.some((h) => h.source === 'night_visits'), // D-38 (2)
  };
}

const count = (f: Figure): FigureCount => ({ id: f.id, miles: f.miles, trips: f.trips.length });
const isFigure = (v: unknown): v is Figure => typeof v === 'object' && v !== null && 'id' in v && 'trips' in v && Array.isArray((v as Figure).trips);
/** A copy with every figure's trip list replaced by its length. */
function slim<T>(v: T): unknown {
  if (isFigure(v)) return count(v);
  if (Array.isArray(v)) return v.map(slim);
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, slim(x)]));
  return v;
}

/** The report of the working DB; empty years when nothing was computed. */
export function readReport(vault: Database, work: Database): ReportIndex {
  const at = computedAt(work);
  const inputs = readVaultInputs(vault);
  const vehicles = vehiclesOf(inputs.vehicles.vehicles).map((v) => ({ id: v.id, name: v.name }));
  if (at === null) return { computedAt: 0, timeZone: inputs.timeZone, vehicles, readings: [], years: [], intervals: [], openReviews: {} };
  const items = readItems(work);
  const input = inputOf(vault, work, items);
  const report = buildReport(input);
  const openReviews: Record<number, number> = {};
  for (const q of readQueue(vault, work).items) { // REV-05: every open item, by the year of its start
    const y = Number(localDate(q.key.start, inputs.timeZone).slice(0, 4));
    openReviews[y] = (openReviews[y] ?? 0) + 1;
  }
  const years = report.years.map((y): ReportYearIndex => ({ ...(slim({ ...y, taxi: undefined }) as Omit<ReportYearIndex, 'taxi'>), taxi: { count: y.taxi.count, noVehicle: y.taxi.noVehicle, id: `${y.year}/taxi` } }));
  return { computedAt: at, timeZone: inputs.timeZone, vehicles, readings: [...input.readings], years, intervals: slim(report.intervals) as ReportIndex['intervals'], openReviews };
}

/** Design 0035: the IRS log of one tax year (OUT-05), from the same report as the report screen. */
export function readLog(vault: Database, work: Database, year: number): LogPage {
  const at = computedAt(work);
  const inputs = readVaultInputs(vault);
  if (at === null) return { computedAt: 0, timeZone: inputs.timeZone, log: null };
  const items = readItems(work);
  const y = buildReport(inputOf(vault, work, items)).years.find((r) => r.year === year);
  if (y === undefined) return { computedAt: at, timeZone: inputs.timeZone, log: null };
  const registry = outputOf<{ registry: Registry }>(work, 'timeline')?.registry ?? { venues: [], pins: [] };
  const labels = new Map(inputs.labels.map((l) => [`label:${l.id}`, l.name])); // LOC-06: KnownPlace ids of labels (places.ts)
  return { computedAt: at, timeZone: inputs.timeZone, log: buildLog(y, items, { labels, registry }, inputs.timeZone) };
}

/** OUT-06: one page of the trips behind a figure; null when a recompute ran since `computedAt` or the figure is gone. */
export function readTrace(vault: Database, work: Database, req: { computedAt: number; figure: string; offset: number }): TracePage | null {
  if (computedAt(work) !== req.computedAt) return null;
  const items = readItems(work);
  const report: Report = buildReport(inputOf(vault, work, items));
  const figure = figuresOf(report).find((f) => f.id === req.figure);
  if (figure === undefined) return null;
  const { timeZone, vehicles } = readVaultInputs(vault);
  const names = new Map(vehiclesOf(vehicles.vehicles).map((v) => [v.id, v.name]));
  const days = readWorkDays(vault, work, items).days;
  const by = new Map<string, { rule: string; miles: number; trips: number }>();
  for (const t of figure.trips) {
    const b = by.get(t.rule) ?? { rule: t.rule, miles: 0, trips: 0 };
    b.miles += t.miles; b.trips++;
    by.set(t.rule, b);
  }
  const row = (r: TraceRef): TraceRow => {
    const it = items[r.seq] as Trip;
    return {
      seq: r.seq, day: days.find((d) => r.seq >= d.first && r.seq <= d.last)?.key ?? null,
      ...localParts(it.start, timeZone), mode: it.mode,
      vehicle: it.vehicle === null ? null : names.get(it.vehicle.value) ?? null, category: it.category?.value ?? null,
      miles: r.miles, rule: r.rule, factor: r.factor ?? null, rate: r.rate ?? null, dollars: r.rate === undefined ? null : r.miles * r.rate,
      open: it.reviews.map((x) => x.rule),
      evidence: [...it.evidence, ...(it.category?.evidence ?? []), ...(it.distance?.evidence ?? []), ...(it.vehicle?.evidence ?? [])],
    };
  };
  return {
    id: figure.id, miles: figure.miles, total: figure.trips.length, byRule: [...by.values()].sort((a, b) => (a.rule < b.rule ? -1 : 1)),
    rows: figure.trips.slice(req.offset, req.offset + TRACE_PAGE).map(row),
  };
}

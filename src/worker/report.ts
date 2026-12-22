// The yearly report's data and trace pages (design 0034; OUT-01 to OUT-13, VEH-07 to VEH-09).
// `readReport` and `readTrace` take sqlite-wasm databases, so Node tests run them. Nothing is stored: the report is computed when shown.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { buildLog } from '../core/log';
import type { Registry } from '../core/venues';
import { buildReport, figuresOf, type Figure, type Report, type TraceRef } from '../core/report';
import type { Item, Trip } from '../core/segment';
import { vehiclesOf } from '../core/vehicles';
import { cutoffMs, readPreservedFacts, readVaultInputs } from '../storage/vault';
import { computedAt, localDate, outputOf, readItems, readWorkDays, reportInput } from './days';
import type { FigureCount, LogPage, ReportIndex, ReportYearIndex, TracePage, TraceRow } from './protocol';
import { readQueue } from './queue';
import { localParts } from './setup';

/** OUT-06: rows in one trace page. */
export const TRACE_PAGE = 200;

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
  if (at === null) return { computedAt: 0, timeZone: inputs.timeZone, vehicles, readings: [], years: [], intervals: [], openReviews: {}, history: inputs.cutoff };
  const items = readItems(work);
  const input = reportInput(vault, work, items);
  const report = buildReport(input);
  // STO-13 (i): while the cutoff is set, no year before K's year and no interval wholly before K is listed.
  const k = cutoffMs(inputs), firstYear = inputs.cutoff === null ? -Infinity : Number(inputs.cutoff.date.slice(0, 4));
  report.years = report.years.filter((y) => y.year >= firstYear);
  if (k !== null) report.intervals = report.intervals.filter((iv) => iv.to.at >= k);
  const openReviews: Record<number, number> = {};
  for (const q of readQueue(vault, work).items) { // REV-05: every open item, by the year of its start
    if (q.rule === 'LOC-04') continue; // design 0062: an optional suggestion; unanswered, it leaves no trip out
    const y = Number(localDate(q.key.start, inputs.timeZone).slice(0, 4));
    openReviews[y] = (openReviews[y] ?? 0) + 1;
  }
  const years = report.years.map((y): ReportYearIndex => ({ ...(slim({ ...y, taxi: undefined }) as Omit<ReportYearIndex, 'taxi'>), taxi: { count: y.taxi.count, noVehicle: y.taxi.noVehicle, id: `${y.year}/taxi` } }));
  return { computedAt: at, timeZone: inputs.timeZone, vehicles, readings: [...input.readings], years, intervals: slim(report.intervals) as ReportIndex['intervals'], openReviews, history: inputs.cutoff };
}

/** Design 0035: the IRS log of one tax year (OUT-05), from the same report as the report screen. */
export function readLog(vault: Database, work: Database, year: number): LogPage {
  const at = computedAt(work);
  const inputs = readVaultInputs(vault);
  if (at === null) return { computedAt: 0, log: null, history: inputs.cutoff };
  if (inputs.cutoff !== null && year < Number(inputs.cutoff.date.slice(0, 4))) return { computedAt: at, log: null, history: inputs.cutoff }; // STO-13 (i)
  const items = readItems(work);
  const y = buildReport(reportInput(vault, work, items)).years.find((r) => r.year === year);
  if (y === undefined) return { computedAt: at, log: null, history: inputs.cutoff };
  const registry = outputOf<{ registry: Registry }>(work, 'timeline')?.registry ?? { venues: [], pins: [] };
  const labels = new Map(inputs.labels.map((l) => [`label:${l.id}`, l.name])); // LOC-06: KnownPlace ids of labels (places.ts)
  return { computedAt: at, log: buildLog(y, items, { labels, registry }, inputs.timeZone), history: inputs.cutoff };
}

/** OUT-06: one page of the trips behind a figure; null when a recompute ran since `computedAt` or the figure is gone. */
export function readTrace(vault: Database, work: Database, req: { computedAt: number; figure: string; offset: number }): TracePage | null {
  if (computedAt(work) !== req.computedAt) return null;
  const items = readItems(work);
  const report: Report = buildReport(reportInput(vault, work, items));
  const figure = figuresOf(report).find((f) => f.id === req.figure);
  if (figure === undefined) return null;
  const { timeZone, vehicles } = readVaultInputs(vault);
  const names = new Map(vehiclesOf(vehicles.vehicles).map((v) => [v.id, v.name]));
  const days = readWorkDays(vault, work, items, false).days;
  const by = new Map<string, { rule: string; miles: number; trips: number }>();
  for (const t of figure.trips) {
    const b = by.get(t.rule) ?? { rule: t.rule, miles: 0, trips: 0 };
    b.miles += t.miles; b.trips++;
    by.set(t.rule, b);
  }
  const row = (r: TraceRef): TraceRow => {
    if (r.seq < 0) { // STO-13: the trips of removed history, one line (OUT-06)
      const at = readPreservedFacts(vault)?.at ?? 0;
      return {
        seq: r.seq, day: null, date: localDate(at, timeZone), time: '', mode: 'drive', vehicle: null, category: null,
        miles: r.miles, rule: r.rule, factor: r.factor ?? null, rate: null, dollars: null, open: [],
        evidence: [{ rule: 'STO-13', note: `${r.count ?? 1} trips, ${Math.round(r.miles * 10) / 10} mi before ${localDate(at, timeZone)}, from removed history` }],
      };
    }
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

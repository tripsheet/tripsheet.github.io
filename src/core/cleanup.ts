// STO-15 (design 0051): what an advanced cleanup changes, from the reports and runs before and after it. Pure: no DOM, network, storage or clock.
import type { PipelineResult } from './pipeline';
import type { Report, YearReport } from './report';
import type { Item } from './segment';
import { utcFromLocal } from './time';
import { dateOf, isRealDate } from './vehicles';

/** STO-15: what a cut removes, epoch ms, `from` included and `to` not; a prefix is `{ from: -Infinity, to }`. */
export interface CutRange { from: number; to: number }
/** STO-13: everything before `to`, the cut of a history removal. */
export const before = (to: number): CutRange => ({ from: -Infinity, to });

/** STO-15: `cut_ranges` as a list of `[from, to]` integer pairs in epoch ms: `0 <= from < to`, sorted, not overlapping (touching ranges are merged). */
export type CutRanges = [number, number][];
export function isCutRanges(v: unknown): v is CutRanges {
  if (!Array.isArray(v) || v.length === 0) return false;
  let last = -1;
  for (const p of v as unknown[]) {
    if (!Array.isArray(p) || p.length !== 2 || !p.every((n) => typeof n === 'number' && Number.isSafeInteger(n))) return false;
    const [from, to] = p as [number, number];
    if (from < 0 || from >= to || from <= last) return false; // sorted, and a touching range would have been merged
    last = to;
  }
  return true;
}
/** STO-15: the stored `cut_ranges` text as a list; none when null or not well formed. */
export function parseCutRanges(json: string | null): CutRanges {
  if (json === null) return [];
  try { const v: unknown = JSON.parse(json); return isCutRanges(v) ? v : []; } catch { return []; }
}
/**
 * STO-15 (e): the stored ranges with `range` added, merged. `to` is kept not after `now` (a backup believes no later one) and `from`
 * not before 0. Returns the JSON text; the stored one when nothing is left of the range.
 */
export function addCutRange(json: string | null, range: CutRange, now: number): string | null {
  const from = Math.max(0, Math.floor(range.from)), to = Math.min(Math.floor(range.to), now);
  const all = [...parseCutRanges(json)];
  if (from < to) all.push([from, to]);
  all.sort((a, b) => a[0] - b[0]);
  const out: CutRanges = [];
  for (const r of all) {
    const l = out[out.length - 1];
    if (l !== undefined && r[0] <= l[1]) l[1] = Math.max(l[1], r[1]); else out.push([r[0], r[1]]);
  }
  return out.length === 0 ? null : JSON.stringify(out);
}

/** STO-15 (e): the local date after `date` (`YYYY-MM-DD`, a real date). */
export function nextDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}
/** STO-15 (e): the instant a local date starts in the zone; a date whose midnight does not exist starts at the first hour that does. */
export const localMidnight = (date: string, timeZone: string): number =>
  utcFromLocal(date, '00:00', timeZone) ?? utcFromLocal(date, '01:00', timeZone) ?? Date.parse(`${date}T00:00:00Z`);
/** STO-15 (e): the picked dates are real, in 1900 to 2100, and the first is not after the last. Returns the refusal text or null. */
export function checkDates(from: unknown, to: unknown): string | null {
  if (!isRealDate(from) || !isRealDate(to)) return 'Enter real dates.';
  if (from < '1900-01-01' || to > '2100-12-31') return 'Enter dates between 1900 and 2100.';
  return from > to ? 'The first date is after the last date.' : null;
}

/** STO-15: the figures of one tax year the check shows (design 0051, Q6 (a)). */
export interface YearFigures {
  businessMiles: number; deduction: number; driveMiles: number;
  /** The odometer-adjusted business miles (OUT-09); null when no vehicle of the year has an odometer reading. */
  adjustedMiles: number | null;
  /** VEH-08: total miles per vehicle, in the report's row order. */
  vehicleMiles: { vehicle: string; name: string; miles: number }[];
  /** Trips awaiting an answer or with a review item (OUT-05). */
  reviewItems: number;
}
export interface YearChange { year: number; before: YearFigures; after: YearFigures }
export interface CleanupChanges {
  /** Only the years where a figure differs, in year order. */
  years: YearChange[];
  /** Local dates outside the picked dates whose items differ, sorted. */
  daysChanged: string[];
}

const EPSILON = 1e-6;
const ZERO: YearFigures = { businessMiles: 0, deduction: 0, driveMiles: 0, adjustedMiles: null, vehicleMiles: [], reviewItems: 0 };

function figuresOf(y: YearReport): YearFigures {
  return {
    businessMiles: y.business.miles, deduction: y.deduction.dollars, driveMiles: y.drive.miles,
    adjustedMiles: y.rows.some((r) => !r.total.noReadings) ? y.adjusted.business.miles : null,
    vehicleMiles: y.rows.map((r) => ({ vehicle: r.vehicle.id, name: r.vehicle.name, miles: r.total.miles })),
    reviewItems: y.inReview.trips.length,
  };
}

const same = (a: number | null, b: number | null): boolean => (a === null || b === null ? a === b : Math.abs(a - b) <= EPSILON);
function equal(a: YearFigures, b: YearFigures): boolean {
  return same(a.businessMiles, b.businessMiles) && same(a.deduction, b.deduction) && same(a.driveMiles, b.driveMiles) && same(a.adjustedMiles, b.adjustedMiles)
    && a.reviewItems === b.reviewItems && a.vehicleMiles.length === b.vehicleMiles.length
    && a.vehicleMiles.every((v, i) => v.vehicle === b.vehicleMiles[i]!.vehicle && same(v.miles, b.vehicleMiles[i]!.miles));
}

/** The indexes an item holds into its own run's facts differ between two runs without the item differing. */
const signature = (it: Item): string => JSON.stringify(it, (k, v) => (k === 'visit' || k === 'activities' || k === 'halt' ? undefined : v));

/** Item signatures per local date of the item's start; an item that starts inside `range` is left out. */
function byDate(items: readonly Item[], timeZone: string, range: CutRange | null): Map<string, string[]> {
  const date = dateOf(timeZone);
  const out = new Map<string, string[]>();
  for (const it of items) {
    if (range !== null && range.from <= it.start && it.start < range.to) continue;
    const d = date(it.start);
    const list = out.get(d);
    if (list === undefined) out.set(d, [signature(it)]); else list.push(signature(it));
  }
  return out;
}

/**
 * STO-15 (b): the tax years whose figures differ between the reports, and the local dates outside `range` whose items differ
 * between the runs (all dates when `range` is null, as for a removed file). For a date range, `range` is the picked dates, not the
 * seams the cut uses. Same inputs give the same result: the commit compares it
 * with what the check showed.
 */
export function cleanupChanges(
  beforeReport: Report, afterReport: Report, beforeRun: Pick<PipelineResult, 'items'>, afterRun: Pick<PipelineResult, 'items'>, timeZone: string, range: CutRange | null,
): CleanupChanges {
  const wasYears = new Map(beforeReport.years.map((y) => [y.year, figuresOf(y)]));
  const after = new Map(afterReport.years.map((y) => [y.year, figuresOf(y)]));
  const years: YearChange[] = [];
  for (const year of [...new Set([...wasYears.keys(), ...after.keys()])].sort((a, b) => a - b)) {
    const b = wasYears.get(year) ?? ZERO, a = after.get(year) ?? ZERO;
    if (!equal(b, a)) years.push({ year, before: b, after: a });
  }
  const was = byDate(beforeRun.items, timeZone, range), now = byDate(afterRun.items, timeZone, range);
  const daysChanged = [...new Set([...was.keys(), ...now.keys()])].filter((d) => JSON.stringify(was.get(d) ?? []) !== JSON.stringify(now.get(d) ?? [])).sort();
  return { years, daysChanged };
}

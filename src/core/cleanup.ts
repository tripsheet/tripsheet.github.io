// STO-15 (design 0051): what an advanced cleanup changes, from the reports and runs before and after it. Pure: no DOM, network, storage or clock.
import type { PipelineResult } from './pipeline';
import type { Report, YearReport } from './report';
import type { Item } from './segment';
import { dateOf } from './vehicles';

/** STO-15: what a cut removes, epoch ms, `from` included and `to` not; a prefix is `{ from: -Infinity, to }`. */
export interface CutRange { from: number; to: number }

/** STO-15: the figures of one tax year the check shows (design 0051, Q6 (a)). */
export interface YearFigures {
  businessMiles: number; deduction: number; driveMiles: number;
  /** The odometer-adjusted business miles (OUT-09); null when no vehicle of the year has an odometer reading. */
  adjustedMiles: number | null;
  /** VEH-08: total miles per vehicle, in the report's row order. */
  vehicleMiles: { vehicle: string; miles: number }[];
  /** Trips awaiting an answer or with a review item (OUT-05). */
  reviewItems: number;
}
export interface YearChange { year: number; before: YearFigures; after: YearFigures }
export interface CleanupChanges {
  /** Only the years where a figure differs, in year order. */
  years: YearChange[];
  /** Local dates outside the removed range whose items differ, sorted. */
  daysChanged: string[];
}

const EPSILON = 1e-6;
const ZERO: YearFigures = { businessMiles: 0, deduction: 0, driveMiles: 0, adjustedMiles: null, vehicleMiles: [], reviewItems: 0 };

function figuresOf(y: YearReport): YearFigures {
  return {
    businessMiles: y.business.miles, deduction: y.deduction.dollars, driveMiles: y.drive.miles,
    adjustedMiles: y.rows.some((r) => !r.total.noReadings) ? y.adjusted.business.miles : null,
    vehicleMiles: y.rows.map((r) => ({ vehicle: r.vehicle.id, miles: r.total.miles })),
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
 * between the runs (all dates when `range` is null, as for a removed file). Same inputs give the same result: the commit compares it
 * with what the check showed.
 */
export function cleanupChanges(
  beforeReport: Report, afterReport: Report, beforeRun: Pick<PipelineResult, 'items'>, afterRun: Pick<PipelineResult, 'items'>, timeZone: string, range: CutRange | null,
): CleanupChanges {
  const before = new Map(beforeReport.years.map((y) => [y.year, figuresOf(y)]));
  const after = new Map(afterReport.years.map((y) => [y.year, figuresOf(y)]));
  const years: YearChange[] = [];
  for (const year of [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => a - b)) {
    const b = before.get(year) ?? ZERO, a = after.get(year) ?? ZERO;
    if (!equal(b, a)) years.push({ year, before: b, after: a });
  }
  const was = byDate(beforeRun.items, timeZone, range), now = byDate(afterRun.items, timeZone, range);
  const daysChanged = [...new Set([...was.keys(), ...now.keys()])].filter((d) => JSON.stringify(was.get(d) ?? []) !== JSON.stringify(now.get(d) ?? [])).sort();
  return { years, daysChanged };
}

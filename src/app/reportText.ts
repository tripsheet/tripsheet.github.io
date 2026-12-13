// Words and numbers of the report screen (design 0034). Pure, so Node tests run them.
// Everything here returns plain text; the screen renders it as React text only (CLAUDE.md rule 7).
import type { OdoValue, Rate } from '../core/report';
import type { OdometerReading } from '../core/vehicles';
import type { HistoryCutoff } from '../storage/vault';
import type { ReportIndex, ReportYearIndex } from '../worker/protocol';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "1,234.5": miles shown to one decimal. */
export const mi = (x: number): string => x.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
/** "1,234": whole miles, for Part V. */
export const whole = (x: number): string => x.toLocaleString('en-US', { maximumFractionDigits: 0 });
export const usd = (x: number): string => `${x < 0 ? '-' : ''}$${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** "$0.725", "$0.70". */
export const perMile = (x: number): string => `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })}`;
export const percent = (x: number): string => `${(x * 100).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
/** "Jan 1" from a `YYYY-MM-DD` date. */
export const monthDay = (d: string): string => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
export const words = (c: string): string => c.replaceAll('_', ' ');
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** OUT-04: "Jan 1 – Jun 30: 1,000.0 mi × $0.725 = $725.00". */
export const rateLine = (p: { rate: Rate; miles: number; dollars: number }): string =>
  `${monthDay(p.rate.first)} – ${monthDay(p.rate.last)}: ${mi(p.miles)} mi × ${perMile(p.rate.perMile)} = ${usd(p.dollars)}`;
/** OUT-04, Q1: a year the table lacks. */
export const noRateText = (year: number): string => `No IRS rate in the table for ${year}`;

/** Local date of an instant, "Dec 20, 2025". */
export function dateText(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', year: 'numeric' }).format(ms);
}
export const localYear = (ms: number, timeZone: string): number => Number(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(ms));

/** VEH-07: the case of an odometer value in words, with the readings it used. */
export function caseText(v: OdoValue, readings: readonly OdometerReading[], timeZone: string): string {
  const used = v.readings.flatMap((id) => readings.filter((r) => r.id === id));
  const on = (r: OdometerReading): string => dateText(r.at, timeZone);
  switch (v.case) {
    case 'a': return used[0] ? `the reading of ${on(used[0])}, VEH-07 a` : 'a reading, VEH-07 a';
    case 'b': return used.length === 2 ? `between readings of ${on(used[0]!)} and ${on(used[1]!)}, VEH-07 b` : 'between two readings, VEH-07 b';
    case 'c': return `${used[0] ? `the reading of ${on(used[0])}` : 'the nearest reading'} and the measured miles in between (an estimate), VEH-07 c`;
    default: return 'no readings: the measured miles alone, VEH-07 d';
  }
}

export interface Notice { text: string; href: '#review' | '#setup' }
/** D-24, D-38, OUT-12, REV-05: what the user must see before trusting the year's figures. */
export function noticesOf(y: ReportYearIndex, report: Pick<ReportIndex, 'openReviews'>): Notice[] {
  const out: Notice[] = [];
  if (y.flags.includes('home_unconfirmed')) out.push({ text: 'Provisional: your home is not confirmed', href: '#review' });
  if (y.flags.includes('office_lost')) out.push({ text: 'Pick your home office again', href: '#setup' });
  const open = report.openReviews[y.year] ?? 0;
  if (open > 0) {
    out.push({ text: `${plural(open, 'review item')} open in ${y.year}. Business figures leave out ${plural(y.inReview.trips, 'trip')} (${mi(y.inReview.miles)} mi) still in review.`, href: '#review' });
  }
  for (const r of y.rows) {
    if (r.total.noReadings) out.push({ text: `No odometer readings for ${r.vehicle.name}: its total is GPS-measured`, href: '#setup' });
  }
  return out;
}

const LONG_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "January 1, 2024" from a `YYYY-MM-DD` date. */
export const longDate = (d: string): string => `${LONG_MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}, ${d.slice(0, 4)}`;
/** STO-13 (i): the notice under reports and the log; plain text. */
export const historyNotice = (h: HistoryCutoff, timeZone: string): string =>
  `History before ${longDate(h.date)} was removed from this browser on ${new Intl.DateTimeFormat('en-US', { timeZone, dateStyle: 'long' }).format(h.removedAt)}.`;

/**
 * The UTC instant of a calendar date and time, or null when a component is out of range or the date does not
 * exist. Date.UTC rolls impossible dates over (Feb 30 becomes Mar 2, minute 60 the next hour, years 0-99 become
 * 19xx), so the components are range-checked and the date is compared back. Shared by the importers (SRC-01,
 * SRC-03, SRC-06) and the golden answer check.
 */
export function utcFromParts(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number | null {
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || s > 59) return null;
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return ms;
}

const formats = new Map<string, Intl.DateTimeFormat>();
/**
 * One shared formatter per locale and options. A formatter holds far more memory than the JavaScript heap shows, so a new one
 * for each date of a long list runs a phone out of memory (issue #577). Use this wherever dates are written per row or per item.
 */
export function dateFormat(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify([locale, options]);
  let f = formats.get(key);
  if (f === undefined) formats.set(key, f = new Intl.DateTimeFormat(locale, options));
  return f;
}

/** Milliseconds to add to a UTC instant to get the wall clock of `timeZone` read as if it were UTC. */
function offsetAt(ms: number, timeZone: string): number {
  const f = dateFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(ms)) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - Math.floor(ms / 1000) * 1000;
}

/**
 * VEH-05: the UTC instant of a local calendar date `YYYY-MM-DD` and time `HH:MM` in a time zone. Null when the
 * date or time is not real, or when the time does not exist (the hour clocks move forward over). A time that
 * occurs twice (clocks move back) takes the earlier instant.
 */
export function utcFromLocal(date: string, time: string, timeZone: string): number | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date), t = /^(\d{2}):(\d{2})$/.exec(time);
  if (d === null || t === null) return null;
  const wall = utcFromParts(Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2]));
  if (wall === null) return null;
  const DAY = 86_400_000;
  const offsets = new Set([offsetAt(wall - DAY, timeZone), offsetAt(wall + DAY, timeZone)]);
  const found = [...offsets].map((o) => wall - o).filter((u) => offsetAt(u, timeZone) === wall - u);
  return found.length === 0 ? null : Math.min(...found);
}

/** REV-09 (e): a time inside a question, "14:02"; its date goes first ("Mar 4, 00:10") when it is not the local date of `near`, which the item shows. */
export function timeIn(ms: number, timeZone: string, near: number): string {
  const date = (t: number): string => dateFormat('en-US', { timeZone, month: 'short', day: 'numeric' }).format(t);
  const time = dateFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
  return date(ms) === date(near) ? time : `${date(ms)}, ${time}`;
}
/** REV-09 (e): a time range inside a question, "14:02 - 14:20", with dates as `timeIn`. */
export const rangeIn = (r: { start: number; end: number }, timeZone: string, near: number): string => `${timeIn(r.start, timeZone, near)} - ${timeIn(r.end, timeZone, r.start)}`;
/** REV-09 (e): a date with its year, "Mar 3, 2026"; a time no date can hold (a camera clock years off, SRC-06 a) shows as text. */
export const dateIn = (ms: number, timeZone: string): string =>
  (Number.isFinite(new Date(ms).getTime()) ? dateFormat('en-US', { timeZone, month: 'short', day: 'numeric', year: 'numeric' }).format(ms) : 'an impossible date');
/** The same for a time range: "Mar 3, 2026, 14:02 - 15:10". */
export const datedRangeIn = (r: { start: number; end: number }, timeZone: string): string => {
  const from = dateIn(r.start, timeZone);
  return [r.start, r.end].every((ms) => Number.isFinite(new Date(ms).getTime())) ? `${from}, ${rangeIn(r, timeZone, r.start)}` : 'an impossible date';
};
/** "a", "a and b", "a, b and c". */
export const listed = (l: readonly string[]): string => (l.length < 2 ? l.join('') : `${l.slice(0, -1).join(', ')} and ${l.at(-1)!}`);

/** OUT-08: the ISO week (Monday start) of a `YYYY-MM-DD` date. */
export function isoWeek(date: string): { week: string; monday: string } {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const day = new Date(Date.UTC(y, m - 1, d));
  const dow = (day.getUTCDay() + 6) % 7; // Monday = 0
  const monday = new Date(day.getTime() - dow * 86_400_000);
  const thursday = new Date(monday.getTime() + 3 * 86_400_000);
  const jan1 = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  const n = Math.floor((thursday.getTime() - jan1) / (7 * 86_400_000)) + 1;
  return { week: `${thursday.getUTCFullYear()}-W${String(n).padStart(2, '0')}`, monday: monday.toISOString().slice(0, 10) };
}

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

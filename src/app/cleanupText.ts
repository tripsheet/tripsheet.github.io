// STO-15 (design 0051): the texts of the advanced cleanup's check and result. Plain text; every number is ours, file names are untrusted
// text and only ever placed in a string that React renders as text (CLAUDE.md rule 7).
import { TRIPS_MISSING } from '../core/answer-words';
import type { CleanupChanges, YearFigures } from '../core/cleanup';
import type { SourceKind } from '../storage/vault';
import type { CleanupAction, CleanupSummary, Named } from '../worker/cleanup';
import { confirmHistoryText } from './HistoryPanel';
import { longDate, mi, plural, usd } from './reportText';

export const bytesText = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

const KIND_TEXT: Record<'all' | SourceKind, string> = { all: 'all data', timeline: 'Timeline data', doordash: 'DoorDash data', dashcam: 'dashcam data', sms: 'texts', card: 'card statements', gpay: 'Google Pay data' };
const names = (list: readonly Named[]): string => list.map((n) => n.fileName).join(', ');
const answerWord = (a: 'explained' | 'computed'): string => (a === 'explained' ? 'the difference is explained' : TRIPS_MISSING);
const day = (ms: number, timeZone: string): string => new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'short', day: 'numeric' }).format(ms);

/** The figures of one year that differ, "before → after", in Q6's order (D-74 (6)). */
export function yearLine(year: number, b: YearFigures, a: YearFigures): string {
  const parts: string[] = [];
  if (Math.abs(b.businessMiles - a.businessMiles) > 1e-6) parts.push(`business miles ${mi(b.businessMiles)} → ${mi(a.businessMiles)}`);
  if (Math.abs(b.deduction - a.deduction) > 1e-6) parts.push(`deduction ${usd(b.deduction)} → ${usd(a.deduction)}`);
  const cars = new Map<string, { name: string; before: number | null; after: number | null }>();
  for (const v of b.vehicleMiles) cars.set(v.vehicle, { name: v.name, before: v.miles, after: null });
  for (const v of a.vehicleMiles) cars.set(v.vehicle, { name: v.name, before: cars.get(v.vehicle)?.before ?? null, after: v.miles });
  for (const c of cars.values()) if (c.before === null || c.after === null || Math.abs(c.before - c.after) > 1e-6) parts.push(`${c.name} miles ${c.before === null ? 'none' : mi(c.before)} → ${c.after === null ? 'none' : mi(c.after)}`);
  if (b.adjustedMiles !== a.adjustedMiles && (b.adjustedMiles === null || a.adjustedMiles === null || Math.abs(b.adjustedMiles - a.adjustedMiles) > 1e-6)) {
    parts.push(`odometer-adjusted miles ${b.adjustedMiles === null ? 'none' : mi(b.adjustedMiles)} → ${a.adjustedMiles === null ? 'none' : mi(a.adjustedMiles)}`);
  }
  if (b.reviewItems !== a.reviewItems) parts.push(`trips in review ${b.reviewItems} → ${a.reviewItems}`);
  if (parts.length === 0 && Math.abs(b.driveMiles - a.driveMiles) > 1e-6) parts.push(`drive miles ${mi(b.driveMiles)} → ${mi(a.driveMiles)}`);
  return `${year}: ${parts.join('; ')}.`;
}

/** STO-15 (b): the "what changes" part, one line per changed year and one for the days outside the removed dates. `outside` is false for a file or the facts. */
export function changeLines(c: CleanupChanges, outside: boolean): string[] {
  const lines: string[] = [];
  if (c.years.length === 0) lines.push('No yearly figure changes.');
  else { lines.push('This changes your results:'); for (const y of c.years) lines.push(yearLine(y.year, y.before, y.after)); }
  if (c.daysChanged.length > 0) {
    const shown = c.daysChanged.slice(0, 10).map(longDate).join(', ');
    lines.push(`${outside ? 'Days outside these dates that change' : 'Days that change'}: ${shown}${c.daysChanged.length > 10 ? ` and ${c.daysChanged.length - 10} more` : ''}.`);
  } else if (outside) lines.push('Results outside these dates stay the same.');
  return lines;
}

/** The headline of the check, and the sentences about what it does; the changes follow in `changeLines`. */
export function cleanupIntro(action: CleanupAction, c: CleanupSummary): string[] {
  if (c.mode === 'oldest' && c.date !== null) {
    return [confirmHistoryText({ year: Number(c.date.slice(0, 4)), date: c.date, frees: c.frees, cut: c.cut.length, removed: c.removed.length })];
  }
  const out: string[] = [];
  const free = `Frees about ${bytesText(c.frees)}.`;
  const files = [c.removed.length > 0 ? `Removed: ${plural(c.removed.length, 'file')} (${names(c.removed)}).` : '', c.cut.length > 0 ? `Cut: ${plural(c.cut.length, 'file')} (${names(c.cut)}).` : ''].filter((x) => x !== '');
  if ('file' in action) out.push(`Remove ${names(c.removed)} from this browser? ${free} Importing it again stores it again.`);
  else if ('facts' in action) {
    out.push(`Remove the ${plural(c.facts, 'fact')} kept from the history you removed earlier? They stand in for the removed data in your results, so some figures may change. ${free}`);
  } else {
    const { from, to } = action.range;
    out.push(`Remove ${KIND_TEXT[action.kinds]} from ${longDate(from)} to ${longDate(to)}? ${files.join(' ')} ${free}`.replace('  ', ' '));
    out.push('This sets no history cutoff: importing a file that holds these dates again brings them back.');
    if (c.readings > 0) out.push(`Also removed: ${plural(c.readings, 'odometer reading')}.`);
    for (const a of c.answers) out.push(`Your answer '${answerWord(a.answer)}' on ${day(a.from, c.timeZone)} to ${day(a.to, c.timeZone)} is removed with this reading.`);
    if (c.held.length > 0) out.push(`Kept whole, because a clock period in review or with your clock answer is in them: ${names(c.held)}.`);
  }
  return out;
}

/** The whole check as paragraphs, ending with what cannot be undone. */
export function cleanupParagraphs(action: CleanupAction, c: CleanupSummary): string[] {
  return [
    ...cleanupIntro(action, c),
    ...(c.mode === 'oldest' ? [] : changeLines(c.changes, 'range' in action)),
    ...(c.mode === 'oldest' ? changeLines(c.changes, false) : []),
    'This cannot be undone: download a full backup first if you may need this data.',
  ];
}

/** The line shown after a cleanup ran. */
export function cleanupDone(c: CleanupSummary): string {
  const bits = [c.removed.length > 0 ? `Removed ${plural(c.removed.length, 'file')}.` : '', c.cut.length > 0 ? `Cut ${plural(c.cut.length, 'file')}.` : '',
    c.readings > 0 ? `Removed ${plural(c.readings, 'odometer reading')}.` : '', c.facts > 0 ? `Removed ${plural(c.facts, 'kept fact')}.` : ''].filter((x) => x !== '');
  return `${bits.join(' ')} Freed about ${bytesText(c.frees)}.`.trim();
}

// The texts every review item shares on the Review page and in the day view (design 0068, 5.1; REV-05, REV-06, REV-09). Pure, so Node tests run them.
// Returns plain text; the screen renders it as React text only (CLAUDE.md rule 7).
import { STATEMENT_RULES } from '../core/answer-words';
import { distanceText } from '../core/geo';
import { isDroveRule } from '../core/drove';
import { dateFormat } from '../core/time';
import type { Offer, QueueItem, RefuelNear, RefuelsAround, StoredAnswer } from '../worker/protocol';

type Asked = Pick<QueueItem, 'key' | 'clock'>;

/**
 * REV-05: the local date and time a review item starts with, "Tue, Mar 3, 14:02 - 14:20". The year shows when it is not the year of the
 * results (`computedAt`). A clock item (SRC-06 e) says that its time is not confirmed; a time no date can hold shows as text.
 */
export function itemWhen({ key, clock }: Asked, timeZone: string, computedAt: number): string {
  const valid = (ms: number): boolean => Number.isFinite(new Date(ms).getTime());
  const note = clock === undefined ? '' : ' (camera clock not confirmed)';
  if (!valid(key.start) || !valid(key.end)) return `An impossible date${note}`;
  const year = (ms: number): string => dateFormat('en-US', { timeZone, year: 'numeric' }).format(ms);
  const withYear = [key.start, key.end].some((ms) => year(ms) !== year(computedAt));
  const date = (ms: number): string => dateFormat('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } as const : {}) }).format(ms);
  const time = (ms: number): string => dateFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
  const from = `${date(key.start)}, ${time(key.start)}`;
  if (Math.floor(key.start / 60_000) === Math.floor(key.end / 60_000)) return `${from}${note}`;
  return `${from} - ${date(key.end) === date(key.start) ? '' : `${date(key.end)}, `}${time(key.end)}${note}`;
}

/** LOC-04 (b): one line of the refuels around a stop; `at` names the stop to open, null on a line about none. */
export interface AroundLine { at: { when: string; day: string | null; seq: number } | null; text: string }
/** LOC-04 (b): the refuels around the stop of "Did you refuel here?", in time order; a date shows its year when that is not the year of the stop (`asked`). */
export function aroundLines({ before, after }: RefuelsAround, timeZone: string, asked: number): AroundLine[] {
  const line = (n: RefuelNear, what: string, side: string): AroundLine => {
    const far = n.miles < 1 ? (n.unknown ? `miles ${side} not known` : `less than 1 mi ${side}`) : `${n.unknown ? 'at least ' : ''}${Math.round(n.miles).toLocaleString('en-US')} mi ${side}`;
    return { at: { when: itemWhen({ key: n }, timeZone, asked), day: n.day, seq: n.seq }, text: `${far}, ${what}` };
  };
  const sides = ([[before, 'before'], [after, 'after']] as const).map(([s, word]): AroundLine[] => {
    // A visit's two times are its first and last payment; one time says enough.
    const known = s.known === null ? { at: null, text: `No known refuel ${word} this stop` }
      : line({ ...s.known, end: s.known.start }, `refueled (${[...(s.known.paid ? ['fuel payment'] : []), ...(s.known.confirmed ? ['your answer'] : [])].join(' and ')})`, word);
    const more = s.more === 0 ? [] : [{ at: null, text: `${s.more} more not confirmed, farther ${word}` }];
    const unread = s.unread ? [{ at: null, text: `Some stops ${word} are not checked for gas stations yet` }] : [];
    const maybe = s.maybe.map((m) => line(m, `not confirmed${m.station === null ? '' : `, near ${m.station}`}`, word));
    return word === 'before' ? [known, ...unread, ...more, ...maybe] : [...maybe, ...more, ...unread, known];
  });
  return sides.flat();
}

/** REV-09 (g): an item where nothing can be chosen is a statement; the SRC-06 clock item is a question. */
const isStatement = (r: { rule: string; clock?: unknown }): boolean => STATEMENT_RULES.includes(r.rule) && r.clock === undefined;
/** REV-05: the "Why" line that names the rule behind the question or statement above it. */
export const askedBy = (r: { rule: string; clock?: unknown }): string => `${r.rule}: ${isStatement(r) ? 'says this' : 'asks this question'}`;
/** The same on a day-view row, whose one "Why" covers every question of the row. */
export const askedOnRow = (r: { rule: string; question: string; clock?: unknown }): string => `${r.rule}: ${isStatement(r) ? 'says' : 'asks'} "${r.question}"`;

/** REV-05, REV-09: the button that removes the stored answer the question names; null where the button must name the answer itself. */
export const undoText = ({ rule, offers, undo }: Pick<QueueItem, 'rule' | 'offers' | 'undo'>): string | null =>
  (rule === 'VEH-09' && offers.length === 0 ? 'Remove the old answer' : rule === 'CLS-13' ? (offers.length === 0 ? 'Forget the old answer' : 'No, forget the old answer (the app decides the category)') : rule === 'REV-07' ? 'Remove my answer' : rule === 'SEG-12' ? 'Remove this answer' : isDroveRule(rule) ? 'Remove my answer' : rule === 'DIST-09' ? (undo.some((u) => (u.value as { keep?: true }).keep) ? 'Remove the old answer' : 'Remove the old road distance') : null);

/** STO-16 (e): the item's Undo buttons without the answer that waits on it, which shows its own Undo. */
export const otherUndo = ({ undo, answered }: Pick<QueueItem, 'undo' | 'answered'>): QueueItem['undo'] =>
  undo.filter((u) => u.kind !== answered?.kind || u.key !== answered.key);
/** VEH-09: the link to the first drive of an interval, in the day view's form (dayHash.ts); the work days when no day shows one. */
export const drivesLink = (check: NonNullable<QueueItem['check']> | null): string => (check === null ? '#days' : `#days/${encodeURIComponent(check.day)}/${check.seq}`);

/** REV-06: whether this offer has the mark "suggested"; none has it on an item with an answer waiting (STO-16 e). */
export const isSuggested = (item: Pick<QueueItem, 'approve' | 'answered'>, o: Offer): boolean =>
  item.approve !== null && item.answered === null && o.label === item.approve.label && o.kind === item.approve.kind;

/** REV-05: what Change under "Your answers" stores: the same range with the new choice. Kept facts (REV-07), the picked place (VEN-06) and the assistant's mark (STO-02) belong to the old one. */
export function changedValue(value: unknown, field: 'category' | 'answer', pick: string): unknown {
  const { keptFacts: _kept, venue: _venue, suggested: _mark, ...rest } = value as Record<string, unknown>;
  return { ...rest, [field]: pick };
}

/** What Undo of a stored answer sends: `put` and `remove`. */
export const undoRequest = (a: StoredAnswer): [{ kind: StoredAnswer['kind']; value: unknown }[], { kind: StoredAnswer['kind']; key: string }[]] =>
  (a.undo ? [a.undo.put, a.undo.remove] : [[], [{ kind: a.kind, key: a.key }]]);

// ---- DIST-04 (D-110, D-114; designs 0073, 0079): one answer for the drives whose distance questions a road check is not needed for. ----
/** The offers behind the button, each drive once: a drive with two distance questions has two items. */
export const lowOffers = (items: readonly Pick<QueueItem, 'low' | 'answered'>[]): Offer[] =>
  [...new Map(items.flatMap((i) => (i.answered === null ? i.low : [])).map((o) => { const v = o.value as { start: number; end: number }; return [`${v.start}/${v.end}`, o] as const; })).values()];
/** "12 drives (34.5 mi)": the count and the sum of the distances, of the items or of the saved answers. */
export const drivesText = (values: readonly { meters?: number }[]): string =>
  `${values.length} ${values.length === 1 ? 'drive' : 'drives'} (${distanceText(values.reduce((sum, v) => sum + (v.meters ?? 0), 0))})`;
/** The button, and its question before anything is saved. */
export const keepLowText = (values: readonly { meters?: number }[]): string => `Keep the app's distance for ${values.length === 1 ? drivesText(values).replace('1 drive', 'this drive') : `these ${drivesText(values)}`}`;
export const keepLowQuestion = (values: readonly { meters?: number; closes?: unknown }[]): string => (values.some((v) => v.closes !== undefined)
  // `closes`: the distance is the road map's (DIST-12). No figure: design 0079, 5 measured only drives that DIST-04 asked about, which no longer ask (D-131).
  ? `${drivesText(values)}. These distances are estimates. Those from the road map are the fastest way near your recorded points. A single one can be much too long. A drive measured on the road map can be checked by road only while it asks about its distance, so check it before you keep it. `
  : `${drivesText(values)}: the app asks about the distance only because the route has too few recorded points. Where the dashcam could check such distances, they were too short, almost never too long, so keeping them may give some miles away. You can still check a drive by road afterwards. `)
  + 'A drive whose other questions are open stays out of the IRS log until you answer them. You can undo this.';
/** Its one line under "Your answers". */
export const keptLowText = (values: readonly { meters?: number }[]): string => `Keep the app's distance, without a road check: ${drivesText(values)}`;
/** REV-05, STO-02: the local date an answer was last saved, or the first and last date of several; nothing when no date is known. */
export function savedNote(answers: readonly Pick<StoredAnswer, 'savedAt'>[], timeZone: string): string {
  const times = answers.flatMap((a) => (a.savedAt === undefined ? [] : [a.savedAt])).sort((a, b) => a - b);
  if (times.length === 0) return '';
  const date = dateFormat('en-US', { timeZone, dateStyle: 'medium' });
  const first = date.format(times[0]!), last = date.format(times[times.length - 1]!);
  return ` Saved ${first === last ? first : `${first} to ${last}`}.`;
}
/** Whether a saved answer belongs in that line; one that is not used now has a row and an Undo of its own. */
export const isKeptLow = (a: Pick<StoredAnswer, 'kind' | 'value' | 'unused'>): boolean => a.kind === 'kept' && (a.value as { rule?: string }).rule === 'DIST-04' && a.unused !== true;

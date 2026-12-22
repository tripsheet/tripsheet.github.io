// REV-05 (design 0066): the row each saved SEG-12 and SRC-07 answer acts on, read from the final timeline. It changes no item.
import type { Item, Trip } from './segment';
import type { ConflictStretch, TimeRange } from './timeline';

/** SEG-12: where the build applied an answer: the time it decided, and what it made there (a trip of a mode, or the stop that stays). */
export interface AnswerSpan extends TimeRange { answer: TimeRange; made: Trip['mode'] | 'stop' }
/** `start` and `end` are the answer's own range, its vault key (STO-02); `seq` is the item it is shown on. */
export interface AnswerRow extends TimeRange { kind: 'drives' | 'stretches'; seq: number }

/**
 * REV-05: one row per applied answer. SEG-12: the first item of the kind the answer made that shares time with a span of it, else
 * (SEG-05 absorbed that trip) the first item there. SRC-07: the stretch's first drive, else its first item, as its open item.
 */
export function answerRows(items: readonly Item[], spans: readonly AnswerSpan[], stretches: readonly ConflictStretch[]): AnswerRow[] {
  const rows = new Map<string, AnswerRow>();
  const place = (kind: AnswerRow['kind'], answer: TimeRange, at: TimeRange, made: AnswerSpan['made']): void => {
    const over = (it: Item): boolean => it.start < at.end && it.end > at.start;
    const own = items.findIndex((it) => over(it) && (it.kind === 'stop' ? 'stop' : it.mode) === made);
    const seq = own >= 0 ? own : items.findIndex(over);
    const key = `${kind}/${answer.start}/${answer.end}`;
    if (seq >= 0 && seq < (rows.get(key)?.seq ?? Infinity)) rows.set(key, { kind, start: answer.start, end: answer.end, seq });
  };
  for (const s of spans) place('drives', s.answer, s, s.made);
  for (const s of stretches) if (s.answer !== undefined) place('stretches', s.answer, s, 'drive');
  return [...rows.values()];
}

// REV-05 (design 0066): the row each saved SEG-12 and SRC-07 answer acts on, read from the final timeline. It changes no item.
import type { Item, Trip } from './segment';
import type { ConflictStretch, TimeRange } from './timeline';

/** SEG-12: where the build applied an answer: the time it decided, and what it made there (a trip of a mode, or the stop that stays). */
export interface AnswerSpan extends TimeRange { answer: TimeRange; made: Trip['mode'] | 'stop' }
/** `start` and `end` are the answer's own range, its vault key (STO-02); `seq` is the item it is shown on. */
export interface AnswerRow extends TimeRange { kind: 'drives' | 'stretches'; seq: number }

/**
 * REV-05: one row per applied answer. SEG-12: the first item of the kind the answer made that shares time with any span of it; with none
 * (SEG-05 absorbed the trip, or VEH-03 changed its mode), the first trip there after an answer that made one, else the first item.
 * SRC-07: the stretch's first drive, else its first item, as its open item.
 */
export function answerRows(items: readonly Item[], spans: readonly AnswerSpan[], stretches: readonly ConflictStretch[]): AnswerRow[] {
  const rows = new Map<string, AnswerRow & { rank: number }>();
  const place = (kind: AnswerRow['kind'], answer: TimeRange, at: TimeRange, made: AnswerSpan['made']): void => {
    const over = (it: Item): boolean => it.start < at.end && it.end > at.start;
    // Best first. A worse match in an early span never beats a better one in a later span of the same answer.
    const tests: ((it: Item) => boolean)[] = [(it) => (it.kind === 'stop' ? 'stop' : it.mode) === made, (it) => kind === 'drives' && made !== 'stop' && it.kind === 'trip', () => true];
    const seqs = tests.map((t) => items.findIndex((it) => over(it) && t(it)));
    const rank = seqs.findIndex((x) => x >= 0);
    if (rank < 0) return;
    const seq = seqs[rank]!;
    const key = `${kind}/${answer.start}/${answer.end}`;
    const old = rows.get(key);
    if (old === undefined || rank < old.rank || (rank === old.rank && seq < old.seq)) rows.set(key, { kind, start: answer.start, end: answer.end, seq, rank });
  };
  for (const s of spans) place('drives', s.answer, s, s.made);
  for (const s of stretches) if (s.answer !== undefined) place('stretches', s.answer, s, 'drive');
  return [...rows.values()].map(({ rank: _rank, ...row }) => row);
}

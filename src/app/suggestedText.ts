// D-86 (4), STO-02 (design 0064, 4.3): the words of an answer saved with the mark `suggested`. The IRS log never shows it.
// Returns plain text; the screen renders it as React text only (CLAUDE.md rule 7).
import type { QueueItem, StoredAnswer } from '../worker/protocol';
import { describe } from './ItemAnswers';

const FOLLOWED = 'You gave this answer after the assistant suggested it';
const isMarked = (a: Pick<StoredAnswer, 'value'>): boolean => (a.value as { suggested?: true }).suggested === true;

/** Beside a saved answer that has no "Why" of its own ("Your answers", the day's Flex blocks); nothing for one without the mark. */
export const suggestedNote = (a: Pick<StoredAnswer, 'value'>): string => (isMarked(a) ? ` ${FOLLOWED}.` : '');

/** The same for the one line that covers many answers (DIST-04). */
export function suggestedCount(answers: readonly Pick<StoredAnswer, 'value'>[]): string {
  const n = answers.filter(isMarked).length;
  return n === 0 ? '' : answers.length === 1 ? ` ${FOLLOWED}.` : ` You gave ${n} of these ${answers.length} answers after the assistant suggested ${n === 1 ? 'it' : 'them'}.`;
}

/** The stored answers a review item shows. */
export const itemStored = (q: Pick<QueueItem, 'answered' | 'undo' | 'lost'>): StoredAnswer[] =>
  [q.answered, ...q.undo, q.lost].filter((a) => a !== null && a !== undefined);

/** The "Why" lines of a row or an item for the marked answers it shows, each once and named, since a row can show several. */
export function suggestedWhy(shown: readonly StoredAnswer[], timeZone: string, vehicles: readonly { id: string; name: string }[]): string[] {
  const one = new Map(shown.filter(isMarked).map((a) => [`${a.kind}/${a.key}`, a]));
  return [...one.values()].map((a) => `${FOLLOWED}: ${describe(a, timeZone, vehicles)}`);
}

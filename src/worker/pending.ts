// STO-16 (e): which stored answers the working DB's run did not read ("not applied yet"). Pure of the browser.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { PIPELINE_ANSWER_KINDS } from '../storage/vault';
import { readApplied } from '../storage/work';
import type { StoredAnswer, WorkDayDetail } from './protocol';

/** The rows the working DB's run read, by kind, key and the text re-serialized from the stored one, so the form of the stored text does not matter. */
export type AppliedSet = ReadonlySet<string>;
const idOf = (kind: string, key: string, value: unknown): string => `${kind}\u0000${key}\u0000${JSON.stringify(value)}`;

/** STO-16: an empty set when the working DB has no record (every answer then reads as not applied yet). */
export function readAppliedSet(work: Database): AppliedSet {
  return new Set((readApplied(work) ?? []).map(([kind, key, json]) => idOf(kind, key, JSON.parse(json))));
}

/** STO-16 (e): whether a stored answer is not applied yet. Kinds the pipeline never reads (odometer interval answers) never are. */
export const isUnapplied = (applied: AppliedSet, a: { kind: string; key: string; value: unknown }): boolean =>
  (PIPELINE_ANSWER_KINDS as readonly string[]).includes(a.kind) && !applied.has(idOf(a.kind, a.key, a.value));

/** The answer with `pending` set when it is not applied yet. */
export const marked = <T extends Omit<StoredAnswer, 'pending'>>(applied: AppliedSet, a: T): T | (T & { pending: true }) =>
  isUnapplied(applied, a) ? { ...a, pending: true } : a;

/** STO-16 (e): marks every stored answer of a day's detail that is not applied yet, on its row's control, in place (the detail is built fresh for each read). */
export function markDay(d: WorkDayDetail, applied: AppliedSet): WorkDayDetail {
  const mark = (a: StoredAnswer): StoredAnswer => marked(applied, a);
  const marks = d.marks.map(mark);
  const rows = <T>(o: Record<number, T>, f: (v: T) => T): Record<number, T> => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]));
  return {
    ...d, marks,
    vehicleRows: rows(d.vehicleRows, (r) => (r.answer === null ? r : { ...r, answer: { ...r.answer, stored: mark(r.answer.stored) } })),
    categoryRows: rows(d.categoryRows, (r) => (r.answer === null ? r : { ...r, answer: { ...r.answer, stored: mark(r.answer.stored) } })),
    undoRows: rows(d.undoRows, (l) => l.map(mark)),
    stopAnswerRows: rows(d.stopAnswerRows, (r) => ({ ...r, answers: r.answers.map(mark) })),
    placeRows: rows(d.placeRows, (r) => (r.placed === null ? r : { ...r, placed: mark(r.placed) })),
    roadRows: rows(d.roadRows, (r) => (r.answer === null ? r : { ...r, answer: mark(r.answer) })),
  };
}

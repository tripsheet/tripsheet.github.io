// AI-04 (design 0064, 5.3): what the panel says before a suggested answer is accepted: whether it can add miles, and what Undo does not bring back.
// Pure; the texts are rendered as React text only (CLAUDE.md rule 7).
import { lostAnswers, replacedCategories, supersededVehicles } from '../core/replaced';
import type { PlaceLabel } from '../core/places';
import type { Item } from '../core/segment';
import { offerId } from '../ai/pack';
import { answerKey, type AnswerTypes } from '../storage/vault';
import type { Offer, QueueItem, StoredAnswer, WorkDayDetail } from '../worker/protocol';
import { gasExclusions, opposites, replacedLows, sameHome, stopExclusions, widenCancelled, type Put } from '../worker/replaced';
import { keptNote } from './ItemAnswers';

/** The question's work day: its detail and the seq of its first item; null for a question outside every work day. */
export interface NoteDay { detail: Pick<WorkDayDetail, 'items' | 'earlier' | 'next'>; first: number }
type Range = { start: number; end: number };
const rangeOf = (v: unknown): Range => v as Range;

/** The stored answers that saving this offer deletes or overwrites, by the same code as the save (`applyAnswer`, src/worker/queue.ts); `lost`: one of them is a category answer that matches no drive now. */
export function replacedBy(offer: Offer, item: QueueItem, day: NoteDay | null, answers: readonly StoredAnswer[]): { answers: StoredAnswer[]; lost: boolean } {
  const items = day === null ? [] : [...day.detail.earlier, ...day.detail.items, ...(day.detail.next === null ? [] : [day.detail.next])]; // the stop at either edge has its drive
  const of = (kind: string): StoredAnswer[] => answers.filter((a) => a.kind === kind);
  const put: Put[] = [{ kind: offer.kind, value: offer.value as Record<string, unknown> }];
  widenCancelled(items, put);
  const { kind, value } = put[0]!;
  const key = kind === 'labels' ? null : answerKey(kind, value as unknown as AnswerTypes[typeof kind]); // a home label has no id yet
  const byKey = [{ kind, key }, ...stopExclusions(items, answers, put), ...gasExclusions(answers, put), ...(offer.remove ?? [])];
  const all = [
    ...answers.filter((a) => byKey.some((r) => r.kind === a.kind && r.key === a.key)),
    ...(kind === 'categories' ? replacedCategories(of('categories'), items, [rangeOf(value)]) : []),
    ...(kind === 'tripVehicles' ? supersededVehicles(of('tripVehicles'), items.filter((it) => it.kind === 'trip' && it.mode !== 'walk'), rangeOf(value)) : []),
    ...(kind === 'labels' && value.kind === 'home' ? sameHome(answers, value as unknown as PlaceLabel) : []),
    ...opposites(answers, put), ...replacedLows(answers, put),
    ...(kind === 'kept' && value.drove !== undefined ? item.undo.filter((a) => a.kind === 'kept') : []), // design 0071: one answer about one movement
  ];
  const same = offerId({ ...offer, value }); // "Yes, keep" and the same answer again replace nothing
  const out = [...new Map(all.filter((a) => offerId({ ...a, ...(offer.remove ? { remove: offer.remove } : {}) }) !== same).map((a) => [`${a.kind}/${a.key}`, a])).values()];
  return { answers: out, lost: lostAnswers(out.filter((a) => a.kind === 'categories'), items).length > 0 };
}

/** The rules whose plain `kept` answer on a stop closes the question and changes nothing else (REV-08, LOC-04 d, FLX-02 "No"). */
const CLOSES_ONLY: ReadonlySet<string> = new Set(['EVT-02', 'EVT-06', 'EVT-07', 'SEG-05', 'SEG-07', 'SEG-08', 'SRC-06', 'LOC-04', 'FLX-02']);
/** The questions about an old category answer: saving a new one can delete it, which can release other drives it was asking about (CLS-13). */
const OLD_ANSWER: ReadonlySet<string> = new Set(['CLS-13', 'REV-07']);

/**
 * AI-04: whether to say "This answer can add deductible miles". Everything can, an unknown kind too, except two answers known to add none:
 * "Personal" on a drive with no question about an old answer, and an answer on a stop that only closes the question. On a trip closing it can
 * count the trip (OUT-05).
 */
export function canAddMiles(offer: Offer, item: QueueItem, day: NoteDay | null, queue: readonly QueueItem[], replaced: { answers: readonly StoredAnswer[] }): boolean {
  const carrier: Item | undefined = day === null || item.seq === null ? undefined : day.detail.items[item.seq - day.first];
  if (carrier === undefined || offer.remove !== undefined || offer.also !== undefined) return true;
  const v = offer.value as Record<string, unknown>;
  if (offer.kind === 'categories' && v.category === 'personal' && carrier.kind === 'trip') {
    const old = queue.some((q) => OLD_ANSWER.has(q.rule) && q.key.start < item.key.end && q.key.end > item.key.start);
    return old || OLD_ANSWER.has(item.rule) || carrier.reviews.some((r) => OLD_ANSWER.has(r.rule)) || replaced.answers.length > 0;
  }
  return !(offer.kind === 'kept' && carrier.kind === 'stop' && CLOSES_ONLY.has(String(v.rule)) && Object.keys(v).every((k) => ['rule', 'start', 'end', 'position'].includes(k)));
}

export const MILES_LINE = 'This answer can add deductible miles.';
/** AI-04: the lines above Accept, in this order. `describe` names a stored answer (ItemAnswers). */
export function beforeAccept(offer: Offer, item: QueueItem, day: NoteDay | null, queue: { items: readonly QueueItem[]; answers: readonly StoredAnswer[]; vehicles: readonly { id: string; name: string }[] }, describe: (a: StoredAnswer) => string): string[] {
  const replaced = replacedBy(offer, item, day, queue.answers);
  const dates = keptNote({ kind: offer.kind, key: '', value: offer.value, day: null }, queue.vehicles);
  return [
    ...(canAddMiles(offer, item, day, queue.items, replaced) ? [MILES_LINE] : []),
    ...replaced.answers.map((a) => `It replaces your saved answer, and Undo may not bring that back: ${describe(a)}`),
    ...(replaced.lost ? ['Other drives that waited on that old answer may then be counted.'] : []),
    ...(offer.kind === 'tripVehicles' && dates !== null ? [`It can add the dates of these drives to that vehicle's in-use periods. ${dates}`] : []),
    ...(offer.kind === 'clock' && (offer.value as { offsetMs: unknown }).offsetMs !== null ? ['The assistant did not see the clock offset itself.'] : []),
  ];
}

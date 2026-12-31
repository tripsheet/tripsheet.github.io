// AI-04 (design 0064, 5.3): the assistant's suggestions that wait for the user, shared by the panel and the pages through this small store.
// A suggestion only ever holds the app's own current offer (AI-03); the reply's words are not kept here.
import { useSyncExternalStore } from 'react';
import { offerId } from '../ai/pack';
import type { AnswerKind } from '../storage/vault';
import type { Offer, QueueItem } from '../worker/protocol';

export interface Waiting { item: QueueItem; offer: Offer }
/** `computedAt`: the results the suggestions were checked against. `checking`: a reply is being checked against new lists, so which questions it answers is not known yet. */
export interface WaitingList { computedAt: number; list: readonly Waiting[]; checking?: true }

const NONE: WaitingList = { computedAt: 0, list: [] };
let now = NONE;
const listeners = new Set<() => void>();
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export function setWaiting(w: WaitingList): void {
  if (w.list.length === 0 && now === NONE) return;
  now = w.list.length === 0 ? NONE : w;
  for (const l of listeners) l();
}
/** Until the next `setWaiting` no answer has the app's own mark "suggested" (REV-06). */
export function holdAll(): void {
  if (now.checking) return;
  now = { ...now, checking: true };
  for (const l of listeners) l();
}
export const useWaiting = (): WaitingList => useSyncExternalStore(subscribe, () => now);

type Put = { kind: AnswerKind; value: unknown };
/**
 * What a tap on an offer sends, from the panel or a page. STO-02, D-86 (4): with the mark when the assistant suggested this very answer (a place
 * picked with it aside) and the suggestion still waits; another answer, and results the suggestion was not checked against, get none.
 */
export function offerRequest(o: Offer, computedAt: number, waiting: WaitingList = now): [Put[], NonNullable<Offer['remove']>] {
  const suggested = waiting.computedAt === computedAt && waiting.list.some((w) => offerId(w.offer) === offerId(o));
  const put = ({ kind, value }: Put): Put => ({ kind, value: suggested && kind === o.kind ? { ...(value as object), suggested: true } : value });
  return [[o, ...(o.also ?? [])].map(put), o.remove ?? []];
}

/**
 * REV-06: the items without the app's own mark "suggested" where a suggestion of the assistant waits: on the item itself, on a question the same answer would settle
 * (two questions on one drive), and on one of the same rule over the same time (FLX-02: a wider block answers both).
 */
export function withoutHeld(items: readonly QueueItem[], { list, checking }: WaitingList): readonly QueueItem[] {
  if (checking) return items.map((i) => (i.approve === null ? i : { ...i, approve: null }));
  if (list.length === 0) return items;
  const over = (a: QueueItem, b: QueueItem): boolean => a.rule === b.rule && a.key.start <= b.key.end && a.key.end >= b.key.start;
  return items.map((i) => {
    if (i.approve === null) return i;
    const id = offerId(i.approve);
    return list.some((w) => over(w.item, i) || w.item.offers.some((o) => offerId(o) === id)) ? { ...i, approve: null } : i;
  });
}

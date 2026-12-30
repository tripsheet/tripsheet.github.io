// Which controls of a day-view row a review item already covers (design 0045; REV-05, CLS-13, VEH-03).
import { CANCELLED_NAME, CANCELLED_ORDER, PERSONAL_NAME, WAITING, WAITING_NAME } from '../core/answer-words';

/** The per-trip control (category or vehicle) hides what a review item on the same row already offers: its buttons and its Undo of the same key. */
export function controlHidden(
  rowItems: readonly { offers: readonly { kind: string }[]; undo: readonly { kind: string; key: string }[] }[],
  kind: 'categories' | 'tripVehicles', answerKey: string | undefined,
): { showAnswer: boolean; showOffers: boolean } {
  return {
    showAnswer: !rowItems.some((q) => q.undo.some((u) => u.kind === kind && u.key === answerKey)),
    showOffers: !rowItems.some((q) => q.offers.some((o) => o.kind === kind)),
  };
}

/** A saved gas station answer: "Gas station" (LOC-04) and "Refueling" (CAN-07) store the same value, so the text holds both buttons' words. */
export const GAS_ANSWER = 'Gas station (refueling)';

/** The fields that tell the answers of one question apart; a picked place, kept facts and a stored id do not. */
const CHOICE = ['vehicle', 'category', 'answer', 'fileId', 'offsetMs', 'noStop', 'drove', 'waiting', 'cancelled', 'unsure'] as const;

/** REV-05, REV-09: a stored answer to the question that has these offers, in the words of its button; null when no button matches (a typed clock offset). */
export function buttonWords(offers: readonly { label: string; kind: string; value: unknown }[], a: { kind: string; value: unknown }): string | null {
  const field = (v: unknown, k: string): unknown => (v as Record<string, unknown>)[k];
  const match = offers.filter((o) => o.kind === a.kind && CHOICE.every((k) => field(o.value, k) === field(a.value, k)));
  // LOC-08: buttons that differ only in their stop are told apart by its time.
  return (match.find((o) => field(o.value, 'start') === field(a.value, 'start') && field(o.value, 'rule') === field(a.value, 'rule')) ?? match[0])?.label ?? null;
}

/** REV-05 (design 0066): a review item on the row already has the Undo of this saved answer (REV-07). */
export const undoHidden = (rowItems: readonly { undo: readonly { kind: string; key: string }[] }[], a: { kind: string; key: string }): boolean =>
  rowItems.some((q) => q.undo.some((u) => u.kind === a.kind && u.key === a.key));

/**
 * CAN-07, REV-05 (design 0050): what an unexplained stop's row says about the answer it follows. `personal` is the stop's own `Stop.personal`
 * (a "Personal stop" answer on a window with an order in hand is passed through as well). `outside`: a stop CAN-07 (a) does not cover (design 0070), where only a long personal stop changes a drive; not while CAN-07 (h) asks there again.
 * `back`: a stop where the car came back (SEG-11 d), which the log does not ignore.
 */
export function stopAnswerText(a: { kind: string; value: unknown }, personal: 'short' | 'long' | null, outside = false, back = false): string {
  if (a.kind === 'gas') return GAS_ANSWER;
  if (a.kind === 'categories') return CANCELLED_ORDER;
  const { waiting, cancelled } = a.value as { waiting?: boolean; cancelled?: boolean };
  if (outside && personal !== 'long') return `${waiting ? WAITING_NAME : cancelled ? CANCELLED_NAME : PERSONAL_NAME}: no drive changed`;
  if (cancelled === true) return `${CANCELLED_NAME}: saved, but it does not answer this stop now`;
  if (waiting === true) return back ? WAITING : `${WAITING}: ignored in the IRS log`;
  return personal === 'long' ? 'Personal stop: dash split here' : personal === 'short' ? (back ? 'Personal stop: the drives stay business' : 'Personal stop: ignored in the IRS log') : 'Personal stop: saved, but the question above stays open';
}

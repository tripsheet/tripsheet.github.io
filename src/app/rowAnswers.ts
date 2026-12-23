// Which controls of a day-view row a review item already covers (design 0045; REV-05, CLS-13, VEH-03).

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

/** REV-09 (issue #434): a vehicle answer not applied yet, in the words of its button; null for any other answer or when no button matches. */
export function buttonWords(offers: readonly { label: string; kind: string; value: unknown }[], a: { kind: string; value: unknown; pending?: true }): string | null {
  const vehicle = (v: unknown): unknown => (v as { vehicle?: unknown }).vehicle;
  if (a.kind !== 'tripVehicles' || a.pending !== true) return null;
  return offers.find((o) => o.kind === a.kind && vehicle(o.value) === vehicle(a.value))?.label ?? null;
}

/** REV-05 (design 0066): a review item on the row already has the Undo of this saved answer (REV-07). */
export const undoHidden = (rowItems: readonly { undo: readonly { kind: string; key: string }[] }[], a: { kind: string; key: string }): boolean =>
  rowItems.some((q) => q.undo.some((u) => u.kind === a.kind && u.key === a.key));

/**
 * CAN-07, REV-05 (design 0050): what an unexplained stop's row says about the answer it follows. `personal` is the stop's own `Stop.personal`
 * (a "Personal stop" answer on a window with an order in hand is passed through as well).
 */
export function stopAnswerText(a: { kind: string; value: unknown }, personal: 'short' | 'long' | null): string {
  if (a.kind === 'gas') return 'Refueling';
  if (a.kind === 'categories') return 'Cancelled order';
  if ((a.value as { waiting?: boolean }).waiting === true) return 'Waiting for the next order: ignored in the IRS log';
  return personal === 'long' ? 'Personal stop: dash split here' : personal === 'short' ? 'Personal stop: ignored in the IRS log' : 'Personal stop: saved, but the question above stays open';
}

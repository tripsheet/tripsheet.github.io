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

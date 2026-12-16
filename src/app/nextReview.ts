// The day view's "Next to review" (design 0045; REV-05): the position of the next open item, across days.
export interface Position { day: string; seq: number | null }

/**
 * REV-05: the first open item after `at` in work-day and row order (an item with no row, `seq` null, comes after the day's rows),
 * wrapping to the first; null when none is open. `at` is the selected row; a null `seq` is the day alone (the whole day counts, from its start);
 * `Infinity` is after all of the day's rows and its row-less items, so the next stop is the next day.
 * Items outside `dayKeys` (no work day, or hidden by the history cutoff) are ignored; items on one position count once.
 */
export function nextOpen(items: readonly { day: string | null; seq: number | null }[], dayKeys: readonly string[], at: Position): Position | null {
  const order = (p: Position): [number, number] => [dayKeys.indexOf(p.day), p.seq ?? Number.POSITIVE_INFINITY];
  const cmp = (a: [number, number], b: [number, number]): number => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
  const open = items.filter((i): i is Position => i.day !== null && dayKeys.includes(i.day))
    .sort((a, b) => cmp(order(a), order(b)))
    .filter((p, k, all) => k === 0 || cmp(order(all[k - 1]!), order(p)) !== 0);
  if (open.length === 0) return null;
  const here: [number, number] = at.seq === null ? [dayKeys.indexOf(at.day), Number.NEGATIVE_INFINITY] : order(at);
  return open.find((p) => cmp(order(p), here) > 0) ?? open[0]!;
}

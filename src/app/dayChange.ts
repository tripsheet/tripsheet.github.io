// STO-16 (f): what the day view does with the open day when a run ends and the results are new. Pure, so a test can check it.
import type { Item, Stop } from '../core/segment';

export const CHANGED_NOTICE = 'This day just changed: your latest changes were applied.';

interface Shown { first: number; items: readonly Item[]; next: Stop | null }

/**
 * The open day after a run: unchanged stops and trips (and the next day's opening stop) are replaced silently, and the selected row, the
 * Flex marking and the placing move with the day's first item (`shift`); anything else is replaced with the notice and the modes cleared.
 */
export function refreshDay(old: Shown, fresh: Shown): { silent: true; shift: number } | { silent: false } {
  return JSON.stringify([old.items, old.next]) === JSON.stringify([fresh.items, fresh.next]) ? { silent: true, shift: fresh.first - old.first } : { silent: false };
}

/**
 * STO-16 (f): the day that holds `at`, the end of the open day's opening stop (the time its key is named by), after a run: the day with `start <= at < end`, else the nearest
 * earlier one, else the first; null when there are no days. It can be the open day itself, or another one when the key no longer holds that time.
 */
export function dayAfterChange(at: number, days: readonly { key: string; start: number; end: number }[]): string | null {
  const holding = days.find((d) => d.start <= at && at < d.end);
  if (holding) return holding.key;
  const earlier = days.filter((d) => d.start <= at).at(-1);
  return (earlier ?? days[0])?.key ?? null;
}

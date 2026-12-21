// STO-16 (f): what the day view does with the open day when a run ends and the results are new. Pure, so a test can check it.
import type { Item, Stop } from '../core/segment';

export const CHANGED_NOTICE = 'This day just changed: your answers were applied.';

interface Shown { first: number; items: readonly Item[]; next: Stop | null }

/**
 * The open day after a run: unchanged stops and trips (and the next day's opening stop) are replaced silently, and the selected row, the
 * Flex marking and the placing move with the day's first item (`shift`); anything else is replaced with the notice and the modes cleared.
 */
export function refreshDay(old: Shown, fresh: Shown): { silent: true; shift: number } | { silent: false } {
  return JSON.stringify([old.items, old.next]) === JSON.stringify([fresh.items, fresh.next]) ? { silent: true, shift: fresh.first - old.first } : { silent: false };
}

/**
 * The open day's key is gone: the day that now holds its start. The index carries keys (the local date of the day's start, then a suffix
 * for a cut day) and no times, so this is the last day whose key is not after the old one, else the first day.
 */
export function dayAfterChange(oldKey: string, days: readonly { key: string }[]): string | null {
  if (days.length === 0) return null;
  const same = days.find((d) => d.key === oldKey);
  if (same) return same.key;
  const earlier = days.filter((d) => d.key <= oldKey).at(-1);
  return (earlier ?? days[0]!).key;
}

// FLX-01 (design 0036): the time range of a row selection in the day view. Pure.
import type { Item } from '../core/segment';

/**
 * The mark runs from the first selected stop's arrival to the last selected stop's departure.
 * A trip row at either end adds no time: its own start or end is a neighbouring stop's edge, which
 * would pull a zero-length stop into the block. Null when the selection holds no stop.
 */
export function markRange(items: readonly Item[], first: number, a: number | null, b: number | null): { start: number; end: number } | null {
  if (a === null) return null;
  const lo = Math.min(a, b ?? a), hi = Math.max(a, b ?? a);
  const stops = items.slice(lo - first, hi - first + 1).filter((it) => it.kind === 'stop');
  if (stops.length === 0) return null;
  return { start: stops[0]!.start, end: stops[stops.length - 1]!.end };
}

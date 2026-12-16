// Row colors of the work-day list (issue #223): a display aid only; categories, totals and review items do not change.
import { DEDUCTIBLE, type Category } from '../core/golden';
import type { Item } from '../core/segment';

export type RowColor = 'work' | 'commute' | 'personal' | null;

const COMMUTE: readonly Category[] = ['commute_to_dash', 'commute_from_dash', 'commute_to_flex', 'commute_from_flex', 'commute_accepted'];

/** A trip by the category its row shows (computed or the user's CLS-13 answer); the tax-year settings (OUT-12, OUT-13) are not applied. */
function tripColor(it: Item | undefined): RowColor {
  const c = it?.kind === 'trip' ? it.category?.value : undefined;
  if (c === undefined) return null;
  if (DEDUCTIBLE.includes(c)) return 'work';
  if (COMMUTE.includes(c)) return 'commute';
  return c === 'personal' ? 'personal' : null;
}

/** The color of row `i` of a day's items: a stop is work when it holds order events or both its trips are work. */
export function rowColor(items: readonly Item[], i: number): RowColor {
  const it = items[i]!;
  if (it.kind === 'trip') return tripColor(it);
  if (it.events.length > 0) return 'work';
  return tripColor(items[i - 1]) === 'work' && tripColor(items[i + 1]) === 'work' ? 'work' : null;
}

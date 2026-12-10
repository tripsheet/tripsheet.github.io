// Which trips may enter a report (design 0027; OUT-05, OUT-01, D-27). Pure.
import type { Distance, Inferred, Item, Trip } from './segment';
import type { Category } from './golden';

/** A trip that passed `clearDrive`: its category and distance are set. */
export type ClearDrive = Trip & { category: Inferred<Category>; distance: Distance };

/**
 * OUT-05, OUT-01, D-27: a drive trip with a category and a distance, not awaiting an answer, with no open review item.
 * The one test behind the day totals and the IRS log; a trip with an open item is never in it.
 */
export function clearDrive(it: Item): it is ClearDrive {
  return it.kind === 'trip' && it.mode === 'drive' && it.awaiting === null && it.reviews.length === 0
    && it.category !== null && it.distance !== null;
}

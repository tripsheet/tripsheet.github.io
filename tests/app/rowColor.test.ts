import { describe, expect, it } from 'vitest';
import { rowColor } from '../../src/app/rowColor';
import type { Item } from '../../src/core/segment';

const stop = (events = 0): Item => ({ kind: 'stop', events: Array.from({ length: events }, () => ({})) }) as unknown as Item;
const trip = (category: string | null): Item => ({ kind: 'trip', category: category === null ? null : { value: category } }) as unknown as Item;

describe('issue #223: row colors of the work-day list', () => {
  it('colors trips by category group', () => {
    const items = [trip('delivery'), trip('cancelled_order'), trip('commute_accepted'), trip('personal'), trip('unknown'), trip(null)];
    expect(items.map((_, i) => rowColor(items, i))).toEqual(['work', 'work', 'commute', 'personal', null, null]);
  });
  it('a stop is work with order events or between two work trips, else uncolored', () => {
    const items = [stop(), trip('commute_to_dash'), stop(1), trip('flex'), stop(), trip('flex'), stop(), trip('personal'), stop()];
    expect(items.map((_, i) => rowColor(items, i))).toEqual([null, 'commute', 'work', 'work', 'work', 'work', null, 'personal', null]);
  });
});

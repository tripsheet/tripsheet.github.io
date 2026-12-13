import { describe, expect, it } from 'vitest';
import { flexBlocks } from '../../src/core/classify';
import { markRange } from '../../src/app/flexMark';
import type { Item } from '../../src/core/segment';

const stop = (start: number, end: number): Item => ({ kind: 'stop', start, end, events: [], reviews: [] }) as unknown as Item;
const trip = (start: number, end: number): Item => ({ kind: 'trip', start, end, reviews: [] }) as unknown as Item;

describe('FLX-01: the range of a row selection (design 0036)', () => {
  // 0 stop, 1 trip, 2 zero-length stop, 3 trip, 4 stop, 5 trip, 6 stop
  const items = [stop(0, 10), trip(10, 20), stop(20, 20), trip(20, 30), stop(30, 40), trip(40, 50), stop(50, 60)];
  it('runs from the first stop\'s arrival to the last stop\'s departure, in either tap order', () => {
    expect(markRange(items, 0, 4, 6)).toEqual({ start: 30, end: 60 });
    expect(markRange(items, 0, 6, 4)).toEqual({ start: 30, end: 60 });
  });
  it('a trip row at the start does not pull in the zero-length stop before it', () => {
    const r = markRange(items, 0, 3, 4)!; // the trip after the zero-length stop, then a stop
    expect(r).toEqual({ start: 30, end: 40 });
    const blocks = flexBlocks(items as never, [r]);
    expect(blocks.map((b) => [b.first, b.last])).toEqual([[4, 4]]);
  });
  it('a trip row at the end adds nothing; a selection of trips only gives no range', () => {
    expect(markRange(items, 0, 4, 5)).toEqual({ start: 30, end: 40 });
    expect(markRange(items, 0, 1, 1)).toBeNull();
    expect(markRange(items, 0, null, null)).toBeNull();
  });
});

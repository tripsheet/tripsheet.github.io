// REV-05 (design 0045): the day view's "Next to review".
import { describe, expect, it } from 'vitest';
import { nextOpen } from '../../src/app/nextReview';

const KEYS = ['2026-01-05', '2026-01-06', '2026-01-07'];
const open = [
  { day: '2026-01-05', seq: 2 }, { day: '2026-01-05', seq: 6 }, { day: '2026-01-05', seq: null },
  { day: '2026-01-07', seq: 20 },
];

describe('nextOpen', () => {
  it('goes to the next row of the day, then the items with no row, then the next day with any', () => {
    expect(nextOpen(open, KEYS, { day: '2026-01-05', seq: 2 })).toEqual({ day: '2026-01-05', seq: 6 });
    expect(nextOpen(open, KEYS, { day: '2026-01-05', seq: 6 })).toEqual({ day: '2026-01-05', seq: null });
    expect(nextOpen(open, KEYS, { day: '2026-01-06', seq: 9 })).toEqual({ day: '2026-01-07', seq: 20 });
  });
  it('with no selected row the whole day counts from its start, and the selected row itself is skipped', () => {
    expect(nextOpen([{ day: '2026-01-05', seq: 1 }, { day: '2026-01-05', seq: 4 }], KEYS, { day: '2026-01-05', seq: null })).toEqual({ day: '2026-01-05', seq: 1 });
    expect(nextOpen([{ day: '2026-01-05', seq: 1 }, { day: '2026-01-05', seq: 4 }], KEYS, { day: '2026-01-05', seq: 1 })).toEqual({ day: '2026-01-05', seq: 4 });
  });
  it('wraps to the first open item after the last', () => {
    expect(nextOpen(open, KEYS, { day: '2026-01-07', seq: 20 })).toEqual({ day: '2026-01-05', seq: 2 });
  });
  it('two items on one row count once; none open gives null; items with no day or a hidden day are ignored', () => {
    expect(nextOpen([{ day: '2026-01-05', seq: 3 }, { day: '2026-01-05', seq: 3 }], KEYS, { day: '2026-01-05', seq: 3 })).toEqual({ day: '2026-01-05', seq: 3 });
    expect(nextOpen([], KEYS, { day: '2026-01-05', seq: 3 })).toBeNull();
    expect(nextOpen([{ day: null, seq: null }, { day: '2025-12-31', seq: 1 }], KEYS, { day: '2026-01-05', seq: 3 })).toBeNull();
    expect(nextOpen([{ day: null, seq: null }, { day: '2026-01-06', seq: 1 }], KEYS, { day: '2026-01-07', seq: 3 })).toEqual({ day: '2026-01-06', seq: 1 });
  });
  it('after the rows of a day (seq Infinity) the next stop is the next day, even when the day has row-less items', () => {
    const items = [{ day: '2026-01-05', seq: 2 }, { day: '2026-01-05', seq: null }, { day: '2026-01-06', seq: 4 }];
    expect(nextOpen(items, KEYS, { day: '2026-01-05', seq: Number.POSITIVE_INFINITY })).toEqual({ day: '2026-01-06', seq: 4 });
    expect(nextOpen(items, KEYS, { day: '2026-01-05', seq: 2 })).toEqual({ day: '2026-01-05', seq: null });
  });
  it('a day with only row-less items is visited once, then Next moves on', () => {
    const items = [{ day: '2026-01-05', seq: null }, { day: '2026-01-06', seq: 4 }];
    const first = nextOpen(items, KEYS, { day: '2026-01-05', seq: 0 });
    expect(first).toEqual({ day: '2026-01-05', seq: null });
    expect(nextOpen(items, KEYS, { day: first!.day, seq: Number.POSITIVE_INFINITY })).toEqual({ day: '2026-01-06', seq: 4 });
  });
});

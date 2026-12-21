// STO-16 (f): what the open day does when a run brings new results.
import { describe, expect, it } from 'vitest';
import type { Item, Stop } from '../../src/core/segment';
import { dayAfterChange, refreshDay } from '../../src/app/dayChange';

const stop = (start: number, end: number): Stop => ({ kind: 'stop', start, end, type: { value: 'venue', confidence: 1, evidence: [], place: null }, events: [], reviews: [], confidence: 1, evidence: [] }) as unknown as Stop;
const trip = (start: number, end: number, category: string): Item => ({ kind: 'trip', start, end, mode: 'drive', category: { value: category, confidence: 1, evidence: [] }, reviews: [], confidence: 1, evidence: [] }) as unknown as Item;
const day = (first: number, category = 'delivery', next: Stop | null = stop(300, 400)) => ({ first, items: [stop(0, 100), trip(100, 200, category), stop(200, 300)] as Item[], next });

describe('refreshDay', () => {
  it('unchanged items and next day opening: silent, with the shift of the first seq (an earlier day gained rows)', () => {
    expect(refreshDay(day(10), day(10))).toEqual({ silent: true, shift: 0 });
    expect(refreshDay(day(10), day(14))).toEqual({ silent: true, shift: 4 });
    expect(refreshDay(day(10), day(7))).toEqual({ silent: true, shift: -3 });
  });
  it('a changed trip, or a changed opening stop of the next day, is a change with the notice', () => {
    expect(refreshDay(day(10), day(10, 'personal'))).toEqual({ silent: false });
    expect(refreshDay(day(10), day(10, 'delivery', stop(300, 500)))).toEqual({ silent: false });
    expect(refreshDay(day(10), day(10, 'delivery', null))).toEqual({ silent: false });
  });
});

describe('dayAfterChange', () => {
  const days = [{ key: '2026-01-05', start: 100, end: 200 }, { key: '2026-01-07', start: 300, end: 400 }, { key: '2026-01-09', start: 500, end: 600 }];
  it('the day holding the open day\'s opening stop end: its own, or another when the key no longer holds it', () => {
    expect(dayAfterChange(350, days)).toBe('2026-01-07');
    expect(dayAfterChange(100, [{ key: '2026-01-05b', start: 50, end: 250 }])).toBe('2026-01-05b');
    expect(dayAfterChange(350, [{ key: '2026-01-07', start: 380, end: 400 }, { key: '2026-01-06', start: 200, end: 380 }])).toBe('2026-01-06');
  });
  it('an answer on the previous day pushes this day\'s opening stop start later: the probe by its end stays on this day', () => {
    // Open day D: opening stop 300-400. After the run the previous day's last trip ends at 350, so D now starts at 350.
    const after = [{ key: '2026-01-06', start: 100, end: 350 }, { key: '2026-01-07', start: 350, end: 600 }];
    expect(dayAfterChange(400, after)).toBe('2026-01-07');
  });
  it('no day holds it: the nearest earlier day, else the first', () => {
    expect(dayAfterChange(450, days)).toBe('2026-01-07');
    expect(dayAfterChange(10, days)).toBe('2026-01-05');
  });
  it('no days: nothing to open', () => { expect(dayAfterChange(1, [])).toBeNull(); });
});

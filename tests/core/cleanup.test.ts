// STO-15 (design 0051): cleanupChanges lists only what differs. Synthetic numbers, America/New_York.
import { describe, expect, it } from 'vitest';
import { cleanupChanges } from '../../src/core/cleanup';
import { buildReport, type Report, type ReportInput } from '../../src/core/report';
import type { Item } from '../../src/core/segment';
import { utcFromLocal } from '../../src/core/time';
import type { Vehicle } from '../../src/core/vehicles';

const TZ = 'America/New_York';
const MI = 1609.344;
const utc = (day: string, time = '12:00'): number => utcFromLocal(day, time, TZ)!;
const trip = (day: string, mi: number, o: Partial<Record<string, unknown>> = {}): Item => {
  const start = utc(day);
  return {
    kind: 'trip', start, end: start + 600_000, mode: 'drive', parts: [], activities: [], route: null, awaiting: null, carryInMeters: 0, offerAt: null,
    distance: { value: mi * MI, confidence: 1, evidence: [], source: 'line' }, category: { value: 'delivery', confidence: 1, evidence: [] },
    chain: null, vehicle: { value: 'car', confidence: 1, evidence: [] }, confidence: 1, evidence: [], reviews: [], ...o,
  } as unknown as Item;
};
const car: Vehicle = { id: 'car', name: 'car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null };
const rep = (items: Item[]): Report =>
  buildReport({ items, timeZone: TZ, vehicles: [car], periods: [], readings: [], explained: [], settings: new Map(), homeUnconfirmed: false } satisfies ReportInput);
const all = [trip('2024-03-04', 10), trip('2025-03-04', 20), trip('2025-04-01', 5)];
const RANGE = { from: utc('2025-03-01', '00:00'), to: utc('2025-04-01', '00:00') };

describe('STO-15 cleanupChanges', () => {
  it('lists only the year whose figures differ, with before and after, and the day outside the range that changes', () => {
    // The March trip is gone with the removed range; the April 1 trip now waits for an answer.
    const after = [all[0]!, trip('2025-04-01', 5, { awaiting: 'SEG-12' })];
    const c = cleanupChanges(rep(all), rep(after), { items: all }, { items: after }, TZ, RANGE);
    expect(c.years.map((y) => y.year)).toEqual([2025]); // 2024 is the same
    expect(c.years[0]!.before.driveMiles).toBeCloseTo(25, 6);
    expect(c.years[0]!.after.driveMiles).toBeCloseTo(0, 6);
    expect(c.years[0]!.after.reviewItems).toBe(1);
    expect(c.daysChanged).toEqual(['2025-04-01']); // March 4 is in the removed range, so it is not listed
  });

  it('nothing differs: no years and no days; with a null range every differing date is listed', () => {
    const same = cleanupChanges(rep(all), rep(all), { items: all }, { items: all }, TZ, RANGE);
    expect(same).toEqual({ years: [], daysChanged: [] });
    const without = all.slice(1);
    const c = cleanupChanges(rep(all), rep(without), { items: all }, { items: without }, TZ, null);
    expect(c.years.map((y) => y.year)).toEqual([2024]);
    expect(c.years[0]!.after).toMatchObject({ businessMiles: 0, driveMiles: 0 });
    expect(c.daysChanged).toEqual(['2024-03-04']);
  });

  it('the indexes into a run own facts are not a difference', () => {
    const moved = all.map((it) => (it.kind === 'trip' ? { ...it, activities: [7, 8] } : it)) as Item[];
    expect(cleanupChanges(rep(all), rep(moved), { items: all }, { items: moved }, TZ, null).daysChanged).toEqual([]);
  });
});

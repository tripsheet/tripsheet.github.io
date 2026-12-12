import { describe, expect, it } from 'vitest';
import { rateOn } from '../../src/core/report';
import { caseText, noRateText, noticesOf, rateLine, usd } from '../../src/app/reportText';
import type { FigureCount, ReportYearIndex } from '../../src/worker/protocol';

const f = (id: string, miles = 0, trips = 0): FigureCount => ({ id, miles, trips });
const year = (o: Partial<ReportYearIndex> = {}): ReportYearIndex => ({ year: 2026, inReview: f('2026/inReview', 41.2, 9), rows: [], flags: [], ...o }) as unknown as ReportYearIndex;

describe('report words (design 0034, 5.8)', () => {
  it('OUT-04: a rate line reads like the design', () => {
    expect(rateLine({ rate: rateOn('2026-03-01')!, miles: 1000, dollars: 725 })).toBe('Jan 1 – Jun 30: 1,000.0 mi × $0.725 = $725.00');
    expect(rateLine({ rate: rateOn('2025-03-01')!, miles: 10, dollars: 7 })).toBe('Jan 1 – Dec 31: 10.0 mi × $0.70 = $7.00');
    expect(noRateText(2027)).toBe('No IRS rate in the table for 2027');
    expect(usd(-1234.5)).toBe('-$1,234.50');
  });
  it('REV-05, D-24, D-38, OUT-12: the notices, only when they apply', () => {
    expect(noticesOf(year(), { openReviews: {} })).toEqual([]);
    const n = noticesOf(year({ flags: ['home_unconfirmed', 'office_lost'], rows: [{ vehicle: { name: 'My car' }, total: { noReadings: true } }] as never }), { openReviews: { 2026: 12 } });
    expect(n.map((x) => x.text)).toEqual([
      'Provisional: your home is not confirmed', 'Pick your home office again',
      '12 review items open in 2026. Business figures leave out 9 trips (41.2 mi) still in review.',
      'No odometer readings for My car: its total is GPS-measured',
    ]);
    expect(n.map((x) => x.href)).toEqual(['#review', '#setup', '#review', '#setup']);
  });
  it('VEH-07: the case in words names the readings', () => {
    const readings = [{ id: 'a', at: Date.UTC(2025, 11, 20, 12), miles: 1 }, { id: 'b', at: Date.UTC(2026, 0, 15, 12), miles: 2 }] as never;
    expect(caseText({ at: 0, miles: 0, case: 'b', readings: ['a', 'b'] }, readings, 'UTC')).toBe('between readings of Dec 20, 2025 and Jan 15, 2026, VEH-07 b');
    expect(caseText({ at: 0, miles: 0, case: 'd', readings: [] }, readings, 'UTC')).toContain('VEH-07 d');
  });
});

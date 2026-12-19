import { describe, expect, it } from 'vitest';
import { dayHash } from '../../src/app/dayHash';

describe('VEN-07 the day view hash (design 0055)', () => {
  it('reads the day, the row and the place suffix', () => {
    expect(dayHash('#days/2026-01-05')).toEqual({ key: '2026-01-05', seq: null, place: false });
    expect(dayHash('#days/2026-01-05/7')).toEqual({ key: '2026-01-05', seq: 7, place: false });
    expect(dayHash('#days/2026-01-05/7/place')).toEqual({ key: '2026-01-05', seq: 7, place: true });
    expect(dayHash(`#days/${encodeURIComponent('2026-01-05 b')}/7/place`)).toEqual({ key: '2026-01-05 b', seq: 7, place: true });
  });
  it('refuses anything else: no row with place, a bad escape, other pages', () => {
    expect(dayHash('#days/2026-01-05/place')).toBeNull();
    expect(dayHash('#days/2026-01-05/7/placed')).toBeNull();
    expect(dayHash('#days/%E0%A4%A')).toBeNull();
    expect(dayHash('#review')).toBeNull();
  });
});

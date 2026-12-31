import { describe, expect, it } from 'vitest';
import { dayHash } from '../../src/app/dayHash';

describe('the day view hash', () => {
  it('reads the day and the row', () => {
    expect(dayHash('#days/2026-01-05')).toEqual({ key: '2026-01-05', seq: null });
    expect(dayHash('#days/2026-01-05/7')).toEqual({ key: '2026-01-05', seq: 7 });
    expect(dayHash(`#days/${encodeURIComponent('2026-01-05 b')}/7`)).toEqual({ key: '2026-01-05 b', seq: 7 });
  });
  it('refuses anything else: a longer path, a bad escape, other pages', () => {
    expect(dayHash('#days/2026-01-05/place')).toBeNull();
    expect(dayHash('#days/2026-01-05/7/place')).toBeNull();
    expect(dayHash('#days/%E0%A4%A')).toBeNull();
    expect(dayHash('#review')).toBeNull();
  });
});

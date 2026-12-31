import { describe, expect, it } from 'vitest';
import { dateFormat, listed, rangeIn, utcFromParts } from '../../src/core/time';

describe('utcFromParts', () => {
  it('returns the UTC instant of a real date and time', () => {
    expect(utcFromParts(2024, 2, 29, 23, 59, 59)).toBe(Date.parse('2024-02-29T23:59:59Z'));
    expect(utcFromParts(2024, 3, 1)).toBe(Date.parse('2024-03-01T00:00:00Z'));
  });

  it('rejects dates and times that Date.UTC would roll over', () => {
    expect(utcFromParts(2024, 2, 30, 12, 0, 0)).toBeNull();
    expect(utcFromParts(2023, 2, 29)).toBeNull();
    expect(utcFromParts(2024, 13, 1)).toBeNull();
    expect(utcFromParts(2024, 1, 0)).toBeNull();
    expect(utcFromParts(2024, 1, 1, 10, 60, 0)).toBeNull();
    expect(utcFromParts(2024, 1, 1, 24, 0, 0)).toBeNull();
    expect(utcFromParts(99, 1, 1)).toBeNull();
  });
});

describe('dateFormat', () => {
  it('shares one formatter per locale and options (issue #577)', () => {
    const make = (timeZone: string) => dateFormat('en-US', { timeZone, year: 'numeric' });
    expect(make('UTC')).toBe(make('UTC'));
    expect(make('UTC')).not.toBe(make('America/Chicago'));
  });
});

describe('REV-09 (e): times inside a question', () => {
  const t = (iso: string) => Date.parse(iso);
  it('shows local times, and the date only where it is not the date the item shows', () => {
    const near = t('2026-03-04T04:00:00Z'); // Mar 3, 22:00 in Chicago
    expect(rangeIn({ start: near, end: t('2026-03-04T05:30:00Z') }, 'America/Chicago', near)).toBe('22:00 - 23:30');
    expect(rangeIn({ start: near, end: t('2026-03-04T06:10:00Z') }, 'America/Chicago', near)).toBe('22:00 - Mar 4, 00:10');
    expect(rangeIn({ start: t('2026-03-04T06:10:00Z'), end: t('2026-03-04T06:20:00Z') }, 'America/Chicago', near)).toBe('Mar 4, 00:10 - 00:20');
  });
  it('lists names in plain words', () => {
    expect([[], ['a'], ['a', 'b'], ['a', 'b', 'c']].map(listed)).toEqual(['', 'a', 'a and b', 'a, b and c']);
  });
});

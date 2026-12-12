import { describe, expect, it } from 'vitest';
import { utcFromParts } from '../../src/core/time';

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

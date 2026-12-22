import { describe, expect, it } from 'vitest';
import { withVenue } from '../../src/app/StopQuestion';

describe('CAN-07 (d): the place goes with the tapped answer', () => {
  it('adds the marked place and nothing else; without a mark the answer is unchanged', () => {
    const offer = { label: 'Refueling', kind: 'gas' as const, value: { start: 1 } };
    expect(withVenue(offer, null)).toBe(offer);
    expect(withVenue(offer, { name: 'A', id: null })).toEqual({ ...offer, value: { start: 1, venue: { name: 'A', id: null } } });
  });
});

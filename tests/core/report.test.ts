import { describe, expect, it } from 'vitest';
import { clearDrive } from '../../src/core/report';
import type { Item } from '../../src/core/segment';

const trip = (o: Partial<Record<string, unknown>> = {}): Item => ({
  kind: 'trip', start: 0, end: 1, mode: 'drive', parts: [], awaiting: null, reviews: [],
  category: { value: 'delivery', confidence: 1, evidence: [] },
  distance: { value: 1000, confidence: 1, evidence: [], source: 'line' }, confidence: 1, evidence: [], ...o,
}) as unknown as Item;

describe('OUT-05, D-27 clearDrive', () => {
  it('a drive with a category and a distance and nothing open is clear', () => {
    expect(clearDrive(trip())).toBe(true);
  });
  it('D-27: a trip with an open review item is never clear, whatever its category and distance', () => {
    expect(clearDrive(trip({ reviews: [{ rule: 'CLS-06', question: 'q', key: { start: 0, end: 1 } }] }))).toBe(false);
  });
  it('awaiting an answer, a missing category or distance, a walk and a stop are not clear', () => {
    expect(clearDrive(trip({ awaiting: 'SEG-12' }))).toBe(false);
    expect(clearDrive(trip({ category: null }))).toBe(false);
    expect(clearDrive(trip({ distance: null }))).toBe(false);
    expect(clearDrive(trip({ mode: 'walk' }))).toBe(false);
    expect(clearDrive({ kind: 'stop' } as unknown as Item)).toBe(false);
  });
});

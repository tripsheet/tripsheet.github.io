import { describe, expect, it } from 'vitest';
import { textLine } from '../../src/app/dayTexts';
import type { DayText } from '../../src/worker/protocol';

const t = (kind: DayText['kind'], store: string | null, others = 0): DayText => ({ time: 0, kind, store, others, position: null, seq: null });

describe('EVT-08 d, CAN-06: day view text lines (design 0037)', () => {
  it('words each kind, with the stacked count and no store for a removed text', () => {
    expect(textLine(t('offered', 'Pizza Place'), 1, '18:02')).toBe('T1 Order offered 18:02, Pizza Place (text message)');
    expect(textLine(t('offer', 'Cafe', 1), 2, '18:10')).toBe('T2 Order offered 18:10, Cafe and 1 other store (text message), not matched to a delivered order');
    expect(textLine(t('offer', 'Cafe', 2), 2, '18:10')).toContain('and 2 other stores');
    expect(textLine(t('cancel', 'Cafe'), 3, '19:00')).toBe('T3 Order canceled 19:00, Cafe (text message)');
    expect(textLine(t('removed', null), 4, '19:30')).toBe('T4 Order removed from the app 19:30 (text message)');
  });
});

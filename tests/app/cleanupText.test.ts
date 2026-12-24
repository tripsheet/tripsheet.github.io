// STO-15 (design 0051, D-74): the check's text says what is removed, freed and changed, in English, with the agreed answers.
import { describe, expect, it } from 'vitest';
import type { CleanupSummary } from '../../src/worker/cleanup';
import { changeLines, cleanupDone, cleanupParagraphs, yearLine } from '../../src/app/cleanupText';

const fig = (o: Partial<Parameters<typeof yearLine>[1]> = {}): Parameters<typeof yearLine>[1] => ({
  businessMiles: 8200, deduction: 5494, driveMiles: 9000, adjustedMiles: 8300, vehicleMiles: [{ vehicle: 'c1', name: 'Blue car', miles: 9000 }], reviewItems: 12, ...o,
});
const summary = (o: Partial<CleanupSummary> = {}): CleanupSummary => ({
  mode: 'range', removed: [{ kind: 'sms', fileName: 'texts.json' }], cut: [{ kind: 'doordash', fileName: '<b>x</b>.csv' }], held: [], readings: 0, answers: [], facts: 0,
  frees: 40_000_000, timeZone: 'America/New_York', date: null, changes: { years: [], daysChanged: [] }, ...o,
});

describe('STO-15 yearLine and changeLines (D-74 (6))', () => {
  it('lists each figure that differs, before to after, and the cars by name', () => {
    const line = yearLine(2025, fig(), fig({ businessMiles: 7400, deduction: 4958, reviewItems: 15, adjustedMiles: null, vehicleMiles: [{ vehicle: 'c1', name: 'Blue car', miles: 8000 }] }));
    expect(line).toBe('2025: business miles 8,200.0 → 7,400.0; deduction $5,494.00 → $4,958.00; Blue car miles 9,000.0 → 8,000.0; odometer-adjusted miles 8,300.0 → none; trips in review 12 → 15.');
  });
  it('names the days outside the range, or says that results outside stay the same', () => {
    expect(changeLines({ years: [], daysChanged: ['2025-04-01'] }, true)).toEqual(['No yearly figure changes.', 'Days outside these dates that change: April 1, 2025.']);
    expect(changeLines({ years: [], daysChanged: [] }, true)).toEqual(['No yearly figure changes.', 'Results outside these dates stay the same.']);
  });
});

describe('STO-15 the check text', () => {
  const action = { range: { from: '2025-03-01', to: '2025-03-31' }, kinds: 'all' as const, readings: true };
  it('a range: what goes, what is freed, that no cutoff is set and the dates come back on import, the readings and their answers, and no undo', () => {
    const t = cleanupParagraphs(action, summary({ readings: 2, answers: [{ vehicle: 'Blue car', from: Date.UTC(2025, 0, 5, 12), to: Date.UTC(2025, 2, 2, 12), answer: 'explained' }] })).join('\n');
    expect(t).toContain('Remove all data from March 1, 2025 to March 31, 2025?');
    expect(t).toContain('Removed: 1 file (texts.json).');
    expect(t).toContain('Frees about 40.0 MB.');
    expect(t).toContain('This sets no history cutoff: importing a file that holds these dates again brings them back.');
    expect(t).toContain('Also removed: 2 odometer readings.');
    expect(t).toContain("Your answer 'the difference is explained' on Jan 5, 2025 to Mar 2, 2025 is removed with this reading.");
    expect(t).toContain('This cannot be undone: download a full backup first');
  });
  it('a range of one kind names that kind (issue #423)', () => {
    const asked = (kinds: 'timeline' | 'doordash' | 'dashcam' | 'sms' | 'card' | 'gpay'): string => cleanupParagraphs({ ...action, kinds }, summary())[0]!.split(' from ')[0]!;
    expect((['timeline', 'doordash', 'dashcam', 'sms', 'card', 'gpay'] as const).map(asked)).toEqual(
      ['Remove Timeline data', 'Remove DoorDash data', 'Remove dashcam data', 'Remove texts', 'Remove card statements', 'Remove Google Pay data']);
  });
  it('a file name stays text, whatever it holds', () => {
    expect(cleanupParagraphs(action, summary()).join('\n')).toContain('Cut: 1 file (<b>x</b>.csv).');
  });
  it('the oldest years: the easy option\'s text, and the facts removal says that figures may change', () => {
    const old = cleanupParagraphs(action, summary({ mode: 'oldest', date: '2024-01-01' })).join('\n');
    expect(old).toContain('Remove everything before January 1, 2024 from this browser?');
    expect(old).toContain('Results for 2024 and later years stay the same');
    expect(cleanupParagraphs({ facts: true }, summary({ mode: 'facts', facts: 14 })).join('\n')).toContain('Remove the 14 facts kept from the history you removed earlier?');
  });
  it('the result line', () => {
    expect(cleanupDone(summary({ readings: 1 }))).toBe('Removed 1 file. Cut 1 file. Removed 1 odometer reading. Freed about 40.0 MB.');
  });
});

// REV-05, CLS-13, VEH-03 (design 0045): a review item's buttons on a row hide the same buttons of the per-trip control.
import { describe, expect, it } from 'vitest';
import { buttonWords, controlHidden, stopAnswerText, undoHidden } from '../../src/app/rowAnswers';

const item = (offers: string[], undo: [string, string][]) => ({ offers: offers.map((kind) => ({ kind })), undo: undo.map(([kind, key]) => ({ kind, key })) });

describe('buttonWords (REV-09, issue #434)', () => {
  const offers = [{ label: 'Mark all as no car', kind: 'tripVehicles', value: { start: 1, end: 9, vehicle: 'taxi' } }];
  const answer = { kind: 'tripVehicles', value: { start: 1, end: 9, vehicle: 'taxi' } };
  it('gives a waiting vehicle answer its button\'s words, and nothing for an applied or unmatched one', () => {
    expect(buttonWords(offers, { ...answer, pending: true })).toBe('Mark all as no car');
    expect(buttonWords(offers, answer)).toBeNull();
    expect(buttonWords(offers, { ...answer, value: { ...answer.value, vehicle: 'gone' }, pending: true })).toBeNull();
  });
});

describe('controlHidden', () => {
  it('shows both parts when no row item offers anything of the kind', () => {
    expect(controlHidden([], 'tripVehicles', 'k')).toEqual({ showAnswer: true, showOffers: true });
    expect(controlHidden([item(['categories'], [['categories', 'k']])], 'tripVehicles', 'k')).toEqual({ showAnswer: true, showOffers: true });
  });
  it('hides the offers when a row item offers the kind, and the answer when it has Undo of the same key', () => {
    expect(controlHidden([item(['tripVehicles'], [])], 'tripVehicles', 'k')).toEqual({ showAnswer: true, showOffers: false });
    expect(controlHidden([item(['tripVehicles'], [['tripVehicles', 'k']])], 'tripVehicles', 'k')).toEqual({ showAnswer: false, showOffers: false });
    expect(controlHidden([item([], [['tripVehicles', 'other']])], 'tripVehicles', 'k')).toEqual({ showAnswer: true, showOffers: true });
  });
});

describe('undoHidden (REV-05, design 0066)', () => {
  it('hides only the answer a row item has Undo for: another key or kind stays', () => {
    const row = [item(['drives'], [['drives', 'k']])];
    expect(undoHidden(row, { kind: 'drives', key: 'k' })).toBe(true);
    expect(undoHidden(row, { kind: 'drives', key: 'other' })).toBe(false);
    expect(undoHidden(row, { kind: 'stretches', key: 'k' })).toBe(false);
  });
});

describe('stopAnswerText (CAN-07, design 0050)', () => {
  it('names each answer; a personal answer says what it did', () => {
    expect(stopAnswerText({ kind: 'gas', value: {} }, null)).toBe('Refueling');
    expect(stopAnswerText({ kind: 'categories', value: { category: 'cancelled_order' } }, null)).toBe('Cancelled order');
    expect(stopAnswerText({ kind: 'kept', value: { waiting: true } }, 'short')).toBe('Waiting for the next order: ignored in the IRS log');
    expect(stopAnswerText({ kind: 'kept', value: {} }, 'short')).toBe('Personal stop: ignored in the IRS log');
    expect(stopAnswerText({ kind: 'kept', value: {} }, 'long')).toBe('Personal stop: dash split here');
  });
});

// REV-05, CLS-13, VEH-03 (design 0045): a review item's buttons on a row hide the same buttons of the per-trip control.
import { describe, expect, it } from 'vitest';
import { buttonWords, controlHidden, stopAnswerText, undoHidden } from '../../src/app/rowAnswers';

const item = (offers: string[], undo: [string, string][]) => ({ offers: offers.map((kind) => ({ kind })), undo: undo.map(([kind, key]) => ({ kind, key })) });

describe('buttonWords (REV-05, REV-09)', () => {
  const offers = [{ label: 'Mark all as no car', kind: 'tripVehicles', value: { start: 1, end: 9, vehicle: 'taxi' } }];
  const answer = { kind: 'tripVehicles', value: { start: 1, end: 9, vehicle: 'taxi' } };
  it('gives an answer its button\'s words, and nothing when no button matches', () => {
    expect(buttonWords(offers, answer)).toBe('Mark all as no car');
    expect(buttonWords(offers, { ...answer, value: { ...answer.value, vehicle: 'gone' } })).toBeNull();
  });
  it('tells answers with one key apart, and ignores the place and kept facts saved with one', () => {
    const v = { rule: 'SEG-07', start: 1, end: 2 };
    const stop = [{ label: 'Leave as computed', kind: 'kept', value: v }, { label: 'No stop here', kind: 'kept', value: { ...v, noStop: true } }];
    expect(buttonWords(stop, { kind: 'kept', value: v })).toBe('Leave as computed');
    expect(buttonWords(stop, { kind: 'kept', value: { ...v, noStop: true, venue: { name: 'A', id: null }, keptFacts: ['x'] } })).toBe('No stop here');
    expect(buttonWords([{ label: 'Use +8:00', kind: 'clock', value: { offsetMs: 28_800_000 } }], { kind: 'clock', value: { offsetMs: 0 } })).toBeNull();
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
    expect(stopAnswerText({ kind: 'gas', value: {} }, null)).toBe('Gas station (refueling)');
    expect(stopAnswerText({ kind: 'categories', value: { category: 'cancelled_order' } }, null)).toBe('Cancelled order (business)');
    expect(stopAnswerText({ kind: 'kept', value: { waiting: true } }, 'short')).toBe('Waiting for an order, or went back for one (business): ignored in the IRS log');
    expect(stopAnswerText({ kind: 'kept', value: {} }, 'short')).toBe('Personal stop: ignored in the IRS log');
    expect(stopAnswerText({ kind: 'kept', value: {} }, 'long')).toBe('Personal stop: dash split here');
    // SEG-11 d: the log does not ignore a stop where the car came back
    expect(stopAnswerText({ kind: 'kept', value: { waiting: true } }, 'short', false, true)).toBe('Waiting for an order, or went back for one (business)');
    expect(stopAnswerText({ kind: 'kept', value: {} }, 'short', false, true)).toBe('Personal stop: the drives stay business');
  });
  it('design 0070: outside CAN-07 (a) no answer claims "business" or "ignored" where it changed no drive', () => {
    const says = (value: object, personal: 'long' | null = null) => stopAnswerText({ kind: 'kept', value }, personal, true);
    expect(says({ waiting: true })).toBe('Waiting for an order, or went back for one: no drive changed');
    expect(says({ cancelled: true })).toBe('Cancelled order: no drive changed');
    expect(says({})).toBe('Personal stop: no drive changed');
    expect(says({}, 'long')).toBe('Personal stop: dash split here');
    expect(stopAnswerText({ kind: 'categories', value: {} }, null, true)).toBe('Cancelled order (business)');
  });
});

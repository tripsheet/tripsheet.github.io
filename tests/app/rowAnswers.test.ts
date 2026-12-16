// REV-05, CLS-13, VEH-03 (design 0045): a review item's buttons on a row hide the same buttons of the per-trip control.
import { describe, expect, it } from 'vitest';
import { controlHidden } from '../../src/app/rowAnswers';

const item = (offers: string[], undo: [string, string][]) => ({ offers: offers.map((kind) => ({ kind })), undo: undo.map(([kind, key]) => ({ kind, key })) });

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

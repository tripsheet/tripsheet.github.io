// Design 0068, 5.2 (D-107, issue #428): the questions and confirmations of Vehicles and settings (VEH-01, VEH-02, REV-09).
import { describe, expect, it } from 'vitest';
import { datesText, deleteDefaultText, deletePeriodText, deleteVehicleText, sharedDatesQuestion } from '../../src/app/setupText';

const honda = { id: 'a', name: 'Honda' }, ford = { id: 'b', name: 'Ford' }, kia = { id: 'c', name: 'Kia' };
const period = (id: string, vehicle: string) => ({ id, vehicle, first: '2026-01-01', last: null });
const MAY = 'may stop counting, move to another of your vehicles, or be asked about again';
const OTHER = 'Drives on other dates with no vehicle in use may be asked about too, and may count until you answer.';

it('dates read inside a sentence', () => {
  expect(datesText({ first: '2026-01-01', last: '2026-02-01' })).toBe('from 2026-01-01 to 2026-02-01');
  expect(datesText({ first: '2026-01-01', last: '2026-01-01' })).toBe('on 2026-01-01');
  expect(datesText({ first: '2026-01-01', last: null })).toBe('from 2026-01-01 on');
});

it('VEH-02: the shared dates question names every vehicle and the dates', () => {
  const r = { first: '2026-01-01', last: '2026-02-01' };
  expect(sharedDatesQuestion(r, ['Honda', 'Ford'])).toBe('Honda and Ford are both in use from 2026-01-01 to 2026-02-01. Which one should the app use for drives on these dates?');
  expect(sharedDatesQuestion(r, ['Honda', 'Ford', 'Kia'])).toContain('Honda, Ford and Kia are all in use');
});

describe('what a deletion does', () => {
  it('VEH-01: a vehicle, while others with periods stay', () => {
    expect(deleteVehicleText('a', 2, { vehicles: [honda, ford], periods: [period('p', 'a'), period('q', 'b')] }))
      .toBe(`Delete Honda? Its 1 period and 2 odometer readings are deleted, and so are the choices of it for shared dates. Its drives ${MAY}. ${OTHER} This cannot be undone.`);
    expect(deleteVehicleText('a', 0, { vehicles: [honda, ford, kia], periods: [] })).toContain(`Its drives ${MAY}.`);
  });
  it('VEH-01: the car left alone, or the assumed one, is in use on every date, so miles can also be added', () => {
    expect(deleteVehicleText('a', 0, { vehicles: [honda, ford], periods: [period('p', 'a')] })).toContain('Then Ford counts as in use on every date, so more drives may count.');
    expect(deleteVehicleText('a', 0, { vehicles: [honda], periods: [] })).toContain('Then the app assumes one car, "My car", in use on every date, so more drives may count.');
  });
  it('VEH-02: a period, and the last period of the only vehicle', () => {
    const p = period('p', 'a');
    expect(deletePeriodText(p, { vehicles: [honda, ford], periods: [p] })).toBe(`Delete this period of Honda, from 2026-01-01 on? Drives on these dates ${MAY}. ${OTHER}`);
    expect(deletePeriodText(p, { vehicles: [honda], periods: [p, period('q', 'a')] })).toContain(MAY);
    expect(deletePeriodText(p, { vehicles: [honda], periods: [p] })).toContain('Honda then counts as in use on every date, so drives on other dates may start to count.');
  });
  it('VEH-02: a choice for shared dates', () => {
    expect(deleteDefaultText({ first: '2026-01-01', last: null }, 'Honda')).toBe('Delete this choice, Honda from 2026-01-01 on? Drives on these dates then follow your other choices for them, if there are any. Where two vehicles are in use and no choice is left, the app asks about each drive.');
  });
});

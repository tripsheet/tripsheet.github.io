import { describe, expect, it } from 'vitest';
import type { OdometerReading } from '../../src/core/items';
import { utcFromLocal } from '../../src/core/time';
import { answerDates, checkMiles, checkOdometerOrder, extendPeriods, checkRange, checkReading, checkVehicle, overlapRanges, readingsConflict, type OverlapDefault, type Vehicle, type VehiclePeriod } from '../../src/core/vehicles';

const NY = 'America/New_York';
const car = (id: string, name = id): Vehicle => ({ id, name, ownership: 'owned', inService: null, line34: null, line35: null, line36: null });
const reading = (id: string, at: string, miles: number): OdometerReading => ({ id, vehicle: 'a', at: Date.parse(at), miles, source: 'manual', note: '' });
const period = (id: string, vehicle: string, first: string, last: string | null): VehiclePeriod => ({ id, vehicle, first, last });

describe('VEH-05 miles and fields', () => {
  it('refuses a negative number, two decimals and NaN; accepts 0 and 41230.5', () => {
    expect([-1, 12.34, NaN, Infinity, 10_000_000].map(checkMiles)).toEqual([false, false, false, false, false]);
    expect([0, 41230.5, 12.3].map(checkMiles)).toEqual([true, true, true]);
    expect(checkReading({ vehicle: 'a', miles: 12.34, source: 'manual', note: '' }, [car('a')])).toBe('Miles must be a number of at least 0 with at most one decimal.');
    expect(checkReading({ vehicle: 'a', miles: 5, source: 'manual', note: '' }, [car('a')])).toBeNull();
    expect(checkReading({ vehicle: 'z', miles: 5, source: 'manual', note: '' }, [car('a')])).not.toBeNull();
  });
});

describe('VEH-01 vehicle', () => {
  it('needs a name that no other vehicle has', () => {
    expect(checkVehicle({ name: '  ', inService: null }, [])).toBe('Give the vehicle a name.');
    expect(checkVehicle({ name: ' Civic ', inService: null }, [car('a', 'Civic')])).toBe('Another vehicle already has this name.');
    expect(checkVehicle({ id: 'a', name: 'Civic', inService: null }, [car('a', 'Civic')])).toBeNull();
    expect(checkVehicle({ name: 'Civic', inService: '2026-02-30' }, [])).not.toBeNull();
  });
});

describe('VEH-02 period', () => {
  it('refuses first after last and an unknown vehicle', () => {
    expect(checkRange({ vehicle: 'a', first: '2026-03-02', last: '2026-03-01' }, [car('a')])).toBe('The last day cannot be before the first day.');
    expect(checkRange({ vehicle: 'a', first: '2026-03-02', last: null }, [car('a')])).toBeNull();
    expect(checkRange({ vehicle: 'b', first: '2026-03-02', last: null }, [car('a')])).not.toBeNull();
  });
});

describe('VEH-06 order', () => {
  const stored = [reading('r1', '2026-03-03T19:15:00Z', 41230.5), reading('r3', '2026-05-01T12:00:00Z', 43000)];
  it('refuses a lower later reading, naming the earlier one', () => {
    const msg = checkOdometerOrder(reading('n', '2026-04-01T12:00:00Z', 41000), stored, 'Civic', NY);
    expect(msg).toBe('Not saved: the odometer cannot go down. The reading at Mar 3, 2026, 2:15 PM shows 41,230.5 mi, more than this one.');
  });
  it('refuses a higher earlier reading, naming the later one', () => {
    const msg = checkOdometerOrder(reading('n', '2026-04-01T12:00:00Z', 44000), stored, 'Civic', NY);
    expect(msg).toMatch(/^Not saved: the odometer cannot go down\. The later reading at May 1, 2026, 8:00 AM shows 43,000 mi, less than this one\.$/);
  });
  it('accepts equal values, refuses the same instant, and an edit does not conflict with its own old value', () => {
    expect(checkOdometerOrder(reading('n', '2026-04-01T12:00:00Z', 41230.5), stored, 'Civic', NY)).toBeNull();
    expect(checkOdometerOrder(reading('n', '2026-03-03T19:15:00Z', 41230.5), stored, 'Civic', NY)).toBe('Not saved: Civic already has a reading at Mar 3, 2026, 2:15 PM (41,230.5 mi).');
    expect(checkOdometerOrder(reading('r1', '2026-03-03T19:15:00Z', 42000), stored, 'Civic', NY)).toBeNull();
  });
  it('checks a whole list for an import', () => {
    expect(readingsConflict([{ vehicle: 'a', at: 1, miles: 5 }, { vehicle: 'a', at: 2, miles: 5 }, { vehicle: 'b', at: 1, miles: 1 }])).toBeNull();
    expect(readingsConflict([{ vehicle: 'a', at: 1, miles: 5 }, { vehicle: 'a', at: 2, miles: 4 }])).toEqual({ kind: 'order', index: 1 });
    expect(readingsConflict([{ vehicle: 'a', at: 1, miles: 5 }, { vehicle: 'a', at: 1, miles: 5 }])).toEqual({ kind: 'same', index: 1 });
  });
});

describe('utcFromLocal', () => {
  it('converts a normal local time', () => {
    expect(utcFromLocal('2026-03-03', '14:15', NY)).toBe(Date.parse('2026-03-03T19:15:00Z'));
  });
  it('refuses a time in the spring-forward gap', () => {
    expect(utcFromLocal('2026-03-08', '02:30', NY)).toBeNull();
    expect(utcFromLocal('2026-03-08', '03:30', NY)).toBe(Date.parse('2026-03-08T07:30:00Z'));
  });
  it('takes the earlier instant for the fall-back hour', () => {
    expect(utcFromLocal('2026-11-01', '01:30', NY)).toBe(Date.parse('2026-11-01T05:30:00Z'));
  });
  it('refuses a date or time that is not real', () => {
    expect(utcFromLocal('2026-02-30', '10:00', NY)).toBeNull();
    expect(utcFromLocal('2026-02-20', '24:00', NY)).toBeNull();
  });
});

describe('VEH-02 overlapRanges', () => {
  const periods = [period('p1', 'a', '2026-01-01', null), period('p2', 'b', '2026-03-01', '2026-03-10')];
  it('an owned car and an overlapping rental give one range', () => {
    expect(overlapRanges({ vehicle: 'b', first: '2026-03-01', last: '2026-03-10' }, [periods[0]!], [])).toEqual([
      { first: '2026-03-01', last: '2026-03-10', vehicles: ['a', 'b'], default: null }]);
  });
  it('two periods of one vehicle give none', () => {
    expect(overlapRanges({ vehicle: 'a', first: '2026-02-01', last: '2026-04-01' }, [periods[0]!], [])).toEqual([]);
  });
  it('a period of the same id is left out, so an edit does not overlap its old self', () => {
    expect(overlapRanges({ id: 'p2', vehicle: 'b', first: '2026-03-01', last: '2026-03-10' }, [periods[1]!], [])).toEqual([]);
  });
  it('three vehicles split into ranges with constant vehicle sets, the latest covering default named', () => {
    const stored = [period('p1', 'a', '2026-01-01', '2026-03-31'), period('p2', 'b', '2026-03-10', '2026-04-30')];
    const defaults: OverlapDefault[] = [
      { id: 'd1', vehicle: 'a', first: '2026-03-01', last: null }, { id: 'd2', vehicle: 'b', first: '2026-03-10', last: '2026-03-31' },
    ];
    expect(overlapRanges({ vehicle: 'c', first: '2026-03-01', last: '2026-04-15' }, stored, defaults)).toEqual([
      { first: '2026-03-01', last: '2026-03-09', vehicles: ['a', 'c'], default: 'a' },
      { first: '2026-03-10', last: '2026-03-31', vehicles: ['a', 'b', 'c'], default: 'b' },
      { first: '2026-04-01', last: '2026-04-15', vehicles: ['b', 'c'], default: null },
    ]);
  });
  it('a default whose edges fall inside the period cuts the range, so each range has one default', () => {
    const stored = [period('p1', 'a', '2026-01-01', null)];
    const defaults: OverlapDefault[] = [
      { id: 'd1', vehicle: 'a', first: '2026-03-01', last: '2026-03-31' }, { id: 'd2', vehicle: 'b', first: '2026-03-10', last: '2026-03-14' },
    ];
    expect(overlapRanges({ id: 'p2', vehicle: 'b', first: '2026-03-01', last: '2026-03-30' }, stored, defaults)).toEqual([
      { first: '2026-03-01', last: '2026-03-09', vehicles: ['a', 'b'], default: 'a' },
      { first: '2026-03-10', last: '2026-03-14', vehicles: ['a', 'b'], default: 'b' },
      { first: '2026-03-15', last: '2026-03-30', vehicles: ['a', 'b'], default: 'a' },
    ]);
  });
  it('an open new period over an open one gives an open range', () => {
    expect(overlapRanges({ vehicle: 'b', first: '2026-05-01', last: null }, [periods[0]!], [])).toEqual([
      { first: '2026-05-01', last: null, vehicles: ['a', 'b'], default: null }]);
  });
});

describe('VEH-03 a: extendPeriods (design 0033, 5.5)', () => {
  let n = 0;
  const id = (): string => `new-${++n}`;
  const periods = [period('p1', 'a', '2026-03-01', '2026-03-03'), period('p2', 'a', '2026-03-10', null), period('q', 'b', '2026-03-04', '2026-03-04')];
  it('extends a period forward, or backward, and leaves a covered date alone', () => {
    expect(extendPeriods('a', ['2026-03-04'], periods, id)).toEqual([period('p1', 'a', '2026-03-01', '2026-03-04')]);
    expect(extendPeriods('a', ['2026-03-09'], periods, id)).toEqual([period('p2', 'a', '2026-03-09', null)]);
    expect(extendPeriods('a', ['2026-03-02', '2026-03-11'], periods, id)).toEqual([]);
  });
  it('chains consecutive dates and adds a one-day period where nothing touches', () => {
    expect(extendPeriods('a', ['2026-03-04', '2026-03-05', '2026-03-06'], periods, id)).toEqual([period('p1', 'a', '2026-03-01', '2026-03-06')]);
    expect(extendPeriods('a', ['2026-03-06'], periods, id)).toEqual([period('new-1', 'a', '2026-03-06', '2026-03-06')]);
    expect(extendPeriods('a', ['2026-03-20', '2026-03-21'], [], id)).toEqual([period('new-2', 'a', '2026-03-20', '2026-03-21')]);
  });
  it('answerDates lists the local dates of the drives in the range, ascending', () => {
    const t = (s: string, mode: 'drive' | 'walk' | 'taxi', rule?: string) => ({ start: Date.parse(s), mode, evidence: rule ? [{ rule, note: '' }] : [] }) as never;
    const trips = [t('2026-03-05T03:00:00Z', 'drive'), t('2026-03-04T15:00:00Z', 'drive'), t('2026-03-04T16:00:00Z', 'walk'), t('2026-03-06T15:00:00Z', 'taxi', 'VEH-04'), t('2026-03-07T15:00:00Z', 'taxi')];
    expect(answerDates(trips, { start: Date.parse('2026-03-04T00:00:00Z'), end: Date.parse('2026-03-08T00:00:00Z') }, NY)).toEqual(['2026-03-04', '2026-03-06']);
  });
});

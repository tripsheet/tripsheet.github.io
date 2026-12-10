import { describe, expect, it } from 'vitest';
import { DEDUCTIBLE, parseDraft, type Draft } from '../../src/core/golden';
import {
  compare, formatReport, sameStopKind, fromV1, fromV2, parseDayTable, parseNotes, parsePeriod, readGolden,
  type Actual, type ActualTrip, type Golden, type PeriodReport, type SideReport, type V1Leg, type V1Stop,
} from '../../src/core/golden-compare';
import type { Item } from '../../src/core/segment';
import periodText from '../fixtures/synthetic/golden-mini/period.json?raw';
import draftText from '../fixtures/synthetic/golden-mini/draft.json?raw';
import dayText from '../fixtures/synthetic/golden-mini/days/2032-03-09.md?raw';
import notesText from '../fixtures/synthetic/golden-mini/notes.md?raw';

const MIN = 60_000;
const T0 = Date.parse('2032-03-09T08:00:00-06:00');
const m = (minute: number) => T0 + minute * MIN;
const must = <T>(r: T | { errors: string[] }): T => {
  if (r && typeof r === 'object' && 'errors' in r) throw new Error((r as { errors: string[] }).errors.join('; '));
  return r as T;
};
const draftOf = (text: string): Draft => {
  const r = parseDraft(text);
  if (!('draft' in r)) throw new Error(r.errors.join('; '));
  return r.draft;
};
const mini = (): Golden => must(readGolden(draftOf(draftText), [must(parseDayTable(dayText))]));
const notes = () => parseNotes(notesText).notes;
/** The differences that can block: everything but the report-only miles. */
const real = (r: SideReport) => r.differences.filter((d) => d.label !== 'report_only');

// The actual sides are written here: t1 08:30-08:50 to_pickup 5 mi into a venue; t2 09:10-09:30 delivery 3 mi.
const t1 = (o: Partial<ActualTrip> = {}): ActualTrip => ({ start: m(30), end: m(50), kind: 'drive', category: 'to_pickup', inReview: false, miles: 5, endKind: 'venue', rules: ['CLS-02'], ...o });
const t2 = (o: Partial<ActualTrip> = {}): ActualTrip => ({ start: m(70), end: m(90), kind: 'drive', category: 'delivery', inReview: false, miles: 3, endKind: null, rules: ['CLS-03'], ...o });
const side = (trips: ActualTrip[], side: 'v2' | 'v1' = 'v2', covers = { start: m(0), end: m(90) }): Actual => ({ side, covers, trips });

describe('DEDUCTIBLE (OUT-02)', () => {
  it('lists the categories that count without the home office setting', () => {
    expect([...DEDUCTIBLE].sort()).toEqual(['between_gigs', 'between_orders', 'cancelled_order', 'delivery', 'flex', 'refuel', 'to_pickup']);
  });
});

describe('compare: main path', () => {
  it('an actual equal to the golden: every trip matched, no differences, the gate passes', () => {
    const r = compare(mini(), side([t1(), t2()]), notes());
    expect(r.differences).toEqual([]);
    expect(r.counts).toMatchObject({ compared: 2, matched: 2, missed: 0, extra: 0, confidentWrong: 0, outsideCoverage: 0, carNotCompared: 2 });
    expect(r.gate).toBe(true);
  });

  it('times within 5 min are equal, beyond are a time difference', () => {
    const near = compare(mini(), side([t1({ start: m(34), end: m(46) }), t2()]), []);
    expect(near.differences).toEqual([]);
    const far = compare(mini(), side([t1({ start: m(36) }), t2()]), []);
    expect(far.differences.map((d) => d.type)).toEqual(['time']);
  });
});

describe('compare: critical failure path', () => {
  const bad = (): PeriodReport => {
    const g = mini();
    const v2 = compare(g, side([t1({ category: 'delivery' })]), []);
    return { period: 'p90', timeZone: 'America/Chicago', stems: g.days.map((d) => d.stem), sides: [v2], noteErrors: 0 };
  };

  it('a confident wrong category is listed first, then the missed trip; the gate fails', () => {
    const r = bad().sides[0]!;
    expect(real(r).map((d) => [d.type, d.confident, d.label])).toEqual([
      ['category', true, 'unexplained'], ['missed_trip', false, 'unexplained'],
    ]);
    expect(r.counts).toMatchObject({ confidentWrong: 1, missed: 1, unexplained: 2 });
    expect(r.gate).toBe(false);
  });

  it('the aggregates output has no day stem, no HH:MM time and no row id; detail has them', () => {
    const text = formatReport(bad(), 'aggregates');
    expect(text).toContain('p90 v2');
    expect(text).toContain('gate fail');
    expect(text).not.toContain('2032');
    expect(text).not.toMatch(/\d{1,2}:\d{2}/);
    expect(text).not.toMatch(/\b[st]\d+\b/);
    const detail = formatReport(bad(), 'detail');
    expect(detail).toContain('2032-03-09 t1');
    expect(detail).toMatch(/\d{2}:\d{2}/);
  });

  it('the same wrong category with the trip in review is "sent to review", not a difference', () => {
    const r = compare(mini(), side([t1({ category: 'delivery', inReview: true }), t2()]), []);
    expect(real(r)).toEqual([]);
    expect(r.counts).toMatchObject({ sentToReview: 1, matched: 1, confidentWrong: 0 });
  });
});

describe('compare: labels', () => {
  it('an agreed change on t2 makes the missed trip agreed; an open note leaves t1 unexplained', () => {
    const r = compare(mini(), side([t1({ category: 'delivery' })]), notes());
    expect(real(r).map((d) => [d.type, d.label, d.note])).toEqual([['category', 'unexplained', null], ['missed_trip', 'agreed', 'K1']]);
    expect(r.counts).toMatchObject({ agreed: 1, unexplained: 1 });
    expect(r.gate).toBe(false);
  });

  it('a v2 bug note labels a v2 difference bug, a v1 bug note labels a v1 difference fix', () => {
    const g = mini();
    const n = (status: string) => parseNotes(`## K7\n\n- Row: 2032-03-09 t1\n- Field: category\n- Status: ${status}\n`).notes;
    const wrong = side([t1({ category: 'delivery' }), t2()]);
    expect(compare(g, wrong, n('v2 bug')).differences[0]!.label).toBe('bug');
    expect(compare(g, wrong, n('v2 bug')).gate).toBe(false);
    expect(compare({ ...g }, { ...wrong, side: 'v1' }, n('v1 bug')).differences[0]!.label).toBe('fix');
  });

  it('a note applies only to its own side: with two notes on one row each side reads its own', () => {
    const g = mini();
    const both = parseNotes('## K1\n\n- Row: 2032-03-09 t1\n- Field: category\n- Status: v1 bug\n\n## K2\n\n- Row: 2032-03-09 t1\n- Field: category\n- Status: v2 bug\n').notes;
    const wrong = [t1({ category: 'delivery' }), t2()];
    const v2 = compare(g, side(wrong), both);
    expect(real(v2).map((d) => [d.label, d.note])).toEqual([['bug', 'K2']]);
    const v1 = compare(g, side(wrong, 'v1'), both);
    expect(real(v1).map((d) => [d.label, d.note])).toEqual([['fix', 'K1']]);
  });

  it('a v2 side with no trips misses every golden trip, and a gate with nothing compared fails', () => {
    const r = compare(mini(), side([], 'v2', { start: 0, end: 0 }), []);
    expect(r.counts).toMatchObject({ missed: 2, compared: 2, outsideCoverage: 0 });
    expect(r.gate).toBe(false);
    const none = compare(mini(), side([], 'v1', { start: 0, end: 0 }), []);
    expect(none.counts).toMatchObject({ compared: 0, outsideCoverage: 2 });
    expect(none.gate).toBe(false);
  });

  it('a v1 difference where v2 matches the golden is a fix, with no note', () => {
    const g = mini();
    const v2 = compare(g, side([t1(), t2()]), []);
    const v1 = compare(g, side([t1({ category: 'between_orders' }), t2()], 'v1'), [], v2);
    expect(v1.differences.map((d) => [d.type, d.label, d.note])).toEqual([['category', 'fix', null]]);
    expect(v1.gate).toBe(true);
  });

  it('miles differences are report only and block nothing', () => {
    const r = compare(mini(), side([t1({ miles: 9 }), t2()]), []);
    expect(r.differences.map((d) => [d.type, d.label]).sort()).toEqual([['day_miles', 'report_only'], ['trip_miles', 'report_only']]);
    expect(r.counts).toMatchObject({ tripMiles: 1, dayMiles: 1 });
    expect(r.gate).toBe(true);
  });

  it('an unsure golden row is compared for existence only', () => {
    const table = must(parseDayTable(dayText.replace('| t1 | 08:30–08:50 | drive | car1 | home → Store A | 5.0 | to_pickup | ok |', '| t1 | 08:30–08:50 | drive | car1 | home → Store A | 5.0 | to_pickup | ? |')));
    const g = must(readGolden(draftOf(draftText), [table]));
    const r = compare(g, side([t1({ category: 'delivery', kind: 'walk' }), t2()]), []);
    expect(real(r)).toEqual([]);
    expect(r.counts).toMatchObject({ unsure: 1, matched: 1 });
  });
});

describe('compare: an extra trip inside a golden stop (#108)', () => {
  it('takes the stop row, so a note on the stop with field trips explains it', () => {
    const extra = t2({ start: m(55), end: m(60), category: 'between_orders' });
    const plain = compare(mini(), side([t1(), extra, t2()]), []);
    const d = real(plain).find((x) => x.type === 'extra_trip')!;
    expect(d.rows).toEqual([expect.objectContaining({ id: 's2' })]);
    expect(d.label).toBe('unexplained');
    const note = parseNotes('## K9. A drive inside a stop\n\n- Rows: 2032-03-09 s2\n- Field: trips\n- Status: agreed change (invented)\n').notes;
    const explained = compare(mini(), side([t1(), extra, t2()]), note);
    expect(real(explained).find((x) => x.type === 'extra_trip')!.label).toBe('agreed');
  });

  it('a zero-length extra trip inside a stop takes that stop row too', () => {
    const r = compare(mini(), side([t1(), t2({ start: m(60), end: m(60) }), t2()]), []);
    expect(real(r).find((x) => x.type === 'extra_trip')!.rows).toEqual([expect.objectContaining({ id: 's2' })]);
  });
});

describe('readers', () => {
  it('parsePeriod reads the mini period; a bad time zone is an error', () => {
    expect(must(parsePeriod(periodText))).toMatchObject({ id: 'p90', timeZone: 'America/Chicago', labels: [], flexMarks: [], v1: null });
    expect('errors' in parsePeriod(periodText.replace('America/Chicago', 'Nowhere/Land'))).toBe(true);
  });

  it('parseNotes reads rows, fields and status; an entry with no row is an error', () => {
    const r = parseNotes(notesText + '\n## K3. Broken\n\n- Field: kind\n- Status: open\n');
    expect(r.notes.map((n) => [n.id, n.rows, n.fields, n.status])).toEqual([
      ['K1', [{ stem: '2032-03-09', id: 't2' }], ['structure'], 'agreed'],
      ['K2', [{ stem: '2032-03-09', id: 't1' }], ['category'], 'open'],
    ]);
    expect(r.errors).toEqual(['K3: no parseable row, field or status']);
  });

  // A draft of three stops and three trips, ten minutes each, to try the markers on.
  const six = (): Draft => {
    const rows = Array.from({ length: 6 }, (_, i) => {
      const start = new Date(T0 + i * 10 * MIN).toISOString().replace('.000Z', '+00:00');
      const end = new Date(T0 + (i + 1) * 10 * MIN).toISOString().replace('.000Z', '+00:00');
      const stop = i % 2 === 0;
      const id = `${stop ? 's' : 't'}${Math.floor(i / 2) + 1}`;
      return stop
        ? { type: 'stop', id, start, end, kind: 'place', label: 'x', lat: null, lng: null, note: '' }
        : { type: 'trip', id, start, end, kind: 'drive', car: 'c', miles: 2, miles_source: 'dashcam', category: null, track: [], note: '' };
    });
    return draftOf(JSON.stringify({ format: 'tripsheet-golden-draft', version: 3, period: 'p91', time_zone: 'UTC', days: [{ day: '2032-03-09', rows, events: [] }] }));
  };
  const table = (cells: Record<string, string>) => {
    const row = (id: string, kind: string, cat: string, note = '') => `| ${id} | 00:00 | ${kind} | | x | | ${cat} | ok | ${note} |`;
    return [
      '---', 'checked: [stops, trips, kind, category]', '---', '',
      '| # | Time | Kind | Car | Place | Mi | Category | Ok | Note |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      row('s1', 'home', '', cells.s1), row('t1', 'drive', cells.c1 ?? 'delivery'), row('s2', 'place', '', cells.s2),
      row('t2', 'drive', cells.c2 ?? 'delivery'), row('s3', 'venue', '', cells.s3), row('t3', 'drive', 'personal'),
    ].join('\n');
  };

  it('[merge next] drops the trip between and joins the two stops, keeping a kind only when both agree', () => {
    const g = must(readGolden(six(), [must(parseDayTable(table({ s2: '[merge next]' })))]));
    expect(g.days[0]!.trips.map((t) => t.ref.id)).toEqual(['t1', 't3']);
    expect(g.days[0]!.stops.map((s) => [s.ref.id, s.kind, s.end - s.start])).toEqual([['s1', 'home', 10 * MIN], ['s2', null, 30 * MIN]]);
  });

  it('[not a stop] joins the two trips: summed miles, a category only when both agree', () => {
    const joined = must(readGolden(six(), [must(parseDayTable(table({ s2: '[not a stop]' })))])).days[0]!.trips;
    expect(joined.map((t) => [t.ref.id, t.rows.map((r) => r.id), t.miles, t.category, t.end - t.start])).toEqual([
      ['t1', ['t1', 't2'], 4, 'delivery', 30 * MIN], ['t3', ['t3'], 2, 'personal', 10 * MIN],
    ]);
    const split = must(readGolden(six(), [must(parseDayTable(table({ s2: '[not a stop]', c2: 'between_orders' })))])).days[0]!.trips;
    expect(split[0]!.category).toBeNull();
  });

  it('a marker that cannot apply (first stop not-a-stop, last stop merge) is an error; no days is an error', () => {
    expect(readGolden(six(), [must(parseDayTable(table({ s1: '[not a stop]' })))])).toEqual({ errors: ['d1: marker cannot apply'] });
    expect(readGolden(six(), [must(parseDayTable(table({ s3: '[merge next]' })))])).toEqual({ errors: ['d1: marker cannot apply'] });
    expect(readGolden({ ...six(), days: [] }, [])).toEqual({ errors: ['the draft has no days'] });
  });

  it('a table whose ids differ from the draft fails loudly', () => {
    const bad = must(parseDayTable(table({}).replace('| t2 |', '| t9 |')));
    expect(readGolden(six(), [bad])).toEqual({ errors: ['d1: day table and draft differ'] });
  });

  it('an Ok cell that is not ok, ? or empty is an error', () => {
    expect('errors' in parseDayTable(table({}).replace('| ok |', '| yes |'))).toBe(true);
  });
});

describe('fromV1', () => {
  // UTC; the golden's day starts 14:00 UTC (08:00 at -06:00).
  const stops: V1Stop[] = [
    { id: 1, arrival_time: '2032-03-09T14:00:00', departure_time: '2032-03-09T14:30:00.5', type: 'home' },
    { id: 2, arrival_time: '2032-03-09T14:50:00.123456', departure_time: '2032-03-09T15:10:00', type: 'restaurant' },
  ];
  const leg = (o: Partial<V1Leg>): V1Leg => ({ start_time: '2032-03-09T14:30:00.5', end_time: '2032-03-09T14:50:00.123456', movement_type: 'driving', classification: 'to_pickup', needs_review: 0, distance_meters: 8046.72, to_stop_id: 2, ...o });

  it('maps restaurant to venue, cuts a microsecond fraction to ms and converts meters to miles', () => {
    const a = fromV1([leg({})], stops);
    expect(a.trips[0]).toMatchObject({ end: Date.parse('2032-03-09T14:50:00.123Z'), start: Date.parse('2032-03-09T14:30:00.500Z'), kind: 'drive', category: 'to_pickup', endKind: 'venue', inReview: false, miles: 5 });
    expect(a.covers).toEqual({ start: Date.parse('2032-03-09T14:00:00Z'), end: Date.parse('2032-03-09T15:10:00Z') });
  });

  it('gives a walk no category, and a golden trip past the covers is outside coverage, not missed', () => {
    expect(fromV1([leg({ movement_type: 'walking', classification: 'personal' })], stops).trips[0]!.category).toBeNull();
    const a = fromV1([leg({})], stops); // v1 ends at 09:10 local: t2 (09:10 to 09:30) lies outside
    const r = compare(mini(), a, []);
    expect(r.counts).toMatchObject({ compared: 1, outsideCoverage: 1, missed: 0 });
    expect(r.differences).toEqual([]);
  });
});

describe('fromV2', () => {
  it('reads review items as in review and the next stop as the end kind', () => {
    const stop = (start: number, end: number, kind: string) => ({ kind: 'stop', start, end, type: { value: kind } }) as unknown as Item;
    const trip = { kind: 'trip', start: m(30), end: m(50), mode: 'drive', category: { value: 'delivery', evidence: [{ rule: 'CLS-03' }] }, reviews: [{ rule: 'REV-02' }], distance: { value: 1609.344 } } as unknown as Item;
    const a = fromV2([stop(m(0), m(30), 'home'), trip, stop(m(50), m(70), 'venue')]);
    expect(a.trips).toEqual([{ start: m(30), end: m(50), kind: 'drive', category: 'delivery', inReview: true, miles: 1, endKind: 'venue', rules: ['REV-02', 'CLS-03'] }]);
    expect(a.covers).toEqual({ start: m(0), end: m(70) });
  });
});

describe('sameStopKind', () => {
  it('golden place matches an unlabeled actual stop; other kinds must be equal', () => {
    expect(sameStopKind('place', 'stop')).toBe(true);
    expect(sameStopKind('venue', 'venue')).toBe(true);
    expect(sameStopKind('home', 'stop')).toBe(false);
    expect(sameStopKind('stop', 'place')).toBe(false);
  });
});

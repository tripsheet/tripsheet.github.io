import { describe, expect, it } from 'vitest';
import { DEDUCTIBLE, type Category } from '../../src/core/golden';
import { buildLog, csvCell, logCsv, PURPOSE, withPlace, type LogNames, type LogRow } from '../../src/core/log';
import { buildReport, COMMUTE, type YearSettings } from '../../src/core/report';
import type { Item, Review, StopKind, TripChain } from '../../src/core/segment';
import { utcFromLocal } from '../../src/core/time';
import type { Registry } from '../../src/core/venues';

// Design 0035: synthetic stop → trip → stop sequences (America/New_York); no real data.
const TZ = 'America/New_York';
const MI = 1609.344;
const P = { lat: 40, lng: -75 };
const STORE_AT = { lat: 40.01, lng: -75.01 };
let clock = 0;
let nth = 0; // pickups and passed-through stops each get a place of their own: a row never holds one place twice (D-124)
interface S { kind?: StopKind; place?: string | null; event?: 'pickup' | 'delivery'; store?: string; offerPoint?: boolean; personal?: 'short' | 'long'; back?: 'start' | 'end'; picked?: { name: string; id: string | null }; at?: typeof P }
function stop(o: S = {}): Item {
  const start = clock; clock += 300_000;
  return {
    kind: 'stop', start, end: clock, position: { value: o.at ?? (o.personal || o.event === 'pickup' ? { lat: 41 + (nth++) / 1000, lng: -75 } : P), confidence: 1, evidence: [], source: 'timeline_visit' },
    type: { value: o.kind ?? 'stop', confidence: 1, evidence: [], place: o.place ?? null }, visit: null, halt: null, carryMeters: 0,
    offer: null, offerPoint: o.offerPoint ?? false, personal: o.personal ?? null, ...(o.back ? { back: o.back } : {}), ...(o.picked ? { picked: o.picked } : {}),
    events: o.event ? [{ time: start, kind: o.event, order: `p1|d1|${o.store ?? 'Store'}`, rule: 'EVT-01', confidence: 1, evidence: [] }] : [],
    confidence: 1, evidence: [], reviews: [],
  } as unknown as Item;
}
interface T { cat: Category; mi?: number; reviews?: Review[]; awaiting?: 'SEG-12' | null; chain?: TripChain | null }
function trip(o: T): Item {
  const start = clock; clock += 600_000;
  return {
    kind: 'trip', start, end: clock, mode: 'drive', parts: [], activities: [], route: null, awaiting: o.awaiting ?? null, carryInMeters: 0, offerAt: null,
    distance: { value: (o.mi ?? 2) * MI, confidence: 1, evidence: [], source: 'line' },
    category: { value: o.cat, confidence: 1, evidence: [] }, chain: o.chain ?? null,
    vehicle: { value: 'car', confidence: 1, evidence: [] }, confidence: 1, evidence: [], reviews: o.reviews ?? [],
  } as unknown as Item;
}
const at = (day: string): void => { clock = utcFromLocal(day, '10:00', TZ)!; };
const registry: Pick<Registry, 'venues' | 'pins'> = { venues: [], pins: [{ store: 'Burger Barn', center: STORE_AT, radius: 30, folded: [], evidence: [] }] };
const names: LogNames = { labels: new Map([['label:fx', 'Flex station']]), registry };
const on = (o: Partial<YearSettings> = {}): YearSettings => ({ officeHome: null, officeLost: false, acceptedOrders: false, ...o });
function logOf(items: Item[], settings = new Map<number, YearSettings>()) {
  const r = buildReport({ items, timeZone: TZ, vehicles: [{ id: 'car', name: 'car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null }], periods: [], readings: [], explained: [], settings, homeUnconfirmed: false });
  const y = r.years.find((x) => x.year === 2026)!;
  return { y, log: buildLog(y, items, names, TZ) };
}
const view = (r: LogRow) => [r.destination, r.named, r.purpose];

describe('OUT-05, LOC-06 buildLog (design 0035)', () => {
  it('names each row and its purpose; the total is the report\'s business miles; weeks and purposes add up', () => {
    at('2026-03-06'); // a Friday
    const items = [
      stop({ kind: 'home' }), trip({ cat: 'commute_to_dash', mi: 5 }),
      stop({ event: 'pickup', store: 'Taco Town' }), trip({ cat: 'delivery', mi: 3.33 }),
      stop({ event: 'delivery' }), trip({ cat: 'refuel', mi: 1.1 }),
      stop({ kind: 'place', place: null }), trip({ cat: 'between_orders', mi: 0.7 }),
      stop({ personal: 'short' }), trip({ cat: 'to_pickup', mi: 2 }),
      stop({ event: 'pickup', store: 'Pho Place' }),
    ];
    at('2026-03-09'); // Monday: a new ISO week
    items.push(trip({ cat: 'flex', mi: 4 }), stop({ kind: 'place', place: 'label:fx' }), trip({ cat: 'flex', mi: 6 }), stop());
    const { y, log } = logOf(items);
    expect(log.rows.map(view)).toEqual([
      ['DoorDash customer', 'customer', 'DoorDash delivery'],
      ['Gas station', 'gas', 'Refuel during deliveries'],
      ['Pho Place', 'store', 'Drive to DoorDash pickup'], // CAN-07 (e): the between_orders trip and the pickup trip, joined through a short personal stop
      ['Flex station', 'label', 'Amazon Flex'],
      ['Amazon Flex customer', 'flex_customer', 'Amazon Flex'],
    ]);
    expect(log.rows[2]).toMatchObject({ seq: 7, joined: [9], miles: 2.7 });
    expect(log.total.miles).toBe(y.business.miles);
    expect(log.total.trips).toBe(5); // rows, one fewer than the report's trips: two are joined
    expect(y.business.trips).toHaveLength(6);
    expect(log.weeks.map((w) => [w.monday, w.trips])).toEqual([['2026-03-02', 3], ['2026-03-09', 2]]);
    expect(log.weeks.reduce((s, w) => s + w.miles, 0)).toBeCloseTo(log.total.miles, 9);
    expect(log.byCategory.reduce((s, c) => s + c.miles, 0)).toBeCloseTo(log.total.miles, 9);
    expect(log.rows[0]!.date).toBe('2026-03-06');
  });

  it('D-27: trips in review or awaiting an answer, and commutes with no OUT-12 setting, are never rows', () => {
    at('2026-04-01');
    const items = [
      stop({ kind: 'home' }), trip({ cat: 'commute_to_dash' }),
      stop({ event: 'pickup' }), trip({ cat: 'delivery', reviews: [{ rule: 'CLS-06', question: 'q', key: { start: 0, end: 1 } }] }),
      stop({ event: 'delivery' }), trip({ cat: 'between_orders', awaiting: 'SEG-12' }),
      stop(), trip({ cat: 'cancelled_order', reviews: [{ rule: 'CLS-07', question: 'q', key: { start: 0, end: 1 } }] }),
      stop({ at: STORE_AT }), trip({ cat: 'delivery', mi: 1 }), stop({ event: 'delivery' }),
    ];
    const { y, log } = logOf(items);
    expect(log.rows.map((r) => r.seq)).toEqual([9]);
    expect(log.total.miles).toBe(y.business.miles);
    expect(y.inReview.trips).toHaveLength(3); // shown next to the log, not in it
  });

  it('OUT-05 (issue #290): a destination holds no invisible or control characters; a name with nothing else names nothing', () => {
    at('2026-05-04');
    const named = (store: string) => logOf([stop(), trip({ cat: 'to_pickup' }), stop({ event: 'pickup', store })]).log.rows;
    expect(named('Taco\u202e \u200bTown\u0007\n2')[0]).toMatchObject({ destination: 'Taco Town 2', named: 'store' });
    expect(logCsv(named('\u200b=1+1'))).toContain(",'=1+1,");
    expect(named('\u200b\u202e')[0]!.destination).toBe('DoorDash store');
  });

  it('LOC-06: an offer point is skipped for the chain\'s store; a cancelled order names the store CLS-07 matched; home', () => {
    at('2026-05-04');
    const items = [
      stop(), trip({ cat: 'to_pickup' }), stop({ offerPoint: true }), trip({ cat: 'to_pickup' }), stop({ event: 'pickup', store: 'Noodle Nook' }),
      trip({ cat: 'cancelled_order' }), stop({ at: STORE_AT }),
      trip({ cat: 'commute_from_dash', chain: { straight: true, homes: ['h1'] } }), stop({ kind: 'home', place: 'h1' }),
      trip({ cat: 'commute_accepted', chain: { straight: false, homes: ['h1'] } }), stop({ event: 'pickup', store: '' }),
    ];
    const { log } = logOf(items, new Map([[2026, on({ officeHome: 'h1', acceptedOrders: true })]]));
    expect(log.rows.map((r) => [...view(r), r.via])).toEqual([
      ['Noodle Nook', 'store', 'Drive to DoorDash pickup', 2],
      ['Noodle Nook', 'store', 'Drive to DoorDash pickup', null],
      ['Burger Barn', 'cancelled_store', 'Drive to DoorDash pickup (order cancelled)', null],
      ['Home', 'home', 'Drive back after DoorDash deliveries', null],
      ['DoorDash store', 'store', 'Drive to DoorDash pickup after an accepted offer', null], // no store in the order id: no name made up, and no stop left to skip to
    ]);
    expect(log.rows.map((r) => r.rule)).toEqual(['OUT-02', 'OUT-02', 'OUT-02', 'OUT-12', 'OUT-13']);
  });

  it('CAN-07 (e), OUT-05: trips either side of a short personal stop are one row; with two such stops, one row of three trips', () => {
    at('2026-07-01');
    const items = [
      stop({ event: 'delivery' }), trip({ cat: 'between_orders', mi: 1 }), stop({ personal: 'short' }), trip({ cat: 'between_orders', mi: 2 }),
      stop({ personal: 'short' }), trip({ cat: 'to_pickup', mi: 3 }), stop({ event: 'pickup', store: 'Pho Place' }),
    ];
    const { y, log } = logOf(items);
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0]).toMatchObject({ seq: 1, joined: [3, 5], destination: 'Pho Place', named: 'store', category: 'to_pickup', purpose: 'Drive to DoorDash pickup', miles: 6, via: null });
    expect(log.total.miles).toBe(y.business.miles);
    expect(log.weeks.map((w) => w.trips)).toEqual([1]);
  });

  it('D-124: a row never holds one place twice: drives around stops where the car came back stay rows of their own, named by the place', () => {
    at('2026-07-01');
    const store = { lat: 40.02, lng: -75 }, other = { lat: 40.03, lng: -75 };
    const rows = (marks: ('start' | 'end' | undefined)[], mid: Item[] = []) => {
      const { y, log } = logOf([
        stop({ event: 'delivery' }), trip({ cat: 'between_orders', mi: 1 }), ...mid, stop({ personal: 'short', at: store, ...(marks[0] ? { back: marks[0] } : {}) }), trip({ cat: 'between_orders', mi: 2 }),
        stop({ personal: 'short', at: P, ...(marks[1] ? { back: marks[1] } : {}) }), trip({ cat: 'to_pickup', mi: 3 }), stop({ event: 'pickup', store: 'Pho Place', at: store }),
      ]);
      expect(log.total.miles).toBe(y.business.miles);
      return log.rows.map((r) => [r.destination, r.miles]);
    };
    const apart = [['Pho Place', 1], ['DoorDash customer', 2], ['Pho Place', 3]];
    expect(rows(['end', 'start'])).toEqual(apart);
    expect(rows([undefined, undefined])).toEqual(apart); // long enough to be stops without SEG-11 d
    // A stop of another order in between never names the place the car came back to.
    expect(rows(['end', 'start'], [stop({ event: 'pickup', store: 'Other Store', at: other }), trip({ cat: 'delivery', mi: 1 })])).toEqual([['Other Store', 1], ...apart]);
  });

  it('CAN-07 (e): a short personal stop whose next trip is not a row (in review) is not joined; the row is named by the next point', () => {
    at('2026-07-02');
    const items = [
      stop({ event: 'delivery' }), trip({ cat: 'between_orders', mi: 1 }), stop({ personal: 'short' }),
      trip({ cat: 'to_pickup', mi: 3, reviews: [{ rule: 'CAN-04', question: 'q', key: { start: 0, end: 1 } }] }), stop({ event: 'pickup', store: 'Pho Place' }),
    ];
    const { log } = logOf(items);
    expect(log.rows.map((r) => [r.destination, r.joined, r.miles])).toEqual([['Pho Place', [], 1]]);
  });

  it('CAN-07 (e): the first row keeps its date and week when the join crosses midnight', () => {
    at('2026-07-05');
    clock = utcFromLocal('2026-07-05', '23:50', TZ)!;
    const items = [stop({ event: 'delivery' }), trip({ cat: 'between_orders' }), stop({ personal: 'short' }), trip({ cat: 'to_pickup' }), stop({ event: 'pickup', store: 'Late Shift' })];
    const { log } = logOf(items);
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0]).toMatchObject({ date: '2026-07-05', monday: '2026-06-29', destination: 'Late Shift' });
  });

  it('CAN-07 (e): a join never crosses New Year; each year\'s log holds its own trips', () => {
    clock = utcFromLocal('2026-12-31', '23:45', TZ)!;
    const items = [stop({ event: 'delivery' }), trip({ cat: 'between_orders', mi: 1 }), stop({ personal: 'short' }), trip({ cat: 'to_pickup', mi: 2 }), stop({ event: 'pickup', store: 'Pho Place' })];
    const { log } = logOf(items);
    expect(items[3]!.start).toBeGreaterThan(utcFromLocal('2027-01-01', '00:00', TZ)!);
    expect(log.rows.map((r) => [r.date, r.destination, r.joined, r.miles])).toEqual([['2026-12-31', 'Pho Place', [], 1]]);
  });

  it('LOC-06: a pickup whose order names no store stays "DoorDash store"; it is never named by a later delivery stop', () => {
    at('2026-07-07');
    const items = [stop({ event: 'delivery' }), trip({ cat: 'to_pickup', mi: 1 }), stop({ event: 'pickup', store: '' }), trip({ cat: 'delivery', mi: 2 }), stop({ event: 'delivery' })];
    const { log } = logOf(items);
    expect(log.rows.map((r) => [r.destination, r.named])).toEqual([['DoorDash store', 'store'], ['DoorDash customer', 'customer']]);
  });

  it('LOC-06, Q4 (a): a cancelled order names its venue, or "DoorDash store" when none is known; a delivery into a refuel stop is named by the next point', () => {
    at('2026-07-06');
    const items = [
      stop({ event: 'delivery' }), trip({ cat: 'cancelled_order' }), stop({ at: STORE_AT }),
      trip({ cat: 'cancelled_order' }), stop({ at: { lat: 41, lng: -76 } }),
      trip({ cat: 'delivery' }), stop({ place: 'gas' }), trip({ cat: 'delivery' }), stop({ event: 'delivery' }),
    ];
    const { log } = logOf(items);
    expect(log.rows.map((r) => [r.destination, r.named])).toEqual([['Burger Barn', 'cancelled_store'], ['DoorDash store', 'cancelled_store'], ['DoorDash customer', 'customer'], ['DoorDash customer', 'customer']]);
    expect(log.rows.some((r) => r.destination === 'Stop during DoorDash deliveries')).toBe(false);
  });

  it('LOC-06, D-85: the place the user picked names a cancelled order before the nearest venue; miles do not change; no other category reads it', () => {
    at('2026-07-07');
    const day = (picked?: { name: string; id: string | null }) => [stop({ event: 'delivery' }), trip({ cat: 'cancelled_order' }), stop({ at: STORE_AT, ...(picked ? { picked } : {}) }), trip({ cat: 'to_pickup' }), stop({ event: 'pickup', store: 'Pho Place' })];
    const plain = logOf(day()).log, store = logOf(day({ name: 'Taco Town', id: null })).log, map = logOf(day({ name: 'Map Diner', id: 'node/1' })).log;
    expect([plain, store, map].map((l) => [l.rows[0]!.destination, l.rows[0]!.named])).toEqual([['Burger Barn', 'cancelled_store'], ['Taco Town', 'picked'], ['Map Diner', 'picked_map']]);
    expect(store.total).toEqual(plain.total);
    expect(logOf([stop({ event: 'delivery' }), trip({ cat: 'between_orders' }), stop({ picked: { name: 'Taco Town', id: null } })]).log.rows[0]!.destination).toBe('DoorDash store');
  });

  it('OUT-05: a between_gigs trip is "Between orders" (design 0035 Q1 a)', () => {
    at('2026-06-01');
    const { log } = logOf([stop({ event: 'delivery' }), trip({ cat: 'between_gigs' }), stop({ kind: 'place', place: 'label:fx' })]);
    expect(log.rows.map(view)).toEqual([['Flex station', 'label', 'Between orders']]);
  });

  it('OUT-05: every category that can reach the business figure has a purpose', () => {
    for (const c of [...DEDUCTIBLE, ...COMMUTE]) expect(PURPOSE[c], c).toBeTruthy();
  });
});

describe('OUT-05 logCsv (design 0035 5.4)', () => {
  const row = (destination: string, miles = 2.25): LogRow => ({ seq: 0, date: '2026-03-06', monday: '2026-03-02', destination, named: 'store', via: null, at: null, category: 'to_pickup', rule: 'OUT-02', purpose: 'Drive to DoorDash pickup', miles, joined: [] });
  it('writes a BOM, the header and CRLF rows with one-decimal miles', () => {
    expect(logCsv([row('Taco Town', 1234.56)])).toBe('﻿Date,Destination,Business purpose,Miles\r\n2026-03-06,Taco Town,Drive to DoorDash pickup,1234.6\r\n');
  });
  it('neutralizes formulas and quotes commas, quotes and line breaks', () => {
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe('"\'=HYPERLINK(""http://x"",""y"")"');
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-2+3')).toBe("'-2+3");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('\tcmd')).toBe("'\tcmd");
    expect(csvCell('\rx')).toBe('"\'\rx"');
    expect(csvCell('Pizza, Pasta & "More"')).toBe('"Pizza, Pasta & ""More"""');
    expect(csvCell('Two\nlines')).toBe('"Two\nlines"');
    expect(csvCell('  =1+1')).toBe("'  =1+1");
    expect(csvCell('\n=1+1')).toBe('"\'\n=1+1"');
    expect(csvCell("Joe's Diner")).toBe("Joe's Diner");
    expect(logCsv([row('=1+1')]).split('\r\n')[1]).toBe("2026-03-06,'=1+1,Drive to DoorDash pickup,2.3");
  });
});

describe('LOC-06 (a), (d) at and withPlace (design 0061)', () => {
  it('customer and gas rows carry the naming stop\'s position, a joined row its last trip\'s, any other row null; figures are untouched', () => {
    at('2026-03-06');
    const C1 = { lat: 40.5, lng: -75.5 }, G = { lat: 40.6, lng: -75.6 }, C2 = { lat: 40.7, lng: -75.7 };
    const items = [
      stop({ kind: 'home' }), trip({ cat: 'commute_to_dash', mi: 5 }),
      stop({ event: 'pickup', store: 'Taco Town' }), trip({ cat: 'delivery', mi: 3 }),
      stop({ event: 'delivery', at: C1 }), trip({ cat: 'refuel', mi: 1 }),
      stop({ at: G }), trip({ cat: 'between_orders', mi: 1 }),
      stop({ personal: 'short' }), trip({ cat: 'delivery', mi: 2 }),
      stop({ event: 'delivery', at: C2 }),
    ];
    const { y, log } = logOf(items);
    expect(log.rows.map((r) => [r.named, r.at])).toEqual([['customer', C1], ['gas', G], ['customer', C2]]);
    expect(log.rows.map((r) => r.destination)).toEqual(['DoorDash customer', 'Gas station', 'DoorDash customer']);
    expect(log.total.miles).toBe(y.business.miles);
  });
  it('names a customer with city and neighborhood, with city only, a gas row with the city, and keeps the generic name without a city', () => {
    const c = { destination: 'DoorDash customer', named: 'customer' } as const, g = { destination: 'Gas station', named: 'gas' } as const;
    expect(withPlace(c, { city: 'Springfield', neighborhood: 'Downtown' })).toBe('DoorDash customer, Springfield, Downtown');
    expect(withPlace(c, { city: 'Springfield', neighborhood: null })).toBe('DoorDash customer, Springfield');
    expect(withPlace(g, { city: 'Springfield', neighborhood: 'Downtown' })).toBe('Gas station, Springfield');
    expect(withPlace(c, { city: null, neighborhood: 'Downtown' })).toBe('DoorDash customer');
    expect(withPlace({ destination: 'Pho Place', named: 'store' }, { city: 'Springfield', neighborhood: null })).toBe('Pho Place');
  });
});

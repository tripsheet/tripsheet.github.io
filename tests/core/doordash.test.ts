import { describe, expect, it } from 'vitest';
import { mergeDoorDash, orderEvents, orderEventTimes, parseDoorDash, type DoorDashFile } from '../../src/core/doordash';
import normal from '../fixtures/synthetic/SRC-03-normal.csv?raw';
import skipped from '../fixtures/synthetic/SRC-03-skipped-rows.csv?raw';
import noDelivered from '../fixtures/synthetic/SRC-03-no-delivered.csv?raw';
import stacked from '../fixtures/synthetic/SRC-04-stacked.csv?raw';
import ordersA from '../fixtures/synthetic/SRC-07-orders-a.csv?raw';
import ordersB from '../fixtures/synthetic/SRC-07-orders-b.csv?raw';

const read = (id: string, text: string): DoorDashFile => {
  const r = parseDoorDash(id, text);
  if (!r.ok) throw new Error(r.warning.text);
  return r.file;
};
const at = (t: string) => Date.parse(`2026-03-02T${t}Z`);
const HEADER = 'ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,ORDER_STATUS';

describe('parseDoorDash (SRC-03, SRC-05)', () => {
  it('reads a normal file: BOM, CRLF, quoted store, extra columns, nine-digit fractions', () => {
    const f = read('n', normal);
    expect(f.warnings).toEqual([]);
    expect(f.orders.map((o) => [o.store, o.pickup, o.delivery, o.origins])).toEqual([
      ['Test Burger (00001)', at('18:00:00.123'), at('18:20:00'), [{ fileId: 'n', row: 2 }]],
      ['Cafe "Alpha", Main St (Testville)', at('18:40:00'), at('19:05:30.500'), [{ fileId: 'n', row: 3 }]],
      ['Sample Tacos', at('19:20:00'), at('19:45:00'), [{ fileId: 'n', row: 4 }]],
    ]);
  });

  it('skips bad rows with a coded warning per row, keeps exactly 24 h and an empty store', () => {
    const f = read('s', skipped);
    expect(f.warnings.map((w) => [w.code, w.origin?.row])).toEqual([
      ['DD_BAD_TIME', 2], // missing pickup
      ['DD_BAD_TIME', 3], // Feb 30
      ['DD_NOT_AFTER', 4], // delivery equals pickup
      ['DD_NOT_AFTER', 5], // delivery before pickup
      ['DD_OVER_24H', 6], // 24 h + 1 s
      ['DD_EMPTY_STORE', 9],
      ['DD_NOT_DELIVERED', undefined],
    ]);
    expect(f.orders.map((o) => [o.origins[0]!.row, o.store])).toEqual([[7, 'Sample Tacos'], [9, '']]);
  });

  it('a file with no delivered orders is read, with warnings', () => {
    const r = parseDoorDash('e', noDelivered);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.file.orders).toEqual([]);
      expect(r.file.warnings.map((w) => w.code)).toEqual(['DD_NOT_DELIVERED', 'DD_NO_ORDERS']);
    }
  });

  it('rejects a file that is not a DoorDash CSV', () => {
    const codeOf = (text: string) => { const r = parseDoorDash('x', text); return r.ok ? null : r.warning.code; };
    expect(codeOf('')).toBe('DD_NOT_CSV');
    expect(codeOf('\r\n')).toBe('DD_NOT_CSV');
    expect(codeOf(`${HEADER}\n"2026-03-02 18:00:00,x`)).toBe('DD_NOT_CSV');
    expect(codeOf('ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,ORDER_STATUS\n')).toBe('DD_MISSING_COLUMN');
  });

  it('counts rows by record, so a quoted line break does not shift later rows', () => {
    const f = read('q', `${HEADER}\n2026-03-02 18:00:00,2026-03-02 18:10:00,"Two\nlines",Order Delivered\n2026-03-02 18:00:00,2026-03-02 18:00:00,A,Order Delivered\n`);
    expect(f.orders[0]!.store).toBe('Two\nlines');
    expect(f.warnings.map((w) => [w.code, w.origin?.row])).toEqual([['DD_NOT_AFTER', 3]]);
  });

  it('decides the 24 h bound past the millisecond', () => {
    const row = (p: string, d: string) => `${HEADER}\n2026-03-02 18:00:00.${p},2026-03-03 18:00:00.${d},A,Order Delivered\n`;
    expect(read('o', row('0000001', '0000002')).warnings.map((w) => w.code)).toEqual(['DD_OVER_24H', 'DD_NO_ORDERS']);
    expect(read('o', row('0000002', '0000001')).orders).toHaveLength(1);
  });
});

describe('SRC-03: ORDER_CREATED_TIME', () => {
  it('is kept when parsable and null otherwise, with no warning', () => {
    const csv = [
      'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,ORDER_STATUS',
      '2026-03-02 17:50:00,2026-03-02 18:00:00,2026-03-02 18:20:00,A,Order Delivered',
      'soon,2026-03-02 19:00:00,2026-03-02 19:20:00,B,Order Delivered',
      ',2026-03-02 20:00:00,2026-03-02 20:20:00,C,Order Delivered',
    ].join('\n');
    const f = read('c', csv);
    expect(f.warnings).toEqual([]);
    expect(f.orders.map((o) => o.created)).toEqual([at('17:50:00'), null, null]);
    expect(read('d', `${HEADER}\n2026-03-02 18:00:00,2026-03-02 18:20:00,A,Order Delivered`).orders[0]!.created).toBeNull();
  });
});

describe('order identity (SRC-04)', () => {
  it('stacked orders stay two; an identical row collapses keeping both origins', () => {
    const orders = read('k', stacked).orders;
    expect(orders.map((o) => [o.store, o.delivery, o.origins.map((x) => x.row)])).toEqual([
      ['Test Burger (00001)', at('18:30:00'), [2]],
      ['Test Burger (00001)', at('18:42:00'), [3]],
      ['Sample Tacos', at('19:30:00'), [4, 5]],
    ]);
  });

  it('rows differing only past the millisecond stay two orders', () => {
    const f = read('p', `${HEADER}\n2026-03-02 18:00:00.0000001,2026-03-02 18:10:00,A,Order Delivered\n2026-03-02 18:00:00.0000002,2026-03-02 18:10:00,A,Order Delivered\n`);
    expect(f.orders).toHaveLength(2);
    expect(f.orders[0]!.pickup).toBe(f.orders[1]!.pickup);
  });
});

describe('mergeDoorDash (SRC-07)', () => {
  it('overlapping exports give the union once, whatever the file order', () => {
    const a = read('a', ordersA);
    const b = read('b', ordersB);
    const ab = mergeDoorDash([a, b]);
    const ba = mergeDoorDash([b, a]);
    expect(ab.map((o) => o.store)).toEqual(['Test Burger (00001)', 'Sample Tacos', 'Cafe Beta']);
    expect(ab.map((o) => o.origins.length)).toEqual([2, 2, 1]);
    expect(ba.map((o) => o.id)).toEqual(ab.map((o) => o.id));
    expect(orderEventTimes(ab)).toEqual([at('18:15:00'), at('18:30:00'), at('19:10:00'), at('19:30:00'),
      Date.parse('2026-03-03T12:10:00Z'), Date.parse('2026-03-03T12:35:00Z')]);
  });

  it('the same file imported twice changes nothing', () => {
    const a = read('a', ordersA);
    expect(mergeDoorDash([a, a])).toEqual(mergeDoorDash([a]));
  });
});

describe('orderEvents (design 0011)', () => {
  it('lists pickups and deliveries in time order, naming the order', () => {
    const orders = [
      { id: 'b', store: 'B', pickup: 5000, delivery: 9000, created: null, origins: [] },
      { id: 'a', store: 'A', pickup: 1000, delivery: 5000, created: null, origins: [] },
    ];
    expect(orderEvents(orders).map((e) => `${e.time}${e.kind[0]}${e.order}`)).toEqual(['1000pa', '5000pb', '5000da', '9000db']);
  });
});

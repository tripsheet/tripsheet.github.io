import { describe, expect, it } from 'vitest';
import type { Order } from '../../src/core/doordash';
import type { DoorDashText } from '../../src/core/items';
import { mergeSms, pairOffers, readSmsFile, sameStore, type SmsFile } from '../../src/core/sms';
import mixed from '../fixtures/synthetic/SRC-09-sms-file.sms?raw';

const read = (text: string, id = 'f'): SmsFile => {
  const r = readSmsFile(text, id);
  if (!r.ok) throw new Error(r.error);
  return r.file;
};
const MIN = 60_000;
const T = Date.UTC(2026, 0, 5, 18, 0, 0);
const text = (m: number, store: string | null, o: Partial<DoorDashText> = {}): DoorDashText =>
  ({ kind: 'offer', time: T + m * MIN, store, others: 0, origin: { fileId: 'f', index: 0 }, ...o });
const order = (id: string, store: string, pickupMin: number, o: Partial<Order> = {}): Order =>
  ({ id, store, pickup: T + pickupMin * MIN, delivery: T + (pickupMin + 20) * MIN, created: null, origins: [], ...o });

describe('SRC-09-sms-file', () => {
  it('keeps exactly the five records, with no body text, name or address; counts the rest', () => {
    const f = read(mixed);
    expect(f.texts.map((t) => [t.kind, t.store, t.others, t.origin.index])).toEqual([
      ['offer', 'Pizza Place', 0, 0],
      ['offer', 'Pizza Place', 1, 1],
      ['cancel', 'Taco Spot', 0, 2],
      ['cancel', 'Noodle Bar', 0, 3],
      ['removed', null, 0, 5],
    ]);
    expect(f.counts).toEqual({ otherSender: 1, sent: 1, unused: 2 });
    const dump = JSON.stringify(f.texts);
    for (const secret of ['Alex', 'Sam', 'Jordan', 'Example Street', 'Fake Road', 'proportional', 'verification']) expect(dump).not.toContain(secret);
    expect(Object.keys(f.texts[2]!).sort()).toEqual(['kind', 'origin', 'others', 'store', 'time']);
  });

  it('stores a copy without the other sender, keeps the sent message of the DoorDash conversation, and says how many were dropped', () => {
    const f = read(mixed);
    expect(f.stored.dropped).toBe(1);
    const copy = JSON.parse(f.stored.text) as { listSms: { adress: string; type: number }[] };
    expect(copy.listSms).toHaveLength(8);
    expect(new Set(copy.listSms.map((m) => m.adress))).toEqual(new Set(['+15550000000']));
    expect(copy.listSms.filter((m) => m.type === 2)).toHaveLength(1);
    expect(JSON.stringify(copy)).not.toContain('123456');
  });

  it('stores the file as imported when every message is DoorDash\'s', () => {
    const only = JSON.stringify({ listSms: [{ adress: '+15550000000', body: 'New Order: Go to Pizza Place', time: T, type: 1 }], size: 0 });
    const f = read(only);
    expect(f.stored).toEqual({ text: only, dropped: 0 });
  });

  it('rejects another shape with a clear message', () => {
    for (const bad of ['not json', '{}', '{"listSms":{}}', '[]', '{"listSms":[{"adress":"x","body":"b","time":"1","type":1}]}']) {
      const r = readSmsFile(bad, 'f');
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/listSms/);
    }
    const none = readSmsFile(JSON.stringify({ listSms: [{ adress: 'a', body: 'hello', time: 1, type: 1 }] }), 'f');
    expect(none).toMatchObject({ ok: false });
  });
});

describe('EVT-08-resend (SRC-09)', () => {
  it('collapses identical records across files and drops an offer of the same store within 2 min of a kept one', () => {
    const a = { ...read(mixed, 'a'), texts: [text(0, 'Pizza Place'), text(10, 'Taco Spot')] };
    const b = { ...read(mixed, 'b'), texts: [text(0, 'Pizza Place'), text(2, 'Pizza Place'), text(3, 'Pizza Place'), text(2, 'Taco Spot')] };
    const merged = mergeSms([a, b]);
    expect(merged.map((t) => [(t.time - T) / MIN, t.store])).toEqual([[0, 'Pizza Place'], [2, 'Taco Spot'], [3, 'Pizza Place'], [10, 'Taco Spot']]);
  });

  it('keeps an offer of the same store within 2 min when its stack count changed: a new batch (D-73)', () => {
    const a = { ...read(mixed, 'a'), texts: [text(0, 'Pizza Place', { others: 2 }), text(1, 'Pizza Place', { others: 1 }), text(2, 'Pizza Place', { others: 1 })] };
    expect(mergeSms([a]).map((t) => [(t.time - T) / MIN, t.others])).toEqual([[0, 2], [1, 1]]);
  });
});

describe('EVT-08 pairing', () => {
  it('EVT-08-pair-window: a pickup 90 min after the text pairs, 91 min does not; the offer carries confidence and evidence', () => {
    const r90 = pairOffers([order('a', 'Pizza Place', 90)], [text(0, 'Pizza Place')]);
    expect(r90.offers).toHaveLength(1);
    expect(r90.offers[0]).toMatchObject({ order: 'a', confidence: 0.9 });
    expect(r90.offers[0]!.evidence[0]!.rule).toBe('EVT-08');
    const r91 = pairOffers([order('a', 'Pizza Place', 91)], [text(0, 'Pizza Place')]);
    expect(r91.offers).toEqual([]);
    expect(r91.info).toHaveLength(1);
    // A pickup before the text never pairs either.
    expect(pairOffers([order('a', 'Pizza Place', -1)], [text(0, 'Pizza Place')]).offers).toEqual([]);
  });

  it('EVT-08-pair-window: store comparison ignores case and punctuation and the final " (...)"', () => {
    const t = text(0, 'pizza place');
    expect(pairOffers([order('a', 'Pizza Place (00123)', 10)], [t]).offers).toHaveLength(1);
    expect(pairOffers([order('a', 'PIZZA-PLACE', 10)], [t]).offers).toHaveLength(1);
    expect(pairOffers([order('a', 'Pizza Palace', 10)], [t]).offers).toEqual([]);
  });

  it('EVT-08-name: a final " - <code>" or " #<code>", "&" and "and", and one name starting the other (D-73)', () => {
    expect(sameStore('Pizza Place', 'PIZZA PLACE #0298')).toBe(true);
    expect(sameStore('Pizza Place', 'Pizza Place - 001872')).toBe(true);
    expect(sameStore('Pizza Place Kitchen and Bar', 'Pizza Place - 5645')).toBe(true);
    expect(sameStore('Pizza Place', 'Pizza Place Express (Main St)')).toBe(true);
    expect(sameStore('B B pizza and wings', 'B & B Pizza Wings & More (Main St)')).toBe(true);
    expect(sameStore('Pizza Place', 'PizzaPlace (12)')).toBe(true);
    expect(sameStore('Pizza Place', 'Pizza Palace - 12')).toBe(false);
    expect(sameStore('Pizza Place', 'Taco Spot - Pizza Place')).toBe(false);
    expect(sameStore('Pizza Place', 'Pizza - Place')).toBe(true);
    expect(sameStore('&', 'Pizza Place')).toBe(false);
    expect(pairOffers([order('a', 'Pizza Place #12', 10)], [text(0, 'pizza place')]).offers).toHaveLength(1);
  });

  it('EVT-08-stack-count: a later offer of the same store with a smaller count takes the order; with a larger count the first keeps it (D-73)', () => {
    const down = pairOffers([order('a', 'Pizza Place', 20)], [text(0, 'Pizza Place', { others: 2 }), text(4, 'Pizza Place', { others: 1 })]);
    expect(down.offers.map((o) => [o.order, (o.text.time - T) / MIN])).toEqual([['a', 4]]);
    expect(down.info.map((t) => [(t.time - T) / MIN, t.others])).toEqual([[0, 2]]);
    const up = pairOffers([order('a', 'Pizza Place', 20)], [text(0, 'Pizza Place', { others: 2 }), text(4, 'Pizza Place', { others: 4 })]);
    expect(up.offers.map((o) => [o.order, (o.text.time - T) / MIN])).toEqual([['a', 0]]);
    expect(up.info.map((t) => [(t.time - T) / MIN, t.others])).toEqual([[4, 4]]);
    // A second order of the store does not make the larger batch's text an offer of its own.
    const two = pairOffers([order('a', 'Pizza Place', 20), order('b', 'Pizza Place', 60)], [text(0, 'Pizza Place', { others: 2 }), text(4, 'Pizza Place', { others: 4 })]);
    expect(two.offers.map((o) => o.order)).toEqual(['a']);
    // A smaller batch takes the order the larger one held, though a later order of the store is free.
    const steal = pairOffers([order('a', 'Pizza Place', 15), order('b', 'Pizza Place', 60)], [text(0, 'Pizza Place', { others: 2 }), text(10, 'Pizza Place')]);
    expect(steal.offers.map((o) => [o.order, (o.text.time - T) / MIN])).toEqual([['a', 10]]);
  });

  it('EVT-08-created-after-text: an order created after the text is not a candidate; a null creation time is not tested', () => {
    const t = text(0, 'Pizza Place');
    expect(pairOffers([order('a', 'Pizza Place', 10, { created: T + MIN })], [t]).offers).toEqual([]);
    expect(pairOffers([order('a', 'Pizza Place', 10, { created: T })], [t]).offers).toHaveLength(1);
    expect(pairOffers([order('a', 'Pizza Place', 10, { created: null })], [t]).offers).toHaveLength(1);
  });

  it('EVT-08-stacked-in-hand: a stacked offer while an order is in hand is information only', () => {
    // 'held' is picked up at -5 and delivered at 15, so it is in hand at the text's time.
    const r = pairOffers([order('held', 'Pizza Place', -5), order('a', 'Pizza Place', 10)], [text(0, 'Pizza Place', { others: 2 })]);
    expect(r.offers).toEqual([]);
    expect(r.info.map((t) => t.others)).toEqual([2]);
  });

  it('EVT-08-stacked-first-offer: a stacked offer with no order in hand pairs like an unstacked one (#136)', () => {
    // 'done' was delivered at 0, the text's time: not in hand any more.
    const r = pairOffers([order('done', 'Taco Spot', -20), order('a', 'Pizza Place', 10)], [text(0, 'Pizza Place', { others: 1 })]);
    expect(r.offers.map((o) => [o.order, o.confidence])).toEqual([['a', 0.9]]);
    expect(r.offers[0]!.evidence[0]!.note).toContain('and 1 other store, no order in hand');
    expect(r.info).toEqual([]);
    // The same text with an order picked up exactly at its time (in hand, EVT-04) stays information.
    expect(pairOffers([order('held', 'Taco Spot', 0), order('a', 'Pizza Place', 10)], [text(0, 'Pizza Place', { others: 1 })]).offers).toEqual([]);
  });

  it('EVT-08-declined-offer: an earlier text takes the order; the later one is information; cancel and removed are information', () => {
    const texts = [text(0, 'Pizza Place'), text(5, 'Pizza Place'), text(6, null, { kind: 'removed' }), text(7, 'Taco Spot', { kind: 'cancel' })];
    const r = pairOffers([order('a', 'Pizza Place', 20)], texts);
    expect(r.offers.map((o) => [o.order, (o.text.time - T) / MIN])).toEqual([['a', 0]]);
    expect(r.info.map((t) => [t.kind, (t.time - T) / MIN])).toEqual([['offer', 5], ['removed', 6], ['cancel', 7]]);
  });

  it('takes the unpaired candidate with the earliest pickup', () => {
    const r = pairOffers([order('late', 'Pizza Place', 40), order('early', 'Pizza Place', 20)], [text(0, 'Pizza Place'), text(30, 'Pizza Place')]);
    expect(r.offers.map((o) => o.order)).toEqual(['early', 'late']);
  });
});

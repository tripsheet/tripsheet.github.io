import { describe, expect, it } from 'vitest';
import { cutCard, mergeCard, parseCard, type CardFile } from '../../src/core/card';
import csv from '../fixtures/synthetic/SRC-13-card-statement.csv?raw';

const read = (text: string, id = 'a'): CardFile => {
  const r = parseCard(id, text);
  if (!r.ok) throw new Error(r.reason);
  return r.file;
};

describe('SRC-13 card statement', () => {
  it('keeps fuel rows only, by category, and the copy holds nothing else', () => {
    const f = read(csv);
    expect(f.rows.map(({ origin: _o, ...r }) => r)).toEqual([
      { date: '2032-01-05', cents: 4217, merchant: 'IMAGINARY FUEL 0123', reference: "'320320050000000001'" },
      { date: '2032-01-06', cents: 5500, merchant: 'STORE, THE', reference: null },
    ]);
    expect(f.stored.dropped).toBe(3); // the grocery, the credit and the payment
    expect(f.stored.text).not.toMatch(/NOWHERE|GROCER|Pay at pump|PAYMENT/);
    expect(read(f.stored.text).rows.map((r) => r.cents)).toEqual([4217, 5500]);
  });
  it('a file without the columns is refused', () => {
    expect(parseCard('a', 'Date,Amount\n01/05/2032,1.00\n').ok).toBe(false);
  });
  it('SRC-07: overlapping files collapse by reference, else by date, amount and description', () => {
    expect(mergeCard([read(csv, 'a'), read(csv, 'b')])).toHaveLength(2);
  });
  it('STO-13: a cut keeps the row numbers', () => {
    const copy = read(csv).stored.text;
    const cut = cutCard(copy, { from: -Infinity, to: Date.UTC(2032, 0, 6) })!;
    expect(cut).toMatchObject({ left: 1, changed: true });
    expect(read(cut.text).rows.map((r) => r.origin.row)).toEqual([3]);
  });
});

import { describe, expect, it } from 'vitest';
import { cutGpay, mergeGpay, parseGpay, type GpayFile } from '../../src/core/gpay';
import { sniffKind } from '../../src/worker/import';
import html from '../fixtures/synthetic/SRC-14-gpay-activity.html?raw';
import overlap from '../fixtures/synthetic/SRC-14-gpay-overlap.html?raw';
import csv from '../fixtures/synthetic/SRC-13-card-statement.csv?raw';

const read = (text: string, id = 'a'): GpayFile => {
  const r = parseGpay(id, text);
  if (!r.ok) throw new Error(r.reason);
  return r.file;
};
const POS = { lat: 12.345678, lng: -45.678901 };

describe('SRC-14 Google Pay activity', () => {
  it('reads whole-dollar taps: EST is UTC-5 in winter and summer, a failed tap, no place', () => {
    const f = read(html);
    expect(f.taps.map(({ origin: _o, ...t }) => t)).toEqual([
      { time: Date.UTC(2032, 0, 6, 3, 40), cents: 7500, position: POS, failed: false },
      { time: Date.UTC(2032, 6, 6, 4, 30), cents: 10000, position: POS, failed: false },
      { time: Date.UTC(2032, 0, 6, 5, 5, 9), cents: 100, position: null, failed: true },
    ]);
    expect(f.stored.dropped).toBe(4); // cents, an enriched merchant, no amount, an unknown zone
    expect(f.warnings).toEqual(['1 payment(s) skipped: the time cannot be read.', '1 payment(s) skipped: no amount.']);
  });
  it('the stored copy holds no text of the file and reads back the same', () => {
    const f = read(html);
    expect(f.stored.text).not.toMatch(/Google|place|Burgers/);
    expect(read(f.stored.text).taps.map((t) => t.time)).toEqual(f.taps.map((t) => t.time));
  });
  it('an export in another language is refused, asking for English', () => {
    const other = html.replaceAll('Used Google Pay to attempt contactless payment', 'Invented other wording');
    const r = parseGpay('a', other);
    expect(r).toMatchObject({ ok: false });
    expect(!r.ok && r.reason).toContain('English');
  });
  it('SRC-07: overlapping exports collapse', () => {
    expect(mergeGpay([read(html, 'a'), read(overlap, 'b')])).toHaveLength(4);
  });
  it('STO-13: a cut leaves the other taps their indexes', () => {
    const cut = cutGpay(read(html).stored.text, { from: -Infinity, to: Date.UTC(2032, 0, 6, 4) })!;
    expect(cut).toMatchObject({ left: 2, changed: true });
    expect(read(cut.text).taps.map((t) => t.origin.index)).toEqual([1, 2]);
  });
  it('SRC-10: both files are recognized by content', () => {
    expect(sniffKind(html)).toBe('gpay');
    expect(sniffKind(csv)).toBe('card');
    expect(sniffKind('<html><head><title>My Activity History</title></head><body><p>Search<br></p></body></html>')).toBeNull();
  });
});

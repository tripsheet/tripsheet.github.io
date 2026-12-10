import { describe, expect, it } from 'vitest';
import { ImportError } from '../../src/storage/importError';
import { crc32, readZip, writeZip } from '../../src/storage/zip';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const join = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

describe('zip (STO-07)', () => {
  it('crc32 of 123456789 is cbf43926', () => {
    expect(crc32(enc('123456789')).toString(16)).toBe('cbf43926');
  });

  it('STO-07 round trip: entries come back equal, and the same entries give the same bytes', () => {
    const entries = [{ name: 'vault.json', data: enc('{"a":1}') }, { name: 'sources/x', data: new Uint8Array([0, 1, 2, 255]) }, { name: 'empty', data: new Uint8Array() }];
    const bytes = join(writeZip(entries));
    expect(readZip(bytes)).toEqual(entries);
    expect(join(writeZip(entries))).toEqual(bytes);
  });

  it('STO-07 a deflate entry gets the compressed message', () => {
    const bytes = join(writeZip([{ name: 'a', data: enc('hello') }]));
    const dv = new DataView(bytes.buffer);
    dv.setUint16(8, 8, true); // local method
    const cd = bytes.length - 22 - 46 - 1;
    dv.setUint16(cd + 10, 8, true); // central method
    expect(() => readZip(bytes)).toThrow(/compressed by another program/);
  });

  it('STO-07 a changed byte fails the CRC, a cut file is refused, a repeated name is refused', () => {
    const bytes = join(writeZip([{ name: 'a', data: enc('hello') }]));
    const flipped = bytes.slice();
    flipped[30 + 1] = flipped[30 + 1]! ^ 1; // inside the data
    expect(() => readZip(flipped)).toThrow(ImportError);
    expect(() => readZip(bytes.subarray(0, bytes.length - 10))).toThrow(ImportError);
    expect(() => readZip(join(writeZip([{ name: 'a', data: enc('x') }, { name: 'a', data: enc('y') }])))).toThrow(/repeated/);
  });

  it('STO-07 two directory entries pointing at one local header are refused (overlap)', () => {
    const bytes = join(writeZip([{ name: 'a', data: enc('hello') }, { name: 'b', data: enc('world') }]));
    const dv = new DataView(bytes.buffer);
    const cd = bytes.length - 22 - 2 * 47; // names are one byte: each central entry is 47 bytes
    dv.setUint32(cd + 47 + 42, dv.getUint32(cd + 42, true), true); // the second entry's offset = the first's
    expect(() => readZip(bytes)).toThrow(/overlapping/);
  });

  it('STO-07 a local header whose name length differs from the directory is refused', () => {
    const bytes = join(writeZip([{ name: 'a', data: enc('hello') }]));
    new DataView(bytes.buffer).setUint16(26, 5, true);
    expect(() => readZip(bytes)).toThrow(/damaged/);
  });
});

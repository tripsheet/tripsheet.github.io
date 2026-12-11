import { describe, expect, it } from 'vitest';
import { digestHex } from '../../src/storage/backup';
import { Sha256 } from '../../src/storage/sha256';

const hashOf = (bytes: Uint8Array, cuts: number[] = []): string => {
  const h = new Sha256();
  let at = 0;
  for (const c of [...cuts, bytes.length]) { h.update(bytes.subarray(at, c)); at = c; }
  return h.hex();
};
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('Sha256 (SRC-11 incremental file id)', () => {
  it('FIPS 180-4 vectors', () => {
    expect(hashOf(enc(''))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(hashOf(enc('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hashOf(enc('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  });

  it('equals Web Crypto for lengths 0 to 200 and for one-byte pieces', async () => {
    for (let n = 0; n <= 200; n++) {
      const b = Uint8Array.from({ length: n }, (_, i) => (i * 7 + n) & 255);
      expect(hashOf(b)).toBe(await digestHex(b));
    }
    const b = Uint8Array.from({ length: 150 }, (_, i) => i);
    expect(hashOf(b, Array.from({ length: 149 }, (_, i) => i + 1))).toBe(await digestHex(b));
  });

  it('equals Web Crypto for 3 MiB in uneven pieces', async () => {
    const b = new Uint8Array(3 * 1024 * 1024 + 5);
    let x = 12345;
    for (let i = 0; i < b.length; i++) { x = (Math.imul(x, 1103515245) + 12345) >>> 0; b[i] = x >>> 24; }
    const cuts: number[] = [];
    for (let at = 1, step = 1; at < b.length; at += step, step = (step * 3 + 17) % 100_003 + 1) cuts.push(at);
    expect(hashOf(b, cuts)).toBe(await digestHex(b));
  });
});

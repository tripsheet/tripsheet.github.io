import { describe, expect, it } from 'vitest';
import { pack, unpackDigest, unpackText } from '../../src/storage/gzip';
import { Sha256 } from '../../src/storage/sha256';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha = (b: Uint8Array): string => { const h = new Sha256(); h.update(b); return h.hex(); };

describe('STO-12 gzip', () => {
  it('STO-12 pack then unpackText gives the input, ASCII and multi-byte UTF-8', async () => {
    for (const text of ['hello, world', 'Zażółć gęślą jaźń ✓ 日本語 🚗', '']) {
      const gz = await pack(enc(text));
      expect(await unpackText({ encoding: 'gzip', bytes: gz })).toBe(text);
    }
    expect(await unpackText({ encoding: 'none', bytes: enc('plain ✓') })).toBe('plain ✓');
  });

  it('STO-12 unpackDigest gives the SHA-256 and length of the uncompressed bytes', async () => {
    const b = enc('abc ✓'.repeat(1000));
    expect(await unpackDigest(await pack(b), 1 << 20)).toEqual({ sha256: sha(b), size: b.length });
    expect(await unpackDigest(await pack(new Uint8Array()), 10)).toEqual({ sha256: sha(new Uint8Array()), size: 0 });
  });

  it('STO-12 a repetitive dashcam-like text packs to well under a quarter', async () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `[2024-01-01 00:${String(i % 60).padStart(2, '0')}:00]N:10.${String(1000 + i)};E:20.${String(2000 + i)};A:0;S:15;`);
    const b = enc(lines.join('\n'));
    expect((await pack(b)).length).toBeLessThan(b.length / 4);
  });

  it('STO-12 failures: a truncated stream, invalid UTF-8 and a bomb past the cap are errors', async () => {
    const gz = await pack(enc('x'.repeat(5000)));
    const cut = gz.slice(0, gz.length - 12);
    await expect(unpackText({ encoding: 'gzip', bytes: cut })).rejects.toThrow();
    await expect(unpackDigest(cut, 1 << 20)).rejects.toThrow();
    await expect(unpackText({ encoding: 'gzip', bytes: await pack(new Uint8Array([0xff, 0xfe, 0x41])) })).rejects.toThrow();
    await expect(unpackDigest(gz, 100)).rejects.toThrow(/larger/);
    await expect(unpackDigest(new Uint8Array([1, 2, 3]), 100)).rejects.toThrow();
  });
});

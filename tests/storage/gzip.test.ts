import { describe, expect, it } from 'vitest';
import { pack, unpackDigest, unpackText } from '../../src/storage/gzip';
import { Sha256 } from '../../src/storage/sha256';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha = (b: Uint8Array): string => { const h = new Sha256(); h.update(b); return h.hex(); };

describe('STO-12 gzip', () => {
  it('STO-12 pack then unpackText gives the input, ASCII and multi-byte UTF-8', async () => {
    for (const text of ['hello, world', 'Zażółć gęślą jaźń ✓ 日本語 🚗', '']) {
      const gz = await pack(enc(text));
      expect(await unpackText({ encoding: 'gzip', size: enc(text).length, bytes: gz })).toBe(text);
    }
    expect(await unpackText({ encoding: 'none', size: 7, bytes: enc('plain ✓') })).toBe('plain ✓');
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
    await expect(unpackText({ encoding: 'gzip', size: 5000, bytes: cut })).rejects.toThrow();
    await expect(unpackDigest(cut, 1 << 20)).rejects.toThrow();
    await expect(unpackText({ encoding: 'gzip', size: 3, bytes: await pack(new Uint8Array([0xff, 0xfe, 0x41])) })).rejects.toThrow();
    await expect(unpackDigest(gz, 100)).rejects.toThrow(/larger/);
    await expect(unpackDigest(new Uint8Array([1, 2, 3]), 100)).rejects.toThrow();
  });

  it('STO-12 unpackText: a row that inflates past its size, or to another size, is an error', async () => {
    const gz = await pack(enc('y'.repeat(5000)));
    expect(await unpackText({ encoding: 'gzip', size: 5000, bytes: gz })).toBe('y'.repeat(5000));
    await expect(unpackText({ encoding: 'gzip', size: 4999, bytes: gz })).rejects.toThrow(/larger/);
    await expect(unpackText({ encoding: 'gzip', size: 5001, bytes: gz })).rejects.toThrow(/size/);
  });

  it('STO-07 a bomb stops at a cap smaller than one inflated input slice, and reading stops with it', async () => {
    // 20 MiB of zeros packs to about 20 KiB: the first 16 KiB slice alone inflates to many MiB, far past the 1 KiB cap.
    const gz = await pack(new Uint8Array(20 * 1024 * 1024));
    expect(gz.length).toBeLessThan(64 * 1024);
    await expect(unpackDigest(gz, 1024)).rejects.toThrow(/larger/);
    await expect(unpackText({ encoding: 'gzip', size: 1024, bytes: gz })).rejects.toThrow(/larger/);
  });
});

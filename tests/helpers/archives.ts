// Synthetic archives for SRC-12 tests (design 0042): built here, never stored as binary fixtures.
import { crc32 } from '../../src/storage/zip';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
export const bytes = (c: Uint8Array | string): Uint8Array => (typeof c === 'string' ? enc(c) : c);

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

async function through(data: Uint8Array, s: CompressionStream): Promise<Uint8Array> {
  const out: Uint8Array[] = [];
  const reading = (async () => { const r = s.readable.getReader(); for (;;) { const x = await r.read(); if (x.done) return; out.push(x.value); } })();
  const w = s.writable.getWriter();
  await w.write(data as unknown as BufferSource);
  await w.close();
  await reading;
  return concat(out);
}
export const gzip = (data: Uint8Array): Promise<Uint8Array> => through(data, new CompressionStream('gzip'));
const deflateRaw = (data: Uint8Array): Promise<Uint8Array> => through(data, new CompressionStream('deflate-raw'));

export interface ZipSpec {
  name: string; data: Uint8Array | string;
  /** 0 stored, 8 deflate (default), or any other number written as is. */
  method?: number; flags?: number;
  /** Overrides of the directory's CRC-32 or uncompressed size. */
  crc?: number; usize?: number;
}

/**
 * A zip with stored or deflate entries, written as a zip tool would. `directory` lists the central directory's records
 * by entry index (by default each entry once, in order); an index may repeat, pointing two records at one local header.
 */
export async function zip(entries: readonly ZipSpec[], directory?: readonly number[]): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = bytes(e.data);
    const method = e.method ?? 8;
    const body = method === 8 ? await deflateRaw(data) : data;
    const name = enc(e.name);
    const crc = e.crc ?? crc32(data);
    const usize = e.usize ?? data.length;
    const flags = (e.flags ?? 0) | 0x800;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, flags, true); local.setUint16(8, method, true);
    local.setUint32(14, crc, true); local.setUint32(18, body.length, true); local.setUint32(22, usize, true); local.setUint16(26, name.length, true);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, flags, true); cd.setUint16(10, method, true);
    cd.setUint32(16, crc, true); cd.setUint32(20, body.length, true); cd.setUint32(24, usize, true); cd.setUint16(28, name.length, true); cd.setUint32(42, offset, true);
    parts.push(new Uint8Array(local.buffer), name, body);
    central.push(concat([new Uint8Array(cd.buffer), name]));
    offset += 30 + name.length + body.length;
  }
  const records = (directory ?? entries.map((_, i) => i)).map((i) => central[i]!);
  const cdBytes = concat(records);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, records.length, true); end.setUint16(10, records.length, true);
  end.setUint32(12, cdBytes.length, true); end.setUint32(16, offset, true);
  return concat([...parts, cdBytes, new Uint8Array(end.buffer)]);
}

export interface TarSpec { name: string; data?: Uint8Array | string; type?: string; prefix?: string; gnu?: boolean }

function header(name: string, size: number, type: string, prefix = '', gnu = false): Uint8Array {
  const h = new Uint8Array(512);
  const put = (at: number, s: string): void => h.set(enc(s), at);
  put(0, name.slice(0, 100));
  put(100, '0000644\0'); put(108, '0000000\0'); put(116, '0000000\0');
  put(124, `${size.toString(8).padStart(11, '0')}\0`);
  put(136, '00000000000\0');
  put(156, type);
  if (gnu) put(257, 'ustar  \0'); else { put(257, 'ustar\0'); put(263, '00'); put(345, prefix); }
  for (let i = 148; i < 156; i++) h[i] = 0x20;
  const sum = h.reduce((n, b) => n + b, 0);
  put(148, `${sum.toString(8).padStart(6, '0')}\0 `);
  return h;
}
const padded = (d: Uint8Array): Uint8Array => concat([d, new Uint8Array((512 - (d.length % 512)) % 512)]);

/** A tar: regular files (type '0'), folders ('5'), links ('2'), pax ('x') and GNU long names ('L'). */
export function tar(entries: readonly TarSpec[], end = true): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const e of entries) {
    const data = bytes(e.data ?? '');
    parts.push(header(e.name, data.length, e.type ?? '0', e.prefix, e.gnu), padded(data));
  }
  if (end) parts.push(new Uint8Array(1024));
  return concat(parts);
}
/** A pax record `<len> key=value\n`. */
export function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = body.length + 1;
  while (`${len}${body}`.length !== len) len++;
  return `${len}${body}`;
}

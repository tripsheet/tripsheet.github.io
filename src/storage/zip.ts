// A store-only ZIP writer and reader (design 0021; STO-07). No dependency (D-08), no zip64, no compression.
// Pure: no clock (DOS time is fixed at 1980-01-01, so the same entries give the same bytes).
import { ImportError, MSG_COMPRESSED, damaged } from './importError';

export interface ZipEntry { name: string; data: Uint8Array }

/** The largest zip32 file, and the largest file Tripsheet reads or writes. */
export const MAX_ZIP_BYTES = 0xffffffff;
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;

const TABLE = ((): Uint32Array => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 of `data`; pass the previous result as `prev` to continue over the next piece. */
export function crc32(data: Uint8Array, prev = 0): number {
  let c = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Total size writeZip would produce; lets a caller refuse before reading or hashing more. */
export function zipSize(entries: readonly { name: string; size: number }[]): number {
  return entries.reduce((n, e) => n + 30 + e.name.length + e.size + 46 + e.name.length, 22);
}

/** STO-07: headers and data as separate parts, so the data is not copied again. Names are ASCII. */
export function writeZip(entries: readonly ZipEntry[]): Uint8Array[] {
  if (zipSize(entries.map((e) => ({ name: e.name, size: e.data.length }))) > MAX_ZIP_BYTES || entries.length > 0xffff) {
    throw new ImportError('The backup would be larger than a zip file can hold.');
  }
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = new TextEncoder().encode(e.name);
    if (name.length !== e.name.length) throw new Error('zip entry names must be ASCII');
    const crc = crc32(e.data);
    const local = new DataView(new ArrayBuffer(30 + name.length));
    local.setUint32(0, SIG_LOCAL, true); local.setUint16(4, 20, true); // flags 0, method 0, time 0
    local.setUint16(12, DOS_DATE, true); local.setUint32(14, crc, true);
    local.setUint32(18, e.data.length, true); local.setUint32(22, e.data.length, true);
    local.setUint16(26, name.length, true);
    new Uint8Array(local.buffer).set(name, 30);
    const cd = new DataView(new ArrayBuffer(46 + name.length));
    cd.setUint32(0, SIG_CENTRAL, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true);
    cd.setUint16(14, DOS_DATE, true); cd.setUint32(16, crc, true);
    cd.setUint32(20, e.data.length, true); cd.setUint32(24, e.data.length, true);
    cd.setUint16(28, name.length, true); cd.setUint32(42, offset, true);
    new Uint8Array(cd.buffer).set(name, 46);
    parts.push(new Uint8Array(local.buffer), e.data);
    central.push(new Uint8Array(cd.buffer));
    offset += local.byteLength + e.data.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, SIG_END, true);
  end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return [...parts, ...central, new Uint8Array(end.buffer)];
}

/**
 * STO-07: reads a store-only zip; refuses compressed or encrypted entries, a bad CRC-32, a truncated file,
 * a repeated name. Entries are views into `bytes`, not copies.
 */
export function readZip(bytes: Uint8Array): ZipEntry[] {
  const bad = (what: string): ImportError => new ImportError(damaged(what));
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (dv.getUint32(i, true) === SIG_END) { end = i; break; }
  }
  if (end < 0) throw bad('zip: no end record');
  const count = dv.getUint16(end + 10, true);
  const cdSize = dv.getUint32(end + 12, true);
  const cdOffset = dv.getUint32(end + 16, true);
  if (dv.getUint16(end + 4, true) !== 0 || dv.getUint16(end + 6, true) !== 0 || dv.getUint16(end + 8, true) !== count) throw bad('zip: split archive');
  if (cdOffset + cdSize > end) throw bad('zip: directory outside the file');
  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  const latin1 = new TextDecoder('latin1');
  let p = cdOffset;
  let prevEnd = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > end || dv.getUint32(p, true) !== SIG_CENTRAL) throw bad('zip: directory entry');
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const crc = dv.getUint32(p + 16, true);
    const csize = dv.getUint32(p + 20, true);
    const usize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    if (p + 46 + nameLen + extraLen + commentLen > end) throw bad('zip: directory entry');
    const name = latin1.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 1) throw bad('zip: encrypted entry');
    if (method !== 0) throw new ImportError(MSG_COMPRESSED);
    if (csize !== usize) throw bad('zip: entry sizes');
    if (seen.has(name)) throw bad('zip: repeated entry');
    seen.add(name);
    if (local < prevEnd) throw bad('zip: overlapping entries');
    if (local + 30 > cdOffset || dv.getUint32(local, true) !== SIG_LOCAL) throw bad('zip: entry header');
    if (dv.getUint16(local + 6, true) !== 0 || dv.getUint16(local + 8, true) !== 0 || dv.getUint16(local + 26, true) !== nameLen) throw bad('zip: entry header');
    const start = local + 30 + nameLen + dv.getUint16(local + 28, true);
    if (start + usize > cdOffset) throw bad('zip: entry outside the file');
    prevEnd = start + usize;
    const data = bytes.subarray(start, start + usize);
    if (crc32(data) !== crc) throw bad('zip: checksum of an entry');
    entries.push({ name, data });
  }
  return entries;
}

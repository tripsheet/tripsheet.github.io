// Archives of source files (design 0042; SRC-12): zip (stored or deflate entries), gzip, tar and tar.gz. Read with the
// browser's own DecompressionStream (D-08: no dependency), so the worker and Node tests run the same code. This module
// only unpacks: each file it gives is imported as if picked on its own (SRC-10); the archive itself is never stored.
// Every pass over an archive is one sequential read of `file.stream()` (design 0044): on Android a picked file usually
// cannot seek, so many small reads at offsets each read the file from its start.
import { ImportError } from './importError';
import { crc32 } from './zip';

/**
 * SRC-12: the most files read from one archive. There is no size limit (D-65, Q2): memory is bounded without one, since
 * SRC-10 reads a file whole only up to its 128 MiB limit and streams a larger Timeline export; a decompression bomb can
 * only keep the user's own tab busy, as a huge file picked on its own can.
 */
export interface ArchiveLimits { entries: number }
export const ARCHIVE_LIMITS: ArchiveLimits = { entries: 10_000 };

// SRC-12: fixed texts (CLAUDE.md rule 7); never built from the archive's content.
const cannotRead = (what: string): string => `Tripsheet cannot read this archive (${what}). Unpack it and import the files inside. Nothing was stored.`;
export const MSG_ARCHIVE_DAMAGED = cannotRead('damaged');
export const MSG_ZIP64 = cannotRead('a zip64 archive');
export const MSG_SPLIT = cannotRead('a split archive');
export const MSG_TOO_MANY = cannotRead('more than 10 000 files');
export const MSG_NESTED = 'This is an archive inside the archive. Unpack it and import the files inside. Nothing was stored.';
export const MSG_METHOD = 'This file is compressed with a method Tripsheet cannot read. Unpack the archive and import the file itself. Nothing was stored.';
export const MSG_ENCRYPTED = 'This file is password-protected. Unpack the archive and import the file itself. Nothing was stored.';
export const MSG_ENTRY_DAMAGED = 'This file is damaged inside the archive. Nothing was stored.';

export type ArchiveKind = 'zip' | 'gzip' | 'tar';

/**
 * A file inside an archive, read once, in archive order. Its stream fails with an ImportError (a fixed text) when the
 * file is damaged, before it ends, so a reader that needs the whole file never sees a damaged one.
 */
export interface ArchiveFile { size: number; stream(): ReadableStream<Uint8Array>; arrayBuffer(): Promise<ArrayBuffer> }

/** One entry: a file to import, or its refusal; `path` is the name inside the archive, shown as text only. */
export type ArchiveEntry = { path: string; file: ArchiveFile } | { path: string; refused: string };

/** What SRC-12 reads of a picked file: its head and a zip's tail at offsets, everything else as one stream. */
export type ArchiveSource = Pick<Blob, 'size' | 'slice' | 'stream'>;

/** STO-10: the archive's own bytes read so far in this pass; `checking` in the pass that checks it whole. */
export type ArchiveProgress = (read: number, size: number, checking: boolean) => void;

export type ArchiveList =
  /** STO-07: a Tripsheet backup; nothing in it is read. */
  | { kind: 'backup' }
  | { kind: 'refused'; reason: string }
  /** Checked whole; `entries()` reads them, once. `single`: a gzip of one file, listed under the archive's own name. */
  | { kind: 'ok'; single: boolean; entries: () => AsyncGenerator<ArchiveEntry> };

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
/** Input pieces fed to a decompressor (as STO-12 does), so a limit is checked after a bounded amount of work. */
const SLICE = 16 * 1024;

const latin1 = new TextDecoder('latin1');

/** `ustar\0` or GNU's `ustar  \0` at 257, and a valid header checksum: "ustar" in a text file is not enough. */
function isTarHeader(h: Uint8Array): boolean {
  if (h.length < 512) return false;
  const magic = latin1.decode(h.subarray(257, 265));
  if (!magic.startsWith('ustar\u0000') && magic !== 'ustar  \u0000') return false;
  return octal(h, 148, 8) === checksum(h);
}

/** SRC-12: by the first bytes, never by the file name. */
export function archiveKindOf(head: Uint8Array): ArchiveKind | null {
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && ((head[2] === 3 && head[3] === 4) || (head[2] === 5 && head[3] === 6))) return 'zip';
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) return 'gzip';
  return isTarHeader(head) ? 'tar' : null;
}

async function bytesOf(b: Pick<Blob, 'arrayBuffer'>): Promise<Uint8Array> { return new Uint8Array(await b.arrayBuffer()); }

/** A zip name: UTF-8 when flag bit 11 says so, else Latin-1. A tar name: UTF-8 when valid, else Latin-1. */
function nameOf(b: Uint8Array, utf8: boolean): string {
  if (utf8) return new TextDecoder('utf-8').decode(b);
  return latin1.decode(b);
}
function tarName(b: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return latin1.decode(b); }
}

/**
 * SRC-12, STO-10: the file read once, in order, cut into pieces of at most 16 KiB (no copy) and pulled only as fast as
 * they are read. `progress` sees the bytes handed on, once per whole percent.
 */
function fileStream(file: ArchiveSource, checking: boolean, onProgress: ArchiveProgress | undefined): ReadableStream<Uint8Array> {
  const reader = file.stream().getReader();
  let held = new Uint8Array(0), read = 0, percent = -1;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      while (held.length === 0) {
        const r = await reader.read();
        if (r.done) { c.close(); return; }
        held = r.value;
      }
      const piece = held.subarray(0, SLICE);
      held = held.subarray(piece.length);
      read += piece.length;
      const p = Math.floor((read / file.size) * 100);
      if (p !== percent) { percent = p; onProgress?.(read, file.size, checking); }
      c.enqueue(piece);
    },
    async cancel(reason) { await reader.cancel(reason); },
  }, { highWaterMark: 0 });
}
const inflate = (s: ReadableStream<Uint8Array>, format: 'gzip' | 'deflate-raw'): ReadableStream<Uint8Array> =>
  s.pipeThrough(new DecompressionStream(format) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);

/** An ArchiveFile over an iterator of pieces; the iterator throws ImportError on damage. Read once. */
function fileOf(size: number, pieces: AsyncIterator<Uint8Array>): ArchiveFile {
  let used = false;
  const stream = (): ReadableStream<Uint8Array> => {
    if (used) throw new Error('An archive file is read once.');
    used = true;
    // A reader that cancels leaves the rest to the entry's drain, so the archive goes on to its next file.
    return new ReadableStream<Uint8Array>({
      async pull(c) {
        try {
          const r = await pieces.next();
          if (r.done) c.close(); else c.enqueue(r.value);
        } catch (e) { c.error(e); }
      },
    }, { highWaterMark: 0 });
  };
  return {
    size, stream,
    async arrayBuffer() {
      const out = new Uint8Array(size);
      let at = 0;
      const reader = stream().getReader();
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        if (at + r.value.length > size) throw new ImportError(MSG_ENTRY_DAMAGED);
        out.set(r.value, at);
        at += r.value.length;
      }
      if (at !== size) throw new ImportError(MSG_ENTRY_DAMAGED);
      return out.buffer;
    },
  };
}

/** The first bytes of pieces (up to 512), and the pieces again from the start. */
async function withHead(pieces: AsyncIterator<Uint8Array>): Promise<{ head: Uint8Array; pieces: AsyncIterator<Uint8Array> }> {
  const held: Uint8Array[] = [];
  let n = 0;
  while (n < 512) {
    const r = await pieces.next();
    if (r.done) break;
    held.push(r.value);
    n += r.value.length;
  }
  const head = new Uint8Array(Math.min(n, 512));
  let at = 0;
  for (const p of held) { if (at >= head.length) break; const s = p.subarray(0, head.length - at); head.set(s, at); at += s.length; }
  const again = (async function* () { yield* held; for (;;) { const r = await pieces.next(); if (r.done) return; yield r.value; } })();
  return { head, pieces: again };
}

/**
 * SRC-12: one entry's pieces as an ArchiveEntry: an archive inside the archive is refused (one level only). `drain`
 * ends the entry before the next one: it stops what the reader left unread and calls `skipRest`, which reads the rest
 * of the entry's own bytes from the archive's stream (never decompressing them), so the archive goes on.
 */
async function entryOf(path: string, size: number, raw: AsyncGenerator<Uint8Array>, skipRest: () => Promise<void>): Promise<{ entry: ArchiveEntry; drain: () => Promise<void> }> {
  const drain = async (): Promise<void> => { await raw.return(undefined).catch(() => undefined); await skipRest(); };
  let head: Uint8Array, pieces: AsyncIterator<Uint8Array>;
  try { ({ head, pieces } = await withHead(raw)); } catch (e) {
    return { entry: { path, refused: e instanceof ImportError ? e.message : MSG_ENTRY_DAMAGED }, drain };
  }
  if (archiveKindOf(head) !== null) return { entry: { path, refused: MSG_NESTED }, drain };
  return { entry: { path, file: fileOf(size, pieces) }, drain };
}

/** The rest of a range, read and dropped. */
const skipAll = (range: AsyncGenerator<Uint8Array>) => async (): Promise<void> => { for (;;) { if ((await range.next()).done) return; } };

/**
 * A range's pieces, ended by a fixed text on an early end. Read with next() rather than yield*, so stopping this
 * generator leaves the range itself to skipAll.
 */
async function* rangePieces(range: AsyncGenerator<Uint8Array>, onShort: () => void = () => undefined): AsyncGenerator<Uint8Array> {
  for (;;) {
    let r: IteratorResult<Uint8Array>;
    try { r = await range.next(); } catch (e) { if (e instanceof Damaged) { onShort(); throw new ImportError(MSG_ENTRY_DAMAGED); } throw e; }
    if (r.done) return;
    yield r.value;
  }
}

/** SRC-12: recognize the archive by its first 512 bytes and check it whole; null when it is not an archive. */
export async function listArchive(file: ArchiveSource, name: string, limits: ArchiveLimits = ARCHIVE_LIMITS, onProgress?: ArchiveProgress): Promise<ArchiveList | null> {
  const kind = archiveKindOf(await bytesOf(file.slice(0, 512)));
  if (kind === 'zip') return listZip(file, limits, onProgress);
  if (kind === 'tar') return listTar(file, limits, onProgress);
  if (kind === 'gzip') return listGzip(file, name, limits, onProgress);
  return null;
}

// --- tar -------------------------------------------------------------------------------------------------------

/** A tar number field: octal digits, ended by NUL or space; null when it is not one (base-256 is not read). */
function octal(h: Uint8Array, at: number, len: number): number | null {
  let n = 0, digits = 0;
  for (let i = at; i < at + len; i++) {
    const c = h[i]!;
    if (c === 0 || c === 0x20) { if (digits > 0) break; continue; }
    if (c < 0x30 || c > 0x37) return null;
    n = n * 8 + (c - 0x30);
    digits++;
  }
  return digits > 0 ? n : null;
}
function checksum(h: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < 512; i++) s += i >= 148 && i < 156 ? 0x20 : h[i]!;
  return s;
}
function cstr(h: Uint8Array, at: number, len: number): Uint8Array {
  const end = h.subarray(at, at + len).indexOf(0);
  return h.subarray(at, end < 0 ? at + len : at + end);
}

class Damaged extends Error {}

/** pax records `<len> key=value\n`: the `path` and `size` this reader uses. */
function paxFields(b: Uint8Array): { path?: string; size?: number } {
  const out: { path?: string; size?: number } = {};
  let i = 0;
  while (i < b.length) {
    const sp = b.indexOf(0x20, i);
    if (sp < 0) throw new Damaged();
    const len = Number(latin1.decode(b.subarray(i, sp)));
    if (!Number.isSafeInteger(len) || len <= sp - i || i + len > b.length || b[i + len - 1] !== 0x0a) throw new Damaged();
    const rec = b.subarray(sp + 1, i + len - 1);
    const eq = rec.indexOf(0x3d);
    if (eq > 0) {
      const key = latin1.decode(rec.subarray(0, eq));
      const value = rec.subarray(eq + 1);
      if (key === 'path') out.path = tarName(value);
      if (key === 'size') { const n = Number(latin1.decode(value)); if (!/^\d+$/.test(latin1.decode(value)) || !Number.isSafeInteger(n)) throw new Damaged(); out.size = n; }
    }
    i += len;
  }
  return out;
}

const MAX_HEADER_DATA = 1024 * 1024;
const pad = (n: number): number => (512 - (n % 512)) % 512;

/** What a tar walk needs from its input: the next bytes, in order. */
interface Bytes {
  /** Exactly `n` bytes, or fewer at the end of the input. */
  read(n: number): Promise<Uint8Array>;
  /** The next `n` bytes as pieces; throws Damaged at an early end. */
  pieces(n: number): AsyncGenerator<Uint8Array>;
  skip(n: number): Promise<void>;
  /** Release the stream when done. */
  cancel?(): Promise<void>;
}

/**
 * SRC-12: the tar headers, one regular file at a time (type `0`, NUL or `7`; pax `path` and `size`, GNU `L`, ustar
 * prefix). The caller reads or skips each file's `size` bytes before asking for the next.
 */
async function* tarWalk(input: Bytes): AsyncGenerator<{ path: string; size: number }> {
  let longName: string | undefined;
  let pax: { path?: string; size?: number } = {};
  for (;;) {
    const h = await input.read(512);
    if (h.length === 0) return; // no end blocks: accepted, as tar does
    if (h.length < 512) throw new Damaged();
    if (h.every((b) => b === 0)) return; // the end
    if (octal(h, 148, 8) !== checksum(h)) throw new Damaged();
    const type = h[156]!;
    const headerSize = octal(h, 124, 12);
    if (headerSize === null) throw new Damaged();
    // A pax `size` describes the next file, never a pax or GNU header in between.
    const size = type === 0x78 || type === 0x4c ? headerSize : (pax.size ?? headerSize);
    if (type === 0x78 || type === 0x4c) { // pax 'x', GNU 'L': they describe the next header
      if (size > MAX_HEADER_DATA) throw new Damaged();
      const parts: Uint8Array[] = [];
      for await (const p of input.pieces(size)) parts.push(p.slice());
      const data = new Uint8Array(size);
      let at = 0;
      for (const p of parts) { data.set(p, at); at += p.length; }
      await input.skip(pad(size));
      if (type === 0x78) pax = paxFields(data); else longName = tarName(cstr(data, 0, data.length));
      continue;
    }
    const prefix = latin1.decode(h.subarray(257, 263)) === 'ustar\u0000' ? cstr(h, 345, 155) : new Uint8Array();
    const short = tarName(cstr(h, 0, 100));
    const path = pax.path ?? longName ?? (prefix.length > 0 ? `${tarName(prefix)}/${short}` : short);
    pax = {};
    longName = undefined;
    if (type === 0x30 || type === 0 || type === 0x37) yield { path, size }; // the caller reads or skips the data
    else await input.skip(size);
    await input.skip(pad(size));
  }
}

/** A stream read exactly as asked; `onBytes` sees every byte that comes out of it. */
function streamBytes(stream: ReadableStream<Uint8Array>, onBytes: (n: number) => void = () => undefined): Bytes & { cancel(): Promise<void>; rest(): AsyncGenerator<Uint8Array> } {
  const reader = stream.getReader();
  const buf: Uint8Array[] = [];
  let have = 0, ended = false;
  const fill = async (n: number): Promise<void> => {
    while (have < n && !ended) {
      const r = await reader.read();
      if (r.done) { ended = true; break; }
      onBytes(r.value.length);
      if (r.value.length > 0) { buf.push(r.value); have += r.value.length; }
    }
  };
  async function* pieces(n: number): AsyncGenerator<Uint8Array> {
    let left = n;
    while (left > 0) {
      if (have === 0) await fill(1);
      if (have === 0) throw new Damaged();
      const first = buf[0]!;
      const piece = first.length <= left ? first : first.subarray(0, left);
      if (piece === first) buf.shift(); else buf[0] = first.subarray(left);
      have -= piece.length;
      left -= piece.length;
      yield piece;
    }
  }
  return {
    async read(n) {
      await fill(n);
      const out = new Uint8Array(Math.min(n, have));
      let at = 0;
      for await (const p of pieces(out.length)) { out.set(p, at); at += p.length; }
      return out;
    },
    pieces,
    async skip(n) { for await (const _ of pieces(n)) { /* discarded */ } },
    async *rest() { for (;;) { if (have === 0) await fill(1); if (have === 0) return; const p = buf.shift()!; have -= p.length; yield p; } },
    async cancel() { await reader.cancel().catch(() => undefined); },
  };
}

/** SRC-12: the check of a tar walk (headers and the file count), before anything is read for import. */
async function checkTar(input: Bytes, limits: ArchiveLimits): Promise<string | null> {
  let files = 0;
  for await (const f of tarWalk(input)) {
    if (++files > limits.entries) return MSG_TOO_MANY;
    await input.skip(f.size);
  }
  return null;
}

/** The entries of a tar walk. */
async function* tarEntries(input: Bytes): AsyncGenerator<ArchiveEntry> {
  try {
    for await (const f of tarWalk(input)) {
      const range = input.pieces(f.size);
      let short = false;
      const { entry, drain } = await entryOf(f.path, f.size, rangePieces(range, () => { short = true; }), skipAll(range));
      yield entry;
      await drain();
      if (short) throw new Damaged(); // the input ended inside this entry: the rest of the archive is gone
    }
  } catch (e) {
    // The check passed, so the second read of the same bytes cannot differ; if it does, the import stops here.
    if (e instanceof Damaged) throw new ImportError(MSG_ARCHIVE_DAMAGED);
    throw e;
  } finally {
    await input.cancel?.();
  }
}

async function listTar(file: ArchiveSource, limits: ArchiveLimits, onProgress: ArchiveProgress | undefined): Promise<ArchiveList> {
  const input = streamBytes(fileStream(file, true, onProgress));
  try {
    const bad = await checkTar(input, limits);
    if (bad !== null) return { kind: 'refused', reason: bad };
  } catch (e) {
    if (e instanceof Damaged) return { kind: 'refused', reason: MSG_ARCHIVE_DAMAGED };
    throw e;
  } finally {
    await input.cancel();
  }
  return { kind: 'ok', single: false, entries: () => tarEntries(streamBytes(fileStream(file, false, onProgress))) };
}

// --- gzip and tar.gz ------------------------------------------------------------------------------------------

/**
 * SRC-12: one pass decompresses it all (gzip checks its CRC-32 and length only at the end of the stream), counting the
 * bytes and walking the tar headers when it is a tar.gz. Only then are its files read, in a second pass.
 */
async function listGzip(file: ArchiveSource, name: string, limits: ArchiveLimits, onProgress: ArchiveProgress | undefined): Promise<ArchiveList> {
  let total = 0;
  const input = streamBytes(inflate(fileStream(file, true, onProgress), 'gzip'), (n) => { total += n; });
  let tar = false;
  try {
    const first = await input.read(512);
    tar = isTarHeader(first);
    if (tar) {
      const bad = await checkTar(prepend(first, input), limits);
      if (bad !== null) return { kind: 'refused', reason: bad };
    }
    for await (const _ of input.rest()) { /* to the end: the CRC-32 and length are checked there */ }
  } catch {
    return { kind: 'refused', reason: MSG_ARCHIVE_DAMAGED }; // Damaged, or the decompressor's own error
  } finally {
    await input.cancel();
  }
  if (tar) return { kind: 'ok', single: false, entries: () => tarEntries(streamBytes(inflate(fileStream(file, false, onProgress), 'gzip'))) };
  // One compressed file, listed under the archive's own name.
  const size = total;
  return {
    kind: 'ok', single: true,
    async *entries() {
      const raw = (async function* () {
        const reader = inflate(fileStream(file, false, onProgress), 'gzip').getReader();
        let n = 0;
        try {
          for (;;) {
            let r: ReadableStreamReadResult<Uint8Array>;
            try { r = await reader.read(); } catch { throw new ImportError(MSG_ENTRY_DAMAGED); }
            if (r.done) break;
            n += r.value.length;
            if (n > size) throw new ImportError(MSG_ENTRY_DAMAGED);
            yield r.value;
          }
          if (n !== size) throw new ImportError(MSG_ENTRY_DAMAGED);
        } finally { await reader.cancel().catch(() => undefined); }
      })();
      const { entry, drain } = await entryOf(name, size, raw, async () => undefined); // the last bytes of the archive
      yield entry;
      await drain();
    },
  };
}
/** The bytes already read, then the rest of the input. */
function prepend(head: Uint8Array, input: Bytes): Bytes {
  let held = head;
  const take = (n: number): Uint8Array => { const out = held.subarray(0, n); held = held.subarray(out.length); return out; };
  return {
    async read(n) {
      const a = take(n);
      if (a.length === n) return a.slice();
      const b = await input.read(n - a.length);
      const out = new Uint8Array(a.length + b.length);
      out.set(a); out.set(b, a.length);
      return out;
    },
    async *pieces(n) { const a = take(n); if (a.length > 0) yield a; if (n > a.length) yield* input.pieces(n - a.length); },
    async skip(n) { const a = take(n); if (n > a.length) await input.skip(n - a.length); },
  };
}

// --- zip ------------------------------------------------------------------------------------------------------

interface ZipItem { path: string; flags: number; method: number; crc: number; csize: number; usize: number; local: number }

/** SRC-12: the central directory, read with two slices at the end of the file, so the archive is never loaded whole. */
async function zipDirectory(file: ArchiveSource): Promise<ZipItem[] | string> {
  const tailStart = Math.max(0, file.size - 22 - 0xffff);
  const tail = await bytesOf(file.slice(tailStart));
  const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let end = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (dv.getUint32(i, true) === SIG_END) { end = i; break; }
  if (end < 0) return file.size > 0xffffffff ? MSG_ZIP64 : MSG_ARCHIVE_DAMAGED;
  if (end >= 20 && dv.getUint32(end - 20, true) === SIG_ZIP64_LOCATOR) return MSG_ZIP64;
  const count = dv.getUint16(end + 10, true);
  const cdSize = dv.getUint32(end + 12, true);
  const cdOffset = dv.getUint32(end + 16, true);
  if (dv.getUint16(end + 4, true) !== 0 || dv.getUint16(end + 6, true) !== 0 || dv.getUint16(end + 8, true) !== count) return MSG_SPLIT;
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || file.size > 0xffffffff) return MSG_ZIP64;
  if (cdOffset + cdSize > tailStart + end) return MSG_ARCHIVE_DAMAGED;
  const cd = await bytesOf(file.slice(cdOffset, cdOffset + cdSize));
  const cv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const out: ZipItem[] = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cd.length || cv.getUint32(p, true) !== SIG_CENTRAL) return MSG_ARCHIVE_DAMAGED;
    const flags = cv.getUint16(p + 8, true);
    const nameLen = cv.getUint16(p + 28, true);
    const next = p + 46 + nameLen + cv.getUint16(p + 30, true) + cv.getUint16(p + 32, true);
    if (next > cd.length) return MSG_ARCHIVE_DAMAGED;
    out.push({
      path: nameOf(cd.subarray(p + 46, p + 46 + nameLen), (flags & 0x800) !== 0),
      flags, method: cv.getUint16(p + 10, true), crc: cv.getUint32(p + 16, true),
      csize: cv.getUint32(p + 20, true), usize: cv.getUint32(p + 24, true), local: cv.getUint32(p + 42, true),
    });
    p = next;
  }
  return out;
}

async function listZip(file: ArchiveSource, limits: ArchiveLimits, onProgress: ArchiveProgress | undefined): Promise<ArchiveList> {
  const dir = await zipDirectory(file);
  if (typeof dir === 'string') return { kind: 'refused', reason: dir };
  // STO-07: a Tripsheet backup goes to "Import vault or backup".
  const names = new Set(dir.map((e) => e.path));
  if (names.has('vault.json') && names.has('sources.json')) return { kind: 'backup' };
  const files = dir.filter((e) => !e.path.endsWith('/')); // folders are skipped
  if (files.length > limits.entries) return { kind: 'refused', reason: MSG_TOO_MANY };
  return { kind: 'ok', single: false, entries: () => zipEntries(file, files, onProgress) };
}

/**
 * SRC-12: one pass over the file, entries in the order of their local headers (design 0044). An entry that starts
 * before the end of the previous one's data (overlapping entries, a known bomb shape) is refused as damaged.
 */
async function* zipEntries(file: ArchiveSource, files: readonly ZipItem[], onProgress: ArchiveProgress | undefined): AsyncGenerator<ArchiveEntry> {
  const order = files.map((e, i) => ({ e, i })).sort((a, b) => a.e.local - b.e.local || a.i - b.i).map((x) => x.e);
  let input: ReturnType<typeof streamBytes> | null = null;
  let at = 0; // the position of `input` in the file
  try {
    for (const e of order) {
      const refuse = (reason: string): ArchiveEntry => ({ path: e.path, refused: reason });
      if (e.flags & 1) { yield refuse(MSG_ENCRYPTED); continue; }
      if (e.method !== 0 && e.method !== 8) { yield refuse(MSG_METHOD); continue; }
      if (e.csize === 0xffffffff || e.usize === 0xffffffff || e.local === 0xffffffff) { yield refuse(MSG_ZIP64); continue; }
      if (e.local < at || e.local + 30 > file.size) { yield refuse(MSG_ENTRY_DAMAGED); continue; }
      input ??= streamBytes(fileStream(file, false, onProgress));
      await input.skip(e.local - at);
      const head = await input.read(30);
      at = e.local + head.length;
      const hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
      if (head.length < 30 || hv.getUint32(0, true) !== SIG_LOCAL) { yield refuse(MSG_ENTRY_DAMAGED); continue; }
      const extra = hv.getUint16(26, true) + hv.getUint16(28, true);
      const start = at + extra;
      if (start + e.csize > file.size || (e.method === 0 && e.csize !== e.usize)) { yield refuse(MSG_ENTRY_DAMAGED); continue; }
      await input.skip(extra);
      const range = input.pieces(e.csize);
      at = start + e.csize; // reached by the drain
      const data = new ReadableStream<Uint8Array>({ // no cancel: the rest of the range is the drain's
        async pull(c) {
          let r: IteratorResult<Uint8Array>;
          try { r = await range.next(); } catch { c.error(new ImportError(MSG_ENTRY_DAMAGED)); return; }
          if (r.done) c.close(); else c.enqueue(r.value);
        },
      }, { highWaterMark: 0 });
      // SRC-12: counted and CRC-checked as it is read; more than declared stops the inflating at once.
      const raw = (async function* () {
        const reader = (e.method === 0 ? data : inflate(data, 'deflate-raw')).getReader();
        let n = 0, crc = 0;
        try {
          for (;;) {
            let r: ReadableStreamReadResult<Uint8Array>;
            try { r = await reader.read(); } catch { throw new ImportError(MSG_ENTRY_DAMAGED); }
            if (r.done) break;
            n += r.value.length;
            if (n > e.usize) throw new ImportError(MSG_ENTRY_DAMAGED);
            crc = crc32(r.value, crc);
            yield r.value;
          }
          if (n !== e.usize || crc !== e.crc) throw new ImportError(MSG_ENTRY_DAMAGED);
        } finally { await reader.cancel().catch(() => undefined); }
      })();
      const { entry, drain } = await entryOf(e.path, e.usize, raw, skipAll(range));
      yield entry;
      await drain();
    }
  } catch (e) {
    // The directory was checked against the file's size, so the stream cannot end early unless the file changed.
    if (e instanceof Damaged) throw new ImportError(MSG_ARCHIVE_DAMAGED);
    throw e;
  } finally {
    await input?.cancel();
  }
}

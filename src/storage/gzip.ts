// Gzip for stored raw sources (design 0031; STO-12). Web APIs only (CompressionStream, DecompressionStream,
// TextDecoderStream), so the worker and Node tests run the same code. Every hash elsewhere is of the uncompressed
// bytes, so nothing depends on which gzip bytes a browser produces.
import { Sha256 } from './sha256';

/** STO-12: a stored row as the readers get it: `bytes` is gzip when `encoding` is `gzip`; `size` is the stored bytes' length uncompressed. */
export interface Packed { encoding: 'none' | 'gzip'; size: number; bytes: Uint8Array }

type Transform = { writable: WritableStream<Uint8Array>; readable: ReadableStream<Uint8Array> };
/** Input pieces fed to the decompressor: one piece inflates to at most about 1000 times its size, so a limit is checked after at most this much work. */
const SLICE = 16 * 1024;

/**
 * A pull-based stream over the bytes in 16 KiB slices (highWaterMark 0): the decompressor is fed only as fast as its output
 * is read, and a reader that stops cancels the rest. Not Blob.stream(), which would hand the engine the whole input at once.
 */
function slices(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= bytes.length) { c.close(); return; }
      c.enqueue(bytes.subarray(at, at + SLICE));
      at += SLICE;
    },
  }, { highWaterMark: 0 });
}

/** The chunks of a stream, each passed to `fn`; a thrown error or `false` from `fn` stops reading and releases the stream. */
async function each(stream: ReadableStream<Uint8Array>, fn: (chunk: Uint8Array) => boolean | void): Promise<void> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (fn(value) === false) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const gunzip = (gz: Uint8Array): ReadableStream<Uint8Array> => slices(gz).pipeThrough(new DecompressionStream('gzip') as Transform);

/**
 * STO-12: gzip the bytes, then decompress the result as a stream and compare it with the input chunk by chunk and in
 * total length. Throws on any difference, so a bad compression never reaches the vault.
 */
export async function pack(bytes: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('gzip') as Transform;
  let chunks: Uint8Array[] = [];
  let total = 0;
  const reading = each(cs.readable, (c) => { chunks.push(c); total += c.length; });
  const writer = cs.writable.getWriter();
  await Promise.all([writer.write(bytes).then(() => writer.close()), reading]);
  const gz = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { gz.set(c, at); at += c.length; }
  chunks = []; // the pieces are not needed once joined
  let offset = 0;
  await each(gunzip(gz), (c) => {
    if (offset + c.length > bytes.length) throw new Error('The compressed copy does not match.');
    for (let i = 0; i < c.length; i++) if (c[i] !== bytes[offset + i]) throw new Error('The compressed copy does not match.');
    offset += c.length;
  });
  if (offset !== bytes.length) throw new Error('The compressed copy does not match.');
  return gz;
}

/**
 * STO-12: the text a parser gets: UTF-8, fatal. A gzip row is decompressed as a stream and its bytes are counted before
 * they are decoded: more than the row's `size`, or a different total, is an error, so a row cannot inflate past what it declares.
 */
export async function unpackText(row: Packed): Promise<string> {
  if (row.encoding === 'none') return new TextDecoder('utf-8', { fatal: true }).decode(row.bytes);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts: string[] = [];
  let total = 0;
  await each(gunzip(row.bytes), (c) => {
    total += c.length;
    if (total > row.size) throw new Error('The stored copy is larger than it says.');
    parts.push(decoder.decode(c, { stream: true }));
  });
  if (total !== row.size) throw new Error('The stored copy is not the size it says.');
  parts.push(decoder.decode());
  return parts.join('');
}

/** STO-12, STO-07: the SHA-256 and length of the decompressed bytes, streamed; throws past `cap` bytes or when the gzip is damaged. Nothing is kept. */
export async function unpackDigest(gz: Uint8Array, cap: number): Promise<{ sha256: string; size: number }> {
  const hash = new Sha256();
  let size = 0;
  await each(gunzip(gz), (c) => {
    size += c.length;
    if (size > cap) throw new Error('The stored copy is larger than allowed.');
    hash.update(c);
  });
  return { sha256: hash.hex(), size };
}

// Gzip for stored raw sources (design 0031; STO-12). Web APIs only (CompressionStream, DecompressionStream,
// TextDecoderStream), so the worker and Node tests run the same code. Every hash elsewhere is of the uncompressed
// bytes, so nothing depends on which gzip bytes a browser produces.
import { Sha256 } from './sha256';

/** STO-12: a stored row as the readers get it: `bytes` is gzip when `encoding` is `gzip`. */
export interface Packed { encoding: 'none' | 'gzip'; bytes: Uint8Array }

type Transform = { writable: WritableStream<BufferSource>; readable: ReadableStream<Uint8Array> };
// A stream over the bytes; a Blob keeps the chunking to the engine.
const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> => new Blob([bytes as BlobPart]).stream() as ReadableStream<Uint8Array>;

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

const gunzip = (gz: Uint8Array): ReadableStream<Uint8Array> => streamOf(gz).pipeThrough(new DecompressionStream('gzip') as Transform);

/**
 * STO-12: gzip the bytes, then decompress the result as a stream and compare it with the input chunk by chunk and in
 * total length. Throws on any difference, so a bad compression never reaches the vault.
 */
export async function pack(bytes: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('gzip') as Transform;
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reading = each(cs.readable, (c) => { chunks.push(c); total += c.length; });
  const writer = cs.writable.getWriter();
  await Promise.all([writer.write(bytes as BufferSource).then(() => writer.close()), reading]);
  const gz = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { gz.set(c, at); at += c.length; }
  let offset = 0;
  await each(gunzip(gz), (c) => {
    if (offset + c.length > bytes.length) throw new Error('The compressed copy does not match.');
    for (let i = 0; i < c.length; i++) if (c[i] !== bytes[offset + i]) throw new Error('The compressed copy does not match.');
    offset += c.length;
  });
  if (offset !== bytes.length) throw new Error('The compressed copy does not match.');
  return gz;
}

/** STO-12: the text a parser gets: UTF-8, fatal. A gzip row is decompressed as a stream; the bytes are never built whole. */
export async function unpackText(row: Packed): Promise<string> {
  if (row.encoding === 'none') return new TextDecoder('utf-8', { fatal: true }).decode(row.bytes);
  const parts: string[] = [];
  const decoded = gunzip(row.bytes).pipeThrough(new TextDecoderStream('utf-8', { fatal: true }) as unknown as Transform) as unknown as ReadableStream<string>;
  const reader = decoded.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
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

import { describe, expect, it } from 'vitest';
import {
  ARCHIVE_LIMITS, MSG_ARCHIVE_DAMAGED, MSG_ENCRYPTED, MSG_ENTRY_DAMAGED, MSG_METHOD, MSG_NESTED,
  MSG_SPLIT, MSG_TOO_MANY, MSG_ZIP64, archiveKindOf, listArchive, type ArchiveEntry, type ArchiveLimits,
} from '../../src/storage/archive';
import { ImportError } from '../../src/storage/importError';
import { writeZip } from '../../src/storage/zip';
import { bytes, concat, gzip, paxRecord, tar, zip } from '../helpers/archives';

const blob = (b: Uint8Array): Blob => new Blob([b as unknown as BlobPart]);
const text = (b: ArrayBuffer): string => new TextDecoder().decode(b);

/** Every entry as path and text, or path and refusal. */
async function read(b: Uint8Array, name = 'a', limits?: ArchiveLimits): Promise<unknown> {
  const list = await listArchive(blob(b), name, limits);
  if (list === null || list.kind !== 'ok') return list;
  const out: { path: string; text?: string; refused?: string }[] = [];
  for await (const e of list.entries()) out.push(await shown(e));
  return out;
}
async function shown(e: ArchiveEntry): Promise<{ path: string; text?: string; refused?: string }> {
  if ('refused' in e) return { path: e.path, refused: e.refused };
  try { return { path: e.path, text: text(await e.file.arrayBuffer()) }; } catch (x) {
    return { path: e.path, refused: x instanceof ImportError ? x.message : String(x) };
  }
}

describe('archives (SRC-12)', () => {
  it('main path: zip (stored and deflate), tar, tar.gz and gzip give back the files and their paths', async () => {
    const files = [{ path: 'dd/orders.csv', text: 'A,B\n1,2\n' }, { path: 'Timeline.json', text: '{"semanticSegments":[]}' }];
    expect(await read(await zip([{ name: 'dd/', data: '', method: 0 }, { name: 'dd/orders.csv', data: 'A,B\n1,2\n', method: 0 }, { name: 'Timeline.json', data: '{"semanticSegments":[]}' }]))).toEqual(files);
    const t = tar([{ name: 'dd', type: '5' }, { name: 'dd/orders.csv', data: 'A,B\n1,2\n' }, { name: 'link', type: '2' }, { name: 'Timeline.json', data: '{"semanticSegments":[]}' }]);
    expect(await read(t)).toEqual(files);
    expect(await read(await gzip(t))).toEqual(files);
    const one = await listArchive(blob(await gzip(bytes('$V1\nline'))), 'gps.txt.gz');
    expect(one).toMatchObject({ kind: 'ok', single: true });
    expect(await read(await gzip(bytes('$V1\nline')), 'gps.txt.gz')).toEqual([{ path: 'gps.txt.gz', text: '$V1\nline' }]);
  });

  it('recognized by content: "ustar" in a text file is not a tar; not an archive is null', async () => {
    const custard = new Uint8Array(600).fill(0x20);
    custard.set(bytes('ustard'), 257);
    expect(archiveKindOf(custard)).toBeNull();
    expect(await listArchive(blob(bytes('ACTUAL_PICKUP_TIME\n')), 'x.zip')).toBeNull();
    expect(archiveKindOf(bytes('PK\u0005\u0006'))).toBe('zip');
  });

  it('tar long names: pax path, GNU L, ustar prefix', async () => {
    const long = `${'d'.repeat(120)}/f.csv`;
    const t = tar([
      { name: 'PaxHeaders/x', type: 'x', data: paxRecord('path', long) }, { name: 'short', data: 'one' },
      { name: '././@LongLink', type: 'L', data: `${long}2\0`, gnu: true }, { name: 'short', data: 'two', gnu: true },
      { name: 'f.csv', prefix: 'pre/fix', data: 'three' },
    ]);
    expect(await read(t)).toEqual([{ path: long, text: 'one' }, { path: `${long}2`, text: 'two' }, { path: 'pre/fix/f.csv', text: 'three' }]);
  });

  it('a damaged zip entry is refused on its own; the others are read', async () => {
    const z = await zip([
      { name: 'crc.csv', data: 'abc', crc: 1 }, { name: 'method.csv', data: 'abc', method: 12 },
      { name: 'secret.csv', data: 'abc', flags: 1 }, { name: 'ok.csv', data: 'fine' },
    ]);
    expect(await read(z)).toEqual([
      { path: 'crc.csv', refused: MSG_ENTRY_DAMAGED }, { path: 'method.csv', refused: MSG_METHOD },
      { path: 'secret.csv', refused: MSG_ENCRYPTED }, { path: 'ok.csv', text: 'fine' },
    ]);
  });

  it('bomb: a deflate entry that inflates past its declared size is stopped; no size limit otherwise (D-65, Q2)', async () => {
    const big = 'x'.repeat(100_000);
    expect(await read(await zip([{ name: 'b.csv', data: big, usize: 1000 }]))).toEqual([{ path: 'b.csv', refused: MSG_ENTRY_DAMAGED }]);
    const small: ArchiveLimits = { entries: 2 };
    expect(await read(await zip([{ name: 'a', data: '1' }, { name: 'b', data: '2' }, { name: 'c', data: '3' }]), 'a', small)).toEqual({ kind: 'refused', reason: MSG_TOO_MANY });
    expect(await read(tar([{ name: 'a', data: '1' }, { name: 'b', data: '2' }, { name: 'c', data: '3' }]), 'a', small)).toEqual({ kind: 'refused', reason: MSG_TOO_MANY });
    expect(ARCHIVE_LIMITS).toEqual({ entries: 10_000 });
  });

  it('critical failure: a tar.gz with a changed byte is refused whole before any file is given', async () => {
    const gz = await gzip(tar([{ name: 'a.csv', data: 'A'.repeat(2000) }]));
    gz[gz.length - 5]! ^= 0xff; // the stored length, checked only at the end of the stream
    expect(await read(gz)).toEqual({ kind: 'refused', reason: MSG_ARCHIVE_DAMAGED });
    const t = tar([{ name: 'a.csv', data: 'abc' }]);
    t[0] = 0x41; // the header checksum no longer matches
    expect(await read(concat([tar([{ name: 'ok', data: '1' }], false), t]))).toEqual({ kind: 'refused', reason: MSG_ARCHIVE_DAMAGED });
  });

  it('zip64, split and damaged zips are refused whole; a backup is told apart', async () => {
    const z = await zip([{ name: 'a', data: '1' }]);
    const split = z.slice(); split[z.length - 22 + 4] = 1;
    expect(await read(split)).toEqual({ kind: 'refused', reason: MSG_SPLIT });
    const z64 = concat([z.subarray(0, z.length - 22), new Uint8Array([0x50, 0x4b, 6, 7]), new Uint8Array(16), z.subarray(z.length - 22)]);
    expect(await read(z64)).toEqual({ kind: 'refused', reason: MSG_ZIP64 });
    expect(await read(z.subarray(0, 40))).toEqual({ kind: 'refused', reason: MSG_ARCHIVE_DAMAGED });
    const backup = concat(writeZip([{ name: 'vault.json', data: bytes('{}') }, { name: 'sources.json', data: bytes('{}') }]));
    expect(await read(backup)).toEqual({ kind: 'backup' });
  });

  it('an archive inside the archive is refused (one level only); a reader that stops early does not stop the archive', async () => {
    const inner = await zip([{ name: 'x', data: '1' }]);
    expect(await read(tar([{ name: 'in.zip', data: inner }, { name: 'b', data: 'two' }]))).toEqual([{ path: 'in.zip', refused: MSG_NESTED }, { path: 'b', text: 'two' }]);
    for (const a of [await gzip(tar([{ name: 'a', data: 'A'.repeat(70_000) }, { name: 'b', data: 'two' }])), await zip([{ name: 'a', data: 'A'.repeat(70_000) }, { name: 'b', data: 'two' }])]) {
      const list = await listArchive(blob(a), 'a');
      if (list?.kind !== 'ok') throw new Error('not ok');
      const got: string[] = [];
      for await (const e of list.entries()) {
        if ('refused' in e) throw new Error(e.refused);
        const r = e.file.stream().getReader();
        const first = await r.read();
        await r.cancel();
        got.push(`${e.path}:${new TextDecoder().decode(first.value!).slice(0, 3)}`);
      }
      expect(got).toEqual(['a:AAA', 'b:two']);
    }
  });
});

describe('archives (SRC-12): review follow-ups', () => {
  it('a pax size describes the next file, not a GNU long name header in between', async () => {
    const t = tar([
      { name: 'PaxHeaders/x', type: 'x', data: paxRecord('size', '3') },
      { name: '././@LongLink', type: 'L', data: 'longname\0', gnu: true }, { name: 'short', data: 'abc', gnu: true },
    ]);
    expect(await read(t)).toEqual([{ path: 'longname', text: 'abc' }]);
  });
});

/** A blob that records its reads: every slice's range and the number of stream() calls (design 0044). */
function counted(b: Uint8Array): { file: Blob; slices: [number, number][]; streams: () => number } {
  const inner = blob(b);
  const slices: [number, number][] = [];
  let streams = 0;
  const file = {
    size: inner.size,
    slice(start = 0, end = inner.size) { slices.push([start, Math.min(end, inner.size)]); return inner.slice(start, end); },
    stream() { streams++; return inner.stream(); },
  } as unknown as Blob;
  return { file, slices, streams: () => streams };
}
async function readAll(file: Blob, name = 'a'): Promise<{ path: string; text?: string; refused?: string }[]> {
  const list = await listArchive(file, name);
  if (list?.kind !== 'ok') throw new Error('not ok');
  const out: { path: string; text?: string; refused?: string }[] = [];
  for await (const e of list.entries()) out.push(await shown(e));
  return out;
}

describe('archives are read in one sequential pass (SRC-12, design 0044)', () => {
  // Incompressible text, so a zip of about 1 MB.
  let seed = 1;
  const noise = (n: number): string => Array.from({ length: n }, () => String.fromCharCode(33 + ((seed = (seed * 48271) % 2147483647) % 90))).join('');
  const files = [{ name: 'a.txt', data: noise(400_000) }, { name: 'b.txt', data: noise(300_000) }, { name: 'c.txt', data: noise(300_000) }];
  const want = files.map((f) => ({ path: f.name, text: f.data }));

  it('main path: a zip is one stream plus the head and the directory; a tar and a tar.gz are two streams and the head', async () => {
    const z = await zip(files);
    const c = counted(z);
    expect(await readAll(c.file)).toEqual(want);
    expect(c.streams()).toBe(1);
    expect(c.slices.length).toBeLessThanOrEqual(3);
    const directory = z.length - 22 - files.reduce((n, f) => n + 46 + f.name.length, 0);
    for (const [start, end] of c.slices) expect(start === 0 ? end <= 512 : start >= directory - 0xffff).toBe(true);
    for (const t of [tar(files), await gzip(tar(files))]) {
      const r = counted(t);
      expect(await readAll(r.file)).toEqual(want);
      expect(r.streams()).toBe(2);
      expect(r.slices).toEqual([[0, 512]]);
    }
  });

  it('zip entries come in the order of the file, whatever the directory\'s order; an entry left unread is skipped', async () => {
    const z = await zip([{ name: 'one', data: 'first' }, { name: 'two', data: 'second', method: 0 }, { name: 'three', data: 'third' }], [2, 1, 0]);
    const list = await listArchive(blob(z), 'z');
    if (list?.kind !== 'ok') throw new Error('not ok');
    const got: unknown[] = [];
    for await (const e of list.entries()) got.push(e.path === 'two' ? 'two:unread' : await shown(e));
    expect(got).toEqual([{ path: 'one', text: 'first' }, 'two:unread', { path: 'three', text: 'third' }]);
  });

  it('a large deflate entry stopped after one piece, or with a read pending, leaves the next entry whole', async () => {
    const z = await zip([{ name: 'big', data: noise(200_000) }, { name: 'next', data: 'after' }]);
    for (const stop of ['cancel', 'pending'] as const) {
      const list = await listArchive(blob(z), 'z');
      if (list?.kind !== 'ok') throw new Error('not ok');
      const got: unknown[] = [];
      for await (const e of list.entries()) {
        if (e.path !== 'big' || 'refused' in e) { got.push(await shown(e)); continue; }
        const r = e.file.stream().getReader();
        await r.read();
        if (stop === 'cancel') await r.cancel(); else void r.read().catch(() => undefined);
        got.push('big:stopped');
      }
      expect(got).toEqual(['big:stopped', { path: 'next', text: 'after' }]);
    }
  });

  it('critical failure: two directory records pointing at one local header; the later is refused, the next entry still reads', async () => {
    const z = await zip([{ name: 'one', data: 'first' }, { name: 'two', data: 'second' }], [0, 0, 1]);
    expect(await read(z)).toEqual([{ path: 'one', text: 'first' }, { path: 'one', refused: MSG_ENTRY_DAMAGED }, { path: 'two', text: 'second' }]);
  });
});

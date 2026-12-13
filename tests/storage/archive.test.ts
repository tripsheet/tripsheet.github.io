import { describe, expect, it } from 'vitest';
import {
  ARCHIVE_LIMITS, MSG_ARCHIVE_DAMAGED, MSG_ENCRYPTED, MSG_ENTRY_DAMAGED, MSG_ENTRY_TOO_LARGE, MSG_METHOD, MSG_NESTED,
  MSG_SPLIT, MSG_TOO_BIG, MSG_TOO_MANY, MSG_ZIP64, archiveKindOf, listArchive, type ArchiveEntry, type ArchiveLimits,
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

  it('bomb: a deflate entry that inflates past its declared size is stopped; limits refuse the whole archive', async () => {
    const big = 'x'.repeat(100_000);
    expect(await read(await zip([{ name: 'b.csv', data: big, usize: 1000 }]))).toEqual([{ path: 'b.csv', refused: MSG_ENTRY_DAMAGED }]);
    const small: ArchiveLimits = { entries: 2, entryBytes: 50, totalBytes: 100 };
    expect(await read(await zip([{ name: 'a', data: 'x'.repeat(60) }, { name: 'b', data: 'y' }]), 'a', small)).toEqual([{ path: 'a', refused: MSG_ENTRY_TOO_LARGE }, { path: 'b', text: 'y' }]);
    expect(await read(await zip([{ name: 'a', data: '1' }, { name: 'b', data: '2' }, { name: 'c', data: '3' }]), 'a', small)).toEqual({ kind: 'refused', reason: MSG_TOO_MANY });
    expect(await read(await zip([{ name: 'a', data: 'x'.repeat(50) }, { name: 'b', data: 'y'.repeat(50) }, ]), 'a', { ...small, totalBytes: 90 })).toEqual({ kind: 'refused', reason: MSG_TOO_BIG });
    expect(await read(await gzip(bytes(big)), 'a', small)).toEqual({ kind: 'refused', reason: MSG_TOO_BIG });
    expect(await read(await gzip(bytes(big.slice(0, 80))), 'a', small)).toEqual([{ path: 'a', refused: MSG_ENTRY_TOO_LARGE }]);
    expect(await read(tar([{ name: 'a', data: 'x'.repeat(60) }, { name: 'b', data: 'y' }]), 'a', small)).toEqual([{ path: 'a', refused: MSG_ENTRY_TOO_LARGE }, { path: 'b', text: 'y' }]);
    expect(ARCHIVE_LIMITS).toEqual({ entries: 10_000, entryBytes: 512 * 1024 * 1024, totalBytes: 2 * 1024 * 1024 * 1024 });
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

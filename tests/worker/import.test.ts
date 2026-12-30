import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { parseDoorDash, mergeDoorDash } from '../../src/core/doordash';
import type { Item } from '../../src/core/items';
import { checkTimeline } from '../../src/core/segment';
import { MSG_TOO_LARGE } from '../../src/storage/importError';
import { MSG_ARCHIVE_DAMAGED, MSG_ENTRY_DAMAGED, MSG_NESTED } from '../../src/storage/archive';
import { concat, gzip, tar, zip } from '../helpers/archives';
import { digestHex, makeBackup } from '../../src/storage/backup';
import { unpackText } from '../../src/storage/gzip';
import { addRawSource, migrateVault } from '../../src/storage/vault';
import { readRawSources } from '../helpers/rawSources';
import { readZip, writeZip } from '../../src/storage/zip';
import { exportVault } from '../../src/storage/vaultFile';
import { sqlite } from '../helpers/memoryDb';
import { addSource, finishImport, entryName, importPicked, sniffKind, type FileResult } from '../../src/worker/import';
import { RecomputeAfterImportError, importFile } from '../../src/worker/transfer';
import type { SourceResult } from '../../src/worker/protocol';
import { recompute, startStorage } from '../../src/worker/recompute';
import { expand } from '../helpers/dashcamScenario';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';
import orders from '../fixtures/synthetic/SRC-03-normal.csv?raw';
import dashcamLines from '../fixtures/synthetic/SRC-06-lines.txt?raw';
import dashcamRejected from '../fixtures/synthetic/SRC-06-rejected.txt?raw';
import sms from '../fixtures/synthetic/SRC-09-sms-file.sms?raw';
import truncated from '../fixtures/synthetic/SRC-10-truncated.json?raw';
import unknown from '../fixtures/synthetic/SRC-10-unknown.txt?raw';
import posOlder from '../fixtures/synthetic/SRC-07-positions-older.json?raw';
import posNewer from '../fixtures/synthetic/SRC-07-positions-newer.json?raw';
import weekA from '../fixtures/synthetic/STO-09-week-a.json?raw';
import weekB from '../fixtures/synthetic/STO-09-week-b.json?raw';
import rawPositions from '../fixtures/synthetic/SRC-01-raw-positions.json?raw';
import v1Copy from '../fixtures/synthetic/SRC-11-v1-copy.json?raw';
import cutoff from '../fixtures/synthetic/SRC-11-cutoff.json?raw';
import cutoffLater from '../fixtures/synthetic/SRC-11-cutoff-later.json?raw';
import retention from '../fixtures/synthetic/SRC-08-retention.json';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const blob = (c: Uint8Array | string): Blob => new Blob([(typeof c === 'string' ? enc(c) : c) as unknown as BlobPart]);
let vault: Database;
let work: Database;
let clock = 1000;
beforeEach(async () => {
  vault = await memoryDb();
  work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  await startStorage(vault, work, 1);
  clock = 1000;
});
/** STO-10: one import action; each file gets a later import time. */
const act = async (...files: [string, Uint8Array | string][]): Promise<FileResult[]> => {
  const out: FileResult[] = [];
  for (const [name, content] of files) out.push(await addSource(vault, name, blob(content), clock++));
  return out;
};
const meta = (k: string): string | undefined => work.selectValue('SELECT value FROM meta WHERE key = ?', [k]) as string | undefined;

describe('import action (SRC-10, STO-10)', () => {
  it('STO-10 main path: four kinds under misleading names, one run, a summary', async () => {
    const r = await act(['a.txt', day], ['b.txt', orders], ['c.json', dashcamLines], ['d.csv', sms]);
    expect(r.map((x) => x.outcome === 'added' && x.kind)).toEqual(['timeline', 'doordash', 'dashcam', 'sms']);
    const smsResult = r[3]!;
    expect(smsResult.outcome === 'added' && smsResult.dropped).toBe(1);
    // SRC-09: the stored bytes are the copy, the id is the original's hash.
    const row = readRawSources(vault).find((s) => s.kind === 'sms')!;
    expect(await unpackText(row)).not.toBe(sms);
    expect(row.sha256).toBe(await digestHex(enc(sms))); // SRC-05: of the original bytes
    const [again] = await act(['d2.sms', sms]);
    expect(again).toMatchObject({ outcome: 'already', kind: 'sms' });
    expect(readRawSources(vault).filter((s) => s.kind === 'sms')).toHaveLength(1);

    const s = await finishImport(vault, work, 5000);
    expect(s.stored).toEqual({ timeline: 1, doordash: 1, dashcam: 1, sms: 1, card: 0, gpay: 0 });
    const items = work.selectValues('SELECT json FROM item ORDER BY seq').map((j) => JSON.parse(j as string) as Item);
    expect(checkTimeline(items)).toEqual([]); // SEG-01
    expect(s.stops).toBe(items.filter((i) => i.kind === 'stop').length);
    expect(s.trips).toBe(items.filter((i) => i.kind === 'trip').length);
    const dd = parseDoorDash('x', orders);
    if (!dd.ok) throw new Error('fixture');
    expect(s.orders).toBe(mergeDoorDash([dd.file]).length);
    expect(s.range).toEqual({ first: '2026-03-02', last: '2026-03-02' });
    expect(s.positionDays).toEqual([]); // STO-10 (D-57): this export has no raw positions
    expect(meta('sources')).toBe(readRawSources(vault).map((x) => `${x.sha256}:${x.size}`).join(','));
  });

  it('SRC-10 failure path: refused files are not stored and do not block the others', async () => {
    const r = await act(['t.json', truncated], ['u.txt', unknown], ['r.txt', dashcamRejected], ['o.csv', orders]);
    expect(r.map((x) => x.outcome)).toEqual(['refused', 'refused', 'refused', 'added']);
    expect(r[0]).toMatchObject({ reason: 'Timeline export: The file is not valid JSON. Nothing was stored.' });
    expect(r[1]).toMatchObject({ reason: expect.stringContaining('does not recognize') });
    expect(r[2]).toMatchObject({ reason: expect.stringContaining('Dashcam file:') });
    expect(readRawSources(vault)).toHaveLength(1);
    const s = await finishImport(vault, work, 5000);
    expect(s.stored).toEqual({ timeline: 0, doordash: 1, dashcam: 0, sms: 0, card: 0, gpay: 0 });
    expect(s.orders).toBe(3);
  });

  it('STO-01 re-import: already imported, one row, no recompute', async () => {
    await act(['o.csv', orders]);
    await finishImport(vault, work, 5000);
    const [again] = await act(['copy.csv', orders]);
    expect(again).toMatchObject({ outcome: 'already', kind: 'doordash' });
    expect(readRawSources(vault)).toHaveLength(1);
    await finishImport(vault, work, 9000);
    expect(meta('computed_at')).toBe('5000');
  });

  it('SRC-10 recognition: vault export, zip signature, bad UTF-8, size cap', async () => {
    const vaultText = exportVault(vault, 1);
    const [a, c, d] = await act(['v.json', vaultText], ['x.txt', new Uint8Array([0xff, 0xfe, 0xfd])], ['cap.csv', orders]);
    expect(a).toMatchObject({ outcome: 'refused', reason: expect.stringContaining('Import vault or backup') });
    // SRC-12: a zip signature is an archive; this one has no directory.
    expect(await importPicked(vault, 'z.bin', blob(new Uint8Array([0x50, 0x4b, 3, 4, 9])), 1)).toEqual([{ fileName: 'z.bin', outcome: 'refused', reason: MSG_ARCHIVE_DAMAGED }]);
    expect(c).toMatchObject({ outcome: 'refused', reason: expect.stringContaining('UTF-8') });
    expect(d!.outcome).toBe('added');
    expect(await addSource(vault, 'big.csv', blob(orders), 1, 10)).toMatchObject({ outcome: 'refused', reason: MSG_TOO_LARGE });
    expect(sniffKind('[1,2]')).toBeNull();
    expect(sniffKind('')).toBeNull();
  });

  it('STO-09 through STO-10: a newer file in the next action replaces the older one', async () => {
    await act(['a.json', weekA]);
    await finishImport(vault, work, 5000);
    await act(['b.json', weekB]);
    const s = await finishImport(vault, work, 6000);
    expect(s.replaced.map((r) => r.fileName)).toEqual(['a.json']);
    expect(readRawSources(vault).map((r) => r.fileName)).toEqual(['b.json']);
  });

  it('STO-09, SRC-11 (issue #183): an older export that adds only positions is trimmed and listed; re-importing its original is "already imported"', async () => {
    await act(['june.json', posOlder]);
    await finishImport(vault, work, 5000);
    await act(['july.json', posNewer]);
    const s = await finishImport(vault, work, 6000);
    expect(s.replaced).toEqual([]);
    expect(s.trimmed.map((r) => r.fileName)).toEqual(['june.json']);
    const trimmedText = await unpackText(readRawSources(vault)[0]!);
    expect(JSON.parse(trimmedText)).toMatchObject({ segmentIndex: [], semanticSegments: [] });
    const [again] = await act(['june-again.json', posOlder]);
    expect(again).toMatchObject({ outcome: 'already' });
    expect(readRawSources(vault).map((r) => r.fileName)).toEqual(['june.json', 'july.json']);
    expect(await unpackText(readRawSources(vault)[0]!)).toBe(trimmedText);
  });

  it('STO-10 (D-57): the summary gives the dates the kept raw positions cover', async () => {
    await act(['p.json', rawPositions]);
    expect((await finishImport(vault, work, 5000)).positionDays).toEqual([{ first: '2026-03-02', last: '2026-03-02' }]);
  });

  it('D-39: orders with no location data are listed with their days', async () => {
    await act(['o.csv', orders]);
    const s = await finishImport(vault, work, 5000);
    expect(s.outsideData).toEqual({ orders: s.orders, days: ['2026-03-02'] });
    expect(s.orders).toBe(3);
  });

  it('SRC-08: a month-old dashcam gives the reminder and the days without a file', async () => {
    const x = expand(retention);
    // Drives (invented) in the gap between the two files, and one inside file 0.
    const drive = (start: string, end: string): object => ({
      startTime: start, endTime: end,
      activity: { start: { latLng: '10.0000°, 20.0000°' }, end: { latLng: '10.1000°, 20.0000°' }, distanceMeters: 11000, topCandidate: { type: 'IN_PASSENGER_VEHICLE' } },
    });
    const path = { startTime: '2026-03-02T14:00:00Z', endTime: '2026-03-06T15:00:00Z', timelinePath: x.timeline.map((p) => ({ point: `${p.lat}°, ${p.lng}°`, time: new Date(p.time).toISOString() })) };
    const tl = JSON.stringify({ semanticSegments: [...retention.drives.map((d) => drive(d.start, d.end)), path] });
    await act(['tl.json', tl], ...x.files.map((f, i): [string, string] => [`g${i}.txt`, f]));
    const newest = Date.parse('2026-03-06T14:59:59Z');
    const s = await finishImport(vault, work, newest + 31 * 86_400_000);
    expect(s.dashcam.remind).toBe(true);
    expect(s.dashcam.daysWithoutDashcam).toEqual(['2026-03-04']);
  });

  it('STO-03 startup: stored files without a run are computed once', async () => {
    await act(['o.csv', orders]);
    await startStorage(vault, work, 7000);
    expect(meta('computed_at')).toBe('7000');
    await startStorage(vault, work, 8000);
    expect(meta('computed_at')).toBe('7000');
  });

  it('STO-03: a working DB without the sources record counts as stale', async () => {
    addRawSource(vault, { kind: 'doordash', fileName: 'o.csv', sha256: 'a'.repeat(64), importedAt: 1, bytes: enc(orders) });
    work.exec("DELETE FROM meta WHERE key = 'sources'");
    await startStorage(vault, work, 9000);
    expect(meta('computed_at')).toBe('9000');
  });

  it('STO-10 local dates: an order after local midnight in UTC is still the earlier local day', async () => {
    vault.exec({ sql: "UPDATE setting SET json = ? WHERE key = 'timeZone'", bind: [JSON.stringify('America/Los_Angeles')] });
    const csv = 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n'
      + '2026-03-03 02:50:00,2026-03-03 03:10:00,2026-03-03 03:40:00,Test Cafe,1,900,Order Delivered\n'; // 19:10 on 2 March in Los Angeles
    await act(['o.csv', csv]);
    expect((await finishImport(vault, work, 5000)).outsideData.days).toEqual(['2026-03-02']);
    // The Timeline day moved to 03:00-05:30 UTC on 3 March: 19:00-21:30 on 2 March in Los Angeles.
    const shifted = day.replace(/2026-03-02T(\d\d)/g, (_m, h: string) => `2026-03-03T${String(Number(h) - 5).padStart(2, '0')}`);
    await act(['t.json', shifted]);
    const s = await finishImport(vault, work, 6000);
    expect(s.timeZone).toBe('America/Los_Angeles');
    expect(s.range).toEqual({ first: '2026-03-02', last: '2026-03-02' });
  });

  it('SRC-10 warnings: only the first five are returned, the rest are counted', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => `2026-03-02 10:00:00,,,Shop ${i},1,100,Order Delivered`).join('\n');
    const csv = `ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n${rows}\n`;
    const [r] = await act(['w.csv', csv]);
    if (r!.outcome === 'refused') throw new Error(r!.reason);
    expect(r!.warnings).toHaveLength(5);
    expect(r!.moreWarnings).toBe(4); // 8 skipped rows and 'no delivered orders': 9 warnings
  });

  it('STO-10 failed run: RecomputeAfterImportError, the file stays, computed_at is unchanged', async () => {
    await act(['o.csv', orders]);
    await finishImport(vault, work, 5000);
    await act(['day.json', day]);
    // A label answer that is not a label makes the pipeline throw.
    vault.exec({ sql: "INSERT INTO answer (kind, key, json) VALUES ('labels', 'x', ?)", bind: [JSON.stringify({ id: 'x', kind: 'home' })] });
    await expect(finishImport(vault, work, 6000)).rejects.toThrow(RecomputeAfterImportError);
    expect(readRawSources(vault)).toHaveLength(2);
    expect(meta('computed_at')).toBe('5000');
  });

  // ---- SRC-11 (design 0028) ----
  const freshVault = async (zone = 'UTC'): Promise<{ vault: Database; work: Database }> => {
    const v = await memoryDb();
    migrateVault(v);
    v.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify(zone)] });
    const w = await memoryDb();
    await startStorage(v, w, 1);
    return { vault: v, work: w };
  };
  const items = (w: Database): string[] => w.selectValues('SELECT json FROM item ORDER BY seq') as string[];

  it('SRC-11 main path: the row holds the compact copy, the id is the original hash, keptFrom is set', async () => {
    const [r] = await act(['t.json', day]);
    expect(r).toMatchObject({ outcome: 'added', kind: 'timeline', dropped: 0, keptFrom: '1967-01-01' });
    const row = readRawSources(vault)[0]!;
    expect(row.sha256).toBe(await digestHex(enc(day)));
    // STO-12: stored gzip, `size` is the stored copy's length uncompressed.
    expect(row.encoding).toBe('gzip');
    expect(row.size).not.toBe(enc(day).length);
    expect(row.size).toBe(enc(await unpackText(row)).length);
    expect(JSON.parse(await unpackText(row))).toMatchObject({ format: 'tripsheet-timeline', version: 2 });
    expect(await act(['t2.json', day])).toMatchObject([{ outcome: 'already' }]);
  });

  it('SRC-11 stream path: a file over the limit gives the same row as a whole read, with progress', async () => {
    const other = await freshVault();
    expect(await addSource(other.vault, 'a.json', blob(day), 1000)).toMatchObject({ outcome: 'added' });
    const seen: number[] = [];
    const r = await addSource(vault, 'a.json', blob(day), 1000, 10, (read, size) => seen.push(Math.floor((read / size) * 100)));
    expect(r).toMatchObject({ outcome: 'added', kind: 'timeline', keptFrom: '1967-01-01' });
    const [a] = readRawSources(vault), [b] = readRawSources(other.vault);
    expect(a!.sha256).toBe(b!.sha256);
    expect(await unpackText(a!)).toBe(await unpackText(b!));
    expect(seen.at(-1)).toBe(100);
    // The same, with the file arriving in many small stream chunks.
    const one = await freshVault();
    const chunky = { size: enc(day).length, slice: (a: number, b: number) => blob(enc(day).slice(a, b)), stream: () => new ReadableStream<Uint8Array>({
      start(c) { const all = enc(day); for (let i = 0; i < all.length; i += 5) c.enqueue(all.slice(i, i + 5)); c.close(); } }) } as unknown as Blob;
    await addSource(one.vault, 'a.json', chunky, 1000, 10);
    expect(await unpackText(readRawSources(one.vault)[0]!)).toBe(await unpackText(b!));
    expect(readRawSources(one.vault)[0]!.sha256).toBe(b!.sha256);
  });

  it('SRC-10 over the limit: only a Timeline export is accepted; zip, other kinds, bad UTF-8, bad JSON', async () => {
    const small = (c: Uint8Array | string): Promise<FileResult> => addSource(vault, 'x', blob(c), 1000, 10);
    expect(await small(orders)).toMatchObject({ outcome: 'refused', reason: MSG_TOO_LARGE });
    expect(await small(dashcamLines)).toMatchObject({ outcome: 'refused', reason: MSG_TOO_LARGE });
    expect(await small(sms)).toMatchObject({ outcome: 'refused', reason: MSG_TOO_LARGE });
    expect(await small('{"a":1,"bbbbbbbbb":2}')).toMatchObject({ outcome: 'refused', reason: MSG_TOO_LARGE });
    expect(await importPicked(vault, 'x', blob(new Uint8Array([0x50, 0x4b, 3, 4, 9, 9, 9, 9, 9, 9, 9, 9])), 1000, 10)).toEqual([{ fileName: 'x', outcome: 'refused', reason: MSG_ARCHIVE_DAMAGED }]);
    expect(await small(new Uint8Array([0x7b, 0xff, 0xfe, 0xfd, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d]))).toMatchObject({ outcome: 'refused', reason: expect.stringContaining('UTF-8') });
    expect(await small(truncated)).toMatchObject({ outcome: 'refused', reason: 'Timeline export: The file is not valid JSON. Nothing was stored.' });
    expect(readRawSources(vault)).toHaveLength(0);
  });

  it('SRC-11 re-import on a later date is already imported and leaves the first copy', async () => {
    const [first] = await act(['t.json', day]);
    expect(first!.outcome).toBe('added');
    const before = await unpackText(readRawSources(vault)[0]!);
    const later = await addSource(vault, 't.json', blob(day), Date.UTC(2031, 5, 1));
    expect(later).toMatchObject({ outcome: 'already', keptFrom: '2028-01-01' });
    // Not added: no cutoff line for a file that stores nothing now.
    const same = await addSource(vault, 't.json', blob(day), Date.UTC(2026, 5, 1));
    expect(same).toMatchObject({ outcome: 'already', dropped: 0, keptFrom: null });
    expect(readRawSources(vault)).toHaveLength(1);
    expect(await unpackText(readRawSources(vault)[0]!)).toBe(before);
  });

  it('SRC-11 failure path: a file all older than the cutoff is refused with the date and nothing is stored', async () => {
    const r = await addSource(vault, 't.json', blob(day), Date.UTC(2031, 5, 1));
    expect(r).toEqual({ fileName: 't.json', outcome: 'refused', reason: 'Timeline export: every part of this file is older than 2028-01-01, which Tripsheet does not keep. Nothing was stored.' });
    expect(readRawSources(vault)).toHaveLength(0);
    const big = await addSource(vault, 't.json', blob(day), Date.UTC(2031, 5, 1), 10);
    expect(big).toEqual(r);
  });

  it('SRC-11 import result: history before the cutoff is counted', async () => {
    vault.exec({ sql: "UPDATE setting SET json = ? WHERE key = 'timeZone'", bind: [JSON.stringify('America/New_York')] });
    const r = await addSource(vault, 'c.json', blob(cutoff), Date.UTC(2026, 11, 15));
    expect(r).toMatchObject({ outcome: 'added', kind: 'timeline', dropped: 4, keptFrom: '2024-01-01' });
  });

  it('SRC-11, STO-01, STO-10 (D-54): re-importing the original of a version-1 copy adds the positions in place, once', async () => {
    const sha = await digestHex(enc(rawPositions));
    addRawSource(vault, { kind: 'timeline', fileName: 'p.json', sha256: sha, importedAt: 7, bytes: enc(JSON.stringify(JSON.parse(v1Copy))) });
    const facts = (): { positions?: unknown[]; droppedPositions?: unknown[]; track?: unknown } => JSON.parse(work.selectValue("SELECT json FROM output WHERE name = 'facts'") as string) as { positions?: unknown[]; droppedPositions?: unknown[]; track?: unknown };
    await finishImport(vault, work, 5000);
    const itemsBefore = items(work);
    const [before] = readRawSources(vault);

    // A later cutoff (2024-01-01) would leave out the stored 2023 segment: the upgrade must keep it.
    const r = await addSource(vault, 'again.json', blob(rawPositions), Date.UTC(2026, 11, 15));
    expect(r).toMatchObject({ outcome: 'updated', kind: 'timeline', positions: 4, dropped: 0 });
    const [after] = readRawSources(vault);
    expect(readRawSources(vault)).toHaveLength(1);
    expect([after!.id, after!.fileName, after!.importedAt, after!.sha256]).toEqual([before!.id, 'p.json', 7, sha]);
    const was = JSON.parse(await unpackText(before!)) as { segmentIndex: number[]; semanticSegments: unknown[] };
    const now = JSON.parse(await unpackText(after!)) as { version: number; segmentIndex: number[]; semanticSegments: unknown[]; signalIndex: number[] };
    expect(now).toMatchObject({ version: 2, signalIndex: [0, 1, 5, 8] });
    expect(now.segmentIndex).toEqual([0, 1, 2, 3, 4]);
    expect(now.semanticSegments).toEqual(was.semanticSegments); // the 2023 segment stays

    // STO-03: the byte length changed, so the working DB is stale and recomputes; the stored facts hold neither the track nor the positions (rebuilt from the vault, STO-03).
    await finishImport(vault, work, 6000);
    expect(facts()).not.toHaveProperty('track');
    expect(facts()).not.toHaveProperty('positions');
    expect(facts()).not.toHaveProperty('droppedPositions');
    expect(meta('sources')).toBe(`${sha}:${after!.size}`);
    expect(items(work)).toEqual(itemsBefore); // the positions built nothing

    // A second re-import, or a version-2 copy, is already imported.
    expect(await addSource(vault, 'again.json', blob(rawPositions), Date.UTC(2026, 11, 16))).toMatchObject({ outcome: 'already' });
    expect(await unpackText(readRawSources(vault)[0]!)).toBe(await unpackText(after!));
    expect(readRawSources(vault)[0]!.encoding).toBe('gzip'); // STO-12: the upgraded copy is written gzip
  });

  it('SRC-11 failure path: an upgrade that fails validation keeps the version-1 copy and says so in fixed words', async () => {
    const sha = await digestHex(enc(rawPositions));
    const bad = enc('{"format":"tripsheet-timeline","version":1,"segmentIndex":[3],"semanticSegments":[]}');
    addRawSource(vault, { kind: 'timeline', fileName: 'p.json', sha256: sha, importedAt: 7, bytes: bad });
    const r = await addSource(vault, 'again.json', blob(rawPositions), Date.UTC(2026, 11, 15));
    expect(r).toEqual({ fileName: 'again.json', outcome: 'already', kind: 'timeline', warnings: ['Raw positions could not be added; the earlier copy is kept.'], moreWarnings: 0, dropped: 0, keptFrom: null });
    expect([...readRawSources(vault)[0]!.bytes]).toEqual([...bad]);
    expect(readRawSources(vault)[0]!.encoding).toBe('none');
  });

  it('SRC-01 existing files: a full file stored earlier computes as before, and as its compact copy', async () => {
    const full = await freshVault(), compact = await freshVault(), mixed = await freshVault(), allFull = await freshVault();
    const sha = await digestHex(enc(day)), shaB = await digestHex(enc(weekB));
    addRawSource(full.vault, { kind: 'timeline', fileName: 'd.json', sha256: sha, importedAt: 1, bytes: enc(day) });
    await recompute(full.vault, full.work, 10);
    await addSource(compact.vault, 'd.json', blob(day), 1);
    await recompute(compact.vault, compact.work, 10);
    expect(items(compact.work)).toEqual(items(full.work));
    expect(items(full.work).length).toBeGreaterThan(0);
    // One full row and one compact row of different files equal two full rows.
    addRawSource(mixed.vault, { kind: 'timeline', fileName: 'd.json', sha256: sha, importedAt: 1, bytes: enc(day) });
    await addSource(mixed.vault, 'b.json', blob(weekB), 2);
    addRawSource(allFull.vault, { kind: 'timeline', fileName: 'd.json', sha256: sha, importedAt: 1, bytes: enc(day) });
    addRawSource(allFull.vault, { kind: 'timeline', fileName: 'b.json', sha256: shaB, importedAt: 2, bytes: enc(weekB) });
    await recompute(mixed.vault, mixed.work, 10);
    await recompute(allFull.vault, allFull.work, 10);
    expect(items(mixed.work)).toEqual(items(allFull.work));
  });

  it('STO-09 with SRC-11: an older copy that holds years a newer file left out stays', async () => {
    vault.exec({ sql: "UPDATE setting SET json = ? WHERE key = 'timeZone'", bind: [JSON.stringify('America/New_York')] });
    await addSource(vault, 'old.json', blob(cutoff), Date.UTC(2025, 5, 1));
    await finishImport(vault, work, 5000);
    const itemsBefore = items(work);
    expect(itemsBefore.some((j) => JSON.parse(j).start < Date.parse('2024-01-01T00:00:00-05:00'))).toBe(true);
    await addSource(vault, 'new.json', blob(cutoffLater), Date.UTC(2026, 11, 15));
    const s = await finishImport(vault, work, 6000);
    expect(s.replaced).toEqual([]);
    expect(readRawSources(vault).map((x) => x.fileName)).toEqual(['old.json', 'new.json']);
    expect(items(work).some((j) => JSON.parse(j).start < Date.parse('2024-01-01T00:00:00-05:00'))).toBe(true);
  });

  it('STO-07 backup round trip: a compact Timeline row has its own bytesSha256 and restores', async () => {
    await act(['t.json', day]);
    await finishImport(vault, work, 5000);
    const parts = await makeBackup(vault, 6000);
    const zip = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { zip.set(p, o); o += p.length; }
    const manifest = JSON.parse(new TextDecoder().decode(readZip(zip).find((e) => e.name === 'sources.json')!.data)) as { sources: { sha256: string; bytesSha256: string }[] };
    expect(manifest.sources[0]!.bytesSha256).not.toBe(manifest.sources[0]!.sha256);
    const target = await freshVault();
    await importFile(target.vault, target.work, await sqlite(), zip, 7000, true);
    expect(items(target.work)).toEqual(items(work));
    expect(readRawSources(target.vault)[0]!.sha256).toBe(await digestHex(enc(day)));
  });
});

describe('archives in the import action (SRC-12, D-65)', () => {
  const pick = (name: string, b: Uint8Array, max?: number): Promise<SourceResult[]> => importPicked(vault, name, blob(b), clock++, max);

  it('main path: a zip with a DoorDash export among other files; the same file unpacked is already imported', async () => {
    const z = await zip([{ name: 'dd/orders.csv', data: orders }, { name: 'README.html', data: '<p>hi</p>' }, { name: 'img.png', data: new Uint8Array([0x89, 0x50, 0xff, 0xfe]) }]);
    expect(await pick('dd.zip', z)).toEqual([
      expect.objectContaining({ fileName: 'dd.zip/dd/orders.csv', outcome: 'added', kind: 'doordash' }),
      { fileName: 'dd.zip', outcome: 'skipped', count: 2 },
    ]);
    const [row] = readRawSources(vault);
    expect(row!.sha256).toBe(await digestHex(enc(orders))); // STO-01: the file's own id
    expect(await act(['orders.csv', orders])).toEqual([expect.objectContaining({ outcome: 'already', kind: 'doordash' })]);
    // tgz and a gzip of one file name their entries the same way.
    expect(await pick('t.tgz', await gzip(tar([{ name: 'day.json', data: day }])))).toEqual([expect.objectContaining({ fileName: 't.tgz/day.json', outcome: 'added', kind: 'timeline' })]);
    expect(await pick('g.sms.gz', await gzip(enc(sms)))).toEqual([expect.objectContaining({ fileName: 'g.sms.gz', outcome: 'added', kind: 'sms' })]);
  });

  it('critical failure: a damaged tar.gz holding a valid export stores nothing', async () => {
    const gz = await gzip(tar([{ name: 'orders.csv', data: orders }]));
    gz[gz.length - 6]! ^= 0xff;
    expect(await pick('dd.tgz', gz)).toEqual([{ fileName: 'dd.tgz', outcome: 'refused', reason: MSG_ARCHIVE_DAMAGED }]);
    const bad = await zip([{ name: 'orders.csv', data: orders, crc: 7 }]);
    expect(await pick('dd.zip', bad)).toEqual([{ fileName: 'dd.zip/orders.csv', outcome: 'refused', reason: MSG_ENTRY_DAMAGED }]);
    expect(readRawSources(vault)).toHaveLength(0);
  });

  it('a backup zip keeps its pointer; nothing found, a nested archive, a too-large entry streamed by SRC-11', async () => {
    const backup = concat(writeZip([{ name: 'vault.json', data: enc('{}') }, { name: 'sources.json', data: enc('{}') }]));
    expect(await pick('b.zip', backup)).toEqual([{ fileName: 'b.zip', outcome: 'refused', reason: expect.stringContaining('Import vault or backup') }]);
    expect(await pick('e.zip', await zip([]))).toEqual([{ fileName: 'e.zip', outcome: 'refused', reason: expect.stringContaining('No Timeline, DoorDash') }]);
    expect(await pick('n.tar', tar([{ name: 'in.zip', data: await zip([{ name: 'o.csv', data: orders }]) }]))).toEqual([{ fileName: 'n.tar/in.zip', outcome: 'refused', reason: MSG_NESTED }]);
    // Over the (test) size limit: only a Timeline export, read as a stream, as a picked file.
    expect(await pick('big.zip', await zip([{ name: 'day.json', data: day }, { name: 'o.csv', data: orders }]), 10)).toEqual([
      expect.objectContaining({ fileName: 'big.zip/day.json', outcome: 'added', kind: 'timeline' }),
      { fileName: 'big.zip/o.csv', outcome: 'refused', reason: MSG_TOO_LARGE },
    ]);
    // D-65 Q2: no size limit inside an archive; a Timeline export in a tgz streams as in a zip.
    expect(await pick('tl.tgz', await gzip(tar([{ name: 'Timeline.json', data: day }])), 10)).toEqual([expect.objectContaining({ fileName: 'tl.tgz/Timeline.json', outcome: 'already', kind: 'timeline' })]);
    expect(entryName('a.zip', 'x'.repeat(2000))).toHaveLength(1003);
  });
});

describe('archives in the import action (SRC-12): review follow-ups', () => {
  it('a damaged Timeline entry read as a stream (over the size limit) stores nothing', async () => {
    const z = await zip([{ name: 'Timeline.json', data: day, crc: 7 }]);
    expect(await importPicked(vault, 't.zip', blob(z), 1, 10)).toEqual([{ fileName: 't.zip/Timeline.json', outcome: 'refused', reason: MSG_ENTRY_DAMAGED }]);
    expect(readRawSources(vault)).toHaveLength(0);
  });

  it('an archive of files that are not sources is refused as a whole', async () => {
    const z = await zip([{ name: 'a.png', data: new Uint8Array([0x89, 0xff]) }, { name: 'notes.txt', data: 'hello' }]);
    expect(await importPicked(vault, 'p.zip', blob(z), 1)).toEqual([{ fileName: 'p.zip', outcome: 'refused', reason: expect.stringContaining('No Timeline, DoorDash') }]);
  });
});

describe('archive progress (STO-10, design 0044)', () => {
  type Call = { read: number; size: number; checking: boolean } | { entry: number; name: string };
  const track = async (name: string, b: Uint8Array, max?: number): Promise<{ calls: Call[]; results: SourceResult[] }> => {
    const calls: Call[] = [];
    const results = await importPicked(vault, name, blob(b), clock++, max, (read, size, checking) => calls.push({ read, size, checking }), (entry, n) => calls.push({ entry, name: n }));
    return { calls, results };
  };
  const reads = (calls: Call[]): { read: number; size: number; checking: boolean }[] => calls.filter((c): c is { read: number; size: number; checking: boolean } => 'read' in c);

  it('main path: a tar.gz is checked, then read, with the archive\'s own size; each file is announced once read', async () => {
    const t = await gzip(tar([{ name: 'orders.csv', data: orders }, { name: 'texts.sms', data: sms }]));
    const { calls, results } = await track('a.tgz', t);
    expect(results).toEqual([expect.objectContaining({ outcome: 'added', kind: 'doordash' }), expect.objectContaining({ outcome: 'added', kind: 'sms' })]);
    const r = reads(calls);
    expect(r.every((c) => c.size === t.length)).toBe(true);
    const firstReading = r.findIndex((c) => !c.checking);
    expect(r.slice(firstReading).every((c) => !c.checking)).toBe(true);
    const checking = r.slice(0, firstReading);
    expect(checking.at(-1)!.read).toBe(t.length);
    for (const pass of [checking, r.slice(firstReading)]) for (let i = 1; i < pass.length; i++) expect(pass[i]!.read).toBeGreaterThan(pass[i - 1]!.read);
    expect(calls.filter((c) => 'entry' in c)).toEqual([{ entry: 1, name: 'a.tgz/orders.csv' }, { entry: 2, name: 'a.tgz/texts.sms' }]);
    expect('entry' in calls.at(-1)!).toBe(true);
  });

  it('a Timeline entry over the size limit shows the archive\'s progress, never its own', async () => {
    const z = await zip([{ name: 'day.json', data: day }, { name: 'o.csv', data: orders }]);
    const { calls } = await track('big.zip', z, 10);
    expect(reads(calls).length).toBeGreaterThan(0);
    expect(reads(calls).every((c) => c.size === z.length && !c.checking)).toBe(true);
    // The CSV is refused as too large while it is read, so only the Timeline file gets its storing step.
    expect(calls.filter((c) => 'entry' in c)).toEqual([{ entry: 1, name: 'big.zip/day.json' }]);
    // Announced once its bytes are read: after the progress of those bytes, before the next file's.
    const at = calls.findIndex((c) => 'entry' in c);
    expect(at).toBeGreaterThan(0);
    expect('read' in calls[at - 1]!).toBe(true);
  });
});

import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { parseDoorDash, mergeDoorDash } from '../../src/core/doordash';
import { checkTimeline, type Item } from '../../src/core/segment';
import { MSG_TOO_LARGE } from '../../src/storage/importError';
import { digestHex } from '../../src/storage/backup';
import { addRawSource, migrateVault, readRawSources } from '../../src/storage/vault';
import { exportVault } from '../../src/storage/vaultFile';
import { addSource, finishImport, sniffKind } from '../../src/worker/import';
import { RecomputeAfterImportError } from '../../src/worker/transfer';
import type { SourceResult } from '../../src/worker/protocol';
import { startStorage } from '../../src/worker/recompute';
import { expand } from '../helpers/dashcamScenario';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';
import orders from '../fixtures/synthetic/SRC-03-normal.csv?raw';
import dashcamLines from '../fixtures/synthetic/SRC-06-lines.txt?raw';
import dashcamRejected from '../fixtures/synthetic/SRC-06-rejected.txt?raw';
import sms from '../fixtures/synthetic/SRC-09-sms-file.sms?raw';
import truncated from '../fixtures/synthetic/SRC-10-truncated.json?raw';
import unknown from '../fixtures/synthetic/SRC-10-unknown.txt?raw';
import weekA from '../fixtures/synthetic/STO-09-week-a.json?raw';
import weekB from '../fixtures/synthetic/STO-09-week-b.json?raw';
import retention from '../fixtures/synthetic/SRC-08-retention.json';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
let vault: Database;
let work: Database;
let clock = 1000;
beforeEach(async () => {
  vault = await memoryDb();
  work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  startStorage(vault, work, 1);
  clock = 1000;
});
/** STO-10: one import action; each file gets a later import time. */
const act = async (...files: [string, Uint8Array | string][]): Promise<SourceResult[]> => {
  const out: SourceResult[] = [];
  for (const [name, content] of files) out.push(await addSource(vault, name, typeof content === 'string' ? enc(content) : content, clock++));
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
    expect(new TextDecoder().decode(row.bytes)).not.toBe(sms);
    expect(row.sha256).toBe(await digestHex(enc(sms))); // SRC-05: of the original bytes
    const [again] = await act(['d2.sms', sms]);
    expect(again).toMatchObject({ outcome: 'already', kind: 'sms' });
    expect(readRawSources(vault).filter((s) => s.kind === 'sms')).toHaveLength(1);

    const s = finishImport(vault, work, 5000);
    expect(s.stored).toEqual({ timeline: 1, doordash: 1, dashcam: 1, sms: 1 });
    const items = work.selectValues('SELECT json FROM item ORDER BY seq').map((j) => JSON.parse(j as string) as Item);
    expect(checkTimeline(items)).toEqual([]); // SEG-01
    expect(s.stops).toBe(items.filter((i) => i.kind === 'stop').length);
    expect(s.trips).toBe(items.filter((i) => i.kind === 'trip').length);
    const dd = parseDoorDash('x', orders);
    if (!dd.ok) throw new Error('fixture');
    expect(s.orders).toBe(mergeDoorDash([dd.file]).length);
    expect(s.range).toEqual({ first: '2026-03-02', last: '2026-03-02' });
    expect(meta('sources')).toBe(readRawSources(vault).map((x) => x.sha256).join(','));
  });

  it('SRC-10 failure path: refused files are not stored and do not block the others', async () => {
    const r = await act(['t.json', truncated], ['u.txt', unknown], ['r.txt', dashcamRejected], ['o.csv', orders]);
    expect(r.map((x) => x.outcome)).toEqual(['refused', 'refused', 'refused', 'added']);
    expect(r[0]).toMatchObject({ reason: 'Timeline export: The file is not valid JSON. Nothing was stored.' });
    expect(r[1]).toMatchObject({ reason: expect.stringContaining('does not recognize') });
    expect(r[2]).toMatchObject({ reason: expect.stringContaining('Dashcam file:') });
    expect(readRawSources(vault)).toHaveLength(1);
    const s = finishImport(vault, work, 5000);
    expect(s.stored).toEqual({ timeline: 0, doordash: 1, dashcam: 0, sms: 0 });
    expect(s.orders).toBe(3);
  });

  it('STO-01 re-import: already imported, one row, no recompute', async () => {
    await act(['o.csv', orders]);
    finishImport(vault, work, 5000);
    const [again] = await act(['copy.csv', orders]);
    expect(again).toMatchObject({ outcome: 'already', kind: 'doordash' });
    expect(readRawSources(vault)).toHaveLength(1);
    finishImport(vault, work, 9000);
    expect(meta('computed_at')).toBe('5000');
  });

  it('SRC-10 recognition: vault export, zip signature, bad UTF-8, size cap', async () => {
    const vaultText = exportVault(vault, 1);
    const [a, b, c, d] = await act(['v.json', vaultText], ['z.bin', new Uint8Array([0x50, 0x4b, 3, 4, 9])], ['x.txt', new Uint8Array([0xff, 0xfe, 0xfd])], ['cap.csv', orders]);
    for (const r of [a, b]) expect(r).toMatchObject({ outcome: 'refused', reason: expect.stringContaining('Import vault or backup') });
    expect(c).toMatchObject({ outcome: 'refused', reason: expect.stringContaining('UTF-8') });
    expect(d!.outcome).toBe('added');
    expect(await addSource(vault, 'big.csv', enc(orders), 1, 10)).toMatchObject({ outcome: 'refused', reason: MSG_TOO_LARGE });
    expect(sniffKind('[1,2]')).toBeNull();
    expect(sniffKind('')).toBeNull();
  });

  it('STO-09 through STO-10: a newer file in the next action replaces the older one', async () => {
    await act(['a.json', weekA]);
    finishImport(vault, work, 5000);
    await act(['b.json', weekB]);
    const s = finishImport(vault, work, 6000);
    expect(s.replaced.map((r) => r.fileName)).toEqual(['a.json']);
    expect(readRawSources(vault).map((r) => r.fileName)).toEqual(['b.json']);
  });

  it('D-39: orders with no location data are listed with their days', async () => {
    await act(['o.csv', orders]);
    const s = finishImport(vault, work, 5000);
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
    const s = finishImport(vault, work, newest + 31 * 86_400_000);
    expect(s.dashcam.remind).toBe(true);
    expect(s.dashcam.daysWithoutDashcam).toEqual(['2026-03-04']);
  });

  it('STO-03 startup: stored files without a run are computed once', async () => {
    await act(['o.csv', orders]);
    startStorage(vault, work, 7000);
    expect(meta('computed_at')).toBe('7000');
    startStorage(vault, work, 8000);
    expect(meta('computed_at')).toBe('7000');
  });

  it('STO-03: a working DB without the sources record counts as stale', () => {
    addRawSource(vault, { kind: 'doordash', fileName: 'o.csv', sha256: 'a'.repeat(64), importedAt: 1, bytes: enc(orders) });
    work.exec("DELETE FROM meta WHERE key = 'sources'");
    startStorage(vault, work, 9000);
    expect(meta('computed_at')).toBe('9000');
  });

  it('STO-10 local dates: an order after local midnight in UTC is still the earlier local day', async () => {
    vault.exec({ sql: "UPDATE setting SET json = ? WHERE key = 'timeZone'", bind: [JSON.stringify('America/Los_Angeles')] });
    const csv = 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n'
      + '2026-03-03 02:50:00,2026-03-03 03:10:00,2026-03-03 03:40:00,Test Cafe,1,900,Order Delivered\n'; // 19:10 on 2 March in Los Angeles
    await act(['o.csv', csv]);
    expect(finishImport(vault, work, 5000).outsideData.days).toEqual(['2026-03-02']);
    // The Timeline day moved to 03:00-05:30 UTC on 3 March: 19:00-21:30 on 2 March in Los Angeles.
    const shifted = day.replace(/2026-03-02T(\d\d)/g, (_m, h: string) => `2026-03-03T${String(Number(h) - 5).padStart(2, '0')}`);
    await act(['t.json', shifted]);
    const s = finishImport(vault, work, 6000);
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
    finishImport(vault, work, 5000);
    await act(['day.json', day]);
    // A label answer that is not a label makes the pipeline throw.
    vault.exec({ sql: "INSERT INTO answer (kind, key, json) VALUES ('labels', 'x', ?)", bind: [JSON.stringify({ id: 'x', kind: 'home' })] });
    expect(() => finishImport(vault, work, 6000)).toThrow(RecomputeAfterImportError);
    expect(readRawSources(vault)).toHaveLength(2);
    expect(meta('computed_at')).toBe('5000');
  });
});

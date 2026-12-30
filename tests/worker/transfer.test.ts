import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Item } from '../../src/core/items';
import { checkTimeline } from '../../src/core/segment';
import { pack, unpackText } from '../../src/storage/gzip';
import { addRawSource, migrateVault, putAnswer, readExportState } from '../../src/storage/vault';
import { readRawSources } from '../helpers/rawSources';
import { readZip, writeZip } from '../../src/storage/zip';
import { recompute, startStorage } from '../../src/worker/recompute';
import { makeBackup } from '../../src/storage/backup';
import { exportVault } from '../../src/storage/vaultFile';
import { confirmSaved, importFile, madeFile } from '../../src/worker/transfer';
import { memoryDb, sqlite } from '../helpers/memoryDb';
import orders from '../fixtures/synthetic/SRC-03-normal.csv?raw';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';

const NOW = 5_000_000;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const join = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const hex = async (b: Uint8Array): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', b as unknown as ArrayBuffer))].map((x) => x.toString(16).padStart(2, '0')).join('');

let s3: Sqlite3Static;
let vault: Database;
let work: Database;
const fresh = async (): Promise<{ vault: Database; work: Database }> => {
  const v = await memoryDb();
  migrateVault(v);
  return { vault: v, work: await memoryDb() };
};
const items = (w: Database): Item[] => w.selectValues('SELECT json FROM item ORDER BY seq').map((j) => JSON.parse(j as string) as Item);

beforeEach(async () => {
  s3 = await sqlite();
  ({ vault, work } = await fresh());
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  // Real hashes: restore checks them.
  const a = enc(day), b = enc(orders);
  addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: await hex(a), importedAt: 10, bytes: a });
  addRawSource(vault, { kind: 'doordash', fileName: 'orders.csv', sha256: await hex(b), importedAt: 20, bytes: b });
  await startStorage(vault, work, 1000);
  const trip = items(work).find((i) => i.kind === 'trip' && i.mode === 'drive');
  if (!trip) throw new Error('fixture has no drive trip');
  putAnswer(vault, 'categories', { start: trip.start, end: trip.end, category: 'personal' });
});

describe('"Was the file saved?" (STO-08, D-120)', () => {
  it('"Yes" clears the mark and sets the time the file was made', async () => {
    await confirmSaved(vault, await madeFile(vault, NOW));
    expect(readExportState(vault)).toEqual({ changed: false, exportedAt: NOW });
  });

  it('an answer saved between the file and "Yes" is not in the file: the mark stays, the time is set', async () => {
    const file = await madeFile(vault, NOW);
    putAnswer(vault, 'notHome', { lat: 1, lng: 2 });
    await confirmSaved(vault, file);
    expect(readExportState(vault)).toEqual({ changed: true, exportedAt: NOW });
  });

  it('a late "Yes" about an older file does not move the time back', async () => {
    const older = await madeFile(vault, NOW);
    putAnswer(vault, 'notHome', { lat: 1, lng: 2 });
    await confirmSaved(vault, await madeFile(vault, NOW + 9));
    await confirmSaved(vault, older);
    expect(readExportState(vault)).toEqual({ changed: false, exportedAt: NOW + 9 });
    await confirmSaved(vault, await madeFile(vault, NOW + 1)); // the same contents, an older file
    expect(readExportState(vault)).toEqual({ changed: false, exportedAt: NOW + 9 });
  });
});

describe('full backup and restore (STO-07)', () => {
  it('STO-07 restore: sources, answers and recomputed items equal the original; SEG-01 holds', async () => {
    const zip = join(await makeBackup(vault, NOW));
    expect(readZip(zip).map((e) => e.name)).toEqual(['vault.json', 'sources.json', ...readRawSources(vault).map((r) => `sources/${r.sha256}`)]);
    expect(readExportState(vault)).toEqual({ changed: true, exportedAt: null }); // STO-08: only "Yes" clears it

    const target = await fresh();
    await importFile(target.vault, target.work, s3, zip, NOW + 1);
    const rows = (v: Database) => readRawSources(v).map(({ id: _id, ...r }) => r);
    expect(rows(target.vault)).toEqual(rows(vault));
    expect(target.vault.selectObjects('SELECT kind, key, json FROM answer ORDER BY seq')).toEqual(vault.selectObjects('SELECT kind, key, json FROM answer ORDER BY seq'));
    // Recomputed from the restored vault: the working DB was written and equals the original run with the answer applied.
    await recompute(vault, work, NOW); // the original, now with the answer applied
    expect(items(target.work)).toEqual(items(work));
    expect(items(target.work).length).toBeGreaterThan(0);
    expect(checkTimeline(items(target.work))).toEqual([]);
    expect(readExportState(target.vault)).toEqual({ changed: false, exportedAt: NOW + 1 });
  });

  it('STO-07 a manifest SHA-256 changed: refused, vault and working DB unchanged', async () => {
    const zip = join(await makeBackup(vault, NOW));
    // A source entry whose bytes are not the ones its name and manifest row promise; every CRC-32 is valid,
    // so only the SHA-256 check can catch it.
    const sha = readRawSources(vault)[0]!.sha256;
    const patched = join(writeZip(readZip(zip).map((e) => (e.name === `sources/${sha}` ? { name: e.name, data: enc('{"changed":true}') } : e))));
    const target = await fresh();
    await expect(importFile(target.vault, target.work, s3, patched, NOW)).rejects.toThrow(/damaged or was changed/);
    expect(target.vault.selectValue('SELECT count(*) FROM raw_source')).toBe(0);
    expect(target.vault.selectValue('SELECT count(*) FROM answer')).toBe(0);
    expect(target.work.selectValue("SELECT count(*) FROM sqlite_master WHERE type = 'table'")).toBe(0);
  });

  it('STO-07 restore into a vault with data: needsConfirm and nothing changes; with replace the vault equals the backup', async () => {
    const zip = join(await makeBackup(vault, NOW));
    const target = await fresh();
    const stale = enc('stale');
    addRawSource(target.vault, { kind: 'dashcam', fileName: 'old.mp4', sha256: await hex(stale), importedAt: 1, bytes: stale });
    putAnswer(target.vault, 'notHome', { lat: 1, lng: 2 });
    const dump = (v: Database) => ({ r: readRawSources(v), a: v.selectObjects('SELECT * FROM answer ORDER BY seq'), e: readExportState(v) });
    const before = dump(target.vault);

    const r = await importFile(target.vault, target.work, s3, zip, NOW + 1);
    expect(r).toEqual({ confirm: { sources: true, missingFromBackup: 1, file: { rawSources: 2, answers: 1, settings: 1, facts: 0, cutoff: null }, here: { rawSources: 1, answers: 1, settings: 0, facts: 0, cutoff: null, changedSinceExport: true, exportedAt: null } } });
    expect(dump(target.vault)).toEqual(before);

    await importFile(target.vault, target.work, s3, zip, NOW + 1, true);
    const rows = (v: Database) => readRawSources(v).map(({ id: _id, ...x }) => x);
    expect(rows(target.vault)).toEqual(rows(vault));
    expect(target.vault.selectObjects('SELECT kind, key, json FROM answer ORDER BY seq')).toEqual(vault.selectObjects('SELECT kind, key, json FROM answer ORDER BY seq'));
    expect(readExportState(target.vault)).toEqual({ changed: false, exportedAt: NOW + 1 });
  });

  it('STO-07 a malformed backup with replace changes nothing', async () => {
    const zip = join(await makeBackup(vault, NOW));
    const sha = readRawSources(vault)[0]!.sha256;
    const patched = join(writeZip(readZip(zip).map((e) => (e.name === `sources/${sha}` ? { name: e.name, data: enc('x') } : e))));
    const before = readRawSources(vault).length;
    await expect(importFile(vault, work, s3, patched, NOW, true)).rejects.toThrow(/damaged or was changed/);
    expect(readRawSources(vault).length).toBe(before);
    expect(vault.selectValue('SELECT count(*) FROM answer')).toBe(1);
  });

  it('STO-07 a backup with a missing entry is refused and nothing is imported', async () => {
    const parts = await makeBackup(vault, NOW);
    const entries = readZip(join(parts));
    const missing = join(writeZip(entries.slice(0, 2)));
    const target = await fresh();
    await expect(importFile(target.vault, target.work, s3, missing, NOW)).rejects.toThrow(/damaged/);
    expect(target.vault.selectValue('SELECT count(*) FROM raw_source')).toBe(0);
  });

  it('STO-07 an SMS source whose stored bytes differ from the original file restores; tampered bytes are refused', async () => {
    // SRC-09: sha256 is the original file's id, the stored bytes are the filtered copy.
    const stored = enc('filtered copy');
    addRawSource(vault, { kind: 'sms', fileName: 'sms.xml', sha256: 'c'.repeat(64), importedAt: 30, bytes: stored });
    const zip = join(await makeBackup(vault, NOW));
    const target = await fresh();
    await importFile(target.vault, target.work, s3, zip, NOW);
    const sms = readRawSources(target.vault).find((r) => r.kind === 'sms')!;
    expect(sms.sha256).toBe('c'.repeat(64));
    expect(await unpackText(sms)).toBe('filtered copy');
    expect(sms).toMatchObject({ encoding: 'gzip', size: stored.length });

    const other = await pack(enc('other'));
    const tampered = join(writeZip(readZip(zip).map((e) => (e.name === `sources/${'c'.repeat(64)}` ? { name: e.name, data: other } : e))));
    const t2 = await fresh();
    await expect(importFile(t2.vault, t2.work, s3, tampered, NOW)).rejects.toThrow(/SHA-256 does not match/);
    expect(t2.vault.selectValue('SELECT count(*) FROM raw_source')).toBe(0);
  });

  it('STO-06 a vault JSON file imports through the same entry point and recomputes', async () => {
    const target = await fresh();
    const r = await importFile(target.vault, target.work, s3, enc(exportVault(vault, NOW)), NOW);
    expect('status' in r && r.status.computedAt).toBe(NOW);
    expect(target.vault.selectValue('SELECT count(*) FROM answer')).toBe(1);
  });
});

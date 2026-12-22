// STO-15 (design 0051): cut_ranges in the vault (migration 5), the backup manifest's cutRanges and its restore check, and the cleanup transaction.
import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { addCutRange, isCutRanges, parseCutRanges } from '../../src/core/cleanup';
import { checkBackup, makeBackup, restoreBackup } from '../../src/storage/backup';
import { pack } from '../../src/storage/gzip';
import { VAULT_MIGRATIONS, addRawSource, commitCleanup, listRawSources, migrateVault, putAnswer, readAnswers, refillRawSource } from '../../src/storage/vault';
import { readZip, writeZip } from '../../src/storage/zip';
import { memoryDb, sqlite } from '../helpers/memoryDb';

const NOW = 1_765_400_000_000;
const A = Date.UTC(2025, 2, 1), B = Date.UTC(2025, 3, 1);
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const join = (parts: Uint8Array[]): Uint8Array => { const n = parts.reduce((a, p) => a + p.length, 0); const o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };
const FILE = 'a'.repeat(64), OTHER = 'b'.repeat(64);

let s3: Sqlite3Static;
let vault: Database;
const fresh = async (): Promise<Database> => { const d = await memoryDb(); migrateVault(d); return d; };
beforeEach(async () => { s3 = await sqlite(); vault = await fresh(); });

const manifest = (zip: Uint8Array): { sources: Record<string, unknown>[] } => JSON.parse(new TextDecoder().decode(readZip(zip).find((e) => e.name === 'sources.json')!.data)) as never;
const withManifest = (zip: Uint8Array, edit: (m: ReturnType<typeof manifest>) => unknown): Uint8Array =>
  join(writeZip(readZip(zip).map((e) => (e.name === 'sources.json' ? { name: e.name, data: enc(JSON.stringify(edit(manifest(zip)))) } : e))));
const cutRow = async (): Promise<void> => {
  addRawSource(vault, { kind: 'doordash', fileName: 'orders.csv', sha256: FILE, importedAt: 10, bytes: await pack(enc('cut text')), encoding: 'gzip', size: 8, cutRanges: JSON.stringify([[A, B]]) });
  addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: OTHER, importedAt: 20, bytes: await pack(enc('whole')), encoding: 'gzip', size: 5 });
};

describe('STO-15 cut ranges, pure', () => {
  it('merges overlapping and touching ranges, keeps them sorted, and keeps `to` not after now', () => {
    let j = addCutRange(null, { from: A, to: B }, NOW);
    j = addCutRange(j, { from: B, to: B + 1000 }, NOW);
    j = addCutRange(j, { from: 5, to: 9 }, NOW);
    expect(parseCutRanges(j)).toEqual([[5, 9], [A, B + 1000]]);
    expect(parseCutRanges(addCutRange(null, { from: A, to: NOW + 9_999_999 }, NOW))).toEqual([[A, NOW]]);
    expect(addCutRange(null, { from: NOW, to: NOW + 5 }, NOW)).toBeNull(); // nothing left of the range
  });
  it('accepts only well formed lists', () => {
    expect(isCutRanges([[1, 2], [3, 4]])).toBe(true);
    for (const bad of [[], [[2, 2]], [[3, 4], [1, 2]], [[1, 3], [2, 4]], [[1, 3], [3, 4]], [[-1, 2]], [[1.5, 2]], [[1]], 'x', [[1, '2']]]) expect(isCutRanges(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe('STO-15 vault schema 5', () => {
  it('migration 5 adds cut_ranges, and a refill from a new read clears it', async () => {
    expect(VAULT_MIGRATIONS.length).toBe(7);
    await cutRow();
    expect(listRawSources(vault).map((r) => r.cutRanges)).toEqual([JSON.stringify([[A, B]]), null]);
    refillRawSource(vault, FILE, await pack(enc('whole again')), 11, null, true); // the cut of a stored text keeps its holes
    expect(listRawSources(vault)[0]!.cutRanges).not.toBeNull();
    refillRawSource(vault, FILE, await pack(enc('whole again')), 11, null);
    expect(listRawSources(vault)[0]!.cutRanges).toBeNull();
  });
});

describe('STO-07 backup keeps range-cut rows', () => {
  it('cutRanges is in the manifest of a range-cut row only, and a restore brings it back', async () => {
    await cutRow();
    const zip = join(await makeBackup(vault, NOW));
    expect(manifest(zip).sources.map((s) => s.cutRanges)).toEqual([[[A, B]], undefined]);
    const target = await fresh();
    restoreBackup(target, await checkBackup(s3, zip), NOW + 1, true);
    expect(listRawSources(target).map((r) => [r.fileName, r.cutRanges])).toEqual([['orders.csv', JSON.stringify([[A, B]])], ['day.json', null]]);
  });

  it('critical failure: a cut DoorDash entry without cutBefore or cutRanges, or with a badly formed or too late range, is refused', async () => {
    await cutRow();
    const zip = join(await makeBackup(vault, NOW));
    await expect(checkBackup(s3, withManifest(zip, (m) => { delete m.sources[0]!.cutRanges; return m; }))).rejects.toThrow(/damaged or was changed/);
    await expect(checkBackup(s3, withManifest(zip, (m) => { m.sources[0]!.cutRanges = [[B, A]]; return m; }))).rejects.toThrow(/damaged or was changed/);
    await expect(checkBackup(s3, withManifest(zip, (m) => { m.sources[0]!.cutRanges = [[A, NOW + 1]]; return m; }))).rejects.toThrow(/damaged or was changed/);
  });
});

describe('STO-15 commitCleanup', () => {
  it('cuts rows with their ranges, deletes the readings and interval answers, in one transaction', async () => {
    await cutRow();
    putAnswer(vault, 'odometer', { id: 'r1', vehicle: 'v', at: A, miles: 1, source: 'manual', note: '' });
    putAnswer(vault, 'odometerIntervals', { vehicle: 'v', from: A, to: B, answer: 'explained' });
    const key = readAnswers(vault, ['odometerIntervals'])[0]!.key;
    commitCleanup(vault, { removed: [OTHER], cut: [{ sha256: FILE, bytes: await pack(enc('x')), size: 1, ranges: JSON.stringify([[A, B + 5]]) }], readings: ['r1'], intervals: [key] });
    expect(listRawSources(vault).map((r) => [r.fileName, r.size, r.cutRanges])).toEqual([['orders.csv', 1, JSON.stringify([[A, B + 5]])]]);
    expect(readAnswers(vault, ['odometer', 'odometerIntervals'])).toEqual([]);
  });

  it('critical failure: a throw inside rolls everything back', async () => {
    await cutRow();
    putAnswer(vault, 'odometer', { id: 'r1', vehicle: 'v', at: A, miles: 1, source: 'manual', note: '' });
    expect(() => commitCleanup(vault, { removed: [OTHER], cut: [{ sha256: FILE, bytes: null as never, size: 1, ranges: '[]' }], readings: ['r1'] })).toThrow();
    expect(listRawSources(vault)).toHaveLength(2);
    expect(readAnswers(vault, ['odometer'])).toHaveLength(1);
  });

  it('removing the facts records each cut_before as a cut range, so a backup still restores', async () => {
    addRawSource(vault, { kind: 'doordash', fileName: 'orders.csv', sha256: FILE, importedAt: 10, bytes: await pack(enc('cut text')), encoding: 'gzip', size: 8, cutBefore: A });
    commitCleanup(vault, { removed: [], facts: [{ sha256: FILE, ranges: JSON.stringify([[0, A]]) }] });
    const [row] = listRawSources(vault);
    expect([row!.cutBefore, row!.cutRanges]).toEqual([null, JSON.stringify([[0, A]])]);
    const target = await fresh();
    restoreBackup(target, await checkBackup(s3, join(await makeBackup(vault, NOW))), NOW + 1, true);
    expect(listRawSources(target)[0]!.cutRanges).toBe(JSON.stringify([[0, A]]));
  });
});

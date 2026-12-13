// STO-13 (design 0041): the history cutoff setting, the preserved facts and the cut rows in the vault, export, import and backup.
import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { factRows, type PreservedFacts } from '../../src/core/history';
import { checkBackup, makeBackup, restoreBackup } from '../../src/storage/backup';
import { pack } from '../../src/storage/gzip';
import { VAULT_MIGRATIONS, addRawSource, commitHistoryRemoval, listRawSources, migrateVault, readExportState, readHistoryCutoff, readPreservedFacts, resetHistoryCutoff } from '../../src/storage/vault';
import { exportVault, importVaultFile, loadVaultFile } from '../../src/storage/vaultFile';
import { readZip, writeZip } from '../../src/storage/zip';
import { memoryDb, sqlite } from '../helpers/memoryDb';

const NOW = 1_765_400_000_000;
const T = Date.UTC(2023, 11, 31, 6);
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const join = (parts: Uint8Array[]): Uint8Array => { const n = parts.reduce((a, p) => a + p.length, 0); const o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };
const FILE = 'a'.repeat(64), OTHER = 'b'.repeat(64);
const pt = { lat: 10.1, lng: 20.1 };

const facts = (): PreservedFacts => ({
  at: T,
  files: [{ fileId: FILE, kind: 'doordash', fileName: 'orders.csv' }],
  pickups: [{ store: 'Test Store', order: 'o1', attach: 'EVT-01', stop: { start: T - 5000, end: T - 1000 }, position: pt, source: 'dashcam_fix', visitHome: false }],
  visits: [{ start: T - 9000, end: T - 8000, position: pt, semanticType: 'HOME' }],
  clocks: [{ key: { epoch: 1, lat: 10, lng: 20 }, lastKey: { epoch: 9, lat: 10, lng: 20.5 }, winningBinMs: 3_600_000, anchors: [{ atEpoch: 5, offsetMs: 3_600_100, votes: 30, firstEpoch: 2 }], lastDay: 19_000 }],
  trips: [{ vehicle: 'my-car', start: T - 100, miles: 4.5, dashcam: true, business: false }],
});
const cutoff = { date: '2024-01-01', at: T, removedAt: NOW };

let s3: Sqlite3Static;
let vault: Database;
const fresh = async (): Promise<Database> => { const d = await memoryDb(); migrateVault(d); return d; };
beforeEach(async () => { s3 = await sqlite(); vault = await fresh(); });

const sourceRows = async (): Promise<void> => {
  addRawSource(vault, { kind: 'doordash', fileName: 'orders.csv', sha256: FILE, importedAt: 10, bytes: await pack(enc('cut text')), encoding: 'gzip', size: 8, cutBefore: T });
  addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: OTHER, importedAt: 20, bytes: await pack(enc('whole')), encoding: 'gzip', size: 5 });
};

describe('STO-13 vault schema 4', () => {
  it('migration 4 adds cut_before and history_fact with the STO-08 triggers; a removal makes the export reminder due', async () => {
    expect(VAULT_MIGRATIONS.length).toBe(4);
    expect(vault.selectValue('PRAGMA user_version')).toBe(4);
    expect(vault.selectValues("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'history_fact%' ORDER BY name"))
      .toEqual(['history_fact_changed_delete', 'history_fact_changed_insert', 'history_fact_changed_update']);
    await sourceRows();
    exportVault(vault, NOW);
    expect(readExportState(vault).changed).toBe(false);
    commitHistoryRemoval(vault, { removed: [], cut: [{ sha256: FILE, bytes: await pack(enc('x')), size: 1, cutBefore: T }], cutoff, facts: facts() });
    expect(readExportState(vault).changed).toBe(true);
    expect(readHistoryCutoff(vault)).toEqual(cutoff);
    expect(readPreservedFacts(vault)).toEqual(facts());
    // Same id, name, import time and order; only the bytes, size and seam change.
    expect(listRawSources(vault).map((r) => [r.id, r.fileName, r.importedAt, r.size, r.cutBefore])).toEqual([[1, 'orders.csv', 10, 1, T], [2, 'day.json', 20, 5, null]]);
  });

  it('a reset deletes the setting only: the facts and their seam stay (Q1 option b)', () => {
    commitHistoryRemoval(vault, { removed: [], cut: [], cutoff, facts: facts() });
    resetHistoryCutoff(vault);
    expect(readHistoryCutoff(vault)).toBeNull();
    expect(readPreservedFacts(vault)).toEqual(facts());
    expect(readPreservedFacts(vault)!.at).toBe(T);
  });

  it('a throw inside the transaction changes nothing in the vault', async () => {
    await sourceRows();
    const before = JSON.stringify(vault.selectObjects('SELECT id, sha256, size, cut_before FROM raw_source'));
    // The cut row's bytes are missing, which the table refuses after the delete and the setting were already written.
    expect(() => commitHistoryRemoval(vault, { removed: [OTHER], cut: [{ sha256: FILE, bytes: null as never, size: 1, cutBefore: T }], cutoff, facts: facts() })).toThrow();
    expect(JSON.stringify(vault.selectObjects('SELECT id, sha256, size, cut_before FROM raw_source'))).toBe(before);
    expect(readHistoryCutoff(vault)).toBeNull();
    expect(readPreservedFacts(vault)).toBeNull();
  });
});

describe('STO-05, STO-06 the setting and the facts travel with the vault', () => {
  it('a vault export and import round-trip the setting and the facts', async () => {
    commitHistoryRemoval(vault, { removed: [], cut: [], cutoff, facts: facts() });
    const json = exportVault(vault, NOW);
    expect(Object.keys(JSON.parse(json).tables)).toEqual(['answer', 'setting', 'history_fact']);
    const target = await fresh();
    importVaultFile(target, loadVaultFile(s3, enc(json)), NOW + 1, false);
    expect(readHistoryCutoff(target)).toEqual(cutoff);
    expect(readPreservedFacts(target)).toEqual(facts());
  });

  it('a file saved at schema 3 (no facts) is accepted while no row is cut, and empties the facts', async () => {
    commitHistoryRemoval(vault, { removed: [], cut: [], cutoff, facts: facts() });
    const old = JSON.stringify({ format: 'tripsheet-vault', schema: 3, exportedAt: NOW, tables: { answer: [], setting: [] } });
    importVaultFile(vault, loadVaultFile(s3, enc(old)), NOW + 1, true);
    expect(readPreservedFacts(vault)).toBeNull();
    expect(readHistoryCutoff(vault)).toBeNull();
  });

  it('P1: a vault file that does not cover the facts of cut rows is refused, with the vault untouched', async () => {
    await sourceRows();
    commitHistoryRemoval(vault, { removed: [], cut: [], cutoff, facts: facts() });
    const before = JSON.stringify([vault.selectObjects('SELECT * FROM history_fact'), vault.selectObjects('SELECT * FROM setting')]);
    const none = JSON.stringify({ format: 'tripsheet-vault', schema: 3, exportedAt: NOW, tables: { answer: [], setting: [] } });
    expect(() => importVaultFile(vault, loadVaultFile(s3, enc(none)), NOW + 1, true)).toThrow(/made before you removed history older than 2023-12-31/);
    // Facts with an earlier seam do not cover either.
    const earlier = await fresh();
    commitHistoryRemoval(earlier, { removed: [], cut: [], cutoff: { ...cutoff, at: T - 86_400_000 }, facts: { ...facts(), at: T - 86_400_000, pickups: [], visits: [], trips: [] } });
    expect(() => importVaultFile(vault, loadVaultFile(s3, enc(exportVault(earlier, NOW))), NOW + 1, true)).toThrow(/Importing it would lose what was kept/);
    expect(JSON.stringify([vault.selectObjects('SELECT * FROM history_fact'), vault.selectObjects('SELECT * FROM setting')])).toBe(before);
    // A file made after the removal covers them.
    const same = exportVault(vault, NOW);
    expect(importVaultFile(vault, loadVaultFile(s3, enc(same)), NOW + 1, true)).toBeNull();
    expect(readPreservedFacts(vault)).toEqual(facts());
  });

  it('P1: a vault holding only facts asks before they are replaced, and says what they are', async () => {
    commitHistoryRemoval(vault, { removed: [], cut: [], cutoff, facts: facts() });
    const other = await fresh();
    const c = importVaultFile(vault, loadVaultFile(s3, enc(exportVault(other, NOW))), NOW + 1, false);
    expect(c).toMatchObject({ here: { facts: 5, cutoff: '2024-01-01' }, file: { facts: 0, cutoff: null } });
    expect(readPreservedFacts(vault)).toEqual(facts());
  });

  it('R3: a trip of any finite length is accepted, so the app\'s own export always imports', async () => {
    const f = facts();
    commitHistoryRemoval(vault, { removed: [], cut: [], cutoff, facts: { ...f, trips: [{ ...f.trips[0]!, miles: 250_000 }] } });
    const target = await fresh();
    importVaultFile(target, loadVaultFile(s3, enc(exportVault(vault, NOW))), NOW + 1, false);
    expect(readPreservedFacts(target)!.trips[0]!.miles).toBe(250_000);
  });

  it('refuses a bad fact, an unknown fact kind and a bad setting, naming the row', async () => {
    commitHistoryRemoval(vault, { removed: [], cut: [], cutoff, facts: facts() });
    const edit = (f: (o: { tables: { setting: { key: string; json: string }[]; history_fact: { kind: string; json: string }[] } }) => void): Uint8Array => {
      const o = JSON.parse(exportVault(vault, NOW)); f(o); return enc(JSON.stringify(o));
    };
    const cases: [string, Uint8Array, RegExp][] = [
      ['a pickup without a position', edit((o) => { o.tables.history_fact[1]!.json = '{"store":"S"}'; }), /history_fact 2: its shape is wrong/],
      ['a trip with negative miles', edit((o) => { o.tables.history_fact[4]!.json = JSON.stringify({ vehicle: 'my-car', start: 1, miles: -1, dashcam: false, business: false }); }), /history_fact 5/],
      ['an unknown kind', edit((o) => { o.tables.history_fact[0]!.kind = 'bogus'; }), /damaged/],
      ['a cutoff that is not January 1', edit((o) => { o.tables.setting = [{ key: 'historyCutoff', json: JSON.stringify({ date: '2024-02-01', at: T, removedAt: NOW }) }]; }), /setting 1: its value is not valid/],
      ['a seam after the date', edit((o) => { o.tables.setting = [{ key: 'historyCutoff', json: JSON.stringify({ date: '2024-01-01', at: Date.UTC(2024, 5, 1), removedAt: NOW }) }]; }), /setting 1: its value is not valid/],
    ];
    const fact = (i: number, v: object): Uint8Array => edit((o) => { o.tables.history_fact[i]!.json = JSON.stringify(v); });
    cases.push(
      ['a seam out of range', edit((o) => { o.tables.history_fact[0]!.json = JSON.stringify({ ...JSON.parse(o.tables.history_fact[0]!.json), at: 1e15 }); }), /history_fact 1: its seam is out of range/],
      ['a visit after the seam', fact(2, { start: T + 5, end: T + 6, position: pt, semanticType: 'HOME' }), /history_fact 3: it starts at or after the seam/],
      ['a trip with miles as text', fact(4, { vehicle: 'my-car', start: T - 100, miles: '5', dashcam: false, business: false }), /history_fact 5/],
      ['a cutoff before the facts end', edit((o) => { o.tables.setting = [{ key: 'historyCutoff', json: JSON.stringify({ date: '2024-01-01', at: T - 1000, removedAt: NOW }) }]; }), /the facts end after the history cutoff/],
      ['a cutoff without facts', edit((o) => { o.tables.history_fact = []; }), /a history cutoff without file facts/],
      ['facts without a file fact', edit((o) => { o.tables.history_fact = o.tables.history_fact.slice(1); }), /facts without a file fact/],
      ['too many clock facts', edit((o) => { for (let i = 0; i < 1000; i++) o.tables.history_fact.push(o.tables.history_fact[3]!); }), /more than 1000 clock facts/],
    );
    expect(() => loadVaultFile(s3, edit((o) => { o.tables.setting[0]!.json = JSON.stringify({ date: '2024-01-01', at: T, removedAt: NOW }); }), T - 1)).toThrow(/a history cutoff in the future/);
    for (const [name, bytes, re] of cases) {
      const target = await fresh();
      expect(() => loadVaultFile(s3, bytes), name).toThrow(re);
      expect(readPreservedFacts(target), name).toBeNull();
    }
    expect(factRows(facts())).toHaveLength(5);
  });
});

describe('STO-07 backup and restore keep cut rows', () => {
  const manifest = (zip: Uint8Array): { format: string; encoding: string; sources: Record<string, unknown>[] } =>
    JSON.parse(new TextDecoder().decode(readZip(zip).find((e) => e.name === 'sources.json')!.data)) as never;
  const withManifest = (zip: Uint8Array, edit: (m: ReturnType<typeof manifest>) => unknown): Uint8Array =>
    join(writeZip(readZip(zip).map((e) => (e.name === 'sources.json' ? { name: e.name, data: enc(JSON.stringify(edit(manifest(zip)))) } : e))));

  it('R1: rows cut at import (cutBefore after the seam) restore after a reset; a cut time after the backup was made is refused', async () => {
    const K = T + 3 * 86_400_000;
    addRawSource(vault, { kind: 'doordash', fileName: 'mixed.csv', sha256: 'c'.repeat(64), importedAt: 5, bytes: await pack(enc('cut')), encoding: 'gzip', size: 3, cutBefore: K });
    commitHistoryRemoval(vault, { removed: [], cut: [], cutoff, facts: facts() });
    resetHistoryCutoff(vault);
    const zip = join(await makeBackup(vault, NOW));
    const target = await fresh();
    restoreBackup(target, await checkBackup(s3, zip), NOW + 1, true);
    expect(listRawSources(target).map((r) => r.cutBefore)).toEqual([K]);
    const future = withManifest(zip, (m) => { m.sources[0]!.cutBefore = NOW + 1; return m; });
    await expect(checkBackup(s3, future)).rejects.toThrow(/cut time/);
  });

  it('cutBefore is in the manifest of a cut row only, and a restore brings the cut rows, the setting and the facts back', async () => {
    await sourceRows();
    commitHistoryRemoval(vault, { removed: [], cut: [], cutoff, facts: facts() });
    const zip = join(await makeBackup(vault, NOW));
    expect(manifest(zip).sources.map((s) => s.cutBefore)).toEqual([T, undefined]);
    const target = await fresh();
    restoreBackup(target, await checkBackup(s3, zip), NOW + 1, true);
    expect(listRawSources(target).map((r) => [r.fileName, r.cutBefore])).toEqual([['orders.csv', T], ['day.json', null]]);
    expect(readHistoryCutoff(target)).toEqual(cutoff);
    expect(readPreservedFacts(target)).toEqual(facts());
  });

  it('a DoorDash entry whose bytes differ from its file id is refused unless it says it was cut', async () => {
    await sourceRows();
    const noFacts = join(await makeBackup(vault, NOW));
    // A cut time is believed only with the facts of a removal in the same backup (STO-13, P2-4).
    await expect(checkBackup(s3, noFacts)).rejects.toThrow(/cut time/);
    commitHistoryRemoval(vault, { removed: [], cut: [], cutoff, facts: facts() });
    const zip = join(await makeBackup(vault, NOW));
    // The row is cut, so it is accepted; the same manifest without cutBefore is refused.
    await expect(checkBackup(s3, zip)).resolves.toBeDefined();
    const late = withManifest(zip, (m) => { m.sources[0]!.cutBefore = Date.UTC(2030, 0, 1); return m; });
    await expect(checkBackup(s3, late)).rejects.toThrow(/cut time/);
    const plain = withManifest(zip, (m) => { delete m.sources[0]!.cutBefore; return m; });
    await expect(checkBackup(s3, plain)).rejects.toThrow(/damaged or was changed/);
    const badCut = withManifest(zip, (m) => { m.sources[0]!.cutBefore = -1; return m; });
    await expect(checkBackup(s3, badCut)).rejects.toThrow(/damaged or was changed/);
  });
});

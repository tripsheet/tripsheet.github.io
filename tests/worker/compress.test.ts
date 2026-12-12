// STO-12 (design 0031): compressed raw sources: the startup pass, reading mixed rows, damaged rows, backup and restore.
import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkBackup, makeBackup } from '../../src/storage/backup';
import { pack, unpackText } from '../../src/storage/gzip';
import { addRawSource, migrateVault, readRawSources } from '../../src/storage/vault';
import { readZip, writeZip } from '../../src/storage/zip';
import { MSG_DAMAGED, recompute, startStorage } from '../../src/worker/recompute';
import { importFile } from '../../src/worker/transfer';
import { memoryDb, sqlite } from '../helpers/memoryDb';
import orders from '../fixtures/synthetic/SRC-03-normal.csv?raw';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';

// A switch to make pack fail for chosen texts, standing for "the compression check failed" (STO-12).
const state = vi.hoisted(() => ({ failFor: null as null | ((bytes: Uint8Array) => boolean) }));
vi.mock('../../src/storage/gzip', async (orig) => {
  const real = await orig<typeof import('../../src/storage/gzip')>();
  return { ...real, pack: (b: Uint8Array) => { if (state.failFor?.(b)) throw new Error('mismatch'); return real.pack(b); } };
});

const NOW = 5_000_000;
// The text a parser gets: UTF-8 decoded, a leading BOM dropped (as before STO-12).
const BOTH = [day, orders].map((t) => t.replace(/^\uFEFF/, ''));
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha = (c: string): string => c.repeat(64);
const hex = async (b: Uint8Array): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', b as unknown as ArrayBuffer))].map((x) => x.toString(16).padStart(2, '0')).join('');
const join = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

let s3: Sqlite3Static;
let vault: Database;
let work: Database;
const fresh = async (withZone = true): Promise<{ vault: Database; work: Database }> => {
  const v = await memoryDb();
  migrateVault(v);
  if (withZone) v.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  return { vault: v, work: await memoryDb() };
};
const texts = async (v: Database): Promise<string[]> => Promise.all(readRawSources(v).map((r) => unpackText(r)));
const meta = (k: string): string | undefined => work.selectValue('SELECT value FROM meta WHERE key = ?', [k]) as string | undefined;
const encodings = (v: Database): unknown[] => v.selectValues('SELECT encoding FROM raw_source ORDER BY imported_at, id');
const addPlain = (v: Database): void => {
  addRawSource(v, { kind: 'timeline', fileName: 'day.json', sha256: sha('a'), importedAt: 1, bytes: enc(day) });
  addRawSource(v, { kind: 'doordash', fileName: 'orders.csv', sha256: sha('b'), importedAt: 2, bytes: enc(orders) });
};

beforeEach(async () => {
  state.failFor = null;
  s3 = await sqlite();
  ({ vault, work } = await fresh());
});

describe('startup pass (STO-12, STO-11)', () => {
  it('STO-12 main path: plain rows become gzip, texts and sizes are unchanged, no recompute runs because of it', async () => {
    addPlain(vault);
    await recompute(vault, work, 1000);
    const before = await texts(vault);
    const sizes = vault.selectValues('SELECT size FROM raw_source ORDER BY id');
    const events: [number, number][] = [];
    await startStorage(vault, work, 2000, (done, total) => events.push([done, total]));
    expect(encodings(vault)).toEqual(['gzip', 'gzip']);
    expect(await texts(vault)).toEqual(before);
    expect(vault.selectValues('SELECT size FROM raw_source ORDER BY id')).toEqual(sizes);
    expect(meta('computed_at')).toBe('1000'); // STO-03's record is sha256:size, so compressing is not a change
    expect(events).toEqual([[0, 2], [1, 2], [2, 2]]);
    expect(work.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'run_started'")).toBe(0);
    // A second start has nothing to do.
    const again: unknown[] = [];
    await startStorage(vault, work, 3000, (d, t) => again.push([d, t]));
    expect(again).toEqual([]);
  });

  it('STO-12 interrupted: a row whose compression fails stays plain and valid; the next start finishes it', async () => {
    addPlain(vault);
    state.failFor = (b) => b.length === enc(orders).length;
    await startStorage(vault, work, 1000);
    expect(encodings(vault)).toEqual(['gzip', 'none']);
    expect(await texts(vault)).toEqual(BOTH);
    expect(work.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'run_started'")).toBe(0);
    state.failFor = null;
    await startStorage(vault, work, 2000);
    expect(encodings(vault)).toEqual(['gzip', 'gzip']);
    expect(await texts(vault)).toEqual(BOTH);
  });

  it('STO-11 failure path: with the run mark present no row is compressed', async () => {
    addPlain(vault);
    work.exec('CREATE TABLE run_started (at INTEGER NOT NULL) STRICT');
    const status = await startStorage(vault, work, 1000);
    expect(status.runCutOff).toBe(true);
    expect(encodings(vault)).toEqual(['none', 'none']);
  });
});

describe('reading rows (STO-01, STO-12)', () => {
  it('STO-12 a plain row and a gzip row of the same files compute the same as two plain rows', async () => {
    addPlain(vault);
    await recompute(vault, work, 1000);
    const plain = work.selectValues('SELECT json FROM item ORDER BY seq');
    const other = await fresh();
    addRawSource(other.vault, { kind: 'timeline', fileName: 'day.json', sha256: sha('a'), importedAt: 1, bytes: await pack(enc(day)), encoding: 'gzip', size: enc(day).length });
    addRawSource(other.vault, { kind: 'doordash', fileName: 'orders.csv', sha256: sha('b'), importedAt: 2, bytes: enc(orders) });
    await recompute(other.vault, other.work, 1000);
    expect(other.work.selectValues('SELECT json FROM item ORDER BY seq')).toEqual(plain);
    expect(plain.length).toBeGreaterThan(0);
  });

  it('STO-12 a damaged gzip row is listed as rejected with the fixed text and the rest run; backup names it', async () => {
    addPlain(vault);
    const cut = (await pack(enc(day))).slice(0, 20);
    vault.exec({ sql: "UPDATE raw_source SET bytes = ?, encoding = 'gzip' WHERE sha256 = ?", bind: [cut, sha('a')] });
    const status = await recompute(vault, work, 1000);
    expect(status.rejected).toBe(1);
    expect(JSON.parse(work.selectValue("SELECT json FROM output WHERE name = 'rejected'") as string)).toEqual([
      { sha256: sha('a'), fileName: 'day.json', reason: MSG_DAMAGED },
    ]);
    await expect(makeBackup(vault, NOW)).rejects.toThrow('The stored copy of day.json is damaged; no backup was made.');
    expect(vault.selectValue('SELECT exported_at FROM export_state')).toBeNull();
  });
});

describe('backup and restore (STO-07, STO-12)', () => {
  const sources = async (): Promise<Uint8Array> => {
    const a = enc(day), b = enc(orders);
    addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: await hex(a), importedAt: 10, bytes: a });
    addRawSource(vault, { kind: 'doordash', fileName: 'orders.csv', sha256: await hex(b), importedAt: 20, bytes: b });
    return join(await makeBackup(vault, NOW));
  };
  const manifestOf = (zip: Uint8Array): { format: string; encoding?: string; sources: Record<string, unknown>[] } =>
    JSON.parse(new TextDecoder().decode(readZip(zip).find((e) => e.name === 'sources.json')!.data)) as never;
  const replaceEntry = (zip: Uint8Array, edit: (e: { name: string; data: Uint8Array }) => { name: string; data: Uint8Array }): Uint8Array =>
    join(writeZip(readZip(zip).map(edit)));

  it('STO-07 round trip: the manifest says gzip, the zip is smaller than the texts, restore gives the same texts as gzip rows', async () => {
    const zip = await sources();
    expect(manifestOf(zip).encoding).toBe('gzip');
    expect(zip.length).toBeLessThan(enc(day).length + enc(orders).length);
    const target = await fresh(false);
    await importFile(target.vault, target.work, s3, zip, NOW + 1);
    expect(await texts(target.vault)).toEqual(BOTH);
    expect(encodings(target.vault)).toEqual(['gzip', 'gzip']);
    expect(target.vault.selectValues('SELECT size FROM raw_source ORDER BY id')).toEqual([enc(day).length, enc(orders).length]);
  });

  it('STO-07 a backup made before design 0031 (plain entries, two-key manifest) restores and its rows are gzip', async () => {
    const zip = await sources();
    const old = join(writeZip(readZip(zip).map((e) => {
      if (e.name === 'sources.json') { const { encoding: _e, ...m } = manifestOf(zip); return { name: e.name, data: enc(JSON.stringify(m)) }; }
      if (e.name.startsWith('sources/')) return { name: e.name, data: enc(e.name === `sources/${manifestOf(zip).sources[0]!.sha256 as string}` ? day : orders) };
      return e;
    })));
    const target = await fresh(false);
    await importFile(target.vault, target.work, s3, old, NOW + 1);
    expect(await texts(target.vault)).toEqual(BOTH);
    expect(encodings(target.vault)).toEqual(['gzip', 'gzip']);
  });

  it('STO-07 refused, vault unchanged: truncated gzip, changed content, DoorDash with another bytesSha256, a bomb, an unknown encoding, extra keys', async () => {
    const zip = await sources();
    const m = manifestOf(zip);
    const first = `sources/${m.sources[0]!.sha256 as string}`;
    const dd = m.sources[1]!;
    const withManifest = (edit: (x: ReturnType<typeof manifestOf>) => unknown): Uint8Array =>
      replaceEntry(zip, (e) => (e.name === 'sources.json' ? { name: e.name, data: enc(JSON.stringify(edit(structuredClone(m)))) } : e));
    const other = await pack(enc('other'));
    const bad: [string, Uint8Array][] = [
      ['truncated', replaceEntry(zip, (e) => (e.name === first ? { name: e.name, data: e.data.slice(0, e.data.length - 10) } : e))],
      ['changed', replaceEntry(zip, (e) => (e.name === first ? { name: e.name, data: other } : e))],
      ['doordash', withManifest((x) => { x.sources[1]!.bytesSha256 = 'f'.repeat(64); return x; })],
      ['encoding', withManifest((x) => ({ ...x, encoding: 'zstd' }))],
      ['extra', withManifest((x) => ({ ...x, more: 1 }))],
    ];
    for (const [name, file] of bad) {
      const target = await fresh(false);
      await expect(importFile(target.vault, target.work, s3, file, NOW + 1), name).rejects.toThrow(/damaged or was changed/);
      expect(target.vault.selectValue('SELECT count(*) FROM raw_source'), name).toBe(0);
    }
    expect(dd.kind).toBe('doordash');
    // A bomb: the entry decompresses past the cap (passed small here).
    const target = await fresh(false);
    await expect(checkBackup(s3, zip, 100)).rejects.toThrow(/damaged or was changed/);
    expect(target.vault.selectValue('SELECT count(*) FROM raw_source')).toBe(0);
  });
});

import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { ImportError } from '../../src/storage/importError';
import {
  VAULT_MIGRATIONS, addRawSource, migrateVault, putAnswer, readExportState, readVaultInputs,
} from '../../src/storage/vault';
import { EXPORTED_TABLES, SHAPES, WEEK_MS, exportDue, exportVault, importVaultFile, loadVaultFile } from '../../src/storage/vaultFile';
import { memoryDb, sqlite } from '../helpers/memoryDb';

const NOW = 1_765_400_000_000;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const HEX = 'a'.repeat(64);
const pt = { lat: 40.7, lng: -74 };

/** One synthetic answer of every kind. */
function fill(db: Database): void {
  putAnswer(db, 'categories', { start: 1000, end: 2000, category: 'personal' });
  putAnswer(db, 'drives', { start: 3000, end: 4000, answer: 'taxi' });
  putAnswer(db, 'halts', { start: 5000, end: 6000, position: pt, answer: 'stop' });
  putAnswer(db, 'stretches', { start: 7000, end: 8000, fileId: HEX });
  putAnswer(db, 'gas', { start: 9000, end: 9500, position: pt, placeId: null });
  putAnswer(db, 'flexMarks', { start: 10000, end: 11000 });
  putAnswer(db, 'clock', { epoch: 12000, lat: 40.7, lng: -74, offsetMs: null });
  putAnswer(db, 'notHome', pt);
  putAnswer(db, 'venues', { store: 'Test Store', position: pt });
  putAnswer(db, 'labels', { id: 'L1', kind: 'home', name: 'Home', center: pt, radius: 50, until: 99 });
  putAnswer(db, 'kept', { rule: 'SEG-07', start: 13000, end: 14000, position: pt }); // REV-08
  putAnswer(db, 'kept', { rule: 'CAN-05', start: 13000, end: 14000 });
  db.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
}

let s3: Sqlite3Static;
let vault: Database;
beforeEach(async () => {
  s3 = await sqlite();
  vault = await memoryDb();
  migrateVault(vault);
});
const fresh = async (): Promise<Database> => { const d = await memoryDb(); migrateVault(d); return d; };
const load = (text: string) => loadVaultFile(s3, enc(text));
const doImport = (target: Database, text: string, now = NOW, replace = false) => importVaultFile(target, load(text), now, replace);
const state = (db: Database) => db.selectObjects('SELECT * FROM export_state');
const dump = (db: Database) => ({ a: db.selectObjects('SELECT * FROM answer'), s: db.selectObjects('SELECT * FROM setting'), e: state(db) });

describe('REV-08 the kept answer shape (STO-06)', () => {
  const ok = { rule: 'SEG-07', start: 1, end: 2, position: pt };
  it('accepts a rule of KEPT_RULES with or without a position and keys it by the source facts', () => {
    expect(SHAPES.kept(ok)).toBe(true);
    expect(SHAPES.kept({ rule: 'FLX-02', start: 1, end: 1 })).toBe(true);
    putAnswer(vault, 'kept', { rule: 'SEG-07', start: 1, end: 2, position: pt });
    putAnswer(vault, 'kept', { rule: 'CAN-05', start: 1, end: 2 });
    expect(vault.selectObjects('SELECT key FROM answer ORDER BY seq').map((r) => r.key)).toEqual(['SEG-07/1/2/40.7/-74', 'CAN-05/1/2']);
  });
  it('refuses a rule outside KEPT_RULES, an extra field, a bad range or a bad position', () => {
    expect(SHAPES.kept({ ...ok, rule: 'CLS-09' })).toBe(false);
    expect(SHAPES.kept({ ...ok, extra: 1 })).toBe(false);
    expect(SHAPES.kept({ ...ok, start: 3 })).toBe(false);
    expect(SHAPES.kept({ ...ok, position: { lat: 91, lng: 0 } })).toBe(false);
    expect(SHAPES.kept({ start: 1, end: 2 })).toBe(false);
  });
});

describe('vault export and import (STO-05, STO-06)', () => {
  it('STO-05/06 round trip: export, import into an empty vault, export again gives the same string', async () => {
    fill(vault);
    const first = exportVault(vault, NOW);
    const target = await fresh();
    doImport(target, first);
    expect(exportVault(target, NOW)).toBe(first);
    expect(readVaultInputs(target)).toEqual(readVaultInputs(vault));
    expect(JSON.parse(first).tables.answer[0]).toEqual({ kind: 'categories', key: '1000/2000', json: '{"start":1000,"end":2000,"category":"personal"}' });
  });

  it('STO-05/06 long strings round trip: no per-string cap', async () => {
    putAnswer(vault, 'venues', { store: 'x'.repeat(5000), position: pt });
    const text = exportVault(vault, NOW);
    const target = await fresh();
    doImport(target, text);
    expect(exportVault(target, NOW)).toBe(text);
  });

  it('STO-05 an empty vault exports empty tables and round trips', async () => {
    const text = exportVault(vault, NOW);
    expect(JSON.parse(text).tables).toEqual({ answer: [], setting: [] });
    const target = await fresh();
    doImport(target, text);
    expect(exportVault(target, NOW)).toBe(text);
  });

  it('STO-06 older schema: a schema 1 file loads through migration 1 and then the later ones', async () => {
    // The current app cannot export at schema 1, so the file is written as the old app wrote it.
    const text = JSON.stringify({
      format: 'tripsheet-vault', schema: 1, exportedAt: NOW,
      tables: { answer: [{ kind: 'categories', key: '1/2', json: '{"start":1,"end":2,"category":"delivery"}' }], setting: [] },
    });
    const target = await fresh();
    doImport(target, text);
    expect(readVaultInputs(target).answers.categories).toEqual([{ start: 1, end: 2, category: 'delivery' }]);
    expect(JSON.parse(exportVault(target, NOW)).schema).toBe(VAULT_MIGRATIONS.length);
  });

  it('STO-06 newer schema: refused with the newer message, vault unchanged', async () => {
    const o = JSON.parse(exportVault(vault, NOW));
    o.schema = VAULT_MIGRATIONS.length + 1;
    const before = dump(vault);
    expect(() => doImport(vault, JSON.stringify(o))).toThrow(/newer version of Tripsheet/);
    expect(dump(vault)).toEqual(before);
  });

  it('STO-06 a vault with data: needsConfirm and unchanged; with replace it equals the file, raw sources stay', async () => {
    fill(vault);
    const text = exportVault(vault, NOW);
    const target = await fresh();
    putAnswer(target, 'notHome', pt);
    addRawSource(target, { kind: 'timeline', fileName: 'a.json', sha256: 'a'.repeat(64), importedAt: 1, bytes: new Uint8Array([1]) });
    const before = dump(target);
    const c = doImport(target, text);
    expect(c).toMatchObject({ sources: false, file: { answers: vault.selectValue('SELECT count(*) FROM answer') }, here: { answers: 1, rawSources: 1, changedSinceExport: true, exportedAt: null } });
    expect(dump(target)).toEqual(before);

    expect(doImport(target, text, NOW + 1, true)).toBeNull();
    expect(readExportState(target)).toEqual({ changed: false, exportedAt: NOW + 1 });
    expect(target.selectValue('SELECT count(*) FROM raw_source')).toBe(1);
    expect(exportVault(target, NOW)).toBe(text);
  });

  it('STO-06 a malformed file with replace changes nothing', async () => {
    fill(vault);
    const o = JSON.parse(exportVault(vault, NOW));
    o.tables.answer[0].key = 'x';
    const before = dump(vault);
    expect(() => doImport(vault, JSON.stringify(o), NOW, true)).toThrow(/damaged/);
    expect(dump(vault)).toEqual(before);
  });

  describe('malformed files change nothing', () => {
    const good = (): { format: string; schema: number; exportedAt: number; tables: { answer: Record<string, unknown>[]; setting: Record<string, unknown>[] } } => ({
      format: 'tripsheet-vault', schema: VAULT_MIGRATIONS.length, exportedAt: NOW,
      tables: { answer: [{ kind: 'flexMarks', key: '1/2', json: '{"start":1,"end":2}' }], setting: [] },
    });
    const mutate = (f: (o: ReturnType<typeof good>) => void): string => { const o = good(); f(o); return JSON.stringify(o); };
    const cases: [string, string, RegExp][] = [
      ['not JSON', 'nope', /not a Tripsheet/],
      ['not an object', '[]', /not a Tripsheet/],
      ['wrong format', mutate((o) => { o.format = 'x'; }), /not a Tripsheet/],
      ['extra field', mutate((o) => { (o as Record<string, unknown>).extra = 1; }), /damaged/],
      ['extra column', mutate((o) => { o.tables.answer[0]!.seq = 1; }), /damaged/],
      ['missing column', mutate((o) => { delete o.tables.answer[0]!.json; }), /damaged/],
      ['wrong value type', mutate((o) => { o.tables.answer[0]!.json = { a: 1 }; }), /damaged/],
      ['extra table', mutate((o) => { (o.tables as Record<string, unknown>).raw_source = []; }), /damaged/],
      ['a number in a TEXT column', mutate((o) => { o.tables.answer[0]!.kind = 5; }), /damaged/],
      ['unknown kind', mutate((o) => { o.tables.answer[0]!.kind = '__proto__'; }), /newer version/],
      ['unknown setting', mutate((o) => { o.tables.setting = [{ key: 'colour', json: '"red"' }]; }), /newer version/],
      ['key mismatch', mutate((o) => { o.tables.answer[0]!.key = '1/3'; }), /answer 1: its key does not match its contents/],
      ['json not JSON', mutate((o) => { o.tables.answer[0]!.json = '{'; }), /damaged/],
      ['wrong shape', mutate((o) => { o.tables.answer[0]!.json = '{"start":2,"end":1}'; }), /damaged/],
      ['wrong category', mutate((o) => { Object.assign(o.tables.answer[0]!, { kind: 'categories', key: '1/2', json: '{"start":1,"end":2,"category":"golf"}' }); }), /damaged/],
      ['bad time zone', mutate((o) => { o.tables.setting = [{ key: 'timeZone', json: '"Mars/Base"' }]; }), /damaged/],
      ['duplicate key', mutate((o) => { o.tables.answer.push({ ...o.tables.answer[0]! }); }), /damaged/],
      ['over 16 MB', ' '.repeat(16 * 1024 * 1024 + 1), /larger than Tripsheet can import/],
    ];
    it.each(cases)('%s', (_n, text, message) => {
      fill(vault); // the checks fail before the vault is looked at
      const before = dump(vault);
      expect(() => doImport(vault, text)).toThrow(ImportError);
      expect(() => doImport(vault, text)).toThrow(message);
      expect(dump(vault)).toEqual(before);
    });
    it('on an empty vault a refused file leaves it empty and never exported', async () => {
      const before = dump(vault);
      expect(() => doImport(vault, mutate((o) => { o.tables.answer[0]!.key = 'x'; }))).toThrow(/damaged/);
      expect(dump(vault)).toEqual(before);
      expect(readExportState(vault)).toEqual({ changed: false, exportedAt: null });
    });
    it('a file that is not UTF-8 is refused', () => {
      expect(() => loadVaultFile(s3, new Uint8Array([0xff, 0xfe, 0x7b]))).toThrow(/not a Tripsheet/);
    });
  });
});

describe('export reminder (STO-08)', () => {
  it('STO-08 putAnswer sets the mark; export clears it and sets the time; import clears it', async () => {
    expect(readExportState(vault)).toEqual({ changed: false, exportedAt: null });
    putAnswer(vault, 'notHome', pt);
    expect(readExportState(vault)).toEqual({ changed: true, exportedAt: null });
    const text = exportVault(vault, NOW);
    expect(readExportState(vault)).toEqual({ changed: false, exportedAt: NOW });
    const target = await fresh();
    doImport(target, text, NOW + 5);
    expect(readExportState(target)).toEqual({ changed: false, exportedAt: NOW + 5 });
    vault.exec('DELETE FROM answer');
    expect(readExportState(vault).changed).toBe(true);
  });

  it('STO-08 every allowlisted table has insert, update and delete triggers that set the mark', () => {
    for (const t of EXPORTED_TABLES) {
      for (const op of ['insert', 'update', 'delete']) {
        const row = vault.selectObject("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND lower(sql) LIKE ?", [t.name, `%after ${op} on%`]);
        expect(row, `${t.name} ${op}`).toBeDefined();
      }
    }
    vault.exec("INSERT INTO setting (key, json) VALUES ('timeZone', '\"UTC\"')");
    markClear(vault);
    vault.exec("UPDATE setting SET json = '\"UTC\"'");
    expect(readExportState(vault).changed).toBe(true);
    markClear(vault);
    vault.exec('DELETE FROM setting');
    expect(readExportState(vault).changed).toBe(true);
  });

  it('STO-08 a vault that already held answers before migration 2 starts changed', async () => {
    const old = await memoryDb();
    migrateVault(old, VAULT_MIGRATIONS.slice(0, 1));
    old.exec("INSERT INTO answer (kind, key, json) VALUES ('notHome', '1/2', '{}')");
    migrateVault(old);
    expect(readExportState(old)).toEqual({ changed: true, exportedAt: null });
  });

  it('STO-08 due at 7 days, not at 6, never exported, and not when unchanged', () => {
    expect(exportDue(true, NOW - 7 * 24 * 3600 * 1000, NOW)).toBe(true);
    expect(exportDue(true, NOW - WEEK_MS + 1, NOW)).toBe(false);
    expect(exportDue(true, null, NOW)).toBe(true);
    expect(exportDue(false, null, NOW)).toBe(false);
    expect(exportDue(false, NOW - 30 * WEEK_MS, NOW)).toBe(false);
  });
});

function markClear(db: Database): void { db.exec('UPDATE export_state SET changed = 0'); }

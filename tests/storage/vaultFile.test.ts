import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { ImportError } from '../../src/storage/importError';
import {
  VAULT_MIGRATIONS, addRawSource, answerKey, migrateVault, putAnswer, readAnswers, readExportState, readVaultInputs,
} from '../../src/storage/vault';
import { EXPORTED_TABLES, SHAPES, SUGGESTED_KINDS, WEEK_MS, exportDue, exportVault, importVaultFile, loadVaultFile } from '../../src/storage/vaultFile';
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

describe('DIST-09 the roads answer shape (STO-06)', () => {
  const ok = { start: 1, end: 2, from: pt, to: pt, gaps: [], meters: 5000, replaced: { meters: 4000, rules: ['DIST-04'] },
    cacheKey: 'a'.repeat(64), fetchedAt: 0, confidence: 0.8, sent: 4, ignored: 1 };
  it('accepts a bounded answer and refuses one out of bounds', () => {
    expect(SHAPES.roads(ok)).toBe(true);
    expect(SHAPES.roads({ ...ok, keep: true })).toBe(true); // design 0072
    expect(SHAPES.roads({ ...ok, counted: -120.5 })).toBe(true); // issue #507
    expect(SHAPES.roads({ ...ok, counted: 'x' })).toBe(false);
    expect([420, 0, -1, 'x'].map((carry) => SHAPES.roads!({ ...ok, carry }))).toEqual([true, true, false, false]); // issue #487
    expect(SHAPES.roads({ ...ok, keep: false })).toBe(false);
    expect(SHAPES.roads({ ...ok, meters: 2_000_001 })).toBe(false);
    expect(SHAPES.roads({ ...ok, cacheKey: 'xyz' })).toBe(false);
    expect(SHAPES.roads({ ...ok, sent: 11 })).toBe(false);
    expect(SHAPES.roads({ ...ok, replaced: { meters: 4000, rules: ['<b>'] } })).toBe(false);
    expect(SHAPES.roads({ ...ok, extra: 1 })).toBe(false);
  });
});

describe('REV-08 the kept answer shape (STO-06)', () => {
  const ok = { rule: 'SEG-07', start: 1, end: 2, position: pt };
  it('accepts a rule of KEPT_RULES with or without a position and keys it by the source facts', () => {
    expect(SHAPES.kept(ok)).toBe(true);
    expect(SHAPES.kept({ rule: 'FLX-02', start: 1, end: 1 })).toBe(true);
    expect(SHAPES.kept({ rule: 'VEN-04', start: 1, end: 2, position: pt })).toBe(true); // old vaults keep importing
    putAnswer(vault, 'kept', { rule: 'SEG-07', start: 1, end: 2, position: pt });
    putAnswer(vault, 'kept', { rule: 'CAN-05', start: 1, end: 2 });
    expect(vault.selectObjects('SELECT key FROM answer ORDER BY seq').map((r) => r.key)).toEqual(['SEG-07/1/2/40.7/-74', 'CAN-05/1/2']);
  });
  it('design 0085: missing is accepted only as true on SEG-19, which always has a position', () => {
    const seg19 = { rule: 'SEG-19', start: 1, end: 2, position: { lat: 40.7, lng: -74 } };
    expect([SHAPES.kept(seg19), SHAPES.kept({ ...seg19, missing: true })]).toEqual([true, true]);
    expect([SHAPES.kept({ ...seg19, missing: false }), SHAPES.kept({ rule: 'SEG-19', start: 1, end: 2 }), SHAPES.kept({ ...seg19, rule: 'SEG-07', missing: true })]).toEqual([false, false, false]);
  });
  it('design 0048: noStop is accepted only as true on SEG-07 or SEG-08 with a position, and its key equals "Leave as computed"', () => {
    expect(SHAPES.kept({ ...ok, noStop: true })).toBe(true);
    expect(SHAPES.kept({ ...ok, noStop: false })).toBe(false);
    expect(SHAPES.kept({ rule: 'SEG-07', start: 1, end: 2, noStop: true })).toBe(false);
    expect(SHAPES.kept({ rule: 'SEG-08', start: 1, end: 2, position: pt, noStop: true })).toBe(true); // design 0071
    expect(SHAPES.kept({ rule: 'CAN-05', start: 1, end: 2, noStop: true })).toBe(false);
    putAnswer(vault, 'kept', { rule: 'SEG-07', start: 1, end: 2, position: pt });
    putAnswer(vault, 'kept', { rule: 'SEG-07', start: 1, end: 2, position: pt, noStop: true });
    const rows = vault.selectObjects('SELECT key, json FROM answer');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.key).toBe('SEG-07/1/2/40.7/-74');
    expect(String(rows[0]!.json)).toContain('noStop');
  });
  it('design 0071: "did you drive?" always has an answer and a position, only on its three rules; the answers share one key', () => {
    const gap = { rule: 'SEG-03', start: 1, end: 2, position: pt };
    for (const drove of ['car', 'other', 'none']) for (const rule of ['SEG-03', 'SEG-06']) expect(SHAPES.kept({ ...gap, rule, drove })).toBe(true);
    expect(SHAPES.kept({ ...gap, rule: 'SEG-09', drove: 'other' })).toBe(true);
    for (const bad of [gap, { ...gap, drove: 'yes' }, { ...gap, rule: 'SEG-09', drove: 'none' }, { rule: 'SEG-03', start: 1, end: 2, drove: 'car' }, { ...ok, drove: 'car' }, { ...gap, drove: 'car', noStop: true }]) expect(SHAPES.kept(bad), JSON.stringify(bad)).toBe(false);
    putAnswer(vault, 'kept', { rule: 'SEG-03', start: 1, end: 2, position: pt, drove: 'car' });
    putAnswer(vault, 'kept', { rule: 'SEG-03', start: 1, end: 2, position: pt, drove: 'none' });
    expect(vault.selectObjects('SELECT key FROM answer')).toEqual([{ key: 'SEG-03/1/2/40.7/-74' }]);
  });
  it('design 0050: CAN-07 is accepted with a position; waiting only as true on CAN-07 with a position; both share one key', () => {
    const can = { rule: 'CAN-07', start: 1, end: 2, position: pt };
    expect(SHAPES.kept(can)).toBe(true);
    expect(SHAPES.kept({ ...can, waiting: true })).toBe(true);
    expect(SHAPES.kept({ ...can, waiting: false })).toBe(false);
    expect(SHAPES.kept({ rule: 'CAN-07', start: 1, end: 2, waiting: true })).toBe(false);
    expect(SHAPES.kept({ ...ok, waiting: true })).toBe(false);
    // Design 0070: `cancelled` likewise, never with `waiting`.
    expect(SHAPES.kept({ ...can, cancelled: true })).toBe(true);
    for (const bad of [{ ...can, cancelled: false }, { ...can, cancelled: true, waiting: true }, { ...ok, cancelled: true }]) expect(SHAPES.kept(bad)).toBe(false);
    // Design 0082: `split` only on "Personal stop".
    for (const split of [true, false]) expect(SHAPES.kept({ ...can, split })).toBe(true);
    for (const bad of [{ ...can, split: 1 }, { ...can, split: true, waiting: true }, { ...can, split: false, cancelled: true }, { ...ok, split: true }]) expect(SHAPES.kept(bad)).toBe(false);
    // CAN-07 (d), VEN-06 (design 0063): a picked place only on a CAN-07 answer, with a bounded name and an OSM id or null.
    const venue = { name: 'Taco Town', id: null }, range = { start: 1, end: 2 };
    expect(SHAPES.kept({ ...can, venue })).toBe(true);
    expect(SHAPES.kept({ ...ok, venue })).toBe(false);
    expect(SHAPES.categories({ ...range, category: 'cancelled_order', venue: { name: 'Shop', id: 'way/12' } })).toBe(true);
    expect(SHAPES.categories({ ...range, category: 'delivery', venue })).toBe(false);
    expect(SHAPES.gas({ ...range, position: pt, placeId: null, venue })).toBe(true);
    for (const bad of [null, 'x', { name: 'x' }, { name: ' ', id: null }, { name: 'x'.repeat(201), id: null }, { name: 'x', id: 'node/1/..' }, { name: 'x', id: null, more: 1 }]) expect(SHAPES.kept({ ...can, venue: bad })).toBe(false);
    expect(SHAPES.kept({ rule: 'CAN-07', start: 1, end: 2 })).toBe(false); // a CAN-07 answer is the stop's: a position is required
    putAnswer(vault, 'kept', { rule: 'CAN-07', start: 1, end: 2, position: pt });
    putAnswer(vault, 'kept', { rule: 'CAN-07', start: 1, end: 2, position: pt, waiting: true });
    const rows = vault.selectObjects('SELECT key, json FROM answer');
    expect(rows).toHaveLength(1);
    expect(String(rows[0]!.json)).toContain('waiting');
  });
  it('design 0073: DIST-04 always has the kept distance and no position; no other rule has one', () => {
    const low = { rule: 'DIST-04', start: 1, end: 2, meters: 1500 };
    expect(SHAPES.kept(low)).toBe(true);
    for (const bad of [{ rule: 'DIST-04', start: 1, end: 2 }, { ...low, meters: -1 }, { ...low, meters: 3_000_000 }, { ...low, meters: '1500' }, { ...low, position: pt }, { ...ok, meters: 1500 }]) expect(SHAPES.kept(bad), JSON.stringify(bad)).toBe(false);
  });
  it('design 0079: `closes` names distance questions, each once, only beside a kept distance', () => {
    const low = { rule: 'DIST-04', start: 1, end: 2, meters: 1500 };
    expect(SHAPES.kept({ ...low, closes: ['DIST-04', 'SEG-13'] })).toBe(true);
    for (const bad of [{ ...low, closes: [] }, { ...low, closes: ['CLS-06'] }, { ...low, closes: ['DIST-08', 'DIST-08'] }, { ...low, closes: 'DIST-04' }, { ...ok, closes: ['DIST-04'] }]) expect(SHAPES.kept(bad), JSON.stringify(bad)).toBe(false);
  });
  it('refuses a rule outside KEPT_RULES, an extra field, a bad range or a bad position', () => {
    expect(SHAPES.kept({ ...ok, rule: 'CLS-09' })).toBe(false);
    expect(SHAPES.kept({ ...ok, extra: 1 })).toBe(false);
    expect(SHAPES.kept({ ...ok, start: 3 })).toBe(false);
    expect(SHAPES.kept({ ...ok, position: { lat: 91, lng: 0 } })).toBe(false);
    expect(SHAPES.kept({ start: 1, end: 2 })).toBe(false);
  });
});

describe('STO-02 the mark `suggested` (D-86 (4), design 0064)', () => {
  /** One valid answer of every kind. */
  const samples = (): [string, Record<string, unknown>][] => {
    fill(vault);
    const day = { id: 'p1', vehicle: 'v1', first: '2026-01-01', last: null };
    return [...readAnswers(vault, Object.keys(SHAPES) as (keyof typeof SHAPES)[]).map((r): [string, Record<string, unknown>] => [r.kind, r.value as Record<string, unknown>]),
      ['tripVehicles', { start: 1, end: 2, vehicle: 'taxi' }], ['odometerIntervals', { vehicle: 'v1', from: 0, to: 60_000, answer: 'explained' }],
      ['vehicles', { id: 'v1', name: 'Car', ownership: 'owned', inService: null, line34: null, line35: null, line36: null }], ['vehiclePeriods', day], ['overlapDefaults', day],
      ['odometer', { id: 'r1', vehicle: 'v1', at: 60_000, miles: 1, source: 'manual', note: '' }],
      ['roads', { start: 1, end: 2, from: pt, to: pt, gaps: [], meters: 5000, replaced: { meters: 4000, rules: ['DIST-04'] }, cacheKey: HEX, fetchedAt: 0, confidence: 0.8, sent: 4, ignored: 1 }]];
  };
  it('only `true` is accepted, only on the 11 kinds an offer stores, and the kind\'s own check still runs', () => {
    const all = samples();
    expect(new Set(all.map(([k]) => k))).toEqual(new Set(Object.keys(SHAPES)));
    expect(SUGGESTED_KINDS).toHaveLength(11);
    for (const [kind, value] of all) {
      const check = SHAPES[kind as keyof typeof SHAPES], can = (SUGGESTED_KINDS as readonly string[]).includes(kind);
      expect(check(value), kind).toBe(true);
      expect(check({ ...value, suggested: true }), kind).toBe(can);
      for (const bad of [false, null, 1, 'true', undefined, {}]) expect(check({ ...value, suggested: bad }), kind).toBe(false);
      expect(check({ ...value, suggested: true, extra: 1 }), kind).toBe(false);
    }
  });
  it('changes no key, and an export and import keep it', async () => {
    for (const [kind, value] of samples().filter(([k]) => (SUGGESTED_KINDS as readonly string[]).includes(k))) {
      expect(answerKey(kind as 'kept', { ...value, suggested: true } as never)).toBe(answerKey(kind as 'kept', value as never));
      putAnswer(vault, kind as 'kept', { ...value, suggested: true } as never);
    }
    const text = exportVault(vault, NOW), target = await fresh();
    doImport(target, text);
    expect(exportVault(target, NOW)).toBe(text);
    expect(readAnswers(target, SUGGESTED_KINDS).every((r) => (r.value as { suggested?: true }).suggested === true)).toBe(true);
  });
  it('a file with a wrong mark is refused as damaged, not as a newer version', () => {
    putAnswer(vault, 'venues', { store: 'x', position: pt, suggested: true } as never); // as an older app sees a mark it does not know
    const text = exportVault(vault, NOW);
    expect(() => doImport(vault, text)).toThrow(/answer 1: its shape is wrong/);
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
    expect(JSON.parse(first).tables.answer[0]).toEqual({ kind: 'categories', key: '1000/2000', json: '{"start":1000,"end":2000,"category":"personal"}', saved_at: expect.any(Number) as number });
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
    expect(JSON.parse(text).tables).toEqual({ answer: [], setting: [], history_fact: [] });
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
    const good = (): { format: string; schema: number; exportedAt: number; tables: { answer: Record<string, unknown>[]; setting: Record<string, unknown>[]; history_fact: Record<string, unknown>[] } } => ({
      format: 'tripsheet-vault', schema: VAULT_MIGRATIONS.length, exportedAt: NOW,
      tables: { answer: [{ kind: 'flexMarks', key: '1/2', json: '{"start":1,"end":2}', saved_at: 5 }], setting: [], history_fact: [] },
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
      ['a saved time that is not a whole number', mutate((o) => { o.tables.answer[0]!.saved_at = 1.5; }), /damaged/],
      ['a saved time no date can hold', mutate((o) => { o.tables.answer[0]!.saved_at = 9e15; }), /answer 1: the time it was saved is not valid/],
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
  it('STO-08 putAnswer sets the mark; an export alone leaves it; import clears it and sets the time', async () => {
    expect(readExportState(vault)).toEqual({ changed: false, exportedAt: null });
    putAnswer(vault, 'notHome', pt);
    expect(readExportState(vault)).toEqual({ changed: true, exportedAt: null });
    const text = exportVault(vault, NOW);
    expect(readExportState(vault)).toEqual({ changed: true, exportedAt: null });
    const target = await fresh();
    doImport(target, text, NOW + 5);
    expect(readExportState(target)).toEqual({ changed: false, exportedAt: NOW + 5 });
    target.exec('DELETE FROM answer');
    expect(readExportState(target).changed).toBe(true);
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

// ---- Design 0032: vehicle records and per-year settings ----
const car = (id: string) => ({ id, name: `Car ${id}`, ownership: 'owned' as const, inService: '2025-01-01', line34: 'no' as const, line35: null, line36: 'yes' as const });
const reading = (id: string, vehicle: string, at: number, miles: number) => ({ id, vehicle, at, miles, source: 'manual' as const, note: 'n' });
function fillVehicles(db: Database): void {
  putAnswer(db, 'vehicles', car('v1'));
  putAnswer(db, 'vehicles', car('v2'));
  putAnswer(db, 'vehiclePeriods', { id: 'p1', vehicle: 'v1', first: '2026-01-01', last: null });
  putAnswer(db, 'overlapDefaults', { id: 'd1', vehicle: 'v1', first: '2026-02-01', last: '2026-02-28' });
  putAnswer(db, 'tripVehicles', { start: 1000, end: 2000, vehicle: 'taxi', keptFacts: [`dashcam:${HEX}`] }); // VEH-03 (a), REV-07
  putAnswer(db, 'tripVehicles', { start: 3000, end: 4000, vehicle: 'gone-car' }); // names no vehicle of the file: the deleted-vehicle state is valid
  putAnswer(db, 'categories', { start: 5000, end: 6000, category: 'personal', keptFacts: ['order:a|b|Store'] }); // REV-07 (a)
  putAnswer(db, 'drives', { start: 7000, end: 8000, answer: 'own_car', keptFacts: [`dashcam:${HEX}`] }); // REV-07 (b)
  putAnswer(db, 'odometer', reading('r1', 'v1', 1000, 100));
  putAnswer(db, 'odometer', reading('r2', 'v1', 2000, 100.5));
  db.exec({ sql: 'INSERT INTO setting (key, json) VALUES (?, ?), (?, ?), (?, ?)', bind: [
    'homeOffice/2026', JSON.stringify({ on: true, office: pt }), 'homeOffice/2025', JSON.stringify({ on: false }), 'acceptedOrders/2026', JSON.stringify({ on: true })] });
}

describe('vehicle records and year settings (STO-02, STO-05, STO-06, design 0032)', () => {
  it('round trip: export, import, export again gives the same string, in the same save order', async () => {
    fillVehicles(vault);
    const first = exportVault(vault, NOW);
    const target = await fresh();
    doImport(target, first);
    expect(exportVault(target, NOW)).toBe(first);
    expect(readVaultInputs(target).vehicles.vehicles.map((v) => v.id)).toEqual(['v1', 'v2']);
    expect(vault.selectValue("SELECT key FROM answer WHERE kind = 'odometer' ORDER BY seq LIMIT 1")).toBe('r1');
  });

  /** The file of fillVehicles with one change, imported into a vault that holds other data. */
  function mutateFile(f: (t: { answer: { kind: string; key: string; json: string; saved_at?: number | null }[]; setting: { key: string; json: string }[] }) => void): string {
    const src = vault;
    fillVehicles(src);
    const o = JSON.parse(exportVault(src, NOW)) as { tables: { answer: { kind: string; key: string; json: string; saved_at?: number | null }[]; setting: { key: string; json: string }[] } };
    f(o.tables);
    return JSON.stringify(o);
  }
  const edit = (t: { answer: { kind: string; key: string; json: string; saved_at?: number | null }[] }, key: string, to: object): void => {
    const row = t.answer.find((r) => r.key === key)!;
    row.json = JSON.stringify({ ...JSON.parse(row.json), ...to });
  };
  const cases: [string, (t: Parameters<Parameters<typeof mutateFile>[0]>[0]) => void, RegExp][] = [
    ['a decreasing reading (VEH-06)', (t) => edit(t, 'r2', { miles: 50 }), /answer \d+: odometer reading out of order \(VEH-06\)/],
    ['two readings at one instant (VEH-06)', (t) => edit(t, 'r2', { at: 1000 }), /two readings at the same time \(VEH-06\)/],
    ['a reading instant outside 1900 to 2100', (t) => edit(t, 'r1', { at: 9e15 }), /shape is wrong/],
    ['an empty record id', (t) => { const row = t.answer.find((r) => r.key === 'p1')!; row.key = ''; row.json = JSON.stringify({ ...JSON.parse(row.json), id: '' }); }, /shape is wrong/],
    ['a record id of 101 characters', (t) => { const row = t.answer.find((r) => r.key === 'p1')!; const id = 'x'.repeat(101); row.key = id; row.json = JSON.stringify({ ...JSON.parse(row.json), id }); }, /shape is wrong/],
    ['two vehicles with the same trimmed name', (t) => edit(t, 'v2', { name: ' Car v1 ' }), /another vehicle has the same name/],
    ['a setting year outside 1900 to 2100', (t) => { t.setting.push({ key: 'acceptedOrders/1800', json: '{"on":true}' }); }, /newer version/],
    ['a trip answer with a vehicle that is not a word or an id', (t) => edit(t, '1000/2000', { vehicle: '' }), /shape is wrong/],
    ['a trip answer with a bad fact key', (t) => edit(t, '1000/2000', { keptFacts: ['dashcam:XYZ'] }), /shape is wrong/],
    ['a trip answer with a repeated fact', (t) => edit(t, '1000/2000', { keptFacts: [`dashcam:${HEX}`, `dashcam:${HEX}`] }), /shape is wrong/],
    ['a trip answer with 501 facts', (t) => edit(t, '1000/2000', { keptFacts: Array.from({ length: 501 }, (_, i) => `dashcam:${i.toString(16).padStart(64, '0')}`) }), /shape is wrong/],
    ['a trip answer with an extra field', (t) => edit(t, '1000/2000', { more: 1 }), /shape is wrong/],
    ['a category answer with a camera fact', (t) => edit(t, '5000/6000', { keptFacts: [`dashcam:${HEX}`] }), /shape is wrong/],
    ['a drive answer with an order fact', (t) => edit(t, '7000/8000', { keptFacts: ['order:x'] }), /shape is wrong/],
    ['a vehicle whose id is taxi', (t) => { const row = t.answer.find((r) => r.key === 'v2')!; row.key = 'taxi'; row.json = JSON.stringify({ ...JSON.parse(row.json), id: 'taxi' }); }, /shape is wrong/],
    ['a dangling vehicle id on a period', (t) => edit(t, 'p1', { vehicle: 'gone' }), /answer \d+: names no vehicle/],
    ['a dangling vehicle id on a reading', (t) => edit(t, 'r1', { vehicle: 'gone' }), /names no vehicle/],
    ['a period whose first day is after its last', (t) => edit(t, 'd1', { first: '2026-03-01' }), /first day is after its last day/],
    ['a reading with two decimals', (t) => edit(t, 'r1', { miles: 1.25 }), /shape is wrong/],
    ['a bad setting value', (t) => { t.setting.find((r) => r.key === 'homeOffice/2026')!.json = JSON.stringify({ on: true }); }, /setting \d+: its value is not valid/],
    ['acceptedOrders with a string', (t) => { t.setting.find((r) => r.key === 'acceptedOrders/2026')!.json = JSON.stringify({ on: 'yes' }); }, /not valid/],
    ['a setting key with a year of two digits', (t) => { t.setting.push({ key: 'acceptedOrders/26', json: '{"on":true}' }); }, /newer version/],
  ];
  it.each(cases)('refuses %s and leaves the vault unchanged', (_n, f, message) => {
    const text = mutateFile(f);
    const target = vault;
    target.exec('DELETE FROM answer; DELETE FROM setting');
    putAnswer(target, 'notHome', pt);
    const before = dump(target);
    expect(() => doImport(target, text, NOW, true)).toThrow(ImportError);
    expect(() => doImport(target, text, NOW, true)).toThrow(message);
    expect(dump(target)).toEqual(before);
  });
  it('round trips trip answers, including one that names a missing vehicle (VEH-03)', async () => {
    fillVehicles(vault);
    const first = exportVault(vault, NOW);
    const target = await fresh();
    doImport(target, first);
    expect(readVaultInputs(target).answers.tripVehicles).toEqual([
      { start: 1000, end: 2000, vehicle: 'taxi', keptFacts: [`dashcam:${HEX}`] }, { start: 3000, end: 4000, vehicle: 'gone-car' }]);
    expect(exportVault(target, NOW)).toBe(first);
  });
  it('refuses more than 10000 trip vehicle answers', () => {
    const text = mutateFile((t) => { for (let i = 0; i < 10_000; i++) t.answer.push({ kind: 'tripVehicles', key: `${10 + i}/${10 + i}`, json: JSON.stringify({ start: 10 + i, end: 10 + i, vehicle: 'taxi' }), saved_at: null }); });
    vault.exec('DELETE FROM answer; DELETE FROM setting');
    expect(() => doImport(vault, text, NOW, true)).toThrow(/more than 10000 trip vehicle answers/);
  });
  // Design 0040, VEH-09: the answer keys to the vehicle and both reading times, not to reading ids.
  const explained = (o: object = {}) => ({ vehicle: 'v1', from: 1000, to: 2000, answer: 'explained', ...o });
  it('round trips an odometer interval answer, also one naming a vehicle and times the file lacks (VEH-09)', async () => {
    fillVehicles(vault);
    putAnswer(vault, 'odometerIntervals', explained() as never);
    putAnswer(vault, 'odometerIntervals', explained({ vehicle: 'gone-car', from: 5, to: 9 }) as never);
    const first = exportVault(vault, NOW);
    expect(vault.selectValue("SELECT key FROM answer WHERE kind = 'odometerIntervals' ORDER BY seq LIMIT 1")).toBe('v1/1000/2000');
    const target = await fresh();
    doImport(target, first);
    expect(exportVault(target, NOW)).toBe(first);
  });
  it('round trips a computed interval answer (D-63)', async () => {
    fillVehicles(vault);
    putAnswer(vault, 'odometerIntervals', explained({ answer: 'computed' }) as never);
    const first = exportVault(vault, NOW);
    const target = await fresh();
    doImport(target, first);
    expect(readAnswers(target, ['odometerIntervals']).map((r) => r.value)).toEqual([explained({ answer: 'computed' })]);
  });
  it('refuses more than 10000 odometer interval answers (STO-06)', () => {
    const text = mutateFile((t) => { for (let i = 0; i < 10_001; i++) t.answer.push({ kind: 'odometerIntervals', key: `v1/${10 + i}/${20_000 + i}`, json: JSON.stringify(explained({ from: 10 + i, to: 20_000 + i })), saved_at: null }); });
    vault.exec('DELETE FROM answer; DELETE FROM setting');
    expect(() => doImport(vault, text, NOW, true)).toThrow(/more than 10000 odometer interval answers/);
  });
  it.each([
    ['a wrong answer value', explained({ answer: 'yes' }), 'v1/1000/2000'],
    ['from not before to', explained({ from: 2000 }), 'v1/2000/2000'],
    ['an extra field', explained({ more: 1 }), 'v1/1000/2000'],
    ['a key that does not match', explained(), 'v1/1000/2001'],
  ])('refuses %s (STO-06)', (_n, row, key) => {
    const text = mutateFile((t) => { t.answer.push({ kind: 'odometerIntervals', key, json: JSON.stringify(row) }); });
    vault.exec('DELETE FROM answer; DELETE FROM setting');
    expect(() => doImport(vault, text, NOW, true)).toThrow(ImportError);
    expect(vault.selectValue('SELECT count(*) FROM answer')).toBe(0);
  });
  it('accepts equal readings', () => {
    const text = mutateFile((t) => edit(t, 'r2', { miles: 100 }));
    vault.exec('DELETE FROM answer; DELETE FROM setting');
    expect(() => doImport(vault, text, NOW, true)).not.toThrow();
  });
});

// ---- Design 0055: the service cache and budget are not exported and import leaves them alone ----
describe('STO-05 NET-04 service tables', () => {
  const addCache = (db: Database): void => {
    db.exec({ sql: "INSERT INTO service_cache (key, service, request, fetched_at, answer) VALUES (?, 'osrm', '/r', 1, 'x')", bind: ['b'.repeat(64)] });
    db.exec("INSERT INTO service_budget (service, day, queries, bytes) VALUES ('overpass', '2026-12-19', 3, 4)");
  };

  it('the export holds no cache or budget table, and a cache row does not change it', () => {
    fill(vault);
    const before = exportVault(vault, NOW);
    addCache(vault);
    const after = exportVault(vault, NOW);
    expect(after).toBe(before);
    expect(Object.keys(JSON.parse(after).tables)).toEqual(['answer', 'setting', 'history_fact']);
  });

  it('a schema 5 file still imports, with and without replace, and the local cache and budget stay', async () => {
    fill(vault);
    const o = JSON.parse(exportVault(vault, NOW));
    o.schema = 5;
    for (const r of o.tables.answer) delete r.saved_at; // schema 9
    const target = await fresh();
    addCache(target);
    doImport(target, JSON.stringify(o));
    expect(readAnswers(target, ['categories'])).toHaveLength(1);
    putAnswer(target, 'notHome', { lat: 1, lng: 2 });
    doImport(target, JSON.stringify(o), NOW, true);
    expect(target.selectValue('SELECT count(*) FROM service_cache')).toBe(1);
    expect(target.selectObjects('SELECT queries, bytes FROM service_budget')).toEqual([{ queries: 3, bytes: 4 }]);
  });
});

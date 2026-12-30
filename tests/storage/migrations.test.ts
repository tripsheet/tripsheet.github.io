// STO-04: what the user saved in any released version of the app is still there, and still read, after every later update (#489).
import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { CATEGORIES } from '../../src/core/golden';
import { KEPT_RULES } from '../../src/core/pipeline';
import { checkBackup, digestHex, makeBackup, restoreBackup } from '../../src/storage/backup';
import { pack } from '../../src/storage/gzip';
import { ANSWER_KINDS, VAULT_MIGRATIONS, addRawSource, answerKey, migrateVault, putAnswer, readAnswers, type AnswerKind } from '../../src/storage/vault';
import { SHAPES, SUGGESTED_KINDS, importVaultFile, loadVaultFile } from '../../src/storage/vaultFile';
import { writeZip } from '../../src/storage/zip';
import forms from '../fixtures/synthetic/STO-04-stored-forms.json';
import { memoryDb, sqlite } from '../helpers/memoryDb';
import { readRawSources } from '../helpers/rawSources';

/** SHA-256 of each merged migration, in order. A new migration appends its line; a line here never changes. */
const MERGED = [
  '6fc2a01f8e04d5768ee3ca0d125af95df8685d50b4cce76feb114d30af9f59a6',
  'cfea998644c5dc1a1af20aab85edad326a56927f8890db8898ecd24726038b32',
  'ad037d3a5b5d7a0ffd45507ce106e62d59af161c1470aa526b9c632c74b5d2d7',
  '305df98adcf107de988f3b9293fb04360b46167274bd24d9f3f974c790b67a38',
  'ef6ac406d88977bb0cc3a55810faac1ca6053ac1849d2c475b2040ab17580425',
  '65274897cee455898a0e19dc97ad3f50392cd9898c38c22d70b3b27859234a09',
  '9e31daa2423ffdbc59ae54e26271d43072ed1fb1f64fd2a0b58cd4e26e588858',
  'f8bec8ffd7eedfbfa5caff1bffc5a76b489762cf09c1347eb87ca043731e6e6f',
  '2a6f0107cb03c6a275eddd442cb186a5a607a4f7287d1597b2ef5069e4821843',
];

const NOW = Date.UTC(2026, 0, 2);
const LATEST = VAULT_MIGRATIONS.length;
const VERSIONS = VAULT_MIGRATIONS.map((_, i) => i + 1);
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const at = <T extends { schema: number }>(rows: readonly T[], v: number): T[] => rows.filter((r) => r.schema <= v);

/** The time an app at `v` saved each answer; no version before 9 kept one (STO-02, D-122). */
const savedAt = (v: number): number | null => (v >= 9 ? NOW - 1000 : null);
/** The rows an app at vault version `v` could hold, as the columns store them. */
const stored = (v: number) => ({
  answers: at(forms.answers, v).map((r) => ({ kind: r.kind, key: r.key, json: JSON.stringify(r.value), ...(v >= 9 ? { saved_at: savedAt(v) } : {}) })),
  settings: at(forms.settings, v).map((r) => ({ key: r.key, json: JSON.stringify(r.value) })).sort((a, b) => (a.key < b.key ? -1 : 1)),
  facts: at(forms.facts, v).map((r) => ({ kind: r.kind, json: JSON.stringify(r.value) })),
});
const held = (db: Database) => ({
  answers: db.selectObjects('SELECT kind, key, json, saved_at FROM answer ORDER BY seq'),
  settings: db.selectObjects('SELECT key, json FROM setting ORDER BY key'),
  facts: db.selectObjects('SELECT kind, json FROM history_fact ORDER BY seq'),
});
/** What `held` must show of them in the current vault: an answer from before version 9 has no time. */
const kept = (v: number) => { const s = stored(v); return { ...s, answers: s.answers.map((r) => ({ ...r, saved_at: savedAt(v) })) }; };
const CUT = Date.UTC(2025, 0, 1, 5);
const RANGES: [number, number][] = [[CUT + 1000, CUT + 2000]];

/** One raw source of every kind that existed at `v`, with that version's columns; compressed from version 3 (STO-12). */
async function rawRows(v: number) {
  const kinds = ['timeline', 'doordash', 'dashcam', 'sms', ...(v >= 7 ? ['card', 'gpay'] : [])];
  return Promise.all(kinds.map(async (kind, i) => {
    const plain = enc(`invented ${kind} file`);
    const gzip = v >= 3 && kind !== 'sms'; // one row stays `none`, as before the startup pass
    return {
      plain, sha256: await digestHex(plain),
      row: {
        id: 10 + i, kind, file_name: `invented-${kind}`, sha256: await digestHex(plain), imported_at: 100 + i, bytes: gzip ? await pack(plain) : plain,
        ...(v >= 3 ? { encoding: gzip ? 'gzip' : 'none', size: plain.length } : {}),
        ...(v >= 4 ? { cut_before: kind === 'timeline' ? CUT : null } : {}),
        ...(v >= 5 ? { cut_ranges: kind === 'doordash' ? JSON.stringify(RANGES) : null } : {}),
      },
    };
  }));
}

function insert(db: Database, table: string, row: Record<string, unknown>): void {
  const cols = Object.keys(row);
  db.exec({ sql: `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, bind: Object.values(row) as (string | number | null | Uint8Array)[] });
}

/** The vault JSON as the app at version `v` wrote it (STO-05). */
const exportedAt = (v: number, schema = v): string => {
  const s = stored(v);
  return JSON.stringify({ format: 'tripsheet-vault', schema, exportedAt: NOW, tables: { answer: s.answers, setting: s.settings, ...(v >= 4 ? { history_fact: s.facts } : {}) } });
};

/** The full backup as the app at version `v` made it (STO-07): plain entries before version 3, gzip from it on (STO-12). */
async function backupAt(v: number, schema = v): Promise<Uint8Array> {
  const rows = await rawRows(v);
  const sources = rows.map(({ row, sha256 }) => ({
    kind: row.kind, fileName: row.file_name, sha256, bytesSha256: sha256, importedAt: row.imported_at,
    ...(row.cut_before ? { cutBefore: row.cut_before } : {}), ...(row.cut_ranges ? { cutRanges: RANGES } : {}),
  }));
  return join(writeZip([
    { name: 'vault.json', data: enc(exportedAt(v, schema)) },
    { name: 'sources.json', data: enc(JSON.stringify({ format: 'tripsheet-sources', ...(v >= 3 ? { encoding: 'gzip' } : {}), sources })) },
    ...await Promise.all(rows.map(async (r) => ({ name: `sources/${r.sha256}`, data: v >= 3 ? await pack(r.plain) : r.plain }))),
  ]));
}
const join = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

let s3: Sqlite3Static;
let db: Database;
beforeEach(async () => { s3 = await sqlite(); db = await memoryDb(); });

describe('STO-04 merged migrations never change', () => {
  it('each migration has the text it was merged with', async () => {
    const now = await Promise.all(VAULT_MIGRATIONS.map((m) => digestHex(enc(m))));
    expect(now, 'A merged migration was edited, or a new one has no line in MERGED. Never edit a merged migration: browsers that already ran it do not run it again. Append a new one, and its line.').toEqual(MERGED);
  });
});

describe('STO-04 every form an answer was ever stored in stays readable', () => {
  it('each stored form passes the current check and has the key it was saved under', () => {
    for (const { kind, key, value } of forms.answers) {
      const text = `${kind} ${JSON.stringify(value)}`;
      expect(SHAPES[kind as AnswerKind](value as never), text).toBe(true);
      expect(answerKey(kind as AnswerKind, value as never), text).toBe(key);
    }
  });
  it('the forms cover every answer kind, category and kept rule', () => {
    const values = (kind: string, field: string): Set<unknown> => new Set(forms.answers.filter((r) => r.kind === kind).map((r) => (r.value as Record<string, unknown>)[field]));
    expect(new Set(forms.answers.map((r) => r.kind))).toEqual(new Set(ANSWER_KINDS));
    expect(values('categories', 'category')).toEqual(new Set(CATEGORIES));
    expect(values('kept', 'rule')).toEqual(new Set(KEPT_RULES));
  });
});

describe.each(VERSIONS)('STO-04 a vault of schema %i', (v) => {
  it('keeps every answer, setting, kept fact and raw source through the migration', async () => {
    migrateVault(db, VAULT_MIGRATIONS.slice(0, v));
    const was = stored(v), raws = await rawRows(v);
    for (const r of was.answers) insert(db, 'answer', r);
    for (const r of was.settings) insert(db, 'setting', r);
    for (const r of was.facts) insert(db, 'history_fact', r);
    for (const r of raws) insert(db, 'raw_source', r.row);
    migrateVault(db);
    expect(db.selectValue('PRAGMA user_version')).toBe(LATEST);
    expect(held(db)).toEqual(kept(v));
    // The app's own reader returns them too, newest first.
    expect(readAnswers(db, [...ANSWER_KINDS] as AnswerKind[]).reverse().map((r) => r.value)).toEqual(at(forms.answers, v).map((r) => r.value));
    expect(db.selectObjects('SELECT * FROM raw_source ORDER BY id')).toEqual(raws.map(({ row, plain }) => ({ encoding: 'none', size: plain.length, cut_before: null, cut_ranges: null, ...row })));
  });

  it('its export imports with nothing lost', () => {
    migrateVault(db);
    expect(importVaultFile(db, loadVaultFile(s3, enc(exportedAt(v))), NOW, false)).toBeNull();
    expect(held(db)).toEqual(kept(v));
  });

  it('its backup restores with nothing lost', async () => {
    migrateVault(db);
    expect(restoreBackup(db, await checkBackup(s3, await backupAt(v)), NOW, false)).toBeNull();
    expect(held(db)).toEqual(kept(v));
    const raws = await rawRows(v);
    expect(readRawSources(db)).toMatchObject(await Promise.all(raws.map(async ({ row, plain, sha256 }) => ({
      kind: row.kind, fileName: row.file_name, sha256, importedAt: row.imported_at, encoding: 'gzip', size: plain.length, bytes: await pack(plain),
      cutBefore: row.cut_before ?? null, cutRanges: row.cut_ranges ?? null,
    }))));
  });
});

describe('STO-07 a backup this app cannot take', () => {
  it.each([[LATEST + 1, /newer version of Tripsheet/], [0, /damaged/]])('schema %i is refused and changes nothing', async (schema, message) => {
    migrateVault(db);
    putAnswer(db, 'notHome', { lat: 1, lng: 2 });
    addRawSource(db, { kind: 'sms', fileName: 'mine', sha256: 'b'.repeat(64), importedAt: 1, bytes: enc('mine') });
    const all = () => [held(db), readRawSources(db), db.selectObjects('SELECT * FROM export_state')];
    const before = all();
    const file = await backupAt(LATEST, schema);
    await expect((async () => restoreBackup(db, await checkBackup(s3, file), NOW, true))()).rejects.toThrow(message);
    expect(all()).toEqual(before);
  });
});

describe('STO-02, STO-07 the mark `suggested`', () => {
  it('a full backup and restore keeps it on every kind that can have it, and adds it to no other answer', async () => {
    migrateVault(db);
    const marked = SUGGESTED_KINDS.map((kind) => ({ kind, value: { ...forms.answers.find((r) => r.kind === kind)!.value, suggested: true } }));
    for (const m of marked) putAnswer(db, m.kind, m.value as never);
    putAnswer(db, 'venues', { store: 'Invented Burger', position: { lat: 1, lng: 2 } });
    const before = held(db);
    const target = await memoryDb();
    migrateVault(target);
    restoreBackup(target, await checkBackup(s3, join(await makeBackup(db, NOW))), NOW, false);
    expect(held(target)).toEqual(before);
    expect(before.answers.filter((r) => (JSON.parse(r.json as string) as { suggested?: true }).suggested === true)).toHaveLength(SUGGESTED_KINDS.length);
  });
});

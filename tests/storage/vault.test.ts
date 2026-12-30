import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { VAULT_MIGRATIONS, addRawSource, deleteAnswer, migrateVault, putAnswer, readAnswers, readPipelineRows, readVaultInputs, reserveServiceQuery, spendServiceBytes, updateAnswer } from '../../src/storage/vault';
import { readRawSources } from '../helpers/rawSources';
import { memoryDb } from '../helpers/memoryDb';

const tables = (db: Database): string[] =>
  db.selectValues("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name") as string[];
const version = (db: Database): number => db.selectValue('PRAGMA user_version') as number;

let db: Database;
beforeEach(async () => { db = await memoryDb(); });

describe('vault schema (STO-04)', () => {
  it('STO-04 from empty: migrates to the latest version, and a second run changes nothing', () => {
    migrateVault(db);
    expect(version(db)).toBe(VAULT_MIGRATIONS.length);
    expect(tables(db)).toEqual(['answer', 'export_state', 'history_fact', 'raw_source', 'road_map', 'service_budget', 'service_cache', 'setting']);
    migrateVault(db);
    expect(version(db)).toBe(VAULT_MIGRATIONS.length);
  });

  it('STO-12 migration 3: schema-2 rows become `none` with size their length', () => {
    migrateVault(db, VAULT_MIGRATIONS.slice(0, 2));
    db.exec({ sql: "INSERT INTO raw_source (kind, file_name, sha256, imported_at, bytes) VALUES ('sms', 'a', ?, 1, ?)", bind: ['a'.repeat(64), new Uint8Array([1, 2, 3])] });
    migrateVault(db);
    expect(db.selectObjects('SELECT encoding, size FROM raw_source')).toEqual([{ encoding: 'none', size: 3 }]);
    expect(() => db.exec("UPDATE raw_source SET encoding = 'zstd'")).toThrow();
  });

  it('STO-04 failing step: the version stays at the last good one and nothing of the failed step exists', () => {
    const toy = ['CREATE TABLE a (x INTEGER)', 'CREATE TABLE b (x INTEGER); THIS IS NOT SQL'];
    expect(() => migrateVault(db, toy)).toThrow();
    expect(version(db)).toBe(1);
    expect(tables(db)).toEqual(['a']);
  });

  it('STO-04 newer vault: refused, nothing changed', () => {
    db.exec('PRAGMA user_version = 99');
    expect(() => migrateVault(db)).toThrow(/newer/);
    expect(version(db)).toBe(99);
    expect(tables(db)).toEqual([]);
  });
});

describe('service cache and budget (NET-03, NET-04, design 0055)', () => {
  beforeEach(() => migrateVault(db));

  it('migration 6 adds the two tables with no STO-08 triggers, and a cache row does not make the vault changed', () => {
    expect(VAULT_MIGRATIONS.length).toBe(9);
    expect(db.selectValues("SELECT name FROM sqlite_master WHERE type = 'trigger' AND (name LIKE '%cache%' OR name LIKE '%budget%')")).toEqual([]);
    db.exec({ sql: "INSERT INTO service_cache (key, service, request, fetched_at, answer) VALUES (?, 'osrm', '/r', 1, 'x')", bind: ['a'.repeat(64)] });
    expect(db.selectValue('SELECT changed FROM export_state')).toBe(0);
    expect(() => db.exec("INSERT INTO service_cache (key, service, request, fetched_at, answer) VALUES ('short', 'osrm', '/r', 1, 'x')")).toThrow();
  });

  it('reserve adds queries up to the limit and then refuses; a spent byte limit refuses with bytes', () => {
    expect([1, 2, 3].map(() => reserveServiceQuery(db, 'overpass', '2026-12-19', 2, 100))).toEqual(['ok', 'ok', 'queries']);
    expect(db.selectObjects('SELECT queries, bytes FROM service_budget')).toEqual([{ queries: 2, bytes: 0 }]);
    spendServiceBytes(db, 'overpass', '2026-12-19', 100);
    expect(reserveServiceQuery(db, 'overpass', '2026-12-19', 5, 100)).toBe('bytes');
    expect(db.selectObjects('SELECT queries, bytes FROM service_budget')).toEqual([{ queries: 2, bytes: 100 }]);
  });

  it('reserve drops the service rows of other days and leaves other services alone', () => {
    reserveServiceQuery(db, 'overpass', '2026-12-18', 2, 100);
    reserveServiceQuery(db, 'other', '2026-12-18', 2, 100);
    expect(reserveServiceQuery(db, 'overpass', '2026-12-19', 2, 100)).toBe('ok');
    expect(db.selectObjects('SELECT service, day, queries FROM service_budget ORDER BY service')).toEqual([
      { service: 'other', day: '2026-12-18', queries: 1 }, { service: 'overpass', day: '2026-12-19', queries: 1 },
    ]);
  });
});

describe('raw sources and answers (STO-01, STO-02)', () => {
  const sha = (c: string): string => c.repeat(64);
  beforeEach(() => migrateVault(db));

  it('STO-01 dedupe: the same SHA-256 stored twice is one row, and keeps its first import order', () => {
    const bytes = new TextEncoder().encode('{}');
    addRawSource(db, { kind: 'timeline', fileName: 'a.json', sha256: sha('a'), importedAt: 1, bytes });
    addRawSource(db, { kind: 'doordash', fileName: 'b.csv', sha256: sha('b'), importedAt: 2, bytes });
    addRawSource(db, { kind: 'timeline', fileName: 'a-again.json', sha256: sha('a'), importedAt: 3, bytes });
    const rows = readRawSources(db);
    expect(rows.map((r) => r.fileName)).toEqual(['a.json', 'b.csv']);
    expect(rows[0]!.bytes).toEqual(bytes);
  });

  it('STO-02 key: the same kind and key replaces (a larger seq); a different key adds', () => {
    putAnswer(db, 'categories', { start: 1, end: 2, category: 'personal' });
    const seq1 = db.selectValue('SELECT seq FROM answer') as number;
    putAnswer(db, 'categories', { start: 1, end: 2, category: 'delivery' });
    expect(db.selectValue('SELECT count(*) FROM answer')).toBe(1);
    expect(db.selectValue('SELECT seq FROM answer') as number).toBeGreaterThan(seq1);
    expect(JSON.parse(db.selectValue('SELECT json FROM answer') as string).category).toBe('delivery');
    putAnswer(db, 'categories', { start: 1, end: 3, category: 'delivery' });
    expect(db.selectValue('SELECT count(*) FROM answer')).toBe(2);
  });

  it('STO-02 (D-122): an answer has the time it was last saved; one from before has none, and the time is no pipeline input', () => {
    const a = { start: 1, end: 2, category: 'personal' } as const;
    const saved = (): (number | undefined)[] => readAnswers(db, ['categories']).map((r) => r.savedAt);
    putAnswer(db, 'categories', a, 1000);
    const rows = readPipelineRows(db);
    expect(saved()).toEqual([1000]);
    putAnswer(db, 'categories', a, 2000);
    expect(saved()).toEqual([2000]);
    expect(updateAnswer(db, 'categories', a, 3000)).toBe(true);
    expect(saved()).toEqual([3000]);
    expect(readPipelineRows(db)).toEqual(rows);
    db.exec('UPDATE answer SET saved_at = NULL');
    expect(readAnswers(db, ['categories'])[0]).not.toHaveProperty('savedAt');
  });

  it('STO-02 venues: a store has one manual position; a moved venue replaces the old answer (VEN-07)', () => {
    putAnswer(db, 'venues', { store: 'Test Burger', position: { lat: 40, lng: -74 } });
    putAnswer(db, 'venues', { store: 'Test Burger', position: { lat: 40.1, lng: -74.1 } });
    expect(readVaultInputs(db).answers.venues).toEqual([{ store: 'Test Burger', position: { lat: 40.1, lng: -74.1 } }]);
  });

  it('STO-02 unknown kind: a crafted kind such as __proto__ is skipped, not used', () => {
    db.exec({ sql: "INSERT INTO answer (kind, key, json) VALUES ('__proto__', 'x', ?), ('toString', 'y', ?)", bind: ['{"polluted":true}', '1'] });
    putAnswer(db, 'notHome', { lat: 1, lng: 2 });
    const inputs = readVaultInputs(db);
    expect(inputs.answers.notHome).toEqual([{ lat: 1, lng: 2 }]);
    expect(Object.keys(inputs.answers).sort()).toEqual(['categories', 'clock', 'drives', 'gas', 'halts', 'kept', 'notHome', 'roads', 'stretches', 'tripVehicles', 'venues']);
  });
});

describe('REV-05 undo', () => {
  it('deleteAnswer removes the row of that kind and key only, and a missing row is no error', () => {
    migrateVault(db);
    putAnswer(db, 'categories', { start: 1, end: 2, category: 'personal' });
    putAnswer(db, 'categories', { start: 3, end: 4, category: 'delivery' });
    putAnswer(db, 'drives', { start: 1, end: 2, answer: 'taxi' });
    deleteAnswer(db, 'categories', '1/2');
    deleteAnswer(db, 'categories', '9/9');
    expect(readAnswers(db, ['categories', 'drives']).map((r) => `${r.kind} ${r.key}`)).toEqual(['drives 1/2', 'categories 3/4']);
  });
});

describe('deleteVehicle (VEH-01, design 0032)', () => {
  it('removes the vehicle with its periods, readings and defaults in one transaction, and nothing of another vehicle', async () => {
    const { memoryDb } = await import('../helpers/memoryDb');
    const { deleteVehicle, migrateVault, putAnswer } = await import('../../src/storage/vault');
    const db = await memoryDb();
    migrateVault(db);
    const car = (id: string) => ({ id, name: id, ownership: 'owned' as const, inService: null, line34: null, line35: null, line36: null });
    putAnswer(db, 'vehicles', car('a')); putAnswer(db, 'vehicles', car('b'));
    putAnswer(db, 'vehiclePeriods', { id: 'p1', vehicle: 'a', first: '2026-01-01', last: null });
    putAnswer(db, 'vehiclePeriods', { id: 'p2', vehicle: 'a', first: '2025-01-01', last: '2025-02-01' });
    putAnswer(db, 'vehiclePeriods', { id: 'p3', vehicle: 'b', first: '2026-01-01', last: null });
    putAnswer(db, 'overlapDefaults', { id: 'd1', vehicle: 'a', first: '2026-01-01', last: null });
    putAnswer(db, 'odometer', { id: 'r1', vehicle: 'a', at: 1, miles: 1, source: 'manual', note: '' });
    putAnswer(db, 'odometer', { id: 'r2', vehicle: 'b', at: 1, miles: 1, source: 'manual', note: '' });
    expect(deleteVehicle(db, 'a')).toEqual({ periods: 2, readings: 1 });
    expect(db.selectObjects('SELECT kind, key FROM answer ORDER BY seq')).toEqual([
      { kind: 'vehicles', key: 'b' }, { kind: 'vehiclePeriods', key: 'p3' }, { kind: 'odometer', key: 'r2' }]);
  });
});

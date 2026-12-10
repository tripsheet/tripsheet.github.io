import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { NO_ANSWERS, PIPELINE_VERSION, runPipeline } from '../../src/core/pipeline';
import { parseDoorDash } from '../../src/core/doordash';
import { checkTimeline, type Item } from '../../src/core/segment';
import { parseTimeline } from '../../src/core/timeline';
import { addRawSource, migrateVault, putAnswer } from '../../src/storage/vault';
import { writeWork } from '../../src/storage/work';
import { recompute, startStorage } from '../../src/worker/recompute';
import { memoryDb } from '../helpers/memoryDb';
import orders from '../fixtures/synthetic/SRC-03-normal.csv?raw';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha = (c: string): string => c.repeat(64);
const TL = sha('a');
const DD = sha('b');

let vault: Database;
let work: Database;
beforeEach(async () => {
  vault = await memoryDb();
  work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
});
const addFixtures = (): void => {
  addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: TL, importedAt: 1, bytes: enc(day) });
  addRawSource(vault, { kind: 'doordash', fileName: 'orders.csv', sha256: DD, importedAt: 2, bytes: enc(orders) });
};
const storedItems = (): Item[] => work.selectValues('SELECT json FROM item ORDER BY seq').map((j) => JSON.parse(j as string) as Item);
const meta = (k: string): string | undefined => work.selectValue('SELECT value FROM meta WHERE key = ?', [k]) as string | undefined;

describe('recompute (STO-01 to STO-03)', () => {
  it('STO-02 answer survives recompute: the answered trip is personal, also after a version change', () => {
    addFixtures();
    startStorage(vault, work, 1000);
    const trip = storedItems().find((i) => i.kind === 'trip' && i.mode === 'drive');
    if (!trip) throw new Error('fixture has no drive trip');
    putAnswer(vault, 'categories', { start: trip.start, end: trip.end, category: 'personal' });
    const answerRow = vault.selectObjects('SELECT * FROM answer');

    recompute(vault, work, 2000);
    const after = storedItems().find((i) => i.kind === 'trip' && i.start === trip.start);
    expect(after?.kind === 'trip' && after.category).toMatchObject({ value: 'personal', confidence: 1 });
    expect(after?.kind === 'trip' && after.category?.evidence.map((e) => e.rule)).toContain('CLS-13');

    work.exec({ sql: "UPDATE meta SET value = '0' WHERE key = 'pipeline_version'" });
    startStorage(vault, work, 3000);
    expect(meta('computed_at')).toBe('3000');
    expect(meta('pipeline_version')).toBe(String(PIPELINE_VERSION));
    const again = storedItems().find((i) => i.kind === 'trip' && i.start === trip.start);
    expect(again?.kind === 'trip' && again.category?.value).toBe('personal');
    expect(vault.selectObjects('SELECT * FROM answer')).toEqual(answerRow);
    expect(checkTimeline(storedItems())).toEqual([]);
  });

  it('STO-03 current version: startStorage does not recompute', () => {
    addFixtures();
    startStorage(vault, work, 1000);
    startStorage(vault, work, 2000);
    expect(meta('computed_at')).toBe('1000');
  });

  it('STO-03 reset drops everything: a stray table is gone and the version is current', () => {
    work.exec("CREATE TABLE stray (x INTEGER); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('pipeline_version', '0')");
    startStorage(vault, work, 1000);
    expect(work.selectValues("SELECT name FROM sqlite_master WHERE name = 'stray'")).toEqual([]);
    expect(meta('pipeline_version')).toBe(String(PIPELINE_VERSION));
  });

  it('STO-03 empty vault: zero items and the meta are written', () => {
    const status = startStorage(vault, work, 1000);
    expect(storedItems()).toEqual([]);
    expect(status).toMatchObject({ stops: 0, trips: 0, rawSources: 0, computedVersion: PIPELINE_VERSION, computedAt: 1000 });
  });

  it('STO-03 failed run keeps the previous working DB', () => {
    addFixtures();
    startStorage(vault, work, 1000);
    // A label answer that is not a label makes the pipeline throw.
    vault.exec({ sql: "INSERT INTO answer (kind, key, json) VALUES ('labels', 'x', ?)", bind: [JSON.stringify({ id: 'x', kind: 'home' })] });
    expect(() => recompute(vault, work, 2000)).toThrow();
    expect(meta('computed_at')).toBe('1000');
    expect(storedItems().length).toBeGreaterThan(0);
  });

  it('STO-01 rejected file: listed with the reason, the other files still run', () => {
    addFixtures();
    addRawSource(vault, { kind: 'timeline', fileName: 'bad.json', sha256: sha('c'), importedAt: 3, bytes: enc('not json') });
    const status = startStorage(vault, work, 1000);
    expect(status.rejected).toBe(1);
    const list = JSON.parse(work.selectValue("SELECT json FROM output WHERE name = 'rejected'") as string);
    expect(list).toEqual([{ sha256: sha('c'), fileName: 'bad.json', reason: 'The file is not valid JSON.' }]);
    expect(status.trips).toBeGreaterThan(0);
  });

  it('round trip: stored items deep-equal the pipeline items', () => {
    addFixtures();
    startStorage(vault, work, 1000);
    const t = parseTimeline(TL, day);
    const d = parseDoorDash(DD, orders);
    if (!t.ok || !d.ok) throw new Error('fixture does not parse');
    const direct = runPipeline({
      timeline: [t.file], doordash: [d.file], dashcam: [], sms: [],
      given: { timeZone: 'UTC', labels: [], flexMarks: [] }, answers: NO_ANSWERS,
    });
    expect(storedItems()).toEqual(direct.items);
  });

  it('STO-03 write fails after the drops: the previous tables, items and computed_at are intact', () => {
    addFixtures();
    startStorage(vault, work, 1000);
    const before = storedItems();
    const t = parseTimeline(TL, day);
    if (!t.ok) throw new Error('fixture does not parse');
    const result = runPipeline({
      timeline: [t.file], doordash: [], dashcam: [], sms: [],
      given: { timeZone: 'UTC', labels: [], flexMarks: [] }, answers: NO_ANSWERS,
    });
    // 1.5 cannot go into the STRICT INTEGER start_ms column, so the insert throws after the DROPs.
    const bad = { ...result, items: result.items.map((i, n) => (n === 1 ? { ...i, start: 1.5 } : i)) };
    expect(() => writeWork(work, bad, [], PIPELINE_VERSION, 2000)).toThrow();
    expect(meta('computed_at')).toBe('1000');
    expect(storedItems()).toEqual(before);
    expect(work.selectValues("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).toEqual(['item', 'meta', 'output']);
  });

  it('STO-01 not UTF-8: a file that does not decode is listed with a fixed reason and the rest run', () => {
    addFixtures();
    addRawSource(vault, { kind: 'doordash', fileName: 'bin.csv', sha256: sha('d'), importedAt: 3, bytes: Uint8Array.of(0xff, 0xfe, 0x00, 0x80) });
    const status = startStorage(vault, work, 1000);
    expect(status.rejected).toBe(1);
    expect(JSON.parse(work.selectValue("SELECT json FROM output WHERE name = 'rejected'") as string)).toEqual([
      { sha256: sha('d'), fileName: 'bin.csv', reason: 'The file is not valid UTF-8 text.' },
    ]);
    expect(status.trips).toBeGreaterThan(0);
  });
});

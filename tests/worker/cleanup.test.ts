// STO-15 (design 0051): the check and the commit of a cleanup, file removal. Synthetic fixtures only.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { pack } from '../../src/storage/gzip';
import { addRawSource, listRawSources, migrateVault, putAnswer } from '../../src/storage/vault';
import { runCutOff } from '../../src/storage/work';
import { addSource, finishImport } from '../../src/worker/import';
import { checkCleanup, MSG_CHANGED, runCleanup } from '../../src/worker/cleanup';
import { MSG_NEEDS_RECOMPUTE } from '../../src/worker/history';
import { readItems } from '../../src/worker/days';
import { recompute } from '../../src/worker/recompute';
import { memoryDb } from '../helpers/memoryDb';
import timelineText from '../fixtures/synthetic/STO-15-timeline.json?raw';
import doordashText from '../fixtures/synthetic/STO-15-doordash.csv?raw';
import smsText from '../fixtures/synthetic/STO-15-sms.json?raw';

const TZ = 'America/New_York';
const NOW = Date.UTC(2026, 11, 13, 12);
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha = (c: string): string => c.repeat(64);

let vault: Database;
let work: Database;
const add = async (kind: 'timeline' | 'doordash' | 'sms', fileName: string, id: string, text: string, importedAt: number): Promise<void> => {
  addRawSource(vault, { kind, fileName, sha256: id, importedAt, bytes: await pack(enc(text)), encoding: 'gzip', size: enc(text).length });
};
beforeEach(async () => {
  vault = await memoryDb();
  work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify(TZ)] });
  await add('timeline', 'timeline.json', sha('a'), timelineText, 1);
  await add('doordash', 'orders.csv', sha('b'), doordashText, 2);
  await add('sms', 'texts.json', sha('c'), smsText, 3);
  putAnswer(vault, 'odometer', { id: 'r1', vehicle: 'my-car', at: Date.parse('2023-10-01T12:00:00Z'), miles: 1000, source: 'manual', note: '' });
  putAnswer(vault, 'odometer', { id: 'r2', vehicle: 'my-car', at: Date.parse('2024-03-01T12:00:00Z'), miles: 1100, source: 'manual', note: '' });
  await recompute(vault, work, NOW);
});

const vaultDump = (): string => JSON.stringify(['raw_source', 'setting', 'answer', 'history_fact'].map((t) => vault.selectObjects(`SELECT * FROM ${t} ORDER BY 1`)));
const workDump = (): string => JSON.stringify(['item', 'output', 'computed_sources'].map((t) => { try { return work.selectObjects(`SELECT * FROM ${t} ORDER BY 1`); } catch { return []; } }));

describe('STO-15 check', () => {
  it('lists the file, the space it frees and what changes, and writes nothing', async () => {
    const before = [vaultDump(), workDump()];
    const c = await checkCleanup(vault, work, NOW, { file: sha('a') });
    expect(c).toMatchObject({ ok: true, removed: [{ kind: 'timeline', fileName: 'timeline.json' }] });
    if (!c.ok) return;
    expect(c.frees).toBeGreaterThan(0);
    expect(c.changes.years.length).toBeGreaterThan(0); // the Timeline holds every trip
    expect([vaultDump(), workDump()]).toEqual(before);
    expect(runCutOff(work)).toBe(false);
  });

  it('asks for a recompute when the working DB is not current, and names a file that is gone', async () => {
    expect(await checkCleanup(vault, work, NOW, { file: sha('z') })).toMatchObject({ ok: false });
    await add('doordash', 'x.csv', sha('d'), doordashText.replace('Store A', 'Store Z'), 9);
    expect(await checkCleanup(vault, work, NOW, { file: sha('a') })).toMatchObject({ ok: false, message: MSG_NEEDS_RECOMPUTE });
  });
});

describe('STO-15 commit', () => {
  it('removes the row, writes the working DB from the second run, and the result equals what the check showed', async () => {
    const c = await checkCleanup(vault, work, NOW, { file: sha('a') });
    if (!c.ok) throw new Error('check');
    const r = await runCleanup(vault, work, NOW, { file: sha('a') }, c.changes);
    expect(r).toMatchObject({ ok: true, removed: [{ kind: 'timeline', fileName: 'timeline.json' }], changes: c.changes });
    expect(listRawSources(vault).map((s) => s.fileName)).toEqual(['orders.csv', 'texts.json']);
    expect(runCutOff(work)).toBe(false);
    // The working DB is current for the rows left: a fresh recompute gives the same items.
    const items = JSON.stringify(readItems(work));
    await recompute(vault, work, NOW + 1);
    expect(JSON.stringify(readItems(work))).toBe(items);
    // A second check of the same file finds it gone.
    expect(await checkCleanup(vault, work, NOW, { file: sha('a') })).toMatchObject({ ok: false });
  });

  it('removing a file twice is not possible, and re-importing it stores it again (D-64 (5))', async () => {
    const c = await checkCleanup(vault, work, NOW, { file: sha('b') });
    if (!c.ok) throw new Error('check');
    expect((await runCleanup(vault, work, NOW, { file: sha('b') }, c.changes)).ok).toBe(true);
    expect(await addSource(vault, 'orders.csv', new Blob([doordashText]), NOW)).toMatchObject({ outcome: 'added', kind: 'doordash' });
    await finishImport(vault, work, NOW + 1);
    expect(listRawSources(vault).map((s) => s.fileName).sort()).toEqual(['orders.csv', 'texts.json', 'timeline.json']);
  });

  it('critical failure: a result that differs from what was checked writes nothing and leaves the vault byte for byte as it was', async () => {
    const c = await checkCleanup(vault, work, NOW, { file: sha('b') });
    if (!c.ok) throw new Error('check');
    const before = [vaultDump(), workDump()];
    const r = await runCleanup(vault, work, NOW, { file: sha('b') }, c.changes, { afterCleanupRun: (x) => ({ ...x, items: x.items.slice(0, -2) }) });
    expect(r).toMatchObject({ ok: false, message: MSG_CHANGED });
    expect([vaultDump(), workDump()]).toEqual(before);
    expect(runCutOff(work)).toBe(false);
  });

  it('critical failure: changes that were never checked are refused too', async () => {
    const before = vaultDump();
    expect(await runCleanup(vault, work, NOW, { file: sha('a') }, { years: [], daysChanged: [] })).toMatchObject({ ok: false, message: MSG_CHANGED });
    expect(vaultDump()).toBe(before);
  });

  it('critical failure: a throw before the vault transaction leaves every row', async () => {
    const c = await checkCleanup(vault, work, NOW, { file: sha('a') });
    if (!c.ok) throw new Error('check');
    const before = vaultDump();
    await expect(runCleanup(vault, work, NOW, { file: sha('a') }, c.changes, { afterCleanupRun: () => { throw new Error('boom'); } })).rejects.toThrow('boom');
    expect(vaultDump()).toBe(before);
    expect(runCutOff(work)).toBe(false);
  });

  it('critical failure: an import between the check and the commit makes the working DB stale, so nothing is removed', async () => {
    const c = await checkCleanup(vault, work, NOW, { file: sha('a') });
    if (!c.ok) throw new Error('check');
    await add('doordash', 'x.csv', sha('d'), doordashText.replace('Store A', 'Store Z'), 9);
    const before = vaultDump();
    expect(await runCleanup(vault, work, NOW, { file: sha('a') }, c.changes)).toMatchObject({ ok: false, message: MSG_NEEDS_RECOMPUTE });
    expect(vaultDump()).toBe(before);
  });
});

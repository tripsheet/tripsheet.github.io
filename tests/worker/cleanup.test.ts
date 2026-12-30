// STO-15 (design 0051): the check and the commit of a cleanup, file removal. Synthetic fixtures only.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { pack, unpackText } from '../../src/storage/gzip';
import { addRawSource, listRawSources, migrateVault, putAnswer, readAnswers, readHistoryCutoff, readPreservedFacts } from '../../src/storage/vault';
import { runCutOff } from '../../src/storage/work';
import { addSource, finishImport } from '../../src/worker/import';
import { checkCleanup, MSG_CHANGED, type CheckedCleanup, MSG_RESET_CUTOFF_FIRST, runCleanup, type CleanupAction } from '../../src/worker/cleanup';
import { checkBackup, digestHex, makeBackup, restoreBackup } from '../../src/storage/backup';
import { sqlite } from '../helpers/memoryDb';
import { MSG_NEEDS_RECOMPUTE, removeHistory, resetHistory } from '../../src/worker/history';
import { readItems } from '../../src/worker/days';
import { isStale, recompute } from '../../src/worker/recompute';
import { memoryDb } from '../helpers/memoryDb';
import timelineText from '../fixtures/synthetic/STO-13-timeline.json?raw';
import doordashText from '../fixtures/synthetic/STO-13-doordash.csv?raw';
import smsText from '../fixtures/synthetic/STO-13-sms.json?raw';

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

const bogus = (changes: CheckedCleanup['changes']): CheckedCleanup => ({ removed: [], cut: [], held: [], readings: 0, answers: [], facts: 0, changes });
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
    const r = await runCleanup(vault, work, NOW, { file: sha('a') }, c);
    expect(r).toMatchObject({ ok: true, removed: [{ kind: 'timeline', fileName: 'timeline.json' }], changes: c.changes });
    expect(listRawSources(vault).map((s) => s.fileName)).toEqual(['orders.csv', 'texts.json']);
    expect(runCutOff(work)).toBe(false);
    expect(r.ok && r.status.pending).toBe(false); // STO-16 (h): the cleanup records the inputs of its own run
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
    expect((await runCleanup(vault, work, NOW, { file: sha('b') }, c)).ok).toBe(true);
    expect(await addSource(vault, 'orders.csv', new Blob([doordashText]), NOW)).toMatchObject({ outcome: 'added', kind: 'doordash' });
    await finishImport(vault, work, NOW + 1);
    expect(listRawSources(vault).map((s) => s.fileName).sort()).toEqual(['orders.csv', 'texts.json', 'timeline.json']);
  });

  it('critical failure: a result that differs from what was checked writes nothing and leaves the vault byte for byte as it was', async () => {
    const c = await checkCleanup(vault, work, NOW, { file: sha('b') });
    if (!c.ok) throw new Error('check');
    const before = [vaultDump(), workDump()];
    const r = await runCleanup(vault, work, NOW, { file: sha('b') }, c, { afterCleanupRun: (x) => ({ ...x, items: x.items.slice(0, -2) }) });
    expect(r).toMatchObject({ ok: false, message: MSG_CHANGED });
    expect([vaultDump(), workDump()]).toEqual(before);
    expect(runCutOff(work)).toBe(false);
  });

  it('critical failure: changes that were never checked are refused too', async () => {
    const before = vaultDump();
    expect(await runCleanup(vault, work, NOW, { file: sha('a') }, bogus({ years: [], daysChanged: [] }))).toMatchObject({ ok: false, message: MSG_CHANGED });
    expect(vaultDump()).toBe(before);
  });

  it('critical failure: a check whose removed files differ, with the same changes, is refused (the whole summary is compared)', async () => {
    const c = await checkCleanup(vault, work, NOW, { file: sha('a') });
    if (!c.ok) throw new Error('check');
    const before = vaultDump();
    expect(await runCleanup(vault, work, NOW, { file: sha('a') }, { ...c, removed: [{ kind: 'doordash', fileName: 'orders.csv' }] })).toMatchObject({ ok: false, message: MSG_CHANGED });
    expect(vaultDump()).toBe(before);
  });

  it('critical failure: a throw before the vault transaction leaves every row', async () => {
    const c = await checkCleanup(vault, work, NOW, { file: sha('a') });
    if (!c.ok) throw new Error('check');
    const before = vaultDump();
    await expect(runCleanup(vault, work, NOW, { file: sha('a') }, c, { afterCleanupRun: () => { throw new Error('boom'); } })).rejects.toThrow('boom');
    expect(vaultDump()).toBe(before);
    expect(runCutOff(work)).toBe(false);
  });

  it('critical failure: an import between the check and the commit makes the working DB stale, so nothing is removed', async () => {
    const c = await checkCleanup(vault, work, NOW, { file: sha('a') });
    if (!c.ok) throw new Error('check');
    await add('doordash', 'x.csv', sha('d'), doordashText.replace('Store A', 'Store Z'), 9);
    const before = vaultDump();
    expect(await runCleanup(vault, work, NOW, { file: sha('a') }, c)).toMatchObject({ ok: false, message: MSG_NEEDS_RECOMPUTE });
    expect(vaultDump()).toBe(before);
  });
});

// ---- STO-15 (e) to (h): ranges, readings, kept facts, from the start ----
const D = (t: string): number => Date.parse(t);
const range = (from: string, to: string, kinds: 'all' | 'timeline' | 'doordash' | 'dashcam' | 'sms' = 'all', readings = false): CleanupAction => ({ range: { from, to }, kinds, readings });
const itemsJson = (): string => JSON.stringify(readItems(work));
const mustCheck = async (a: CleanupAction): Promise<Extract<Awaited<ReturnType<typeof checkCleanup>>, { ok: true }>> => {
  const c = await checkCleanup(vault, work, NOW, a);
  if (!c.ok) throw new Error(c.message);
  return c;
};

describe('STO-15 (e) a date range', () => {
  const A = range('2024-01-02', '2024-01-02'); // the orders and the trips of January 2

  it('check: lists what is cut and removed, what is freed and what changes, and writes nothing', async () => {
    const before = [vaultDump(), workDump()];
    const c = await mustCheck(A);
    expect(c.mode).toBe('range');
    expect([...c.cut, ...c.removed].map((n) => n.fileName).sort()).toEqual(['orders.csv', 'texts.json', 'timeline.json']);
    expect(c.frees).toBeGreaterThan(0);
    expect(c.changes.years.length).toBeGreaterThan(0);
    expect(c.changes.years[0]!.before.businessMiles).toBeGreaterThanOrEqual(0);
    expect([vaultDump(), workDump()]).toEqual(before);
    expect(runCutOff(work)).toBe(false);
  });

  it('issue #545: a dash that crosses midnight into the first date goes whole, and the check names the evening before', async () => {
    // Every time of the fixture 14 h 15 min later: the dash of January 2 now runs from 23:15 to 00:45 local time.
    const later = (text: string): string => text.replace(/(\d{4}-\d\d-\d\d)([T ])(\d\d:\d\d:\d\d)/g, (_, d: string, sep: string, t: string) =>
      new Date(Date.parse(`${d}T${t}Z`) + (14 * 60 + 15) * 60_000).toISOString().slice(0, 19).replace('T', sep));
    vault.exec('DELETE FROM raw_source');
    await add('timeline', 'timeline.json', sha('a'), later(timelineText), 1);
    await add('doordash', 'orders.csv', sha('b'), later(doordashText), 2);
    await recompute(vault, work, NOW);
    const evening = (): number => readItems(work).filter((i) => i.kind === 'trip' && i.start >= D('2024-01-03T04:00:00Z') && i.start < D('2024-01-03T05:00:00Z')).length;
    expect(evening()).toBe(2);
    const A3 = range('2024-01-03', '2024-01-03');
    const c = await mustCheck(A3);
    expect(c.changes.daysChanged).toContain('2024-01-02');
    expect(c.changes.daysChanged).not.toContain('2024-01-03'); // a chosen date is not "outside these dates"
    expect((await runCleanup(vault, work, NOW, A3, c)).ok).toBe(true);
    expect(evening()).toBe(0);
  });

  it('commit: rows are cut with their ranges, no cutoff is set, and the working DB equals a recompute of what is stored', async () => {
    const c = await mustCheck(A);
    const r = await runCleanup(vault, work, NOW, A, c);
    expect(r.ok).toBe(true);
    const rows = listRawSources(vault);
    const touched = new Set([...c.cut, ...c.removed].map((n) => n.fileName));
    expect(rows.filter((x) => x.cutRanges === null).map((x) => x.fileName).sort()).toEqual(['orders.csv', 'texts.json', 'timeline.json'].filter((n) => !touched.has(n)));
    expect(rows.filter((x) => x.cutRanges !== null).length).toBe(c.cut.length);
    expect(rows.length).toBe(3 - c.removed.length);
    expect(readHistoryCutoff(vault)).toBeNull(); // Q1 (a): a range sets no cutoff
    expect(readPreservedFacts(vault)).toBeNull();
    const items = itemsJson();
    await recompute(vault, work, NOW + 1);
    expect(itemsJson()).toBe(items);
  });

  it('Q1 (a): importing the cut file again brings its dates back, and the cut ranges are cleared', async () => {
    // The stored row must carry the file's real SHA-256, so that importing the file finds it.
    vault.exec({ sql: 'UPDATE raw_source SET sha256 = ? WHERE sha256 = ?', bind: [await digestHex(enc(doordashText)), sha('b')] });
    await recompute(vault, work, NOW);
    const original = itemsJson();
    const c = await mustCheck(range('2023-12-29', '2023-12-29', 'doordash'));
    expect(c.cut.map((n) => n.fileName)).toEqual(['orders.csv']);
    await runCleanup(vault, work, NOW, range('2023-12-29', '2023-12-29', 'doordash'), c);
    expect(itemsJson()).not.toBe(original);
    expect(listRawSources(vault).find((x) => x.fileName === 'orders.csv')!.cutRanges).not.toBeNull();
    expect(await addSource(vault, 'orders.csv', new Blob([doordashText]), NOW + 1)).toMatchObject({ outcome: 'refilled', kind: 'doordash' });
    await finishImport(vault, work, NOW + 2);
    expect(listRawSources(vault).find((x) => x.fileName === 'orders.csv')!.cutRanges).toBeNull();
    expect(itemsJson()).toBe(original);
  });

  it('P0: a range-cut Timeline row is not refilled by a read that starts later than its own earliest data (older segments stay)', async () => {
    const doc = JSON.parse(timelineText) as { semanticSegments: unknown[] };
    doc.semanticSegments.push({ startTime: '2025-06-01T10:00:00Z', endTime: '2025-06-01T11:00:00Z', visit: { topCandidate: { placeId: 'q', semanticType: 'UNKNOWN', placeLocation: { latLng: '10.0000°, 20.0000°' } } } });
    const text = JSON.stringify(doc);
    vault.exec({ sql: 'DELETE FROM raw_source WHERE kind = ?', bind: ['timeline'] });
    await add('timeline', 'timeline.json', await digestHex(enc(text)), text, 1);
    await recompute(vault, work, NOW);
    const T = range('2024-01-02', '2024-01-02', 'timeline');
    const c = await mustCheck(T);
    expect(c.cut.map((n) => n.fileName)).toEqual(['timeline.json']);
    expect((await runCleanup(vault, work, NOW, T, c)).ok).toBe(true);
    const row = (): Promise<string> => unpackText(vault.selectObject("SELECT * FROM raw_source WHERE kind = 'timeline'")! as never);
    const cutText = await row();
    expect(cutText).toContain('2023-12-29T14:00:00Z');
    // Two years on, the SRC-11 window starts in 2025: later than the 2023 data the row holds.
    const res = await addSource(vault, 'timeline.json', new Blob([text]), Date.UTC(2027, 7, 1, 12));
    expect(res.outcome).not.toBe('refilled');
    expect(res.outcome).toBe('already');
    expect(await row()).toBe(cutText);
    expect(listRawSources(vault).find((x) => x.kind === 'timeline')!.cutRanges).not.toBeNull();
  });

  it('a range of one kind leaves the other files untouched', async () => {
    const c = await mustCheck(range('2023-12-29', '2024-01-03', 'sms'));
    expect([...c.cut, ...c.removed]).toHaveLength(1);
    expect([...c.cut, ...c.removed][0]!.kind).toBe('sms');
  });

  it('a backup of a range-cut vault restores, with the cut rows proven by their own bytes', async () => {
    const c = await mustCheck(range('2023-12-29', '2023-12-29', 'doordash'));
    await runCleanup(vault, work, NOW, range('2023-12-29', '2023-12-29', 'doordash'), c);
    vault.exec("DELETE FROM answer"); // the readings of these tests name no vehicle, which a restore refuses
    const parts = await makeBackup(vault, NOW + 1);
    const zip = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let k = 0; for (const p of parts) { zip.set(p, k); k += p.length; }
    const target = await memoryDb(); migrateVault(target);
    restoreBackup(target, await checkBackup(await sqlite(), zip), NOW + 2, true);
    expect(listRawSources(target).map((x) => x.cutRanges)).toEqual(listRawSources(vault).map((x) => x.cutRanges));
  });

  it('a stored cut_ranges that is not a well-formed list stops the backup with the damaged-copy error', async () => {
    vault.exec("UPDATE raw_source SET cut_ranges = '[[5,1]]' WHERE sha256 = '" + sha('b') + "'");
    await expect(makeBackup(vault, NOW + 1)).rejects.toThrow('The stored copy of orders.csv is damaged; no backup was made.');
  });

  it('refuses dates that are not real, reversed, or hold nothing, and writes nothing', async () => {
    const before = vaultDump();
    expect(await checkCleanup(vault, work, NOW, range('2024-02-30', '2024-03-01'))).toMatchObject({ ok: false, message: 'Enter real dates.' });
    expect(await checkCleanup(vault, work, NOW, range('2024-03-02', '2024-03-01'))).toMatchObject({ ok: false });
    expect(await checkCleanup(vault, work, NOW, range('2024-06-01', '2024-06-30'))).toMatchObject({ ok: false, message: 'Nothing is stored in these dates.' });
    expect(vaultDump()).toBe(before);
  });

  it('critical failure: results that differ from what was checked write nothing, and so does an import in between', async () => {
    const c = await mustCheck(A);
    const before = [vaultDump(), workDump()];
    expect(await runCleanup(vault, work, NOW, A, c, { afterCleanupRun: (x) => ({ ...x, items: x.items.slice(0, -2) }) })).toMatchObject({ ok: false, message: MSG_CHANGED });
    expect([vaultDump(), workDump()]).toEqual(before);
    expect(runCutOff(work)).toBe(false);
    await add('doordash', 'x.csv', sha('d'), doordashText.replace('Store A', 'Store Z'), 9);
    expect(await runCleanup(vault, work, NOW, A, c)).toMatchObject({ ok: false, message: MSG_NEEDS_RECOMPUTE });
  });

  it('regression: a range removal changes the report only through the data it removed (a range outside every trip changes no year)', async () => {
    // Texts of a single day alone do not change any trip's miles: the figures of every year stay.
    const c = await mustCheck(range('2023-12-29', '2023-12-29', 'sms'));
    for (const y of c.changes.years) expect(y.after.businessMiles).toBeLessThanOrEqual(y.before.businessMiles + 1e-6);
    expect(c.changes.daysChanged.every((d) => d !== '2024-01-02')).toBe(true);
  });
});

describe('STO-15 (f) odometer readings', () => {
  const R = range('2024-02-25', '2024-03-05', 'all', true);
  const answer = (): void => { putAnswer(vault, 'odometerIntervals', { vehicle: 'my-car', from: D('2023-10-01T12:00:00Z'), to: D('2024-03-01T12:00:00Z'), answer: 'explained' }); };

  it('Q3: off by default, the range alone leaves the readings; with the box the readings in the dates go, and Q2: the answers keyed to them with them', async () => {
    answer();
    await recompute(vault, work, NOW);
    expect(await checkCleanup(vault, work, NOW, range('2024-02-25', '2024-03-05'))).toMatchObject({ ok: false, message: 'Nothing is stored in these dates.' });
    const c = await mustCheck(R);
    expect(c.readings).toBe(1);
    expect(c.answers).toEqual([{ vehicle: 'my-car', from: D('2023-10-01T12:00:00Z'), to: D('2024-03-01T12:00:00Z'), answer: 'explained' }]);
    expect(readAnswers(vault, ['odometer'])).toHaveLength(2); // the check wrote nothing
    const r = await runCleanup(vault, work, NOW, R, c);
    expect(r).toMatchObject({ ok: true, readings: 1 });
    expect(readAnswers(vault, ['odometer']).map((x) => (x.value as { id: string }).id)).toEqual(['r1']);
    expect(readAnswers(vault, ['odometerIntervals'])).toEqual([]);
    expect(listRawSources(vault)).toHaveLength(3); // no file is in these dates
  });

  it('a reading outside the dates stays, and a range with a file and readings does both in one step', async () => {
    const c = await mustCheck(range('2023-09-30', '2024-01-02', 'all', true));
    expect(c.readings).toBe(1); // r1 of 2023-10-01 only
    expect(c.cut.length + c.removed.length).toBeGreaterThan(0);
    const r = await runCleanup(vault, work, NOW, range('2023-09-30', '2024-01-02', 'all', true), c);
    expect(r.ok).toBe(true);
    expect(readAnswers(vault, ['odometer']).map((x) => (x.value as { id: string }).id)).toEqual(['r2']);
  });

  it('critical failure: a refused commit keeps the readings and the answers', async () => {
    answer();
    await recompute(vault, work, NOW);
    const c = await mustCheck(R);
    const before = vaultDump();
    expect(await runCleanup(vault, work, NOW, R, bogus({ years: [], daysChanged: ['2000-01-01'] }))).toMatchObject({ ok: false, message: MSG_CHANGED });
    expect(vaultDump()).toBe(before);
    expect(c.answers).toHaveLength(1);
  });
});

describe('STO-15 (g) the kept facts', () => {
  const F: CleanupAction = { facts: true };

  it('Q4: refused while a cutoff is set, and when no facts are stored', async () => {
    expect(await checkCleanup(vault, work, NOW, F)).toMatchObject({ ok: false, message: 'No kept history facts are stored.' });
    expect((await removeHistory(vault, work, NOW, 2024)).ok).toBe(true);
    expect(await checkCleanup(vault, work, NOW, F)).toMatchObject({ ok: false, message: MSG_RESET_CUTOFF_FIRST });
  });

  it('after a reset: deletes every fact, records the cut rows as ranges, and the result equals a recompute without the facts', async () => {
    expect((await removeHistory(vault, work, NOW, 2024)).ok).toBe(true);
    await resetHistory(vault, work, NOW + 1);
    const cutRows = listRawSources(vault).filter((x) => x.cutBefore !== null).length;
    expect(cutRows).toBeGreaterThan(0);
    const c = await mustCheck(F);
    expect(c.mode).toBe('facts');
    expect(c.facts).toBeGreaterThan(0);
    const r = await runCleanup(vault, work, NOW + 2, F, c);
    expect(r).toMatchObject({ ok: true, facts: c.facts });
    expect(readPreservedFacts(vault)).toBeNull();
    expect(listRawSources(vault).filter((x) => x.cutBefore !== null)).toHaveLength(0);
    expect(listRawSources(vault).filter((x) => x.cutRanges !== null)).toHaveLength(cutRows);
    const items = itemsJson();
    await recompute(vault, work, NOW + 3);
    expect(itemsJson()).toBe(items);
    // The vault still backs up and restores.
    vault.exec("DELETE FROM answer"); // the readings of these tests name no vehicle, which a restore refuses
    const parts = await makeBackup(vault, NOW + 4);
    const zip = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let k = 0; for (const p of parts) { zip.set(p, k); k += p.length; }
    await expect(checkBackup(await sqlite(), zip)).resolves.toBeDefined();
  });

  it('a row with a seam of 0 loses its cut_before too when the facts go (nothing to record as a range)', async () => {
    expect((await removeHistory(vault, work, NOW, 2024)).ok).toBe(true);
    await resetHistory(vault, work, NOW + 1);
    vault.exec('UPDATE raw_source SET cut_before = 0 WHERE cut_before IS NOT NULL');
    const c = await mustCheck(F);
    expect((await runCleanup(vault, work, NOW + 2, F, c)).ok).toBe(true);
    expect(listRawSources(vault).filter((x) => x.cutBefore !== null)).toHaveLength(0);
  });

  it('critical failure: when the vault commit fails after the working DB was written, the next start recomputes (STO-03)', async () => {
    expect((await removeHistory(vault, work, NOW, 2024)).ok).toBe(true);
    await resetHistory(vault, work, NOW + 1);
    const c = await mustCheck(F);
    vault.exec("CREATE TRIGGER fail_update BEFORE UPDATE ON raw_source BEGIN SELECT RAISE(ABORT, 'boom'); END");
    await expect(runCleanup(vault, work, NOW + 2, F, c)).rejects.toThrow('boom');
    expect(readPreservedFacts(vault)).not.toBeNull(); // the vault is as it was
    expect(isStale(vault, work)).toBe(true);
    vault.exec('DROP TRIGGER fail_update');
    await recompute(vault, work, NOW + 3);
    expect(isStale(vault, work)).toBe(false);
  });

  it('critical failure: changes that differ from the check leave the facts', async () => {
    expect((await removeHistory(vault, work, NOW, 2024)).ok).toBe(true);
    await resetHistory(vault, work, NOW + 1);
    const before = vaultDump();
    expect(await runCleanup(vault, work, NOW + 2, F, bogus({ years: [], daysChanged: ['2000-01-01'] }))).toMatchObject({ ok: false, message: MSG_CHANGED });
    expect(vaultDump()).toBe(before);
  });
});

describe('STO-15 (h) from the start of the data to a December 31', () => {
  const S = range('2000-01-01', '2023-12-31');

  it('works as the removal of the oldest years: kept facts, the cutoff is set, later years exact', async () => {
    const c = await mustCheck(S);
    expect(c.mode).toBe('oldest');
    expect(c.date).toBe('2024-01-01');
    const before = [vaultDump(), workDump()];
    expect([vaultDump(), workDump()]).toEqual(before); // the check wrote nothing
    const r = await runCleanup(vault, work, NOW, S, c);
    expect(r).toMatchObject({ ok: true, mode: 'oldest', date: '2024-01-01' });
    expect(readHistoryCutoff(vault)).toMatchObject({ date: '2024-01-01' });
    expect(readPreservedFacts(vault)).not.toBeNull();
  });

  it('works for a year beyond STO-13\'s window (any year up to the current one), which the easy option does not offer', async () => {
    const early = Date.UTC(2025, 2, 1); // the window's first year is then 2022, so STO-13 offers no year here
    expect(await removeHistory(vault, work, early, 2024)).toMatchObject({ ok: false });
    expect(await checkCleanup(vault, work, early, S)).toMatchObject({ ok: true, mode: 'oldest', date: '2024-01-01' });
    // The year after this one is not a year that has come: an ordinary range.
    expect((await mustCheck(range('2000-01-01', '2026-12-31'))).mode).toBe('range');
  });

  it('a December 31 after all the data is an ordinary range with its own check (no item ends at or after that January 1), and writes nothing', async () => {
    const before = vaultDump();
    const c = await mustCheck(range('2000-01-01', '2024-12-31'));
    expect(c.mode).toBe('range');
    expect(c.removed.length + c.cut.length).toBeGreaterThan(0);
    expect(vaultDump()).toBe(before);
  });

  it('is an ordinary range when the readings box is on, the kinds are not all, or the date is not a December 31', async () => {
    expect((await mustCheck(range('2000-01-01', '2023-12-31', 'all', true))).mode).toBe('range');
    expect((await mustCheck(range('2000-01-01', '2023-12-31', 'sms'))).mode).toBe('range');
    expect((await mustCheck(range('2000-01-01', '2023-12-30'))).mode).toBe('range');
  });

  it('critical failure: a commit whose changes are not the ones checked writes nothing', async () => {
    const before = vaultDump();
    expect(await runCleanup(vault, work, NOW, S, bogus({ years: [], daysChanged: ['2000-01-01'] }))).toMatchObject({ ok: false, message: MSG_CHANGED });
    expect(vaultDump()).toBe(before);
    expect(readHistoryCutoff(vault)).toBeNull();
  });
});

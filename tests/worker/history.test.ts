// STO-13 (design 0041): removing old history, the history cutoff at import, the reset and what is hidden. Synthetic fixtures only.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { runCutOff } from '../../src/storage/work';
import { localYearStart } from '../../src/core/timelineCompact';
import type { Item } from '../../src/core/segment';
import { pack, unpackText } from '../../src/storage/gzip';
import { addRawSource, listRawSources, migrateVault, putAnswer, readHistoryCutoff, readPreservedFacts } from '../../src/storage/vault';
import { buildQueue, readQueue } from '../../src/worker/queue';
import { checkBackup, digestHex, makeBackup, restoreBackup } from '../../src/storage/backup';
import { exportVault, importVaultFile, loadVaultFile } from '../../src/storage/vaultFile';
import { addSource, finishImport } from '../../src/worker/import';
import { MSG_NEEDS_RECOMPUTE, MSG_WOULD_CHANGE, planHistory, removeHistory, resetHistory } from '../../src/worker/history';
import { recompute } from '../../src/worker/recompute';
import { readWorkDays } from '../../src/worker/days';
import { readSetup } from '../../src/worker/setup';
import { readLog, readReport } from '../../src/worker/report';
import { memoryDb, sqlite } from '../helpers/memoryDb';
import { expand } from '../helpers/dashcamScenario';
import timelineText from '../fixtures/synthetic/STO-13-timeline.json?raw';
import doordashText from '../fixtures/synthetic/STO-13-doordash.csv?raw';
import smsText from '../fixtures/synthetic/STO-13-sms.json?raw';

const TZ = 'America/New_York';
const NOW = Date.UTC(2026, 11, 13, 12); // December 2026: the window's first year C is 2024
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const joinParts = (parts: Uint8Array[]): Uint8Array => { const o = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };
const sha = (c: string): string => c.repeat(64);
const D = (s: string): number => Date.parse(s);
const K = localYearStart(2024, TZ).ms;
// K is inside the long HOME stop that began on Dec 29, so the seam is the start of that work day (STO-13 b), not K.
const T = D('2023-12-29T16:30:00Z');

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
  putAnswer(vault, 'odometer', { id: 'r1', vehicle: 'my-car', at: D('2023-10-01T12:00:00Z'), miles: 1000, source: 'manual', note: '' });
  putAnswer(vault, 'odometer', { id: 'r2', vehicle: 'my-car', at: D('2024-03-01T12:00:00Z'), miles: 1100, source: 'manual', note: '' });
  await recompute(vault, work, NOW);
});

const items = (): Item[] => work.selectValues('SELECT json FROM item ORDER BY seq').map((j) => JSON.parse(j as string) as Item);
const output = (name: string): unknown => JSON.parse(work.selectValue('SELECT json FROM output WHERE name = ?', [name]) as string);
/** What must not change: items from the seam on without the indexes into the run's own facts, and without STO-13's own evidence lines. */
const plainJson = (v: unknown): string => JSON.stringify(v, (k, x) => (k === 'visit' || k === 'activities' ? undefined : Array.isArray(x) ? x.filter((e) => !(e?.rule === 'STO-13' && 'note' in e)) : x));
const vaultDump = (): string => JSON.stringify(['raw_source', 'setting', 'answer', 'history_fact'].map((t) => vault.selectObjects(`SELECT * FROM ${t} ORDER BY 1`)));

describe('STO-13 plan', () => {
  it('lists 2024 with the space it frees, about; and asks for a recompute when the working DB is not current', async () => {
    const plan = await planHistory(vault, work, NOW);
    expect(plan).toMatchObject({ ok: true, cutoff: null, choices: [{ year: 2024, date: '2024-01-01', cut: 3, removed: 0 }] });
    expect(plan.ok && plan.choices[0]!.frees).toBeGreaterThan(0);
    vault.exec({ sql: "UPDATE raw_source SET imported_at = imported_at + 1 WHERE sha256 = ?", bind: [sha('a')] });
    addRawSource(vault, { kind: 'doordash', fileName: 'x.csv', sha256: sha('d'), importedAt: 9, bytes: enc(doordashText) });
    expect(await planHistory(vault, work, NOW)).toEqual({ ok: false, cutoff: null, timeZone: TZ, reason: MSG_NEEDS_RECOMPUTE });
  });
});

describe('STO-13 remove', () => {
  it('cuts the rows, writes the setting and the facts, and every kept item, the registry, the homes and the 2024 report stay the same', async () => {
    const before = { items: items().filter((i) => i.start >= T), registry: output('timeline'), home: output('home'), report: readReport(vault, work).years.find((y) => y.year === 2024) };
    const rows = listRawSources(vault);
    const r = await removeHistory(vault, work, NOW, 2024);
    expect(r).toMatchObject({ ok: true, date: '2024-01-01', removed: [] });
    if (!r.ok) return;
    expect(r.cut.sort()).toEqual(['orders.csv', 'texts.json', 'timeline.json']); // a full Timeline file stored before design 0028 becomes a version-2 copy
    expect(r.freed).toBeGreaterThanOrEqual(0);
    expect(r.status.pending).toBe(false); // STO-16 (h): the removal records the inputs of its own run, with the new preserved facts
    // The rows keep their id, name, file id, import time and order; the seam is stored with each.
    const after = listRawSources(vault);
    expect(after.map((s) => [s.id, s.fileName, s.sha256, s.importedAt])).toEqual(rows.map((s) => [s.id, s.fileName, s.sha256, s.importedAt]));
    expect(after.map((s) => s.cutBefore)).toEqual([T, T, T]);
    expect(await unpackText((vault.selectObject('SELECT * FROM raw_source WHERE sha256 = ?', [sha('b')]) as never as Parameters<typeof unpackText>[0]))).toContain('Store A');
    expect(readHistoryCutoff(vault)).toEqual({ date: '2024-01-01', at: T, removedAt: NOW });
    const facts = readPreservedFacts(vault)!;
    expect(facts.at).toBe(T);
    expect(facts.files.map((f) => f.fileName).sort()).toEqual(['orders.csv', 'texts.json', 'timeline.json']);
    expect(facts.pickups.length).toBeGreaterThan(0);
    // The results of the years kept.
    expect(plainJson(items().filter((i) => i.start >= T))).toBe(plainJson(before.items));
    expect(plainJson(output('timeline'))).toBe(plainJson(before.registry));
    expect(plainJson(output('home'))).toBe(plainJson(before.home));
    expect(plainJson(readReport(vault, work).years.find((y) => y.year === 2024))).toBe(plainJson(before.report));
    // Nothing is left cut off, and the next plan has nothing left to offer.
    expect(runCutOff(work)).toBe(false);
    expect(await planHistory(vault, work, NOW)).toMatchObject({ ok: true, cutoff: { date: '2024-01-01' }, choices: [] });
  });

  it('critical failure: a difference in the years kept removes nothing and leaves the vault byte for byte as it was', async () => {
    const before = vaultDump();
    const r = await removeHistory(vault, work, NOW, 2024, { afterCutRun: (x) => ({ ...x, items: x.items.slice(0, -2) }) });
    expect(r).toMatchObject({ ok: false, message: MSG_WOULD_CHANGE });
    expect(vaultDump()).toBe(before);
    expect(runCutOff(work)).toBe(false);
    expect((await planHistory(vault, work, NOW)).ok).toBe(true); // the working DB is still the old, current one
  });

  it('critical failure: a throw before the vault transaction leaves every row', async () => {
    const before = vaultDump();
    await expect(removeHistory(vault, work, NOW, 2024, { afterCutRun: () => { throw new Error('boom'); } })).rejects.toThrow('boom');
    expect(vaultDump()).toBe(before);
    expect(runCutOff(work)).toBe(false);
  });

  it('refuses a year that is not offered', async () => {
    expect(await removeHistory(vault, work, NOW, 2026)).toMatchObject({ ok: false });
    expect(await removeHistory(vault, work, NOW, 2023)).toMatchObject({ ok: false });
    expect(readHistoryCutoff(vault)).toBeNull();
  });
});

describe('STO-13 out of history, reset and the cutoff at import', () => {
  it('the report and the IRS log list no year before the cutoff and say so; the queue hides items before it', async () => {
    expect(readReport(vault, work).years.map((y) => y.year)).toContain(2023);
    const allDays = readWorkDays(vault, work);
    expect(allDays.days.some((d) => d.date < '2024-01-01')).toBe(true);
    await removeHistory(vault, work, NOW, 2024);
    // Kirill (issue #178): days and weeks whose work day ends before the cutoff are not listed.
    const left = readWorkDays(vault, work);
    expect(left.days.length).toBeGreaterThan(0);
    expect(left.days.length).toBeLessThan(allDays.days.length);
    expect(left.weeks.flatMap((w) => w.keys).sort()).toEqual(left.days.map((d) => d.key).sort());
    expect(readWorkDays(vault, work, undefined, false).days.length).toBeGreaterThanOrEqual(left.days.length);
    const rep = readReport(vault, work);
    expect(rep.years.map((y) => y.year)).not.toContain(2023);
    expect(rep.history).toMatchObject({ date: '2024-01-01' });
    expect(readLog(vault, work, 2023)).toMatchObject({ log: null, history: { date: '2024-01-01' } });
    expect(readLog(vault, work, 2024).log).not.toBeNull();
    // Two review items, one on each side of K: only the later one is listed; counts follow the list.
    expect(readQueue(vault, work).items.every((i) => i.key.end >= K)).toBe(true);
    const base = { computedAt: 1, timeZone: TZ, items: [] as Item[], others: [], homeEvidence: [], days: [], weeks: [], stored: [], sources: new Map(), vehicles: [], periods: [] };
    const reviewsAt = (start: number, historyFrom?: number) => buildQueue({ ...base, others: [{ rule: 'LOC-01', question: 'q', key: { start, end: start + 1 } }], ...(historyFrom === undefined ? {} : { historyFrom }) }).items.length;
    expect(reviewsAt(K - 1000)).toBe(1);
    expect(reviewsAt(K - 1000, K)).toBe(0);
    expect(reviewsAt(K + 1000, K)).toBe(1);
  });

  it('R4: the day and week lists hide a work day that ends before the cutoff, and a week left with no day', async () => {
    const before = readWorkDays(vault, work);
    const oldDays = before.days.filter((d) => d.date < '2024-01-01').map((d) => d.key);
    expect(oldDays.length).toBeGreaterThan(0);
    await removeHistory(vault, work, NOW, 2024);
    const after = readWorkDays(vault, work);
    for (const k of oldDays) expect(after.days.map((d) => d.key)).not.toContain(k);
    expect(after.days.every((d) => d.date >= '2023-12-29')).toBe(true);
    expect(after.weeks.every((w) => w.keys.length > 0 && w.keys.every((k) => after.days.some((d) => d.key === k)))).toBe(true);
    const gone = before.weeks.filter((w) => w.keys.every((k) => oldDays.includes(k))).map((w) => w.week);
    for (const w of gone) expect(after.weeks.map((x) => x.week)).not.toContain(w);
    // The queue's week list follows.
    for (const w of gone) expect(readQueue(vault, work).weeks.map((x) => x.week)).not.toContain(w);
  });

  it('a reset deletes the setting only; the facts and their seam stay, and old data can be imported again (refill)', async () => {
    await removeHistory(vault, work, NOW, 2024);
    expect(readSetup(vault, work).history).toMatchObject({ date: '2024-01-01' }); // the settings screen reads it from the setup index (P2-9)
    const facts = readPreservedFacts(vault);
    // While the cutoff holds, an old DoorDash file is refused and a mixed one is cut.
    const old = 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n2023-11-03 15:10:00,2023-11-03 15:25:00,2023-11-03 16:02:00,Store A,2,1500,Order Delivered\n';
    expect(await addSource(vault, 'old.csv', new Blob([old]), NOW)).toEqual({ fileName: 'old.csv', outcome: 'refused', reason: 'Every part of this file is older than your history cutoff, 2024-01-01. Nothing was stored.' });
    const mixed = `${old}2024-01-05 15:10:00,2024-01-05 15:25:00,2024-01-05 16:02:00,Store A,2,1500,Order Delivered\n`;
    expect(await addSource(vault, 'mixed.csv', new Blob([mixed]), NOW)).toMatchObject({ outcome: 'added', keptFrom: '2024-01-01' });
    const mixedRow = vault.selectObject('SELECT * FROM raw_source WHERE file_name = ?', ['mixed.csv'])!;
    expect(mixedRow.cut_before).toBe(K);
    expect(await unpackText(mixedRow as never)).not.toContain('2023-11-03');
    expect(await unpackText(mixedRow as never)).toContain('2024-01-05');
    // Re-importing the cut file while the cutoff holds is "already imported".
    expect(await addSource(vault, 'mixed.csv', new Blob([mixed]), NOW)).toMatchObject({ outcome: 'already' });
    // The reset.
    await resetHistory(vault, work, NOW + 1);
    expect(readHistoryCutoff(vault)).toBeNull();
    expect(readSetup(vault, work).history).toBeNull();
    expect(readPreservedFacts(vault)).toEqual(facts);
    const ids = listRawSources(vault).map((s) => [s.id, s.fileName, s.importedAt]);
    const refilled = await addSource(vault, 'mixed.csv', new Blob([mixed]), NOW + 2);
    expect(refilled).toMatchObject({ outcome: 'refilled', kind: 'doordash' });
    expect(listRawSources(vault).map((s) => [s.id, s.fileName, s.importedAt])).toEqual(ids);
    const back = vault.selectObject('SELECT * FROM raw_source WHERE file_name = ?', ['mixed.csv'])!;
    expect(back.cut_before).toBeNull();
    expect(await unpackText(back as never)).toBe(mixed);
    await finishImport(vault, work, NOW + 3);
    expect(readPreservedFacts(vault)).toEqual(facts); // still standing in for what is before the seam
  });

  it('a refill never stores less than the row holds: with the window moved on, the same Timeline export is already imported (P0)', async () => {
    // The same export, stored whole earlier (before the window moved) under its real id.
    vault.exec({ sql: 'DELETE FROM raw_source WHERE kind = ?', bind: ['timeline'] });
    const doc = JSON.parse(timelineText) as { semanticSegments: unknown[] };
    doc.semanticSegments.push({ startTime: '2025-06-01T10:00:00Z', endTime: '2025-06-01T11:00:00Z', visit: { topCandidate: { placeId: 'q', semanticType: 'UNKNOWN', placeLocation: { latLng: '10.0000°, 20.0000°' } } } });
    const text = JSON.stringify(doc); // data from 2025 on too, so a read in 2027 (window from 2025) is not wholly old
    await add('timeline', 'timeline.json', await digestHex(enc(text)), text, 1);
    await recompute(vault, work, NOW);
    const res = await removeHistory(vault, work, NOW, 2024);
    expect(res.ok ? '' : res.message).toBe('');
    const held = vault.selectObject("SELECT * FROM raw_source WHERE kind = 'timeline'")!;
    expect(held.cut_before).not.toBeNull();
    const heldText = await unpackText(held as never);
    await resetHistory(vault, work, NOW + 1);
    const AUG_2027 = Date.UTC(2027, 7, 1, 12); // the window now starts in 2025, later than the row's start
    expect(await addSource(vault, 'timeline.json', new Blob([text]), AUG_2027)).toMatchObject({ outcome: 'already' });
    const after = vault.selectObject("SELECT * FROM raw_source WHERE kind = 'timeline'")!;
    expect(after.cut_before).toBe(held.cut_before);
    expect(await unpackText(after as never)).toBe(heldText);
  });

  it('a Timeline export keeps from the later of the window and the cutoff', async () => {
    vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('historyCutoff', ?)", bind: [JSON.stringify({ date: '2025-01-01', at: D('2025-01-01T05:00:00Z'), removedAt: NOW })] });
    const seg = (start: string, end: string) => ({ startTime: start, endTime: end, visit: { topCandidate: { placeId: 'p', semanticType: 'UNKNOWN', placeLocation: { latLng: '10.0000°, 20.0000°' } } } });
    const file = JSON.stringify({ semanticSegments: [seg('2024-06-01T10:00:00Z', '2024-06-01T11:00:00Z'), seg('2025-06-01T10:00:00Z', '2025-06-01T11:00:00Z')] });
    expect(await addSource(vault, 'export.json', new Blob([file]), NOW)).toMatchObject({ outcome: 'added', kind: 'timeline', keptFrom: '2025-01-01', dropped: 1 });
    const older = JSON.stringify({ semanticSegments: [seg('2024-06-01T10:00:00Z', '2024-06-01T11:00:00Z')] });
    expect(await addSource(vault, 'older.json', new Blob([older]), NOW)).toMatchObject({ outcome: 'refused', reason: expect.stringContaining('older than your history cutoff, 2025-01-01') });
  });
});

describe('STO-13 a dashcam file is cut at the cutoff after the run that learns its times', () => {
  it('a new file with fixes before the cutoff is cut (line numbers stay) and the run repeats before STO-09 picks candidates', async () => {
    const x = expand({ segments: [{ utc: '2024-01-01T01:00:00Z', seconds: 14_000, offsetSec: 28_800 }] });
    const signals = x.timeline.map((p) => ({ position: { LatLng: `${p.lat}°, ${p.lng}°`, timestamp: new Date(p.time).toISOString(), accuracyMeters: 5, source: 'GPS' } }));
    const seg = { startTime: '2024-01-01T00:00:00Z', endTime: '2024-01-01T01:00:00Z', visit: { topCandidate: { placeId: 'p', semanticType: 'HOME', placeLocation: { latLng: '10.0000°, 20.0000°' } } } };
    vault.exec({ sql: 'DELETE FROM raw_source' });
    vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('historyCutoff', ?)", bind: [JSON.stringify({ date: '2024-01-01', at: K, removedAt: NOW })] });
    await add('timeline', 'positions.json', sha('e'), JSON.stringify({ semanticSegments: [seg], rawSignals: signals }), 1);
    await recompute(vault, work, NOW);
    const text = x.files[0]!;
    expect(await addSource(vault, 'cam.txt', new Blob([text]), NOW)).toMatchObject({ outcome: 'added', kind: 'dashcam' });
    const summary = await finishImport(vault, work, NOW + 1);
    expect(summary.cutAtCutoff.cut.map((f) => f.fileName)).toEqual(['cam.txt']);
    const row = vault.selectObject('SELECT * FROM raw_source WHERE file_name = ?', ['cam.txt'])!;
    expect(row.cut_before).toBe(K);
    const cut = await unpackText(row as never);
    expect(cut.split('\n').length).toBe(text.split('\n').length);
    expect(cut.split('\n').filter((l) => l !== '').length).toBeLessThan(text.split('\n').length - 9000);
    expect(runCutOff(work)).toBe(false);
  });

  it('P3: with no list of the last run nothing can be told from a new file, so no dashcam file is cut', async () => {
    const x = expand({ segments: [{ utc: '2024-01-01T01:00:00Z', seconds: 14_000, offsetSec: 28_800 }] });
    vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('historyCutoff', ?)", bind: [JSON.stringify({ date: '2024-01-01', at: K, removedAt: NOW })] });
    expect(await addSource(vault, 'cam.txt', new Blob([x.files[0]!]), NOW)).toMatchObject({ outcome: 'added' });
    work.exec("DELETE FROM meta WHERE key = 'sources'");
    const summary = await finishImport(vault, work, NOW + 1);
    expect(summary.cutAtCutoff).toEqual({ cut: [], removed: [] });
    expect(vault.selectValue('SELECT cut_before FROM raw_source WHERE file_name = ?', ['cam.txt'])).toBeNull();
  });
});

describe('STO-13 a removal that cuts a dashcam file', () => {
  it('cuts its prefix at the seam, keeps its line numbers and its clock, and the safety check passes', async () => {
    const x = expand({ segments: [{ utc: '2024-01-01T01:00:00Z', seconds: 14_000, offsetSec: 28_800 }] });
    const signals = x.timeline.map((p) => ({ position: { LatLng: `${p.lat}°, ${p.lng}°`, timestamp: new Date(p.time).toISOString(), accuracyMeters: 5, source: 'GPS' } }));
    const visit = (startTime: string, endTime: string, semanticType: string) => ({ startTime, endTime, visit: { topCandidate: { placeId: 'p', semanticType, placeLocation: { latLng: '10.0000°, 20.0000°' } } } });
    const timeline = JSON.stringify({ semanticSegments: [visit('2023-12-20T10:00:00Z', '2023-12-20T11:00:00Z', 'HOME'), visit('2024-01-01T00:00:00Z', '2024-01-01T01:00:00Z', 'HOME')], rawSignals: signals });
    vault.exec('DELETE FROM raw_source; DELETE FROM answer');
    await add('timeline', 'positions.json', sha('e'), timeline, 1);
    const camId = await digestHex(enc(x.files[0]!));
    expect(await addSource(vault, 'cam.txt', new Blob([x.files[0]!]), NOW)).toMatchObject({ outcome: 'added', kind: 'dashcam' });
    await recompute(vault, work, NOW);
    expect(work.selectValue('SELECT count(*) FROM item')).toBeGreaterThan(0);
    const before = vault.selectObject('SELECT * FROM raw_source WHERE file_name = ?', ['cam.txt'])!;
    const res = await removeHistory(vault, work, NOW, 2024);
    expect(res.ok ? '' : res.message).toBe('');
    const row = vault.selectObject('SELECT * FROM raw_source WHERE file_name = ?', ['cam.txt'])!;
    expect(row.cut_before).not.toBeNull();
    expect(row.id).toBe(before.id);
    const whole = await unpackText(before as never), cut = await unpackText(row as never);
    expect(cut.split('\n').length).toBe(whole.split('\n').length);
    expect(cut.split('\n').filter((l) => l !== '').length).toBeLessThan(whole.split('\n').length - 5000);
    expect(readPreservedFacts(vault)!.files.map((f) => f.fileId)).toContain(camId);
    expect(runCutOff(work)).toBe(false);
  });
});

describe('STO-13 a second removal at an earlier seam', () => {
  it('R2: remove 2024, reset, import again, remove 2024 at a seam below the facts\' seam: the vault export and the backup import again', async () => {
    // The orders again under their real id, so that the re-import refills the cut row.
    vault.exec("DELETE FROM raw_source WHERE kind = 'doordash'");
    await add('doordash', 'orders.csv', await digestHex(enc(doordashText)), doordashText, 2);
    await recompute(vault, work, NOW);
    const first = await removeHistory(vault, work, NOW, 2024);
    expect(first.ok ? '' : first.message).toBe('');
    const seam = readPreservedFacts(vault)!.at;
    // A seam the facts hold that is later than the one the next removal finds (as after an earlier removal at another seam).
    vault.exec({ sql: "UPDATE history_fact SET json = json_set(json, '$.at', json_extract(json, '$.at') + 366 * 86400000) WHERE kind = 'file'" });
    await resetHistory(vault, work, NOW + 1);
    expect(await addSource(vault, 'orders.csv', new Blob([doordashText]), NOW + 2)).toMatchObject({ outcome: 'refilled' });
    await finishImport(vault, work, NOW + 3);
    const second = await removeHistory(vault, work, NOW + 4, 2024);
    expect(second.ok ? '' : second.message).toBe('');
    const facts = readPreservedFacts(vault)!, cutoff = readHistoryCutoff(vault)!;
    expect(facts.at).toBe(seam + 366 * 86_400_000); // a lower seam keeps the older facts and their seam
    expect(cutoff.at).toBe(seam); // the cutoff records this removal's own seam, below the facts' seam
    vault.exec("DELETE FROM answer WHERE kind = 'odometer'"); // the fixture's readings name a vehicle that has no record
    const s3 = await sqlite();
    const target = await memoryDb();
    migrateVault(target);
    expect(importVaultFile(target, loadVaultFile(s3, enc(exportVault(vault, NOW + 5)), NOW + 6), NOW + 6, false)).toBeNull();
    expect(readPreservedFacts(target)).toEqual(facts);
    const back = await memoryDb();
    migrateVault(back);
    restoreBackup(back, await checkBackup(s3, joinParts(await makeBackup(vault, NOW + 5))), NOW + 6, true);
    expect(readHistoryCutoff(back)).toEqual(cutoff);
  });

  it('R1: remove, import a mixed DoorDash file (cut at K), reset, back up and restore', async () => {
    await removeHistory(vault, work, NOW, 2024);
    const old = '2023-11-03 15:10:00,2023-11-03 15:25:00,2023-11-03 16:02:00,Store A,2,1500,Order Delivered';
    const mixed = `ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n${old}\n2024-01-05 15:10:00,2024-01-05 15:25:00,2024-01-05 16:02:00,Store A,2,1500,Order Delivered\n`;
    expect(await addSource(vault, 'mixed.csv', new Blob([mixed]), NOW)).toMatchObject({ outcome: 'added', keptFrom: '2024-01-01' });
    await resetHistory(vault, work, NOW + 1);
    vault.exec("DELETE FROM answer WHERE kind = 'odometer'"); // the fixture's readings name a vehicle that has no record
    const s3 = await sqlite();
    const target = await memoryDb();
    migrateVault(target);
    restoreBackup(target, await checkBackup(s3, joinParts(await makeBackup(vault, NOW + 2))), NOW + 3, true);
    expect(target.selectValue('SELECT cut_before FROM raw_source WHERE file_name = ?', ['mixed.csv'])).toBe(K);
  });
});

// LOC-07 end to end (design 0065): synthetic files through "Import files", the queue, the day view and the answers.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrateVault, readAnswers, VAULT_MIGRATIONS, addRawSource } from '../../src/storage/vault';
import { unpackText } from '../../src/storage/gzip';
import type { Item } from '../../src/core/segment';
import { readWorkDay, readWorkDays, stopAnswerRows } from '../../src/worker/days';
import { finishImport, importPicked } from '../../src/worker/import';
import { applyAnswer, readQueue } from '../../src/worker/queue';
import { recompute } from '../../src/worker/recompute';
import { exportVault, loadVaultFile } from '../../src/storage/vaultFile';
import { memoryDb, sqlite } from '../helpers/memoryDb';
import { readRawSources } from '../helpers/rawSources';

const NOW = Date.UTC(2032, 1, 1, 12);
const iso = (h: number, m = 0): string => new Date(Date.UTC(2032, 0, 5, h, m)).toISOString();
const ll = (lat: number): string => `${lat}°, -40.0°`;
const visit = (from: string, to: string, lat: number) => ({ startTime: from, endTime: to, visit: { topCandidate: { placeLocation: { latLng: ll(lat) } } } });
const drive = (from: string, to: string, a: number, b: number) => ({
  startTime: from, endTime: to,
  activity: { start: { latLng: ll(a) }, end: { latLng: ll(b) }, distanceMeters: Math.round(Math.abs(b - a) * 111_195), topCandidate: { type: 'IN_PASSENGER_VEHICLE' } },
});
const path = (from: number, a: number, b: number) => ({
  startTime: iso(from), endTime: iso(from + 1),
  timelinePath: [0, 4, 8, 12, 16, 20].map((m) => ({ point: ll(a + (b - a) * m / 20), time: iso(from, m) })),
});
// 8:00 stop, drive, 9:00 stop of 6 min, drive, 10:00 stop, then a 20-min drive at 11:00 and a last stop.
const TIMELINE = JSON.stringify({ semanticSegments: [
  visit(iso(7), iso(8, 40), 10), drive(iso(8, 40), iso(9), 10, 10.1), visit(iso(9), iso(9, 6), 10.1), drive(iso(9, 6), iso(9, 30), 10.1, 10.2),
  visit(iso(9, 30), iso(11), 10.2), path(11, 10.2, 10.3), drive(iso(11), iso(11, 20), 10.2, 10.3), visit(iso(11, 20), iso(13), 10.3),
] });
const entry = (time: string, amount: string, lat: number): string =>
  `<div class="outer-cell"><p class="mdl-typography--title">Google Pay<br></p><div>Used Google Pay to attempt contactless payment at a place<br>${time}<br></div>`
  + `<div><b>Locations:</b><br>At <a href="https://www.google.com/maps/search/?api=1&amp;query=${lat},-40.0">this place</a><br><b>Details:</b><br>Estimated amount: ${amount} $<br></div></div>`;
// The default time zone is America/New_York: 4:03 AM EST is 9:03 UTC, 6:10 AM is 11:10 UTC.
const GPAY = `<html><body>${entry('Jan 5, 2032, 4:03:00 AM EST', '75,00', 10.1007)}${entry('Jan 5, 2032, 6:10:00 AM EST', '2,00', 10.25)}</body></html>`;
const CARD = 'Date,Description,Amount,Extended Details,Appears On Your Statement As,Address,City/State,Zip Code,Country,Reference,Category\n'
  + '01/05/2032,IMAGINARY FUEL,42.17,,IMAGINARY FUEL,1 NOWHERE ST,SPRINGFIELD XX,00000,NOWHERE,R1,Transportation-Fuel\n'
  + '01/05/2032,PRETEND GROCER,12.34,,PRETEND GROCER,2 NOWHERE ST,SPRINGFIELD XX,00000,NOWHERE,R2,Groceries\n';

let vault: Database, work: Database;
const add = async (files: [string, string][]) => {
  const out = [];
  for (const [name, text] of files) out.push(...await importPicked(vault, name, new Blob([text]), NOW));
  await finishImport(vault, work, NOW);
  return out;
};
beforeEach(async () => {
  vault = await memoryDb(); work = await memoryDb();
  migrateVault(vault);
});
const queue = () => readQueue(vault, work, NOW);
const items = () => work.selectValues('SELECT json FROM item ORDER BY seq').map((j) => JSON.parse(j as string) as { kind: string; category?: { value: string } | null; distance?: { value: number } | null });
const answer = async (label: string) => {
  const q = queue();
  const offer = q.items.find((i) => i.rule === 'LOC-07')!.offers.find((o) => o.label === label)!;
  await applyAnswer(vault, work, NOW, () => 'id', { computedAt: q.computedAt, put: [{ kind: offer.kind, value: offer.value }], remove: [] });
};

describe('LOC-07 through the app', () => {
  it('imports both files as filtered copies; marks, suggests and asks, changing no category or distance', async () => {
    await add([['t.json', TIMELINE]]);
    const plain = items();
    const lines = await add([['a.csv', CARD], ['b.html', GPAY]]);
    expect(lines).toMatchObject([{ outcome: 'added', kind: 'card', dropped: 1 }, { outcome: 'added', kind: 'gpay', dropped: 0 }]);
    for (const row of readRawSources(vault).slice(1)) expect(await unpackText(row)).not.toMatch(/NOWHERE|GROCER|<html|Google/);
    expect(items()).toEqual(plain);
    const q = queue().items;
    const gas = q.find((i) => i.rule === 'LOC-04')!;
    expect(gas.seq).toBe(2);
    // Step 5: one row, two payments on its date: neither is paired.
    const notes = gas.evidence.filter((e) => e.rule === 'LOC-07').map((e) => e.note).join();
    expect(notes).toContain('could be any of 2 payments');
    expect(notes).toContain('confidence 0.7)');
    const asked = q.find((i) => i.rule === 'LOC-07')!;
    expect(asked).toMatchObject({ seq: 5, question: 'You paid for fuel at 06:10, during this drive. Did you stop for gas there?', approve: null });
    const index = readWorkDays(vault, work);
    const day = index.days[0]!;
    expect(readWorkDay(vault, work, { computedAt: index.computedAt, first: day.first, last: day.last })!.fuel.map((f) => [f.seq, f.atStop, f.row?.merchant ?? null]))
      .toEqual([[2, true, null], [5, false, null]]);
  });
  it('pairs a row with the only payment of its date', async () => {
    await add([['t.json', TIMELINE], ['a.csv', CARD], ['b.html', `<html><body>${entry('Jan 5, 2032, 4:03:00 AM EST', '75,00', 10.1007)}</body></html>`]]);
    const notes = queue().items.find((i) => i.rule === 'LOC-04')!.evidence.map((e) => e.note).join();
    expect(notes).toContain('IMAGINARY FUEL');
    expect(notes).toContain('confidence 0.9');
  });
  it('"Add a gas station stop" splits the drive on the next run and is exportable', async () => {
    await add([['t.json', TIMELINE], ['b.html', GPAY]]);
    const before = items();
    await answer('Yes, add the stop (splits this drive in two)');
    expect(queue().items.find((i) => i.rule === 'LOC-07')!.answered).not.toBeNull();
    await recompute(vault, work, NOW);
    expect(items()).toHaveLength(before.length + 2);
    const index = readWorkDays(vault, work), day = index.days[0]!;
    const view = readWorkDay(vault, work, { computedAt: index.computedAt, first: day.first, last: day.last })!;
    expect(view.undoRows[6]).toMatchObject([{ kind: 'gas' }]); // "Refueling" on the added stop's row, with Undo (STO-02)
    const [whole, parts] = [before[5]!.distance!.value, items()[5]!.distance!.value + items()[7]!.distance!.value];
    expect(parts).toBeCloseTo(whole, 0); // DIST-05
    expect(queue().items.filter((i) => i.rule === 'LOC-07')).toEqual([]);
    loadVaultFile(await sqlite(), new TextEncoder().encode(exportVault(vault, NOW)), NOW).close(); // STO-06 accepts the `tap` mark
  });
  it('the row of an added stop offers no "What was this stop?" answers that would replace it', () => {
    const stop = (source: string) => ({ kind: 'stop', start: 1, end: 1, position: { value: { lat: 1, lng: 1 }, source }, evidence: [{ rule: 'CAN-07' }] });
    const rows = (source: string) => stopAnswerRows([], [{ kind: 'trip', mode: 'drive', start: 0, end: 1 }, stop(source)] as unknown as Item[], 0, 'UTC');
    expect(rows('dashcam_fix')[1]!.offers).toHaveLength(4);
    expect(rows('fuel_tap')).toEqual({});
  });
  it('"No" closes the question and changes nothing', async () => {
    await add([['t.json', TIMELINE], ['b.html', GPAY]]);
    const before = items();
    await answer('No, leave the drive as it is');
    await recompute(vault, work, NOW);
    expect(items()).toEqual(before);
    expect(queue().items.filter((i) => i.rule === 'LOC-07')).toEqual([]);
    expect(readAnswers(vault, ['kept'])).toHaveLength(1);
  });
  it('STO-04: the vault migration keeps the stored rows and accepts the new kinds', async () => {
    const old = await memoryDb();
    migrateVault(old, VAULT_MIGRATIONS.slice(0, 6));
    const row = { fileName: 'x', importedAt: 1, bytes: new Uint8Array([1]) };
    addRawSource(old, { ...row, kind: 'sms', sha256: 'a'.repeat(64) });
    expect(() => addRawSource(old, { ...row, kind: 'card', sha256: 'b'.repeat(64) })).not.toThrow(); // INSERT OR IGNORE: not stored
    expect(readRawSources(old)).toHaveLength(1);
    migrateVault(old);
    addRawSource(old, { ...row, kind: 'gpay', sha256: 'c'.repeat(64) });
    expect(readRawSources(old).map((r) => r.kind)).toEqual(['sms', 'gpay']);
  });
});

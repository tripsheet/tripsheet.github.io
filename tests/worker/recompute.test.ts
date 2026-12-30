import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Item } from '../../src/core/items';
import { NO_ANSWERS, PIPELINE_VERSION, runPipeline } from '../../src/core/pipeline';
import { parseDoorDash } from '../../src/core/doordash';
import { checkTimeline } from '../../src/core/segment';
import { parseTimeline } from '../../src/core/timeline';
import { supersededCandidates } from '../../src/core/supersede';
import { createTimelineCompactor, positionsOnlyCopy } from '../../src/core/timelineCompact';
import { unpackText } from '../../src/storage/gzip';
import { addRawSource, migrateVault, putAnswer } from '../../src/storage/vault';
import { runCutOff, startRun, writeWork } from '../../src/storage/work';
import { makeBackup } from '../../src/storage/backup';
import { parseDashcam } from '../../src/core/dashcam';
import { expand } from '../helpers/dashcamScenario';
import { importFile } from '../../src/worker/transfer';
import { computerOf, isStale, load, recompute, recomputeAfterImport, startStorage } from '../../src/worker/recompute';
import { memoryDb, sqlite } from '../helpers/memoryDb';
import orders from '../fixtures/synthetic/SRC-03-normal.csv?raw';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';
import weekA from '../fixtures/synthetic/STO-09-week-a.json?raw';
import weekB from '../fixtures/synthetic/STO-09-week-b.json?raw';
import posOlder from '../fixtures/synthetic/SRC-07-positions-older.json?raw';
import posNewer from '../fixtures/synthetic/SRC-07-positions-newer.json?raw';
import fewVotes from '../fixtures/synthetic/SRC-06-few-votes.json';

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
  it('STO-02 answer survives recompute: the answered trip is personal, also after a version change', async () => {
    addFixtures();
    await startStorage(vault, work, 1000);
    const trip = storedItems().find((i) => i.kind === 'trip' && i.mode === 'drive');
    if (!trip) throw new Error('fixture has no drive trip');
    putAnswer(vault, 'categories', { start: trip.start, end: trip.end, category: 'personal' });
    const answerRow = vault.selectObjects('SELECT * FROM answer');

    await recompute(vault, work, 2000);
    const after = storedItems().find((i) => i.kind === 'trip' && i.start === trip.start);
    expect(after?.kind === 'trip' && after.category).toMatchObject({ value: 'personal', confidence: 1 });
    expect(after?.kind === 'trip' && after.category?.evidence.map((e) => e.rule)).toContain('CLS-13');

    work.exec({ sql: "UPDATE meta SET value = '0' WHERE key = 'pipeline_version'" });
    await startStorage(vault, work, 3000);
    expect(meta('computed_at')).toBe('3000');
    expect(meta('pipeline_version')).toBe(String(PIPELINE_VERSION));
    const again = storedItems().find((i) => i.kind === 'trip' && i.start === trip.start);
    expect(again?.kind === 'trip' && again.category?.value).toBe('personal');
    expect(vault.selectObjects('SELECT * FROM answer')).toEqual(answerRow);
    expect(checkTimeline(storedItems())).toEqual([]);
  });

  it('STO-03 current version: startStorage does not recompute', async () => {
    addFixtures();
    await startStorage(vault, work, 1000);
    await startStorage(vault, work, 2000);
    expect(meta('computed_at')).toBe('1000');
  });

  it('STO-03 reset drops everything: a stray table is gone and the version is current', async () => {
    work.exec("CREATE TABLE stray (x INTEGER); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('pipeline_version', '0')");
    await startStorage(vault, work, 1000);
    expect(work.selectValues("SELECT name FROM sqlite_master WHERE name = 'stray'")).toEqual([]);
    expect(meta('pipeline_version')).toBe(String(PIPELINE_VERSION));
  });

  it('STO-03 empty vault: zero items and the meta are written', async () => {
    const status = await startStorage(vault, work, 1000);
    expect(storedItems()).toEqual([]);
    expect(status).toMatchObject({ stops: 0, trips: 0, rawSources: 0, computedVersion: PIPELINE_VERSION, computedAt: 1000 });
  });

  it('STO-03 failed run keeps the previous working DB', async () => {
    addFixtures();
    await startStorage(vault, work, 1000);
    // A label answer that is not a label makes the pipeline throw.
    vault.exec({ sql: "INSERT INTO answer (kind, key, json) VALUES ('labels', 'x', ?)", bind: [JSON.stringify({ id: 'x', kind: 'home' })] });
    await expect(recompute(vault, work, 2000)).rejects.toThrow();
    expect(meta('computed_at')).toBe('1000');
    expect(storedItems().length).toBeGreaterThan(0);
  });

  it('STO-11 a run that throws leaves no cut-off mark, so the next start recomputes as usual', async () => {
    addFixtures();
    await startStorage(vault, work, 1000);
    vault.exec({ sql: "INSERT INTO answer (kind, key, json) VALUES ('labels', 'x', ?)", bind: [JSON.stringify({ id: 'x', kind: 'home' })] });
    await expect(recompute(vault, work, 2000)).rejects.toThrow();
    expect(runCutOff(work)).toBe(false);
  });

  it('STO-11 a cut-off run is not restarted at startup; Recompute from scratch clears the mark', async () => {
    addFixtures();
    await startStorage(vault, work, 1000);
    work.exec({ sql: "UPDATE meta SET value = '0' WHERE key = 'pipeline_version'" }); // stale: startup would recompute
    startRun(work, 2000); // the tab was killed here, before the run ended
    expect((await startStorage(vault, work, 3000)).runCutOff).toBe(true);
    expect((await startStorage(vault, work, 4000)).runCutOff).toBe(true); // also at every later start
    expect(meta('computed_at')).toBe('1000');
    expect((await recompute(vault, work, 5000)).runCutOff).toBe(false);
    await startStorage(vault, work, 6000);
    expect(meta('computed_at')).toBe('5000');
  });

  it('STO-01 rejected file: listed with the reason, the other files still run', async () => {
    addFixtures();
    addRawSource(vault, { kind: 'timeline', fileName: 'bad.json', sha256: sha('c'), importedAt: 3, bytes: enc('not json') });
    const status = await startStorage(vault, work, 1000);
    expect(status.rejected).toBe(1);
    const list = JSON.parse(work.selectValue("SELECT json FROM output WHERE name = 'rejected'") as string);
    expect(list).toEqual([{ sha256: sha('c'), fileName: 'bad.json', reason: 'The file is not valid JSON.' }]);
    expect(status.trips).toBeGreaterThan(0);
  });

  it('round trip: stored items deep-equal the pipeline items', async () => {
    addFixtures();
    await startStorage(vault, work, 1000);
    const t = parseTimeline(TL, day);
    const d = parseDoorDash(DD, orders);
    if (!t.ok || !d.ok) throw new Error('fixture does not parse');
    const direct = runPipeline({
      timeline: [t.file], doordash: [d.file], dashcam: [], sms: [],
      given: { timeZone: 'UTC', labels: [], flexMarks: [] }, answers: NO_ANSWERS,
    });
    expect(storedItems()).toEqual(direct.items);
  });

  it('STO-03 write fails after the drops: the previous tables, items and computed_at are intact', async () => {
    addFixtures();
    await startStorage(vault, work, 1000);
    const before = storedItems();
    const t = parseTimeline(TL, day);
    if (!t.ok) throw new Error('fixture does not parse');
    const result = runPipeline({
      timeline: [t.file], doordash: [], dashcam: [], sms: [],
      given: { timeZone: 'UTC', labels: [], flexMarks: [] }, answers: NO_ANSWERS,
    });
    // 1.5 cannot go into the STRICT INTEGER start_ms column, so the insert throws after the DROPs.
    const bad = { ...result, items: result.items.map((i, n) => (n === 1 ? { ...i, start: 1.5 } : i)) };
    expect(() => writeWork(work, bad, [], PIPELINE_VERSION, 2000, [], new Map())).toThrow();
    expect(meta('computed_at')).toBe('1000');
    expect(storedItems()).toEqual(before);
    expect(work.selectValues("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).toEqual(['item', 'meta', 'output', 'road', 'track']);
  });

  it('STO-01 not UTF-8: a file that does not decode is listed with a fixed reason and the rest run', async () => {
    addFixtures();
    addRawSource(vault, { kind: 'doordash', fileName: 'bin.csv', sha256: sha('d'), importedAt: 3, bytes: Uint8Array.of(0xff, 0xfe, 0x00, 0x80) });
    // A plain row, read as before STO-12 (a startup pass would compress it first; see the damaged-row test).
    const status = await recompute(vault, work, 1000);
    expect(status.rejected).toBe(1);
    expect(JSON.parse(work.selectValue("SELECT json FROM output WHERE name = 'rejected'") as string)).toEqual([
      { sha256: sha('d'), fileName: 'bin.csv', reason: 'The file is not valid UTF-8 text.' },
    ]);
    expect(status.trips).toBeGreaterThan(0);
  });
});

describe('recomputeAfterImport (STO-09)', () => {
  const addWeeks = (): void => {
    addRawSource(vault, { kind: 'timeline', fileName: 'week-a.json', sha256: sha('1'), importedAt: 1, bytes: enc(weekA) });
    addRawSource(vault, { kind: 'timeline', fileName: 'week-b.json', sha256: sha('2'), importedAt: 2, bytes: enc(weekB) });
  };
  const noOrigins = (items: Item[]): unknown => JSON.parse(JSON.stringify(items, (k, x: unknown) => (k === 'origin' || k === 'origins' ? undefined : x)));
  const itemJson = (): unknown[] => work.selectValues('SELECT json FROM item ORDER BY seq');
  const rawCount = (): number => vault.selectValue('SELECT count(*) FROM raw_source') as number;

  it('STO-09 the older export is removed, the result is the one with both files, and a plain recompute agrees', async () => {
    addWeeks();
    await recompute(vault, work, 1000);
    const before = storedItems();
    expect(before.length).toBeGreaterThan(0);

    const { status, replaced } = await recomputeAfterImport(vault, work, 2000);
    expect(replaced).toEqual([{ kind: 'timeline', fileName: 'week-a.json', importedAt: 1 }]);
    expect(rawCount()).toBe(1);
    expect(status.rawSources).toBe(1);
    expect(noOrigins(storedItems())).toEqual(noOrigins(before));
    const written = itemJson();
    await recompute(vault, work, 3000);
    expect(itemJson()).toEqual(written);
  });

  it('STO-09 the proof fails: both files and the full result stay', async () => {
    // Two files with the same segments and points one second apart (so SRC-06 c keeps both) and a dashcam
    // file: the older file owns nothing, but its votes move the weak period from review to settled.
    const x = expand(fewVotes);
    const tlFile = (shift: number): string => JSON.stringify({ semanticSegments: [
      { startTime: '2026-03-02T00:00:00Z', endTime: '2026-03-04T00:00:00Z',
        visit: { topCandidate: { placeId: 'p', semanticType: 'UNKNOWN', placeLocation: { latLng: '9.0000°, 19.0000°' } } } },
      { startTime: '2026-03-02T00:00:00Z', endTime: '2026-03-04T00:00:00Z',
        timelinePath: x.timeline.map((p) => ({ point: `${p.lat}°, ${p.lng}°`, time: new Date(p.time + shift).toISOString() })) },
    ] });
    addRawSource(vault, { kind: 'timeline', fileName: 'old.json', sha256: sha('1'), importedAt: 1, bytes: enc(tlFile(1000)) });
    addRawSource(vault, { kind: 'timeline', fileName: 'new.json', sha256: sha('2'), importedAt: 2, bytes: enc(tlFile(0)) });
    x.files.forEach((text, i) => {
      if (!parseDashcam('x', text).ok) throw new Error('dashcam scenario');
      addRawSource(vault, { kind: 'dashcam', fileName: `cam${i}.txt`, sha256: sha(String(3 + i)), importedAt: 3 + i, bytes: enc(text) });
    });
    const { replaced } = await recomputeAfterImport(vault, work, 2000);
    expect(replaced).toEqual([]);
    expect(rawCount()).toBe(2 + x.files.length);
    const full = itemJson();
    await recompute(vault, work, 3000);
    expect(itemJson()).toEqual(full);
    expect(meta('computed_at')).toBe('3000');
  });

  it('STO-09 startup, plain recompute and restore never remove a file', async () => {
    addWeeks();
    await recompute(vault, work, 1000);
    expect(rawCount()).toBe(2);
    work.exec({ sql: "UPDATE meta SET value = '0' WHERE key = 'pipeline_version'" });
    await startStorage(vault, work, 2000);
    expect(rawCount()).toBe(2);

    const zip = (await makeBackup(vault, 5)).reduce((a, p) => { const o = new Uint8Array(a.length + p.length); o.set(a); o.set(p, a.length); return o; }, new Uint8Array());
    const target = await memoryDb(); migrateVault(target);
    await importFile(target, await memoryDb(), await sqlite(), zip, 6);
    expect(target.selectValue('SELECT count(*) FROM raw_source')).toBe(2);
  });
});

describe('recomputeAfterImport trims a file that adds only raw positions (STO-09; D-55; issue #183)', () => {
  const copyOf = (text: string): string => {
    const c = createTimelineCompactor(-Infinity);
    c.push(text);
    const r = c.end();
    if (!r.ok) throw new Error(r.code);
    return r.text;
  };
  const addTwo = (older: string, newer: string): void => {
    addRawSource(vault, { kind: 'timeline', fileName: 'june.json', sha256: sha('1'), importedAt: 1, bytes: enc(older) });
    addRawSource(vault, { kind: 'timeline', fileName: 'july.json', sha256: sha('2'), importedAt: 2, bytes: enc(newer) });
  };
  const rows = (): { sha256: string; id: number; file_name: string; imported_at: number; encoding: 'none' | 'gzip'; size: number; bytes: Uint8Array }[] =>
    vault.selectObjects('SELECT id, file_name, sha256, imported_at, encoding, size, bytes FROM raw_source ORDER BY imported_at, id') as never;
  const itemJson = (): unknown[] => work.selectValues('SELECT json FROM item ORDER BY seq');

  it('the older row becomes a positions-only copy with the same id, name, sha256 and import time; the outcome is the same', async () => {
    addTwo(copyOf(posOlder), copyOf(posNewer));
    await recompute(vault, work, 1000);
    const before = itemJson();
    const [old] = rows();
    const { status, replaced, trimmed } = await recomputeAfterImport(vault, work, 2000);
    expect(replaced).toEqual([]);
    expect(trimmed).toEqual([{ kind: 'timeline', fileName: 'june.json', importedAt: 1 }]);
    const [now, newer] = rows();
    expect({ ...now!, bytes: 0, encoding: 0, size: 0 }).toEqual({ ...old!, bytes: 0, encoding: 0, size: 0 });
    // STO-12: the cut copy is written gzip, with its own uncompressed size.
    expect(now!.encoding).toBe('gzip');
    const text = await unpackText(now!);
    expect(now!.size).toBe(enc(text).length);
    expect(text).toBe(positionsOnlyCopy(await unpackText(old!)));
    expect(newer!.bytes).toEqual(rows()[1]!.bytes);
    const parsed = parseTimeline(sha('1'), text);
    if (!parsed.ok) throw new Error('trimmed copy does not parse');
    expect(parsed.file.positions).toHaveLength(10);
    expect(itemJson()).toEqual(before);
    expect(isStale(vault, work)).toBe(false);
    expect(status.rawSources).toBe(2);
    // A plain recompute agrees, and a second import trims nothing more.
    await recompute(vault, work, 3000);
    expect(itemJson()).toEqual(before);
    expect(await recomputeAfterImport(vault, work, 4000)).toMatchObject({ replaced: [], trimmed: [] });
  });

  it('a positions-only file whose positions a newer file also holds is removed', async () => {
    const cut = positionsOnlyCopy(copyOf(posNewer));
    if (cut === null) throw new Error('no cut');
    addTwo(cut, copyOf(posNewer));
    await recompute(vault, work, 1000);
    const { replaced, trimmed } = await recomputeAfterImport(vault, work, 2000);
    expect(replaced).toEqual([{ kind: 'timeline', fileName: 'june.json', importedAt: 1 }]);
    expect(trimmed).toEqual([]);
    expect(rows().map((r) => r.file_name)).toEqual(['july.json']);
  });

  it('a proof that differs keeps both files byte for byte', async () => {
    // As the STO-09 proof-fails test: the older file owns nothing but its path points carry SRC-06 c clock votes. It also holds
    // one raw position, so it is a trim candidate; cutting it would drop the votes and change the outcome.
    const x = expand(fewVotes);
    const tlFile = (shift: number, rawSignals: unknown[]): string => copyOf(JSON.stringify({ semanticSegments: [
      { startTime: '2026-03-02T00:00:00Z', endTime: '2026-03-04T00:00:00Z',
        visit: { topCandidate: { placeId: 'p', semanticType: 'UNKNOWN', placeLocation: { latLng: '9.0000°, 19.0000°' } } } },
      { startTime: '2026-03-02T00:00:00Z', endTime: '2026-03-04T00:00:00Z',
        timelinePath: x.timeline.map((p) => ({ point: `${p.lat}°, ${p.lng}°`, time: new Date(p.time + shift).toISOString() })) },
    ], rawSignals }));
    const pos = { position: { LatLng: '9.0000°, 19.0000°', timestamp: '2026-03-02T00:00:30Z', accuracyMeters: 5, source: 'GPS' } };
    addTwo(tlFile(1000, [pos]), tlFile(0, []));
    x.files.forEach((text, i) => addRawSource(vault, { kind: 'dashcam', fileName: `cam${i}.txt`, sha256: sha(String(3 + i)), importedAt: 3 + i, bytes: enc(text) }));
    const stored = rows();
    // Not vacuous: the older file is a trim candidate, and the proof is what keeps it.
    const parsed = stored.filter((r) => r.file_name.endsWith('.json')).map((r) => parseTimeline(r.sha256, new TextDecoder().decode(r.bytes))); // plain rows here
    const files = parsed.map((r) => { if (!r.ok) throw new Error('parse'); return r.file; });
    const cands = supersededCandidates({ timeline: files, doordash: [], dashcam: [], sms: [] }, runPipeline({ timeline: files, doordash: [], dashcam: [], sms: [], given: { timeZone: 'UTC', labels: [], flexMarks: [] }, answers: NO_ANSWERS }));
    expect([...cands.trim]).toEqual([sha('1')]);
    const { replaced, trimmed } = await recomputeAfterImport(vault, work, 2000);
    expect(replaced).toEqual([]);
    expect(trimmed).toEqual([]);
    expect(rows()).toEqual(stored);
    const full = itemJson();
    await recompute(vault, work, 3000);
    expect(itemJson()).toEqual(full);
  });

  it('a failed vault transaction keeps every file; the next start recomputes the same items', async () => {
    addTwo(copyOf(posOlder), copyOf(posNewer));
    await recompute(vault, work, 1000);
    const before = itemJson();
    const stored = rows();
    vault.exec("CREATE TRIGGER t BEFORE UPDATE ON raw_source BEGIN SELECT RAISE(ABORT, 'x'); END;");
    const { replaced, trimmed } = await recomputeAfterImport(vault, work, 2000);
    expect(replaced).toEqual([]);
    expect(trimmed).toEqual([]);
    expect(rows()).toEqual(stored);
    expect(isStale(vault, work)).toBe(true);
    await startStorage(vault, work, 3000);
    expect(itemJson()).toEqual(before);
    expect(isStale(vault, work)).toBe(false);
  });
});

describe('the parse cache (STO-11, STO-03; design 0059; issue #267)', () => {
  const addAll = (): void => {
    const x = expand(fewVotes);
    const tl = JSON.stringify({ semanticSegments: [
      { startTime: '2026-03-02T00:00:00Z', endTime: '2026-03-04T00:00:00Z',
        visit: { topCandidate: { placeId: 'p', semanticType: 'UNKNOWN', placeLocation: { latLng: '9.0000\u00b0, 19.0000\u00b0' } } } },
      { startTime: '2026-03-02T00:00:00Z', endTime: '2026-03-04T00:00:00Z',
        timelinePath: x.timeline.map((p) => ({ point: `${p.lat}\u00b0, ${p.lng}\u00b0`, time: new Date(p.time).toISOString() })) },
    ] });
    addRawSource(vault, { kind: 'timeline', fileName: 'tl.json', sha256: sha('1'), importedAt: 1, bytes: enc(tl) });
    addRawSource(vault, { kind: 'doordash', fileName: 'orders.csv', sha256: DD, importedAt: 2, bytes: enc(orders) });
    x.files.forEach((text, i) => addRawSource(vault, { kind: 'dashcam', fileName: `cam${i}.txt`, sha256: sha(String(3 + i)), importedAt: 3 + i, bytes: enc(text) }));
  };
  /** A second connection to the same data: its own empty cache. */
  const reopen = async (): Promise<{ vault: Database; work: Database }> => {
    const v = await memoryDb();
    migrateVault(v);
    for (const t of ['raw_source', 'answer', 'setting']) {
      for (const r of vault.selectObjects(`SELECT * FROM ${t}`)) {
        const cols = Object.keys(r);
        v.exec({ sql: `INSERT OR REPLACE INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, bind: cols.map((c) => r[c] as never) });
      }
    }
    return { vault: v, work: await memoryDb() };
  };
  const tables = (w: Database): Record<string, unknown[]> => {
    const out: Record<string, unknown[]> = {};
    for (const name of w.selectValues("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name") as string[]) {
      out[name] = w.selectObjects(`SELECT * FROM "${name}"${name === 'meta' ? " WHERE key <> 'computed_at'" : ''}`);
    }
    return out;
  };
  const deepFreeze = (o: unknown): void => {
    if (o === null || typeof o !== 'object' || Object.isFrozen(o)) return;
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  };
  const weakKey = (): { epoch: number; lat: number; lng: number } => {
    const p = JSON.parse(work.selectValue("SELECT json FROM output WHERE name = 'clockReviews'") as string) as { clock: { key: { epoch: number; lat: number; lng: number } } }[];
    return p[0]!.clock.key;
  };

  it('1 warm equals cold: an answer saved between a first run and a warm run, parsed files frozen', async () => {
    addAll();
    await recompute(vault, work, 1000);
    const k = weakKey();
    putAnswer(vault, 'clock', { ...k, offsetMs: 3 * 3_600_000 });
    const first = await load(vault);
    deepFreeze(first.files); // the cached files: an in-place change by the pipeline now throws
    // STO-11 (design 0060): a load in the storage worker parses cold and keeps nothing; the pipeline worker's results are the warm ones.
    expect((await load(vault)).files.dashcam[0]).not.toBe(first.files.dashcam[0]);
    await recompute(vault, work, 2000);
    const cold = await reopen();
    await recompute(cold.vault, cold.work, 2000);
    expect(tables(work)).toEqual(tables(cold.work));
    // Not vacuous: the answer changed the result.
    expect(work.selectValue("SELECT json FROM output WHERE name = 'clockReviews'")).toBe('[]');
  });

  it('2 a changed raw row empties the cache: the next run equals a cold one on the changed vault', async () => {
    addAll();
    await recompute(vault, work, 1000);
    const before = tables(work);
    const row = vault.selectObject("SELECT id FROM raw_source WHERE kind = 'doordash'")!;
    const cut = enc(orders.split('\n').slice(0, 3).join('\n') + '\n');
    vault.exec({ sql: 'UPDATE raw_source SET bytes = ?, size = ? WHERE id = ?', bind: [cut, cut.length, row.id as number] });
    await recompute(vault, work, 2000);
    const cold = await reopen();
    await recompute(cold.vault, cold.work, 2000);
    expect(tables(work)).toEqual(tables(cold.work));
    expect(tables(work)).not.toEqual(before);
    // STO-11 (design 0060): the run kept every parse result for the next one, and a load in the storage worker empties them.
    expect(computerOf(vault).kept()).toBe(vault.selectValue('SELECT count(*) FROM raw_source'));
    await load(vault);
    expect(computerOf(vault).kept()).toBe(0);
  });

  it('3 a transaction that writes a raw row and throws leaves the next run equal to a cold one', async () => {
    addAll();
    await recompute(vault, work, 1000);
    expect(() => vault.transaction(() => {
      addRawSource(vault, { kind: 'doordash', fileName: 'extra.csv', sha256: sha('9'), importedAt: 9, bytes: enc(orders) });
      throw new Error('rolled back');
    })).toThrow('rolled back');
    await recompute(vault, work, 2000);
    const cold = await reopen();
    await recompute(cold.vault, cold.work, 2000);
    expect(tables(work)).toEqual(tables(cold.work));
    expect(vault.selectValue('SELECT count(*) FROM raw_source')).toBe(cold.vault.selectValue('SELECT count(*) FROM raw_source'));
  });

  it('a rejected file keeps its reason warm and cold', async () => {
    addAll();
    addRawSource(vault, { kind: 'doordash', fileName: 'bad.csv', sha256: sha('8'), importedAt: 8, bytes: enc('not a doordash file') });
    await recompute(vault, work, 1000);
    const first = work.selectValue("SELECT json FROM output WHERE name = 'rejected'");
    expect(first).not.toBe('[]');
    await recompute(vault, work, 2000);
    expect(work.selectValue("SELECT json FROM output WHERE name = 'rejected'")).toBe(first);
  });

  it('6 the stored dashcam periods have no fixes or dropped fixes, and keep their status and key', async () => {
    addAll();
    await recompute(vault, work, 1000);
    const d = JSON.parse(work.selectValue("SELECT json FROM output WHERE name = 'dashcam'") as string) as { periods: Record<string, unknown>[]; files: unknown[] };
    expect(d.periods.length).toBeGreaterThan(0);
    for (const p of d.periods) {
      expect(p).not.toHaveProperty('fixes');
      expect(p).not.toHaveProperty('droppedFixes');
      expect(p).toHaveProperty('status');
      expect(p).toHaveProperty('key');
    }
    expect(d.files.length).toBeGreaterThan(0);
  });
});

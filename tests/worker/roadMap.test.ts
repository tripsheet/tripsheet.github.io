// DIST-12, STO-03, STO-07, STO-16 (design 0079, PR 3): the stored road map in every run, its kept routes, its removal, backup and restore. Invented roads.
import { WorkDayList } from '../../src/app/WorkDayList';
import type { Database } from '@sqlite.org/sqlite-wasm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { ApplyBar } from '../../src/app/ApplyBar';
import { mapReleaseOf, RoadMapCredit } from '../../src/app/OsmCredit';
import type { Trip } from '../../src/core/items';
import { RoadMapBuilder, type MapDrive } from '../../src/core/roadMap';
import { packRoadMap } from '../../src/core/roadMapPack';
import { checkBackup, digestHex, makeBackup } from '../../src/storage/backup';
import { checkRoadMap } from '../../src/storage/roadMap';
import { addRawSource, migrateVault, putAnswer, putRoadMap, readRawSourceById, readRoadMap, removeRoadMap, type RoadMapRow } from '../../src/storage/vault';
import { exportVault } from '../../src/storage/vaultFile';
import { runCutOff, startRun } from '../../src/storage/work';
import { readZip, writeZip } from '../../src/storage/zip';
import { Batcher } from '../../src/worker/batch';
import { runCleanup, checkCleanup } from '../../src/worker/cleanup';
import { createComputer, type Computed } from '../../src/worker/compute';
import { computedAt, readItems, readWorkDay } from '../../src/worker/days';
import { removeHistory } from '../../src/worker/history';
import { mapDrives, readMapPage, storeRoadMap } from '../../src/worker/mapPage';
import { applyAnswer, readQueue } from '../../src/worker/queue';
import { readStatus, recompute, recomputeAfterImport, setComputer, startStorage } from '../../src/worker/recompute';
import { readReport } from '../../src/worker/report';
import { clearServiceCache } from '../../src/worker/road';
import { importFile } from '../../src/worker/transfer';
import { memoryDb, sqlite } from '../helpers/memoryDb';
import orders from '../fixtures/synthetic/SRC-03-normal.csv?raw';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';
import history from '../fixtures/synthetic/STO-13-timeline.json?raw';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const join = (parts: Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap((p) => [...p]));
const TL = 'a'.repeat(64);

/** One road from the fixture's home past its place, bending `bend` degrees to the east on the way (under 200 m from every point). */
async function mapWith(bend: number, area = ['100,200']): Promise<RoadMapRow> {
  const b = new RoadMapBuilder();
  b.add({ class: 'primary', geometry: { type: 'LineString', coordinates: [[20, 10], [20 + bend, 10.025], [20, 10.06]] }, connectors: [{ connector_id: '00000001-0000-4000-8000-000000000001', at: 0 }, { connector_id: '00000002-0000-4000-8000-000000000002', at: 1 }] });
  const bytes = packRoadMap(b.finish()), row = await checkRoadMap({ sha256: await digestHex(bytes), release: '2026-01-01.0', madeAt: 5, area }, bytes);
  if (row === null) throw new Error('the invented map is refused');
  return row;
}

let vault: Database, work: Database, map: RoadMapRow;
beforeEach(async () => {
  vault = await memoryDb();
  work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: await digestHex(enc(day)), importedAt: 1, bytes: enc(day) });
  addRawSource(vault, { kind: 'doordash', fileName: 'orders.csv', sha256: await digestHex(enc(orders)), importedAt: 2, bytes: enc(orders) });
  map = await mapWith(0.001);
});
const results = (w = work): string => JSON.stringify(['item', 'track', 'road', 'output'].map((t) => w.selectObjects(`SELECT * FROM ${t}`)));
const drive = (w = work): Trip['distance'] => readItems(w).find((i): i is Trip => i.kind === 'trip' && i.mode === 'drive')!.distance;
const kept = (): Record<string, unknown> => { const r = readRoadMap(vault)?.routes; return r ? (JSON.parse(r) as { routes: Record<string, unknown> }).routes : {}; };
const run = (): ReturnType<typeof recompute> => recompute(vault, work, 1000);

describe('DIST-12: the stored map in a run', () => {
  it('a new map makes the results out of date; the run measures by it, and after its removal everything is exactly as before', async () => {
    await run();
    const before = results();
    expect(drive()!.source).not.toBe('map');
    putRoadMap(vault, map);
    expect(readStatus(vault, work).pending).toBe(true);
    await run();
    expect(readStatus(vault, work).pending).toBe(false); // the routes kept after the run do not count as a change
    expect(drive()).toMatchObject({ source: 'map', map: { release: '2026-01-01.0' } });
    expect(Object.keys(kept()).length).toBeGreaterThan(0);
    removeRoadMap(vault);
    expect(readStatus(vault, work).pending).toBe(true);
    await run();
    expect(results()).toBe(before);
  });

  it('DIST-07 h: the drive\'s track is the way on the map, and the item does not hold it again', async () => {
    putRoadMap(vault, map);
    await run();
    const items = readItems(work), i = items.findIndex((x) => x.kind === 'trip' && x.mode === 'drive');
    const detail = readWorkDay(vault, work, { computedAt: computedAt(work)!, first: 0, last: items.length - 1 })!;
    expect(detail.tracks[i]!.map((p) => p.source)).toEqual(['map', 'google']);
    expect(detail.tracks[i]![0]!.points).toContainEqual([10.025, 20.001]); // the road's bend
    expect(Object.keys(drive()!.map!).sort()).toEqual(['meters', 'release', 'source']);
  });

  it('issue #515, #518: the row of a map-measured drive offers Google\'s route and no road check; without the map the other way round', async () => {
    const none = (): void => {};
    const html = async (google: number | null): Promise<string> => {
      await run();
      const items = readItems(work), at = computedAt(work)!;
      return renderToStaticMarkup(createElement(WorkDayList, { detail: readWorkDay(vault, work, { computedAt: at, first: 0, last: items.length - 1 })!, first: 0, timeZone: 'UTC', selected: null, onSelect: none, onOpenNext: none,
        marking: null, onPick: none, onOffer: none, busy: false, onRemove: none, refuelNotes: [], queueItems: [], vehicles: [], onClock: none, onPlace: none, placing: null,
        road: { computedAt: at, onRoutes: none, onChanged: none }, google, onGoogle: none }));
    };
    const plain = await html(null);
    expect(plain).toContain('Check by road');
    expect(plain).not.toContain('Google&#x27;s route');
    putRoadMap(vault, map);
    const mapped = await html(null), seq = readItems(work).findIndex((x) => x.kind === 'trip' && x.mode === 'drive');
    expect(mapped).toContain('Show Google&#x27;s route');
    expect(mapped).not.toContain('Check by road');
    expect(await html(seq)).toMatch(/Hide Google&#x27;s route.*Pink on the map: .*\d mi \(/);
  });

  it('kept routes give the same working DB, and the map is not even unpacked', async () => {
    putRoadMap(vault, map);
    await run();
    const first = results(), routes = readRoadMap(vault)!.routes;
    vault.exec({ sql: 'UPDATE road_map SET bytes = ?', bind: [enc('damaged')] });
    await run();
    expect(results()).toBe(first);
    expect(readRoadMap(vault)!.routes).toBe(routes);
  });

  it('routes of another version of the router are found again', async () => {
    putRoadMap(vault, map);
    await run();
    const first = results(), good = readRoadMap(vault)!.routes!;
    const wrong = { version: 0, routes: Object.fromEntries(Object.keys(kept()).map((k) => [k, [99_999, 0, 0, []]])) };
    vault.exec({ sql: 'UPDATE road_map SET routes = ?', bind: [JSON.stringify(wrong)] });
    await run();
    expect(results()).toBe(first);
    expect(readRoadMap(vault)!.routes).toBe(good);
  });

  it('a drive outside the area stays as it is and keeps no route, an old version\'s neither; the area alone makes the results out of date', async () => {
    putRoadMap(vault, map);
    await run();
    putRoadMap(vault, { ...map, area: ['0,0'], routes: JSON.stringify({ version: 0, routes: { old: 0 } }) });
    expect(readStatus(vault, work).pending).toBe(true);
    await run();
    expect(drive()!.source).not.toBe('map');
    expect(kept()).toEqual({});
  });

  it('the run after an import measures the same', async () => {
    putRoadMap(vault, map);
    await run();
    const plain = results();
    vault.exec('UPDATE road_map SET routes = NULL');
    await recomputeAfterImport(vault, work, 1000);
    expect(results()).toBe(plain);
    expect(Object.keys(kept()).length).toBeGreaterThan(0);
    expect(readStatus(vault, work).pending).toBe(false);
  });
});

describe('DIST-04, DIST-12: "Keep the app\'s distance" on a map distance, and the credit (design 0079, 5)', () => {
  const asked = () => readQueue(vault, work).items.filter((i) => i.rule === 'DIST-08');
  const send = (value: unknown) => applyAnswer(vault, work, 2000, () => 'x', { computedAt: computedAt(work), put: [{ kind: 'kept', value }], remove: [] });
  beforeEach(async () => {
    // Google gave the first drive no distance and no points, and it lasts from 06:00 to 08:45: DIST-08 asks (with the map DIST-04 does not, D-131).
    const f = JSON.parse(day.replace('2026-03-02T08:00:00Z', '2026-03-02T05:00:00Z').replaceAll('2026-03-02T08:30:00Z', '2026-03-02T06:00:00Z')) as { semanticSegments: { activity?: { distanceMeters?: number }; timelinePath?: unknown }[] };
    f.semanticSegments = f.semanticSegments.filter((s) => s.timelinePath === undefined);
    delete f.semanticSegments.find((s) => s.activity)!.activity!.distanceMeters;
    const bytes = enc(JSON.stringify(f));
    vault.exec('DELETE FROM raw_source');
    addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: await digestHex(bytes), importedAt: 1, bytes });
    putRoadMap(vault, map);
    await run();
  });
  it('one answer closes the question, the drive\'s row shows it, and without the map it comes back', async () => {
    const [q] = asked(), value = q!.low[0]!.value as { meters: number; closes: string[] };
    expect(value.closes).toEqual(['DIST-08']);
    expect(value.meters).toBe((readItems(work)[q!.seq!] as Trip).distance!.value);
    await send(value);
    expect(asked()[0]).toMatchObject({ answered: { kind: 'kept', pending: true } });
    await run();
    expect(asked()).toEqual([]);
    const detail = readWorkDay(vault, work, { computedAt: computedAt(work)!, first: 0, last: readItems(work).length - 1 })!;
    expect(detail.undoRows[q!.seq!]).toMatchObject([{ kind: 'kept', value: { closes: ['DIST-08'] } }]);
    expect(readQueue(vault, work).answers.find((a) => a.kind === 'kept')).not.toHaveProperty('unused');
    removeRoadMap(vault);
    await run();
    expect(readQueue(vault, work).items.filter((i) => i.question.includes('does not measure this drive now'))).toHaveLength(1);
    expect(readQueue(vault, work).answers.find((a) => a.kind === 'kept')).toMatchObject({ unused: true });
  });
  it('an answer naming other questions than the open ones, or none, is refused (critical failure path)', async () => {
    const { closes: _closes, ...plain } = asked()[0]!.low[0]!.value as { closes: string[] };
    await expect(send({ ...plain, closes: ['DIST-04', 'DIST-08'] })).rejects.toThrow(/changed/);
    await expect(send(plain)).rejects.toThrow(/changed/);
  });
  it('the credit names the release where a drive has a map distance, and nowhere else', async () => {
    const releases = () => [readReport(vault, work).years.map((y) => y.mapRelease), mapReleaseOf(readItems(work))];
    expect(releases()).toEqual([['2026-01-01.0'], '2026-01-01.0']);
    const text = renderToStaticMarkup(createElement(RoadMapCredit, { release: '2026-01-01.0' }));
    expect(text).toContain('Overture Maps Foundation, release 2026-01-01.0');
    expect(text).not.toContain('noprint');
    removeRoadMap(vault);
    await run();
    expect(releases()).toEqual([[null], null]);
    expect(renderToStaticMarkup(createElement(RoadMapCredit, { release: null }))).toBe('');
  });
});

it('STO-16: an obsolete road answer the run deletes leaves nothing pending with a map either', async () => {
  putRoadMap(vault, map);
  putAnswer(vault, 'roads', { start: 1000, end: 2000 } as never);
  const inner = createComputer(async (id) => readRawSourceById(vault, id));
  setComputer(vault, { ...inner, run: async (job) => ({ ...(await inner.run(job)), obsoleteRoads: ['1000/2000'] }) });
  await run();
  expect(vault.selectValue('SELECT count(*) FROM answer')).toBe(0);
  expect(readStatus(vault, work).pending).toBe(false);
});

describe('STO-13, STO-15: a removal keeps the map, without the routes of the drives it removed', () => {
  const setup = async (): Promise<number> => {
    vault.exec('DELETE FROM raw_source');
    // Both years drive the same ways in the fixture; the first year's first drive moves back two days (a removal keeps 12 hours before its seam),
    // with another shop, so that its routes are its own.
    const { semanticSegments: all } = JSON.parse(history) as { semanticSegments: { startTime: string }[] };
    const text = JSON.stringify({ semanticSegments: all.map((s) => (s.startTime < '2024' ? JSON.parse(JSON.stringify(s).replaceAll('10.0500', '10.0400').replace(/2023-12-29T(14:|15:[02]0)/g, '2023-12-27T$1')) as unknown : s)) });
    addRawSource(vault, { kind: 'timeline', fileName: 'timeline.json', sha256: TL, importedAt: 1, bytes: enc(text) });
    const tiles = (d: MapDrive): string[] => [d.from, d.to, ...d.points].map((p) => `${Math.floor(p.lat * 10)},${Math.floor(p.lng * 10)}`);
    await run();
    putRoadMap(vault, await mapWith(0.001, [...new Set(mapDrives(work).flatMap(tiles))]));
    await run();
    return Object.keys(kept()).length;
  };
  it('removing old history', async () => {
    const all = await setup();
    const r = await removeHistory(vault, work, Date.UTC(2026, 11, 13), 2024);
    expect(r).toMatchObject({ ok: true, status: { pending: false } });
    const left = Object.keys(kept());
    expect(left.length).toBeGreaterThan(0);
    expect(left.length).toBeLessThan(all);
    const after = results();
    await recompute(vault, work, Date.UTC(2026, 11, 13));
    expect(results()).toBe(after);
    expect(Object.keys(kept())).toEqual(left);
  });
  it('removing a file', async () => {
    expect(await setup()).toBeGreaterThan(0);
    const c = await checkCleanup(vault, work, 2000, { file: TL });
    if (!c.ok) throw new Error(c.message);
    expect(await runCleanup(vault, work, 2000, { file: TL }, c)).toMatchObject({ ok: true, status: { pending: false } });
    expect(readRoadMap(vault)).not.toBeNull();
    expect(kept()).toEqual({});
  });
});

describe('STO-16: the map and a batched run', () => {
  const batcher = (): Batcher => new Batcher(vault, work, { now: () => 5000, enqueue: (f) => f(), onStatus: () => {} });
  it.each([['replaced', 1], ['removed', 0]])('a map %s during a run: its routes are not kept and another run follows', async (_what, second) => {
    await run();
    putRoadMap(vault, map);
    const inner = createComputer(async (id) => readRawSourceById(vault, id));
    let release!: () => void, runs = 0;
    const gate = new Promise<void>((r) => { release = r; });
    const other = await mapWith(0.0015);
    setComputer(vault, { run: async (job): Promise<Computed> => {
      if (++runs === 2) expect(readRoadMap(vault)?.routes ?? null).toBeNull();
      const done = await inner.run(job);
      if (runs === 1) await gate;
      return done;
    }, drop: () => inner.drop(), kept: () => 0 });
    const b = batcher(), first = b.request();
    if (second === 1) putRoadMap(vault, other); else removeRoadMap(vault);
    const follow = b.request();
    release();
    await Promise.all([first, follow]);
    expect(runs).toBe(2);
    expect(readStatus(vault, work).pending).toBe(false);
    if (second === 0) { expect(drive()!.source).not.toBe('map'); return; }
    const byOther = drive()!.value;
    putRoadMap(vault, map);
    await run();
    expect(byOther).toBeGreaterThan(drive()!.value);
  });

  it('a failed run keeps the old results; after the removal the saved answers apply (critical failure path)', async () => {
    await run();
    const before = results(), t = readItems(work).find((i): i is Trip => i.kind === 'trip' && i.mode === 'drive')!;
    putRoadMap(vault, { ...map, bytes: enc('damaged') }); // stands for a run that dies on the map
    putAnswer(vault, 'categories', { start: t.start, end: t.end, category: 'personal' });
    const b = batcher();
    await b.request();
    expect(readStatus(vault, work).applyError).toContain('The road map is damaged.');
    expect(results()).toBe(before);
    removeRoadMap(vault);
    await b.request();
    expect(readStatus(vault, work)).toMatchObject({ pending: false, applyError: null });
    expect(readItems(work).find((i): i is Trip => i.kind === 'trip' && i.mode === 'drive')!.category?.value).toBe('personal');
  });
});

it('STO-11: removing the map after its first run was cut off leaves no mark, so the next start recomputes when it has to', async () => {
  await run();
  putRoadMap(vault, map);
  startRun(work, 2000, true); // the tab was killed during the map's run
  expect((await startStorage(vault, work, 3000)).applyError).not.toBeNull();
  removeRoadMap(vault);
  await new Batcher(vault, work, { now: () => 4000, enqueue: (f) => f(), onStatus: () => {} }).request(true);
  expect(runCutOff(work)).toBe(false);
  putAnswer(vault, 'notHome', { lat: 1, lng: 2 });
  expect(readStatus(vault, work)).toMatchObject({ pending: true, applyError: null });
  work.exec("UPDATE meta SET value = '0' WHERE key = 'pipeline_version'");
  expect((await startStorage(vault, work, 5000)).computedAt).toBe(5000);
});

describe('STO-07: the map in a full backup', () => {
  const target = async (): Promise<{ v: Database; w: Database }> => { const v = await memoryDb(); migrateVault(v); return { v, w: await memoryDb() }; };
  it('a restore brings the map back without its routes, and the same miles', async () => {
    putRoadMap(vault, map);
    await run();
    const zip = join(await makeBackup(vault, 9000)), t = await target();
    putRoadMap(t.v, await mapWith(0.0015)); // replaced in the same step
    const checked = await checkBackup(await sqlite(), zip);
    checked.temp.close();
    expect(checked.roadMap).toEqual(map); // routes: null
    await importFile(t.v, t.w, await sqlite(), zip, 9001);
    expect(readRoadMap(t.v)!.sha256).toBe(map.sha256);
    expect(drive(t.w)).toEqual(drive());
  });

  it('a backup without a map, a vault import and "Clear saved map answers" leave the map here', async () => {
    const zip = join(await makeBackup(vault, 9000)), json = enc(exportVault(vault, 9000)), t = await target();
    putRoadMap(t.v, map);
    await importFile(t.v, t.w, await sqlite(), zip, 9001);
    expect(readRoadMap(t.v)!.sha256).toBe(map.sha256);
    expect(drive(t.w)!.source).toBe('map');
    await importFile(t.v, t.w, await sqlite(), json, 9002, true);
    clearServiceCache(t.v);
    expect(readRoadMap(t.v)!.sha256).toBe(map.sha256);
    expect(exportVault(t.v, 1)).not.toContain('road_map'); // STO-05: a vault export does not hold it
  });

  it('a damaged map changes nothing, however it is damaged (critical failure path)', async () => {
    putRoadMap(vault, map);
    const entries = readZip(join(await makeBackup(vault, 9000)));
    const info = { sha256: map.sha256, release: map.release, madeAt: map.madeAt, area: map.area }, cut = map.bytes.slice(0, -1);
    const withParts = (parts: Record<string, Uint8Array | null>): Uint8Array => join(writeZip(entries.flatMap((e) => (parts[e.name] === null ? [] : [{ name: e.name, data: parts[e.name] ?? e.data }]))));
    const bad: Record<string, Uint8Array | null>[] = [
      { 'road-map': null }, { 'road-map.json': null }, { 'road-map': cut }, { 'road-map.json': enc('{') },
      { 'road-map': cut, 'road-map.json': enc(JSON.stringify({ ...info, sha256: await digestHex(cut) })) }, // the hash fits, the map does not read
      ...[{ release: '<b>' }, { madeAt: -1 }, { area: [] }, { area: ['1,1', '1,1'] }, { area: ['north'] }, { more: 1 }].map((x) => ({ 'road-map.json': enc(JSON.stringify({ ...info, ...x })) })),
    ];
    const t = await target();
    putAnswer(t.v, 'notHome', { lat: 1, lng: 2 });
    const all = (): string => JSON.stringify(['answer', 'raw_source', 'road_map', 'export_state'].map((n) => t.v.selectObjects(`SELECT * FROM ${n}`)));
    const before = all();
    for (const parts of bad) await expect(importFile(t.v, t.w, await sqlite(), withParts(parts), 9001, true)).rejects.toThrow(/damaged/);
    expect(all()).toBe(before);
    vault.exec({ sql: 'UPDATE road_map SET bytes = ?', bind: [cut] });
    await expect(makeBackup(vault, 9000)).rejects.toThrow('The stored road map is damaged; no backup was made.');
  });
});

describe('the Road map page (design 0079, 5)', () => {
  const store = (m: RoadMapRow) => storeRoadMap(vault, m.madeAt, { release: m.release, area: m.area, bytes: m.bytes.slice().buffer });
  it('says what the stored map measures, which drives leave its area, and whether it covers the area of now', async () => {
    expect(readMapPage(vault, work)).toEqual({ stored: null, area: { tiles: [], boxes: [], inside: 0 }, drives: 0 }); // never computed
    await store(map);
    await run();
    const { stored, drives } = readMapPage(vault, work);
    expect(drives).toBeGreaterThan(0);
    expect(stored).toEqual({ release: '2026-01-01.0', madeAt: 5, measured: drives, outside: 0, covers: true });
    expect(readStatus(vault, work)).toMatchObject({ roadMap: '2026-01-01.0', pending: false });
    await store({ ...map, area: ['0,0'] });
    await run();
    expect(readMapPage(vault, work).stored).toMatchObject({ measured: 0, outside: drives });
  });
  it('a newer map takes the place of the old one with its routes; the same map again keeps them', async () => {
    await store(map);
    await run();
    const routes = readRoadMap(vault)!.routes;
    expect(routes).not.toBeNull();
    await store(map);
    expect(readRoadMap(vault)!.routes).toBe(routes);
    expect(readStatus(vault, work).pending).toBe(false);
    await store({ ...(await mapWith(0.0015)), release: '2026-02-01.0' });
    expect(readRoadMap(vault)).toMatchObject({ release: '2026-02-01.0', routes: null });
    expect(readStatus(vault, work).pending).toBe(true);
  });
  it('a download that does not read changes nothing (critical failure path)', async () => {
    await store(map);
    for (const bad of [{ bytes: map.bytes.slice(0, -1).buffer }, { bytes: 'x' }, { bytes: packRoadMap(new RoadMapBuilder().finish()).slice().buffer }, { release: '<b>' }, { area: [] }]) {
      await expect(storeRoadMap(vault, 9, { release: map.release, area: map.area, bytes: map.bytes.slice().buffer, ...bad })).rejects.toThrow('nothing was changed');
    }
    expect(readRoadMap(vault)).toEqual(map);
  });
  it('the notice of a run that failed offers the removal only with a stored map', async () => {
    const shown = (applyError: string | null): string => renderToStaticMarkup(createElement(ApplyBar, { state: { kind: 'ready', status: { ...readStatus(vault, work), applyError, pending: true } } }));
    expect(shown('It failed.')).not.toContain('Remove the road map');
    await store(map);
    expect(shown('It failed.')).toContain('Remove the road map');
    expect(shown(null)).not.toContain('Remove the road map');
  });
});

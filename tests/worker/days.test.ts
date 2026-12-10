import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { mergeDoorDash, parseDoorDash } from '../../src/core/doordash';
import type { PipelineResult } from '../../src/core/pipeline';
import type { Item } from '../../src/core/segment';
import { addRawSource, migrateVault } from '../../src/storage/vault';
import { buildTracks, downsample, readWorkDay, readWorkDays, storeOf, totals, weeks, workDays } from '../../src/worker/days';
import { recompute, startStorage } from '../../src/worker/recompute';
import { memoryDb } from '../helpers/memoryDb';
import dashcamLines from '../fixtures/synthetic/SRC-06-lines.txt?raw';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';
import orders from '../fixtures/synthetic/SRC-03-normal.csv?raw';

const TZ = 'America/Chicago';
const H = 3_600_000;
/** Local Chicago time in January (UTC-6): day of January, hour. */
const at = (d: number, h: number, m = 0): number => Date.UTC(2026, 0, d, h + 6, m);

// Synthetic items: only the fields the day view reads.
const stop = (start: number, end: number, home = false): Item => ({
  kind: 'stop', start, end, type: { value: home ? 'home' : 'venue', confidence: 1, evidence: [], place: home ? 'home-1' : null },
  position: { value: { lat: 40, lng: -90 }, confidence: 1, evidence: [], source: 'dashcam_fix' }, events: [], reviews: [], confidence: 1, evidence: [],
}) as unknown as Item;
const trip = (start: number, end: number, o: { mode?: string; category?: string | null; meters?: number | null; awaiting?: string | null; reviews?: number } = {}): Item => ({
  kind: 'trip', start, end, mode: o.mode ?? 'drive', parts: [], awaiting: o.awaiting ?? null,
  category: o.category === null ? null : { value: o.category ?? 'delivery', confidence: 1, evidence: [] },
  distance: o.meters === null ? null : { value: o.meters ?? 1000, confidence: 1, evidence: [], source: 'line' },
  reviews: Array.from({ length: o.reviews ?? 0 }, () => ({ rule: 'REV-01', question: 'q', key: { start, end } })), confidence: 1, evidence: [],
}) as unknown as Item;
/** stop, trip, stop, ... from [start, end, home?] stops, with a 10-minute trip between them. */
const chain = (stops: [number, number, boolean?][]): Item[] =>
  stops.flatMap(([s, e, home], i) => {
    const st = stop(s, e, home === true);
    const next = stops[i + 1];
    return next ? [st, trip(e, next[0])] : [st];
  });

describe('OUT-11 work days', () => {
  it('main path: two home stops make two days dated by the mornings; every item in exactly one day', () => {
    const items = chain([[at(4, 22), at(5, 9), true], [at(5, 9, 30), at(5, 12)], [at(5, 21), at(6, 8), true], [at(6, 8, 30), at(6, 11)]]);
    const days = workDays(items, true, TZ);
    expect(days.map((d) => [d.key, d.opened, d.first, d.last])).toEqual([['2026-01-05', 'start', 0, 3], ['2026-01-06', 'home', 4, 6]]);
    const seen = days.flatMap((d) => Array.from({ length: d.last - d.first + 1 }, (_, i) => d.first + i));
    expect(seen).toEqual(items.map((_, i) => i));
    for (const d of days) expect(items[d.first]!.kind).toBe('stop');
  });

  it('a home stop of 3 h 59 min does not cut', () => {
    const items = chain([[at(5, 8), at(5, 9)], [at(5, 12), at(5, 15, 59), true], [at(5, 17), at(5, 18)]]);
    expect(workDays(items, true, TZ)).toHaveLength(1);
  });

  it('a 5 h home stop at midday opens a second day on the same date: key with b', () => {
    const items = chain([[at(5, 8), at(5, 9)], [at(5, 11), at(5, 16), true], [at(5, 17), at(5, 18)]]);
    expect(workDays(items, true, TZ).map((d) => d.key)).toEqual(['2026-01-05', '2026-01-05b']);
  });

  it('a stretch over 36 h without a home stop is cut at its longest inner stop', () => {
    // 59 h from the end of the first stop to the home stop; B (1 h) is longer than C (10 min).
    const items = chain([[at(5, 8), at(5, 9)], [at(6, 9), at(6, 9, 10)], [at(6, 20), at(6, 21)], [at(7, 20), at(8, 8), true]]);
    const days = workDays(items, true, TZ);
    expect(days.map((d) => [d.opened, d.first])).toEqual([['start', 0], ['longest', 4], ['home', 6]]);
  });

  it('no home known: calendar days, and a trip over midnight stays on its start date', () => {
    const items = chain([[at(5, 20), at(5, 23, 50)], [at(6, 0, 20), at(6, 1)], [at(6, 9), at(6, 10)]]);
    const days = workDays(items, false, TZ);
    expect(days.map((d) => [d.key, d.opened, d.first, d.last])).toEqual([['2026-01-05', 'start', 0, 1], ['2026-01-06', 'calendar', 2, 4]]);
    expect(items[1]!.start).toBe(at(5, 23, 50)); // the 23:50 to 00:20 trip is the last item of the 5th
  });

  it('a trailing opening stop is a day with one stop and no trips', () => {
    const items = chain([[at(5, 8), at(5, 9)], [at(5, 12), at(5, 20), true]]);
    const days = workDays(items, true, TZ);
    expect(days[1]).toMatchObject({ stops: 1, trips: 0 });
  });

  it('no items: no days', () => {
    expect(workDays([], true, TZ)).toEqual([]);
  });
});

describe('OUT-08, OUT-01, OUT-05 totals', () => {
  it('awaiting and reviewed trips are in review only, walks are not counted, clear trips fill their category', () => {
    const t = totals([
      stop(0, 1), trip(1, 2, { meters: 1000 }), stop(2, 3), trip(3, 4, { awaiting: 'SEG-12', meters: 500 }), stop(4, 5),
      trip(5, 6, { reviews: 1, meters: 250 }), stop(6, 7), trip(7, 8, { mode: 'walk', meters: null, category: null }), stop(8, 9),
      trip(9, 10, { category: 'personal', meters: 300 }), stop(10, 11),
    ]);
    expect(t.byCategory).toEqual({ delivery: 1000, personal: 300 });
    expect(t.inReview).toEqual({ trips: 2, meters: 750 });
    expect(t.notCounted).toBe(1);
  });

  it('a drive trip without a distance is in no total', () => {
    expect(totals([stop(0, 1), trip(1, 2, { meters: null }), stop(2, 3)])).toEqual({ byCategory: {}, inReview: { trips: 0, meters: 0 }, notCounted: 0 });
  });

  it('weeks sum days by ISO week: a Sunday goes with the week before', () => {
    // 2026-01-04 is a Sunday (ISO week 2026-W01, Monday 2025-12-29), 2026-01-05 a Monday (W02).
    const items = [
      stop(at(3, 22), at(4, 8), true), trip(at(4, 8), at(4, 9), { meters: 1000 }), stop(at(4, 9), at(4, 12)),
      trip(at(4, 12), at(4, 22), { meters: 2000 }), stop(at(4, 22), at(5, 8), true),
      trip(at(5, 8), at(5, 9), { meters: 4000 }), stop(at(5, 9), at(5, 10)),
    ];
    const days = workDays(items, true, TZ);
    expect(days.map((d) => d.date)).toEqual(['2026-01-04', '2026-01-05']);
    expect(weeks(days).map((x) => [x.week, x.monday, x.keys, x.totals.byCategory.delivery])).toEqual([
      ['2026-W01', '2025-12-29', ['2026-01-04'], 3000], ['2026-W02', '2026-01-05', ['2026-01-05'], 4000],
    ]);
  });
});

describe('STO-03 tracks', () => {
  it('1 Hz fixes downsample to points 20 m apart and keep the last one', () => {
    // 0.00005 deg of latitude is about 5.6 m: 30 fixes span about 160 m.
    const pts = Array.from({ length: 30 }, (_, i) => ({ lat: 40 + i * 0.00005, lng: -90 }));
    const out = downsample(pts, 20);
    expect(out[0]).toEqual([40, -90]);
    expect(out[out.length - 1]).toEqual([40.00145, -90]);
    expect(out.length).toBeLessThan(15);
    expect(out.length).toBeGreaterThan(5);
  });

  const result = (items: Item[], fixes: { lat: number; lng: number; time: number }[], points: { lat: number; lng: number; time: number }[]): PipelineResult =>
    ({ items, dashcam: { periods: [{ fixes }] }, facts: { points } }) as unknown as PipelineResult;
  const withParts = (parts: unknown[]): Item => ({ ...trip(1000, 5000), parts }) as unknown as Item;

  it('a dashcam part is solid, a Timeline part is its own piece; no points gives one straight line', () => {
    const fixes = Array.from({ length: 10 }, (_, i) => ({ lat: 40 + i * 0.0005, lng: -90, time: 1000 + i * 100 }));
    const points = [{ lat: 41, lng: -90, time: 3000 }, { lat: 41.01, lng: -90, time: 4000 }, { lat: 42, lng: -90, time: 9000 }];
    const items = [
      stop(0, 1000), withParts([{ source: 'dashcam', start: 1000, end: 1900, period: 0, first: 0, last: 9 }, { source: 'timeline', start: 3000, end: 5000 }]), stop(5000, 6000),
      { ...trip(6000, 7000), parts: [{ source: 'timeline', start: 6000, end: 7000 }] } as unknown as Item, stop(7000, 8000),
    ];
    const t = buildTracks(result(items, fixes, points));
    expect([...t.keys()]).toEqual([1, 3]);
    expect(t.get(1)!.map((p) => p.source)).toEqual(['dashcam', 'timeline']);
    expect(t.get(1)![1]!.points).toEqual([[41, -90], [41.01, -90]]);
    expect(t.get(3)).toEqual([{ source: 'line', points: [[40, -90], [40, -90]] }]);
  });
});

describe('SRC-04 storeOf', () => {
  it('equals Order.store for every order of the fixture merged by mergeDoorDash', () => {
    const r = parseDoorDash('a'.repeat(64), orders);
    if (!r.ok) throw new Error('fixture does not parse');
    const merged = mergeDoorDash([r.file]);
    expect(merged.length).toBeGreaterThan(1);
    for (const o of merged) expect(storeOf(o.id)).toBe(o.store);
  });
  it('a store name with a pipe keeps it whole', () => {
    expect(storeOf('1|2|A|B')).toBe('A|B');
    expect(storeOf('no pipes')).toBe('');
  });
});

describe('day view requests (STO-03, worker glue)', () => {
  let vault: Database;
  let work: Database;
  beforeEach(async () => {
    vault = await memoryDb();
    work = await memoryDb();
    migrateVault(vault);
    vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  });
  const add = (kind: 'timeline' | 'doordash' | 'dashcam', name: string, text: string, c: string): void => {
    addRawSource(vault, { kind, fileName: name, sha256: c.repeat(64), importedAt: c.charCodeAt(0), bytes: new TextEncoder().encode(text) });
  };

  it('an empty working DB has no days; a stale computedAt gives null', () => {
    expect(readWorkDays(vault, work)).toMatchObject({ days: [], weeks: [] });
    startStorage(vault, work, 1000);
    expect(readWorkDays(vault, work).days).toEqual([]);
    add('timeline', 'day.json', day, 'a');
    recompute(vault, work, 2000);
    const idx = readWorkDays(vault, work);
    expect(idx.days.length).toBeGreaterThan(0);
    expect(readWorkDay(vault, work, { computedAt: 1000, first: 0, last: 0 })).toBeNull();
    expect(readWorkDay(vault, work, { computedAt: idx.computedAt, first: 0, last: idx.days[0]!.last })).not.toBeNull();
  });

  it('the days cover every stored item once, and every trip has a track piece', () => {
    add('timeline', 'day.json', day, 'a');
    add('doordash', 'orders.csv', orders, 'b');
    add('dashcam', 'cam.txt', dashcamLines, 'c');
    recompute(vault, work, 1000);
    const total = work.selectValue('SELECT count(*) FROM item') as number;
    const idx = readWorkDays(vault, work);
    expect(idx.days.reduce((n, d) => n + d.stops + d.trips, 0)).toBe(total);
    expect(idx.days[0]!.first).toBe(0);
    expect(idx.days[idx.days.length - 1]!.last).toBe(total - 1);
    let trips = 0;
    for (const d of idx.days) {
      const detail = readWorkDay(vault, work, { computedAt: idx.computedAt, first: d.first, last: d.last })!;
      for (const [i, it] of detail.items.entries()) {
        if (it.kind !== 'trip') continue;
        trips++;
        expect(detail.tracks[d.first + i]?.length, `trip ${d.first + i}`).toBeGreaterThan(0);
      }
    }
    expect(trips).toBeGreaterThan(0);
  });

  it('STO-03: a working DB stored with version 5 is recomputed at startup and gets the track table', () => {
    add('timeline', 'day.json', day, 'a');
    startStorage(vault, work, 1000);
    work.exec("DROP TABLE track; UPDATE meta SET value = '5' WHERE key = 'pipeline_version'");
    startStorage(vault, work, 2000);
    expect(work.selectValue("SELECT value FROM meta WHERE key = 'computed_at'")).toBe('2000');
    expect(work.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'track'")).toBe(1);
  });
});

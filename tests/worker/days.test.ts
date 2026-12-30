import { categoryButton } from '../../src/core/answer-words';
import type { Category } from '../../src/core/golden';
import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { mergeDoorDash, parseDoorDash } from '../../src/core/doordash';
import type { PipelineResult } from '../../src/core/pipeline';
import type { Item, Stop, Trip } from '../../src/core/segment';
import { addRawSource, migrateVault, putAnswer } from '../../src/storage/vault';
import { PIPELINE_VERSION } from '../../src/core/pipeline';
import { buildTracks, downsample, undoRows, stopAnswerRows, stopOffers, readWorkDay, readWorkDays, totals, weeks, workDays } from '../../src/worker/days';
import { storeOf } from '../../src/core/doordash';
import { writeWork } from '../../src/storage/work';
import { applyAnswer as save, readQueue } from '../../src/worker/queue';
import type { StorageStatus } from '../../src/worker/protocol';
import { recompute, startStorage } from '../../src/worker/recompute';
import { memoryDb } from '../helpers/memoryDb';
import dashcamLines from '../fixtures/synthetic/SRC-06-lines.txt?raw';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';
import orders from '../fixtures/synthetic/SRC-03-normal.csv?raw';

/** STO-16: a save runs nothing; these tests look at the results it leads to, so the run that applies the answers follows it. */
const applyAnswer = async (...a: Parameters<typeof save>): Promise<StorageStatus> => { await save(...a); return recompute(a[0], a[1], a[2]); };

const TZ = 'America/Chicago';
/** Local Chicago time in January (UTC-6): day of January, hour. */
const at = (d: number, h: number, m = 0): number => Date.UTC(2026, 0, d, h + 6, m);

// Synthetic items: only the fields the day view reads.
const stop = (start: number, end: number, home = false): Item => ({
  kind: 'stop', start, end, type: { value: home ? 'home' : 'venue', confidence: 1, evidence: [], place: home ? 'home-1' : null },
  position: { value: { lat: 40, lng: -90 }, confidence: 1, evidence: [], source: 'dashcam_fix' }, events: [], offer: null, offerPoint: false, reviews: [], confidence: 1, evidence: [],
}) as unknown as Item;
const trip = (start: number, end: number, o: { mode?: string; category?: string | null; meters?: number | null; awaiting?: string | null; reviews?: number } = {}): Item => ({
  kind: 'trip', start, end, mode: o.mode ?? 'drive', parts: [], awaiting: o.awaiting ?? null, vehicle: null, chain: null,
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

const add = (vault: Database, name: string, text: string, c: string): void => {
  addRawSource(vault, { kind: 'timeline', fileName: name, sha256: c.repeat(64), importedAt: c.charCodeAt(0), bytes: new TextEncoder().encode(text) });
};

describe('OUT-11 work days', () => {
  it('main path: two home stops make two days dated by the mornings; every item in exactly one day', async () => {
    const items = chain([[at(4, 22), at(5, 9), true], [at(5, 9, 30), at(5, 12)], [at(5, 21), at(6, 8), true], [at(6, 8, 30), at(6, 11)]]);
    const days = workDays(items, true, TZ);
    expect(days.map((d) => [d.key, d.opened, d.first, d.last])).toEqual([['2026-01-05', 'start', 0, 3], ['2026-01-06', 'home', 4, 6]]);
    const seen = days.flatMap((d) => Array.from({ length: d.last - d.first + 1 }, (_, i) => d.first + i));
    expect(seen).toEqual(items.map((_, i) => i));
    for (const d of days) expect(items[d.first]!.kind).toBe('stop');
  });

  it('a home stop of 3 h 59 min does not cut', async () => {
    const items = chain([[at(5, 8), at(5, 9)], [at(5, 12), at(5, 15, 59), true], [at(5, 17), at(5, 18)]]);
    expect(workDays(items, true, TZ)).toHaveLength(1);
  });

  it('D-121: a 5 h home stop at midday does not split the date; the dash after it runs past midnight in the same day', async () => {
    const items = chain([
      [at(4, 22), at(5, 8), true], [at(5, 9), at(5, 14), true], [at(5, 15), at(5, 23, 50)], [at(6, 0, 20), at(6, 1)],
      [at(6, 2), at(6, 10), true], [at(6, 11), at(6, 12)],
    ]);
    expect(workDays(items, true, TZ).map((d) => [d.key, d.first, d.last])).toEqual([['2026-01-05', 0, 7], ['2026-01-06', 8, 10]]);
  });

  it('D-121: an evening home stop that ends after midnight opens the new date, and the morning stop on it does not', async () => {
    const items = chain([[at(5, 8), at(5, 9)], [at(5, 19), at(6, 0, 30), true], [at(6, 1), at(6, 2)], [at(6, 3), at(6, 10), true], [at(6, 11), at(6, 12)]]);
    expect(workDays(items, true, TZ).map((d) => [d.key, d.first])).toEqual([['2026-01-05', 0], ['2026-01-06', 2]]);
  });

  it('D-121: a cut of a stretch over 36 h that falls on the same date opens nothing', async () => {
    const items = chain([[at(5, 0), at(5, 1)], [at(5, 10), at(5, 13)], [at(6, 20), at(6, 21)]]);
    expect(workDays(items, true, TZ).map((d) => d.key)).toEqual(['2026-01-05']);
  });

  it('a stretch over 36 h without a home stop is cut at its longest inner stop', async () => {
    // 59 h from the end of the first stop to the home stop; C (1 h) is longer than B (10 min).
    const items = chain([[at(5, 8), at(5, 9)], [at(6, 9), at(6, 9, 10)], [at(6, 20), at(6, 21)], [at(7, 20), at(8, 8), true]]);
    const days = workDays(items, true, TZ);
    expect(days.map((d) => [d.opened, d.first])).toEqual([['start', 0], ['longest', 4], ['home', 6]]);
  });

  it('the stretch after the last opening stop is cut too: a 3-day final trip, and a home known but never a 4 h home stop', async () => {
    const tail = chain([[at(5, 8), at(5, 9), true], [at(6, 10), at(6, 11)], [at(8, 12), at(8, 13)]]);
    expect(workDays(tail, true, TZ).map((d) => [d.opened, d.first])).toEqual([['start', 0], ['longest', 2]]);
    const noStay = chain([[at(5, 8), at(5, 9)], [at(6, 12), at(6, 13)], [at(7, 0), at(7, 1)]]);
    expect(workDays(noStay, true, TZ).map((d) => d.opened)).toEqual(['start', 'longest']);
  });

  it('no home known across a DST change: calendar dates stay local', async () => {
    // US clocks change on 2026-03-08 at 02:00. 23:30 CST on the 7th is 05:30 UTC on the 8th: still the 7th locally.
    const items = chain([[Date.UTC(2026, 2, 7, 20), Date.UTC(2026, 2, 8, 5, 30)], [Date.UTC(2026, 2, 8, 6, 30), Date.UTC(2026, 2, 8, 8)], [Date.UTC(2026, 2, 9, 15), Date.UTC(2026, 2, 9, 16)]]);
    expect(workDays(items, false, TZ).map((d) => [d.key, d.opened])).toEqual([['2026-03-07', 'start'], ['2026-03-08', 'calendar'], ['2026-03-09', 'calendar']]);
  });

  it('a review that starts exactly at a day boundary counts in the new day only', async () => {
    const items = chain([[at(4, 22), at(5, 8), true], [at(5, 9), at(5, 12)], [at(5, 21), at(6, 8), true], [at(6, 9), at(6, 10)]]);
    const boundary = items[4]!.start; // the second day's opening stop starts here
    const days = workDays(items, true, TZ, [boundary]);
    expect(days.map((d) => d.reviews)).toEqual([0, 1]);
  });

  it('no home known: calendar days, and a trip over midnight stays on its start date', async () => {
    const items = chain([[at(5, 20), at(5, 23, 50)], [at(6, 0, 20), at(6, 1)], [at(6, 9), at(6, 10)]]);
    const days = workDays(items, false, TZ);
    expect(days.map((d) => [d.key, d.opened, d.first, d.last])).toEqual([['2026-01-05', 'start', 0, 1], ['2026-01-06', 'calendar', 2, 4]]);
    expect(items[1]!.start).toBe(at(5, 23, 50)); // the 23:50 to 00:20 trip is the last item of the 5th
  });

  it('a trailing opening stop is a day with one stop and no trips', async () => {
    const items = chain([[at(5, 8), at(5, 9)], [at(5, 20), at(6, 8), true]]);
    const days = workDays(items, true, TZ);
    expect(days[1]).toMatchObject({ stops: 1, trips: 0 });
  });

  it('no items: no days', async () => {
    expect(workDays([], true, TZ)).toEqual([]);
  });
});

describe('OUT-08, OUT-01, OUT-05 totals', () => {
  it('awaiting and reviewed trips are in review only, walks are not counted, clear trips fill their category', async () => {
    const t = totals([
      stop(0, 1), trip(1, 2, { meters: 1000 }), stop(2, 3), trip(3, 4, { awaiting: 'SEG-12', meters: 500 }), stop(4, 5),
      trip(5, 6, { reviews: 1, meters: 250 }), stop(6, 7), trip(7, 8, { mode: 'walk', meters: null, category: null }), stop(8, 9),
      trip(9, 10, { category: 'personal', meters: 300 }), stop(10, 11),
    ]);
    expect(t.byCategory).toEqual({ delivery: 1000, personal: 300 });
    expect(t.inReview).toEqual({ trips: 2, meters: 750 });
    expect(t.notCounted).toBe(1);
  });

  it('D-27: a trip with an open review item is in no category, however clear its category and distance', async () => {
    const t = totals([stop(0, 1), trip(1, 2, { category: 'delivery', meters: 1000, reviews: 1 }), stop(2, 3)]);
    expect(t.byCategory).toEqual({});
    expect(t.inReview).toEqual({ trips: 1, meters: 1000 });
  });

  it('a drive trip without a distance is in no total', async () => {
    expect(totals([stop(0, 1), trip(1, 2, { meters: null }), stop(2, 3)])).toEqual({ byCategory: {}, inReview: { trips: 0, meters: 0 }, notCounted: 0 });
  });

  it('weeks sum days by ISO week: a Sunday goes with the week before', async () => {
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
    expect(weeks(workDays([...items.slice(0, 1), trip(at(4, 8), at(4, 9), { reviews: 2 }), ...items.slice(2)], true, TZ)).map((x) => x.reviews)).toEqual([2, 0]);
  });
});

describe('STO-03 tracks', () => {
  it('1 Hz fixes downsample to points 20 m apart and keep the last one', async () => {
    // 0.00005 deg of latitude is about 5.6 m: 30 fixes span about 160 m.
    const pts = Array.from({ length: 30 }, (_, i) => ({ lat: 40 + i * 0.00005, lng: -90 }));
    const out = downsample(pts, 20);
    expect(out[0]).toEqual([40, -90]);
    expect(out[out.length - 1]).toEqual([40.00145, -90]);
    expect(out.length).toBeLessThan(15);
    expect(out.length).toBeGreaterThan(5);
  });

  const result = (items: Item[], fixes: { lat: number; lng: number; time: number }[], points: { lat: number; lng: number; time: number }[]): PipelineResult =>
    ({ items, dashcam: { periods: [{ fixes }] }, facts: { points, track: points } }) as unknown as PipelineResult;
  const withParts = (parts: unknown[]): Item => ({ ...trip(1000, 5000), parts }) as unknown as Item;

  it('a dashcam part is solid, a Timeline part is its own piece; a Timeline part with no points is a dashed piece between its two stops', async () => {
    const fixes = Array.from({ length: 10 }, (_, i) => ({ lat: 40 + i * 0.0005, lng: -90, time: 1000 + i * 100 }));
    const points = [{ lat: 41, lng: -90, time: 3000 }, { lat: 41.01, lng: -90, time: 4000 }, { lat: 42, lng: -90, time: 9000 }];
    const items = [
      stop(0, 1000), withParts([{ source: 'dashcam', start: 1000, end: 1900, period: 0, first: 0, last: 9 }, { source: 'timeline', start: 3000, end: 5000 }]), stop(5000, 6000),
      { ...trip(6000, 7000), parts: [{ source: 'timeline', start: 6000, end: 7000 }] } as unknown as Item, stop(7000, 8000),
    ];
    const t = buildTracks(result(items, fixes, points));
    expect([...t.keys()]).toEqual([1, 3]);
    expect(t.get(1)!.map((p) => p.source)).toEqual(['dashcam', 'timeline']);
    expect(t.get(1)![1]!.points).toEqual([[40.0045, -90], [41, -90], [41.01, -90], [40, -90]]); // last dashcam fix, points, stop after
    expect(t.get(3)).toEqual([{ source: 'timeline', points: [[40, -90], [40, -90]] }]);
  });
});

describe('STO-03 tracks: exact points', () => {
  const T = (lat: number, time = 0) => ({ lat, lng: -90, time });
  const result = (items: Item[], fixes: ReturnType<typeof T>[], points: ReturnType<typeof T>[]): PipelineResult =>
    ({ items, dashcam: { periods: [{ fixes }] }, facts: { points, track: points } }) as unknown as PipelineResult;
  const posStop = (start: number, end: number, lat: number, lng: number): Item => ({ ...stop(start, end), position: { value: { lat, lng }, confidence: 1, evidence: [], source: 'dashcam_fix' } }) as unknown as Item;
  const tripWith = (parts: unknown[], start: number, end: number): Item => ({ ...trip(start, end), parts }) as unknown as Item;

  it('only the fixes first..last of the part are used, not the extra fixes around it', async () => {
    const fixes = [T(40, 0), T(40.001, 100), T(40.002, 200), T(40.003, 300), T(40.004, 400)];
    const items = [stop(0, 100), tripWith([{ source: 'dashcam', start: 100, end: 300, period: 0, first: 1, last: 3 }], 100, 300), stop(300, 400)];
    expect(buildTracks(result(items, fixes, [])).get(1)).toEqual([{ source: 'dashcam', points: [[40.001, -90], [40.002, -90], [40.003, -90]] }]);
  });

  it('D-123: a short move inside the stop before is drawn solid with the drive (issue #555)', async () => {
    const fixes = [T(40, 0), T(40.001, 100), T(40.002, 200), T(40.002, 300), T(40.003, 400)];
    const drive = { ...tripWith([{ source: 'dashcam', start: 300, end: 400, period: 0, first: 3, last: 4 }], 300, 400), lead: [{ period: 0, first: 0, last: 2 }] } as unknown as Item;
    expect(buildTracks(result([stop(0, 300), drive, stop(400, 500)], fixes, [])).get(1)).toEqual([
      { source: 'dashcam', points: [[40, -90], [40.001, -90], [40.002, -90]] }, { source: 'dashcam', points: [[40.002, -90], [40.003, -90]] },
    ]);
  });

  it('dashcam, an empty gap, dashcam: the gap is a dashed Timeline piece from the last fix to the next first fix', async () => {
    const fixes = [T(40, 0), T(40.001, 100), T(40.01, 500), T(40.011, 600)];
    const items = [stop(0, 0), tripWith([
      { source: 'dashcam', start: 0, end: 100, period: 0, first: 0, last: 1 },
      { source: 'timeline', start: 100, end: 500 },
      { source: 'dashcam', start: 500, end: 600, period: 0, first: 2, last: 3 },
    ], 0, 600), stop(600, 700)];
    const pieces = buildTracks(result(items, fixes, [])).get(1)!;
    expect(pieces.map((p) => p.source)).toEqual(['dashcam', 'timeline', 'dashcam']);
    expect(pieces[1]!.points).toEqual([[40.001, -90], [40.01, -90]]);
  });

  it('a Timeline-only trip runs from the stop before to the stop after, through the points in order', async () => {
    const items = [posStop(0, 10, 40, -90), tripWith([{ source: 'timeline', start: 10, end: 20 }], 10, 20), posStop(20, 30, 40.01, -90)];
    const out = buildTracks(result(items, [], [T(40.003, 12), T(40.006, 15), T(41, 99)])).get(1)!;
    expect(out).toEqual([{ source: 'timeline', points: [[40, -90], [40.003, -90], [40.006, -90], [40.01, -90]] }]);
  });

  it('no points: the straight line goes from the stop before to the stop after, in that order', async () => {
    const items = [posStop(0, 10, 40, -91), tripWith([], 10, 20), posStop(20, 30, 41, -92)];
    expect(buildTracks(result(items, [], [])).get(1)).toEqual([{ source: 'line', points: [[40, -91], [41, -92]] }]);
  });
});

describe('SRC-04 storeOf', () => {
  it('equals Order.store for every order of the fixture merged by mergeDoorDash', async () => {
    const r = parseDoorDash('a'.repeat(64), orders);
    if (!r.ok) throw new Error('fixture does not parse');
    const merged = mergeDoorDash([r.file]);
    expect(merged.length).toBeGreaterThan(1);
    for (const o of merged) expect(storeOf(o.id)).toBe(o.store);
  });
  it('a store name with a pipe keeps it whole', async () => {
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

  it('an empty working DB has no days; a stale computedAt gives null', async () => {
    expect(readWorkDays(vault, work)).toMatchObject({ days: [], weeks: [] });
    await startStorage(vault, work, 1000);
    expect(readWorkDays(vault, work).days).toEqual([]);
    add('timeline', 'day.json', day, 'a');
    await recompute(vault, work, 2000);
    const idx = readWorkDays(vault, work);
    expect(idx.days.length).toBeGreaterThan(0);
    expect(readWorkDay(vault, work, { computedAt: 1000, first: 0, last: 0 })).toBeNull();
    expect(readWorkDay(vault, work, { computedAt: idx.computedAt, first: 0, last: idx.days[0]!.last })).not.toBeNull();
  });

  it('the days cover every stored item once, and every trip has a track piece', async () => {
    add('timeline', 'day.json', day, 'a');
    add('doordash', 'orders.csv', orders, 'b');
    add('dashcam', 'cam.txt', dashcamLines, 'c');
    await recompute(vault, work, 1000);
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

  it('STO-03: a working DB stored with version 5 is recomputed at startup and gets the track table', async () => {
    add('timeline', 'day.json', day, 'a');
    await startStorage(vault, work, 1000);
    work.exec("DROP TABLE track; UPDATE meta SET value = '5' WHERE key = 'pipeline_version'");
    await startStorage(vault, work, 2000);
    expect(work.selectValue("SELECT value FROM meta WHERE key = 'computed_at'")).toBe('2000');
    expect(work.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'track'")).toBe(1);
  });

  it('FLX-01, FLX-02: readWorkDay returns the marks that overlap the day and the station row\'s offers, equal to the queue\'s', async () => {
    const items = chain([[at(4, 22), at(5, 8), true], [at(5, 9), at(5, 12)], [at(5, 21), at(6, 8), true], [at(6, 9), at(6, 10)]]);
    const station = items[2] as unknown as { reviews: unknown[] };
    station.reviews = [{ rule: 'FLX-02', question: 'q', key: { start: at(5, 9), end: at(5, 11) } }];
    writeWork(work, { items, home: { homes: [{ id: 'home-1', name: 'Home A' }], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
    const mark = (start: number, end: number): void => { vault.exec({ sql: "INSERT INTO answer (kind, key, json) VALUES ('flexMarks', ?, ?)", bind: [`${start}/${end}`, JSON.stringify({ start, end })] }); };
    mark(at(5, 9), at(5, 11)); // inside day 1
    mark(at(6, 9), at(6, 10)); // inside day 2 only
    mark(at(8, 9), at(8, 10)); // after both
    const idx = readWorkDays(vault, work);
    const d1 = readWorkDay(vault, work, { computedAt: idx.computedAt, first: idx.days[0]!.first, last: idx.days[0]!.last })!;
    expect(d1.marks.map((m) => m.key)).toEqual([`${at(5, 9)}/${at(5, 11)}`]);
    // REV-05 (design 0045): the day view reads the station row's answers from the queue.
    const queued = readQueue(vault, work).items.filter((i) => i.day === idx.days[0]!.key && i.seq !== null);
    expect(queued.map((i) => [i.rule, i.seq])).toEqual([['FLX-02', 2]]);
    expect(queued[0]!.offers.map((o) => [o.label, o.kind])).toEqual([['Yes, mark this block (its drives count as business)', 'flexMarks'], ['No, not a Flex block', 'kept']]);
    expect(queued[0]!.noAnswer).toBeNull();
    const d2 = readWorkDay(vault, work, { computedAt: idx.computedAt, first: idx.days[1]!.first, last: idx.days[1]!.last })!;
    expect(d2.marks.map((m) => m.key)).toEqual([`${at(6, 9)}/${at(6, 10)}`]);
  });

  it('readWorkDay names places and stores, and keeps only the unattached events and reviews inside the day', async () => {
    const items = chain([[at(4, 22), at(5, 8), true], [at(5, 9), at(5, 12)], [at(5, 21), at(6, 8), true], [at(6, 9), at(6, 10)]]);
    const mid = items[2] as unknown as { type: { place: string | null }; events: unknown[] };
    mid.type.place = 'lab-1';
    mid.events = [{ time: at(5, 10), kind: 'pickup', order: '1|2|Store X', rule: 'EVT-01', confidence: 1, evidence: [] }];
    vault.exec({ sql: "INSERT INTO answer (kind, key, json) VALUES ('labels', 'lab-1', ?)", bind: [JSON.stringify({ id: 'lab-1', kind: 'other', name: 'Gym', center: { lat: 40, lng: -90 }, radius: 100 })] });
    const review = (start: number): unknown => ({ rule: 'LOC-01', question: 'q', key: { start, end: start + 1 } });
    const result = {
      items,
      home: { homes: [{ id: 'home-1', name: 'Home A' }], warnings: [], reviews: [review(at(5, 9)), review(at(6, 9))] },
      timeline: { unattached: [{ time: at(5, 10), kind: 'delivery', order: '3|4|Other' }, { time: at(6, 9), kind: 'delivery', order: '5|6|Later' }] },
    } as unknown as PipelineResult;
    writeWork(work, result, [], PIPELINE_VERSION, 5000, [], new Map());
    const idx = readWorkDays(vault, work);
    expect(idx.days.map((d) => [d.first, d.last, d.reviews])).toEqual([[0, 3, 1], [4, 6, 1]]);
    const d = readWorkDay(vault, work, { computedAt: 5000, first: 0, last: 3 })!;
    expect(d.names).toEqual({ 'home-1': 'Home A', 'lab-1': 'Gym' });
    expect(d.stores).toEqual({ '1|2|Store X': 'Store X', '3|4|Other': 'Other' });
    expect(d.unattached.map((e) => e.order)).toEqual(['3|4|Other']);
    // REV-05 (design 0045): the day's other review items are the queue's items of this day with no row.
    expect(readQueue(vault, work).items.filter((i) => i.day === idx.days[0]!.key && i.seq === null).map((i) => i.key.start)).toEqual([at(5, 9)]);
    expect(d.next?.start).toBe(at(5, 21));
    expect(d.items).toHaveLength(4);
  });

  it('EVT-08 d, CAN-06: readWorkDay lists the day\'s texts in time order with their markers and holding items (design 0037)', async () => {
    const items = chain([[at(4, 22), at(5, 8), true], [at(5, 9), at(5, 12)], [at(5, 21), at(6, 8), true], [at(6, 9), at(6, 10)]]);
    const text = (kind: string, time: number, store: string | null, others = 0): unknown => ({ kind, time, store, others, origin: { fileId: 'f', index: 0 } });
    const P = { lat: 41, lng: -91 };
    const result = {
      items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] },
      offers: [{ order: '1|2|Pizza Place', text: text('offer', at(5, 8, 50), 'Pizza Place'), confidence: 0.9, evidence: [] }],
      info: [text('removed', at(5, 11), null), text('offer', at(5, 10), 'Cafe', 1), text('cancel', at(5, 10), 'Cafe'), text('cancel', at(6, 9, 30), 'Late')],
      markers: [
        { time: at(5, 8, 50), store: 'Pizza Place', kind: 'offered', position: P },
        { time: at(5, 10), store: 'Cafe', kind: 'info', position: P },
      ],
    } as unknown as PipelineResult;
    writeWork(work, result, [], PIPELINE_VERSION, 5000, [], new Map());
    const d = readWorkDay(vault, work, { computedAt: 5000, first: 0, last: 3 })!;
    expect(d.texts.map((t) => [t.kind, t.store, t.others, t.seq, t.position])).toEqual([
      ['offered', 'Pizza Place', 0, 1, P], // inside the trip home -> stop
      ['offer', 'Cafe', 1, 2, P],
      ['cancel', 'Cafe', 0, 2, P], // the info marker of the same time and store
      ['removed', null, 0, 2, null], // no store, no marker
    ]);
    const d2 = readWorkDay(vault, work, { computedAt: 5000, first: 4, last: 6 })!;
    expect(d2.texts.map((t) => [t.kind, t.store, t.position, t.seq])).toEqual([['cancel', 'Late', null, 6]]); // no stored marker: listed without one
  });

  it('design 0037: a paired offer selects its zero-length offer point, and a text on a trip\'s end selects the stop after', async () => {
    // home, trip, offer point (zero length at 08:30), trip, pickup stop
    const items = chain([[at(4, 22), at(5, 8), true], [at(5, 8, 30), at(5, 8, 30)], [at(5, 9), at(5, 12)]]);
    const text = (kind: string, time: number, store: string): unknown => ({ kind, time, store, others: 0, origin: { fileId: 'f', index: 0 } });
    const offered = text('offer', at(5, 8, 30), 'Pizza Place');
    (items[2] as unknown as { offer: unknown; offerPoint: boolean }).offer = { order: '1|2|Pizza Place', text: offered, confidence: 0.9, evidence: [] };
    (items[2] as unknown as { offerPoint: boolean }).offerPoint = true;
    const result = {
      items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] },
      offers: [{ order: '1|2|Pizza Place', text: offered, confidence: 0.9, evidence: [] }],
      info: [text('cancel', at(5, 9), 'Cafe')], markers: [],
    } as unknown as PipelineResult;
    writeWork(work, result, [], PIPELINE_VERSION, 5000, [], new Map());
    const d = readWorkDay(vault, work, { computedAt: 5000, first: 0, last: 4 })!;
    expect(d.texts.map((t) => [t.kind, t.seq])).toEqual([['offered', 2], ['cancel', 4]]);
  });

  it('an empty seq range throws, and only a stale computedAt gives null', async () => {
    add('timeline', 'day.json', day, 'a');
    await recompute(vault, work, 1000);
    expect(() => readWorkDay(vault, work, { computedAt: 1000, first: 9999, last: 9999 })).toThrow();
    expect(readWorkDay(vault, work, { computedAt: 1, first: 9999, last: 9999 })).toBeNull();
  });
});

describe('CLS-13 (design 0045): category answers on every drive row', () => {
  let vault: Database;
  let work: Database;
  const newId = (): string => 'id';
  beforeEach(async () => {
    vault = await memoryDb();
    work = await memoryDb();
    migrateVault(vault);
    vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  });
  const items = (): Item[] => work.selectValues('SELECT json FROM item ORDER BY seq').map((j) => JSON.parse(j as string) as Item);
  const theDay = (seq: number) => {
    const idx = readWorkDays(vault, work);
    const d = idx.days.find((x) => seq >= x.first && seq <= x.last)!;
    return { idx, detail: readWorkDay(vault, work, { computedAt: idx.computedAt, first: d.first, last: d.last })! };
  };
  const write = (its: Item[]): void => {
    writeWork(work, { items: its, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 5000, [], new Map());
  };

  it('main path: a drive not in review offers every category but unknown over its range; a put makes it CLS-13 and shows the answer; Undo restores', async () => {
    add(vault, 'day.json', day, 'a');
    await recompute(vault, work, 1000);
    const seq = items().findIndex((i) => i.kind === 'trip' && i.mode === 'drive');
    const t = items()[seq] as Trip;
    const before = theDay(seq);
    const row = before.detail.categoryRows[seq]!;
    expect(row.answer).toBeNull();
    expect(row.offers).toHaveLength(13);
    expect(row.offers.map((o) => (o.value as { category: string }).category)).not.toContain('unknown');
    expect(row.offers.every((o) => o.kind === 'categories' && (o.value as { start: number }).start === t.start && (o.value as { end: number }).end === t.end)).toBe(true);

    const pick = row.offers.find((o) => (o.value as { category: string }).category !== t.category!.value)!;
    const chosen = (pick.value as { category: string }).category;
    await applyAnswer(vault, work, 2000, newId, { computedAt: before.idx.computedAt, put: [{ kind: pick.kind, value: pick.value }], remove: [] });
    const after = items()[seq] as Trip;
    expect(after.category!.value).toBe(chosen);
    expect(after.category!.evidence.map((e) => e.rule)).toContain('CLS-13');
    const shown = theDay(seq).detail.categoryRows[seq]!.answer!;
    expect(shown.text).toBe(categoryButton(chosen as Category));
    expect(shown.stored.value).toEqual(pick.value);

    await applyAnswer(vault, work, 3000, newId, { computedAt: 2000, put: [], remove: [{ kind: shown.stored.kind, key: shown.stored.key }] });
    expect((items()[seq] as Trip).category!.value).toBe(t.category!.value);
    expect(theDay(seq).detail.categoryRows[seq]!.answer).toBeNull();
  });

  it('failure path: a trip awaiting SEG-12 and a walk trip have no category row', () => {
    const its = chain([[at(5, 8), at(5, 9)], [at(5, 10), at(5, 11)], [at(5, 12), at(5, 13)], [at(5, 14), at(5, 15)]]);
    its[1] = trip(at(5, 9), at(5, 10), { awaiting: 'SEG-12' });
    its[3] = trip(at(5, 11), at(5, 12), { mode: 'walk', category: null });
    write(its);
    const rows = theDay(0).detail.categoryRows;
    expect(Object.keys(rows)).toEqual(['5']);
  });

  it('failure path: of two drives matching one answer only the nearer shows it', () => {
    const its = chain([[at(5, 8), at(5, 9)], [at(5, 9, 1), at(5, 10)], [at(5, 11), at(5, 12)]]);
    // both drives lie within 2 min of the answer; the second is exactly at it
    its[1] = trip(at(5, 9), at(5, 10));
    its[3] = trip(at(5, 9, 1), at(5, 10, 1));
    putAnswer(vault, 'categories', { start: at(5, 9, 1), end: at(5, 10, 1), category: 'personal' });
    write(its);
    const rows = theDay(0).detail.categoryRows;
    expect(rows[1]!.answer).toBeNull();
    expect(rows[3]!.answer).toMatchObject({ text: 'Personal (not business)' });
  });

  it('regression: a row shows an answer exactly when the pipeline applied one (CLS-13), with the same category, even with a close second answer', async () => {
    add(vault, 'day.json', day, 'a');
    await recompute(vault, work, 1000);
    const drives = items().flatMap((it, seq) => (it.kind === 'trip' && it.mode === 'drive' ? [{ it, seq }] : []));
    expect(drives.length).toBeGreaterThan(0);
    const first = drives[0]!.it as Trip;
    // two answers 1 min apart for the one drive: the nearer one is the one that applies, the other is lost
    putAnswer(vault, 'categories', { start: first.start + 60_000, end: first.end + 60_000, category: 'refuel' });
    putAnswer(vault, 'categories', { start: first.start, end: first.end, category: 'personal' });
    await recompute(vault, work, 2000);
    for (const { seq } of drives) {
      const t = items()[seq] as Trip;
      const row = theDay(seq).detail.categoryRows[seq];
      if (row === undefined) continue; // awaiting an answer
      const cls13 = t.category?.evidence.some((e) => e.rule === 'CLS-13') === true;
      expect(row.answer !== null, `drive ${seq}`).toBe(cls13);
      if (row.answer !== null) expect(row.answer.text).toBe(categoryButton(t.category!.value));
    }
    expect((items()[drives[0]!.seq] as Trip).category!.value).toBe('personal');
  });
});

describe('REV-05: saved answers on their rows (design 0052; "No stop here" from design 0048)', () => {
  const said = (start: number, end: number) => ({ kind: 'kept' as const, key: `SEG-07/${start}/${end}/40/-90`, value: { rule: 'SEG-07', start, end, position: { lat: 40, lng: -90 }, noStop: true } });
  const joined = (start: number, end: number): Item => ({ ...trip(start, end), evidence: [{ rule: 'SEG-07', note: 'no stop for the stay of 10 min from a to b, by your answer (No stop here)' }] }) as Item;

  it('main path: the answer goes to the joined drive trip that holds its stay, with the day', () => {
    const items = [stop(at(5, 8), at(5, 9)), joined(at(5, 9), at(5, 11)), stop(at(5, 11), at(5, 12)), trip(at(5, 12), at(5, 13)), stop(at(5, 13), at(5, 14))];
    const rows = undoRows([said(at(5, 9, 40), at(5, 9, 50))], items, 10, TZ);
    expect(Object.keys(rows)).toEqual(['11']);
    expect(rows[11]).toEqual([{ ...said(at(5, 9, 40), at(5, 9, 50)), day: '2026-01-05' }]);
  });

  it('failure path: an answer that matches no joined trip, a "Leave as computed" answer without a closed item and a walk go to no row', () => {
    const items = [stop(at(5, 8), at(5, 9)), joined(at(5, 9), at(5, 11)), stop(at(5, 11), at(5, 12)), trip(at(5, 12), at(5, 13)), stop(at(5, 13), at(5, 14))];
    expect(undoRows([said(at(5, 12, 20), at(5, 12, 40))], items, 0, TZ)).toEqual({}); // the stay is in a trip without the evidence line
    expect(undoRows([{ ...said(at(5, 9, 40), at(5, 9, 50)), value: { rule: 'SEG-07', start: at(5, 9, 40), end: at(5, 9, 50), position: { lat: 40, lng: -90 } } }], items, 0, TZ)).toEqual({});
    expect(undoRows([said(at(5, 9, 40), at(5, 9, 50))], [{ ...joined(at(5, 9), at(5, 11)), mode: 'walk' } as Item], 0, TZ)).toEqual({});
  });
});

describe('REV-05, REV-08: "Leave as computed" and gas answers on their rows (design 0052)', () => {
  const pos = { lat: 40, lng: -90 };
  const closedKey = { rule: 'EVT-02', key: { start: at(5, 10), end: at(5, 11), position: pos } };
  const closing = (it: Item): Item => ({ ...it, closed: [closedKey] }) as Item;
  const kept = (shift: number) => ({ kind: 'kept' as const, key: `EVT-02/${at(5, 10) + shift}`, value: { rule: 'EVT-02', start: at(5, 10) + shift, end: at(5, 11) + shift, position: pos } });
  const gas = { kind: 'gas' as const, key: `gas/${at(5, 10)}`, value: { start: at(5, 10), end: at(5, 11), position: pos, placeId: null } };
  const plain = (): Item[] => [stop(at(5, 8), at(5, 9)), trip(at(5, 9), at(5, 10)), stop(at(5, 10), at(5, 11)), trip(at(5, 11), at(5, 12)), stop(at(5, 12), at(5, 13))];

  it('main path: a REV-08 answer 1 min off lands on the row whose closed item it matches, with its day; a gas answer lands on a plain stop', () => {
    const items = plain();
    items[2] = closing(items[2]!);
    const rows = undoRows([kept(60_000), gas], items, 10, TZ);
    expect(Object.keys(rows)).toEqual(['12']);
    expect(rows[12]).toEqual([{ ...kept(60_000), day: '2026-01-05' }, { ...gas, day: '2026-01-05' }]);
  });

  it('failure path: an answer 3 min off, a CAN-07 kept answer and a gas answer on a CAN-07 stop go to no row', () => {
    const items = plain();
    items[2] = closing(items[2]!);
    expect(undoRows([kept(180_000)], items, 0, TZ)).toEqual({});
    expect(undoRows([{ ...kept(0), value: { ...kept(0).value, rule: 'CAN-07' } }], items, 0, TZ)).toEqual({});
    const can = plain();
    can[2] = { ...can[2]!, evidence: [{ rule: 'CAN-07', note: 'n' }] } as Item;
    expect(undoRows([gas], can, 0, TZ)).toEqual({});
  });

  it('one answer matching two rows lands on the first only', () => {
    const items = plain();
    items[2] = closing(items[2]!);
    items[4] = closing(items[4]!);
    expect(Object.keys(undoRows([kept(0)], items, 0, TZ))).toEqual(['2']);
  });

  it('design 0066: a gap and a file-choice answer land on the item the run placed them on; one placed on another day, or nowhere, on no row', () => {
    const key = { start: at(5, 9), end: at(5, 10) };
    const gap = { kind: 'drives' as const, key: `${key.start}/${key.end}`, value: { ...key, answer: 'taxi' } };
    const file = { kind: 'stretches' as const, key: gap.key, value: { ...key, fileId: 'f' } };
    const rows = undoRows([gap, file], plain(), 10, TZ, [{ kind: 'drives', ...key, seq: 11 }, { kind: 'stretches', ...key, seq: 13 }], new Map([['f', { fileName: 'Timeline.json', importedAt: at(6, 12) }]]));
    expect(rows).toEqual({ 11: [{ ...gap, day: '2026-01-05' }], 13: [{ ...file, day: '2026-01-05', file: 'Timeline.json, imported 2026-01-06' }] }); // REV-05: the words of its button
    expect(undoRows([gap, file], plain(), 10, TZ, [{ kind: 'drives', ...key, seq: 9 }, { kind: 'stretches', ...key, seq: 15 }])).toEqual({});
    expect(undoRows([gap], plain(), 10, TZ, [{ kind: 'drives', start: key.start, end: key.end + 1, seq: 11 }])).toEqual({});
  });
});

describe('CAN-07, REV-05: answers of an unexplained stop on the day view (design 0050)', () => {
  const pos = { lat: 40, lng: -90 };
  const can = (it: Item): Item => ({ ...it, evidence: [{ rule: 'CAN-07', note: 'n' }] }) as Item;
  const items = [stop(at(5, 8), at(5, 9)), trip(at(5, 9), at(5, 10)), can(stop(at(5, 10), at(5, 11))), trip(at(5, 11), at(5, 12)), stop(at(5, 12), at(5, 13))];
  const kept = (extra: object = {}) => ({ kind: 'kept' as const, key: `CAN-07/${at(5, 10)}/${at(5, 11)}/40/-90`, value: { rule: 'CAN-07', start: at(5, 10), end: at(5, 11), position: pos, ...extra } });

  it('main path: the stop row gets the four answers in order and each stored answer that matches it', () => {
    const rows = stopAnswerRows([kept({ waiting: true })], items, 10, TZ);
    expect(Object.keys(rows)).toEqual(['12']);
    expect(rows[12]!.offers.map((o) => o.label)).toEqual(['Cancelled order (business)', 'Refueling (business)', 'Waiting for an order, or went back for one (business)', 'Personal stop']);
    // REV-09: "Personal stop" says what the run worked out it would do.
    const says = (ifPersonal: NonNullable<Stop['ifPersonal']>) => stopOffers({ ...(items[2] as Stop), ifPersonal }, items[1] as Trip)[3]!.label;
    expect(says({ splits: true, drives: 2, meters: 8046.72, business: true })).toBe('Personal stop (2 drives, 5.00 mi, become personal)');
    expect(says({ splits: true, drives: 1, meters: null, business: true })).toBe('Personal stop (1 drive, becomes personal)');
    expect(says({ splits: false, drives: 0, meters: 0, business: true })).toBe('Personal stop (the drives stay business)');
    expect(says({ splits: false, drives: 0, meters: 0, business: false })).toBe('Personal stop (no drive changes)');
    expect(rows[12]!.offers.map((o) => o.kind)).toEqual(['categories', 'gas', 'kept', 'kept']);
    const personal = stopOffers({ ...(items[2] as Stop), ifPersonal: { splits: true, drives: 2, meters: 1, business: true } }, items[1] as Trip)[3]!.value;
    expect(personal).toEqual({ rule: 'CAN-07', start: at(5, 10), end: at(5, 11), position: pos, split: true }); // CAN-07 (h): the answer holds what its button said
    expect(rows[12]!.offers[2]!.value).toMatchObject({ rule: 'CAN-07', waiting: true });
    expect(rows[12]!.answers).toEqual([{ ...kept({ waiting: true }), day: '2026-01-05' }]);
    expect(stopOffers(items[2] as Stop, items[1] as Trip)[0]!.value).toEqual({ start: at(5, 9), end: at(5, 10), category: 'cancelled_order' });
  });

  it('failure path: an answer of another rule or one that matches no CAN-07 stop goes to no row; a stop with no trip in has no offers', () => {
    expect(stopAnswerRows([{ ...kept(), value: { rule: 'CAN-05', start: at(5, 10), end: at(5, 11), position: pos } }], items, 0, TZ)[2]!.answers).toEqual([]);
    expect(stopAnswerRows([kept({ start: at(5, 12, 30) })], items, 0, TZ)[2]!.answers).toEqual([]);
    expect(stopAnswerRows([], [can(stop(at(5, 8), at(5, 9)))], 0, TZ)).toEqual({});
  });

  it('design 0070: a button never says "no drive changes" where another applied answer is taken back', () => {
    const says = (stopOver: object) => stopOffers({ ...(items[2] as Stop), asks: 'CAN-02', ifPersonal: { drives: 0, meters: 0, business: false }, ...stopOver } as Stop, items[1]).map((o) => o.label);
    expect(says({})[2]).toBe('Waiting for an order, or went back for one (no drive changes)');
    expect(says({ personal: 'long', undoes: 'split' })[2]).toBe('Waiting for an order, or went back for one (the drives count as before the split again)');
    expect(says({ personal: 'long', undoes: 'split' })[3]).toBe('Personal stop (no drive changes)'); // it is the applied one
    const after = says({ undoes: 'drive' });
    expect(after.slice(2)).toEqual(['Waiting for an order, or went back for one (the app decides the drive to this stop again)', 'Personal stop (the app decides the drive to this stop again)']);
  });

  it('VEN-06 (a), (b): the row carries the stop\'s position and the stores in match distance', () => {
    const venue = { store: 'Taco Town', center: pos, radius: 30, folded: ['a', 'b'], evidence: [] };
    expect(stopAnswerRows([], items, 0, TZ, { venues: [], pins: [venue] })[2]!.places).toEqual({ at: pos, stores: [{ store: 'Taco Town', meters: 0, pickups: 2 }] });
  });
});

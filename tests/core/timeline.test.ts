import { describe, expect, it } from 'vitest';
import { mergeTimelines, parseTimeline, type CrossCheck, type TimelineFile } from '../../src/core/timeline';
import validDay from '../fixtures/synthetic/SRC-01-valid-day.json?raw';
import skipped from '../fixtures/synthetic/SRC-01-skipped-segments.json?raw';
import rejected from '../fixtures/synthetic/SRC-01-rejected.json?raw';
import spike from '../fixtures/synthetic/DIST-10-timeline-path.json?raw';
import reA from '../fixtures/synthetic/SRC-07-resegmented-a.json?raw';
import reB from '../fixtures/synthetic/SRC-07-resegmented-b.json?raw';
import swA from '../fixtures/synthetic/SRC-07-phone-switch-a.json?raw';
import swB from '../fixtures/synthetic/SRC-07-phone-switch-b.json?raw';
import cfA from '../fixtures/synthetic/SRC-07-conflict-a.json?raw';
import cfB from '../fixtures/synthetic/SRC-07-conflict-b.json?raw';

const read = (id: string, text: string): TimelineFile => {
  const r = parseTimeline(id, text);
  if (!r.ok) throw new Error(r.warning.text);
  return r.file;
};
const at = (hm: string) => Date.parse(`2026-03-02T${hm}:00Z`);
const NO_CHECK: CrossCheck = { orderEventTimes: [], dashcamRuns: [] };
const sum = (xs: { distanceMeters: number | null }[]) => xs.reduce((s, x) => s + (x.distanceMeters ?? 0), 0);

describe('parseTimeline (SRC-01, SRC-02, SRC-05)', () => {
  it('reads a valid day: facts, origins, duplicate path points once, no warnings', () => {
    const f = read('v', validDay);
    expect(f.warnings).toEqual([]);
    expect(f.visits.map((v) => [v.start, v.end])).toEqual([[at('08:00'), at('08:30')], [at('08:45'), at('09:30')], [at('09:40'), at('10:30')]]);
    expect(f.visits[0]).toMatchObject({ semanticType: 'HOME', placeId: 'home-1', origins: [{ fileId: 'v', segment: 0 }], cut: false });
    expect(f.activities.map((a) => [a.mode, a.distanceMeters])).toEqual([['IN_PASSENGER_VEHICLE', 5600], ['WALKING', 120]]);
    expect(f.points.map((p) => p.time)).toEqual(['08:30', '08:31', '08:32', '08:33', '08:34'].map(at));
    expect(f.duplicatePoints).toBe(2);
    expect(f.points[4]!.origin).toEqual({ fileId: 'v', segment: 6, point: 2 });
  });

  it('skips bad segments and points one by one with a code and origin, and reads the rest', () => {
    const f = read('s', skipped);
    expect(f.warnings.map((w) => [w.code, w.origin])).toEqual([
      ['TL_BAD_TIME', { fileId: 's', segment: 1 }],
      ['TL_BAD_TIME', { fileId: 's', segment: 2 }],
      ['TL_BAD_TIME', { fileId: 's', segment: 3 }],
      ['TL_UNKNOWN_KIND', { fileId: 's', segment: 4 }],
      ['TL_BAD_COORD', { fileId: 's', segment: 5 }],
      ['TL_BAD_POINT', { fileId: 's', segment: 6, point: 1 }],
    ]);
    expect(f.visits).toHaveLength(1);
    expect(f.activities).toHaveLength(1);
    expect(f.points).toHaveLength(2);
  });

  it('rejects a file that is not JSON or has no semanticSegments, and warns on an empty one', () => {
    expect(parseTimeline('r', rejected)).toMatchObject({ ok: false, warning: { code: 'TL_NO_SEGMENTS' } });
    expect(parseTimeline('r', 'not json')).toMatchObject({ ok: false, warning: { code: 'TL_NOT_JSON' } });
    const empty = parseTimeline('r', '{ "semanticSegments": [] }');
    expect(empty.ok && empty.file.warnings.map((w) => w.code)).toEqual(['TL_NO_VISITS']);
  });

  it('reads Z times and nine fraction digits, and keeps an end equal to the start', () => {
    const seg = { startTime: '2026-03-02T08:00:00.123456789Z', endTime: '2026-03-02T08:00:00.123456789Z', visit: { topCandidate: { placeLocation: { latLng: '10.0°, 20.0°' } } } };
    const f = read('z', JSON.stringify({ semanticSegments: [seg] }));
    expect(f.warnings).toEqual([]);
    expect(f.visits[0]).toMatchObject({ start: at('08:00') + 123, end: at('08:00') + 123 });
  });
});

describe('DIST-10 on Timeline path points', () => {
  it('drops a 2 km spike, keeps it with its origin, also after the merge', () => {
    const f = read('d', spike);
    expect(f.points).toHaveLength(4);
    expect(f.droppedPoints.map((p) => p.origin)).toEqual([{ fileId: 'd', segment: 1, point: 2 }]);
    expect(mergeTimelines([f], NO_CHECK, []).droppedPoints).toEqual(f.droppedPoints);
  });
});

describe('mergeTimelines (SRC-07)', () => {
  it('one file comes out unchanged, and the same file twice is a no-op', () => {
    const f = read('v', validDay);
    const one = mergeTimelines([f], NO_CHECK, []);
    expect(one).toEqual({ visits: f.visits, activities: f.activities, points: f.points, droppedPoints: [], stretches: [] });
    expect(mergeTimelines([f, read('v', validDay)], NO_CHECK, [])).toEqual(one);
  });

  it('files that agree after Google re-segmented count once, the latest wins, no stretch', () => {
    const a = read('a', reA), b = read('b', reB);
    const m = mergeTimelines([a, b], NO_CHECK, []);
    expect(m.stretches).toEqual([]);
    expect(m.visits.map((v) => v.origins)).toEqual(b.visits.map((v) => v.origins));
    expect(m.visits).toHaveLength(b.visits.length);
    expect(m.activities).toHaveLength(b.activities.length);
    expect(sum(m.activities)).toBe(sum(b.activities));
    expect(sum(m.activities)).toBeLessThan(sum(a.activities) + sum(b.activities));
  });

  it('a phone switch joins the visit cut inside the stop both agree on, with no overlap', () => {
    const m = mergeTimelines([read('a', swA), read('b', swB)], NO_CHECK, []);
    expect(m.stretches).toEqual([]);
    expect(m.visits).toHaveLength(3);
    const joined = m.visits[1]!;
    expect(joined).toMatchObject({ start: at('09:20'), end: at('13:00'), cut: true });
    expect(joined.origins).toEqual([{ fileId: 'a', segment: 2 }, { fileId: 'b', segment: 0 }]);
    expect(m.activities.map((x) => x.distanceMeters)).toEqual([11000, 11100]);
    const all = [...m.visits, ...m.activities].sort((x, y) => x.start - y.start);
    all.slice(1).forEach((s, i) => expect(s.start).toBeGreaterThanOrEqual(all[i]!.end));
  });

  describe('a personal drive only the newer file has', () => {
    const a = read('a', cfA), b = read('b', cfB);
    const stretchStart = at('08:20'), stretchEnd = at('09:00');

    it('with no evidence the stretch is pending: newer facts, confidence 0', () => {
      const m = mergeTimelines([a, b], NO_CHECK, []);
      expect(m.stretches).toEqual([{
        start: stretchStart, end: stretchEnd, newerFile: 'b', olderFiles: ['a'],
        newerScore: null, olderScore: null, units: 0, resolution: 'pending', winner: 'newer', confidence: 0,
      }]);
      expect(m.visits.map((v) => v.start)).toEqual(b.visits.map((v) => v.start));
      expect(m.activities).toEqual(b.activities);
    });

    it('an order event at the older file stop makes it the winner', () => {
      const m = mergeTimelines([a, b], { orderEventTimes: [at('08:30')], dashcamRuns: [] }, []);
      expect(m.stretches[0]).toMatchObject({ resolution: 'evidence', winner: 'older', confidence: 0.8, olderScore: 1, newerScore: 0, units: 1 });
      expect(m.activities).toEqual([]);
      expect(m.visits).toHaveLength(1);
      expect(m.visits[0]!.origins.map((o) => o.fileId).sort()).toEqual(['a', 'b']);
    });

    it('a dashcam run over the drive makes the newer file the winner', () => {
      const m = mergeTimelines([a, b], { orderEventTimes: [], dashcamRuns: [{ start: at('08:22'), end: at('08:38') }] }, []);
      expect(m.stretches[0]).toMatchObject({ resolution: 'evidence', winner: 'newer', newerScore: 1, olderScore: 0 });
      expect(m.activities).toEqual(b.activities);
    });

    it('a stored answer decides, whatever the evidence', () => {
      const check = { orderEventTimes: [at('08:30')], dashcamRuns: [] };
      const newer = mergeTimelines([a, b], check, [{ fileId: 'b', start: stretchStart, end: stretchEnd }]);
      expect(newer.stretches[0]).toMatchObject({ resolution: 'answer', winner: 'newer', confidence: 1 });
      const older = mergeTimelines([a, b], NO_CHECK, [{ fileId: 'a', start: stretchStart, end: stretchEnd }]);
      expect(older.stretches[0]).toMatchObject({ resolution: 'answer', winner: 'older', confidence: 1 });
      const unrelated = mergeTimelines([a, b], NO_CHECK, [{ fileId: 'a', start: at('12:00'), end: at('13:00') }]);
      expect(unrelated.stretches[0]!.resolution).toBe('pending');
    });

    it('needs the score to be 0.3 higher: 0.75 against 0.5 is pending, 1.0 against 0.5 wins', () => {
      const run = [{ start: at('08:20'), end: at('08:40') }];
      const close = mergeTimelines([a, b], { orderEventTimes: [at('08:30'), at('08:35'), at('08:50')], dashcamRuns: run }, []);
      expect(close.stretches[0]).toMatchObject({ olderScore: 0.75, newerScore: 0.5, resolution: 'pending', confidence: 0 });
      const clear = mergeTimelines([a, b], { orderEventTimes: [at('08:30'), at('08:35'), at('08:50'), at('08:55')], dashcamRuns: [] }, []);
      expect(clear.stretches[0]).toMatchObject({ olderScore: 1, newerScore: 0.5, resolution: 'evidence', winner: 'older' });
    });
  });
});

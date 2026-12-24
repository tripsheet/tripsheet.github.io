import { describe, expect, it } from 'vitest';
import { mergeTimelines, parseTimeline, positionDays, type CrossCheck, type TimelineFacts, type TimelineFile } from '../../src/core/timeline';
import validDay from '../fixtures/synthetic/SRC-01-valid-day.json?raw';
import skipped from '../fixtures/synthetic/SRC-01-skipped-segments.json?raw';
import rejected from '../fixtures/synthetic/SRC-01-rejected.json?raw';
import rawPositions from '../fixtures/synthetic/SRC-01-raw-positions.json?raw';
import v1Copy from '../fixtures/synthetic/SRC-11-v1-copy.json?raw';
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

// Inline synthetic segments for off-minute edges. Times are HH:MM or HH:MM:SS on 2026-03-02 (UTC).
const iso = (hm: string) => `2026-03-02T${hm.length === 5 ? `${hm}:00` : hm}Z`;
const ll = (lat: number) => `${lat}°, 20°`;
const vis = (s: string, e: string, lat: number) => ({ startTime: iso(s), endTime: iso(e), visit: { topCandidate: { placeLocation: { latLng: ll(lat) } } } });
const drive = (s: string, e: string, from: number, to: number, meters: number) => ({
  startTime: iso(s), endTime: iso(e),
  activity: { start: { latLng: ll(from) }, end: { latLng: ll(to) }, distanceMeters: meters, topCandidate: { type: 'IN_PASSENGER_VEHICLE' } },
});
const fileOf = (id: string, ...segs: object[]) => read(id, JSON.stringify({ semanticSegments: segs }));
// SEG-01 style: visits and activities touch, never overlap and leave no hole.
const expectSeamless = (m: TimelineFacts) => {
  const all = [...m.visits, ...m.activities].sort((x, y) => x.start - y.start);
  all.slice(1).forEach((x, i) => expect(x.start).toBe(all[i]!.end));
};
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

  it('keeps a drive to the end of a dead-end street and back, with times in whole minutes (issue #50)', () => {
    // [minute, meters north]: the end of the street is reached and left within the minutes of the points 300 m back.
    const path = [[0, 0], [1, 600], [2, 1200], [2, 1500], [3, 1700], [18, 1700], [19, 1500], [19, 1200], [20, 600], [21, 0]]
      .map(([m, north]) => ({
        point: `${(10 + north! / 111_195).toFixed(6)}°, 20.000000°`,
        time: `2026-03-02T08:${String(m).padStart(2, '0')}:00Z`,
      }));
    const seg = { startTime: '2026-03-02T08:00:00Z', endTime: '2026-03-02T08:30:00Z', timelinePath: path };
    const f = read('e', JSON.stringify({ semanticSegments: [seg] }));
    expect(f.droppedPoints).toEqual([]);
    expect(f.points).toHaveLength(path.length);
  });
});

describe('mergeTimelines (SRC-07)', () => {
  it('one file comes out unchanged, and the same file twice is a no-op', () => {
    const f = read('v', validDay);
    const one = mergeTimelines([f], NO_CHECK, []);
    expect(one).toEqual({ visits: f.visits, activities: f.activities, points: f.points, droppedPoints: [], positions: [], droppedPositions: [], track: f.points, stretches: [] });
    expect(mergeTimelines([f, read('v', validDay)], NO_CHECK, [])).toEqual(one);
  });

  // No expectSeamless here: b's walk lies inside its visit, a nested segment of one file that passes through to #69.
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
    expectSeamless(m);
  });

  describe('a personal drive only the newer file has', () => {
    const a = read('a', cfA), b = read('b', cfB);
    const stretchStart = at('08:20'), stretchEnd = at('09:00');

    it('with no evidence the stretch is pending: newer facts, confidence 0', () => {
      const m = mergeTimelines([a, b], NO_CHECK, []);
      expect(m.stretches).toEqual([{
        start: stretchStart, end: stretchEnd, newerFile: 'b', olderFiles: ['a'],
        newerScore: null, olderScore: null, units: 0, resolution: 'pending', winner: 'newer', confidence: 0,
        shows: [{ fileId: 'b', drives: { count: 1, meters: expect.closeTo(11_120, -1), untyped: 0 } }, { fileId: 'a', drives: { count: 0, meters: 0, untyped: 0 } }],
      }]);
      expect(m.visits.map((v) => v.start)).toEqual(b.visits.map((v) => v.start));
      expect(m.activities).toEqual(b.activities);
    });

    it('an order event at the older file stop makes it the winner', () => {
      const m = mergeTimelines([a, b], { orderEventTimes: [at('08:30')], dashcamRuns: [] }, []);
      expect(m.stretches[0]).toMatchObject({ resolution: 'evidence', winner: 'older', confidence: 0.8, olderScore: 1, newerScore: 0, units: 1 });
      expect(m.activities).toEqual([]);
      expect(m.visits).toHaveLength(1);
      expectSeamless(m);
      expect(m.visits[0]!.origins.map((o) => o.fileId).sort()).toEqual(['a', 'b']);
    });

    it('a dashcam run over the drive makes the newer file the winner', () => {
      const m = mergeTimelines([a, b], { orderEventTimes: [], dashcamRuns: [{ start: at('08:22'), end: at('08:38') }] }, []);
      expect(m.stretches[0]).toMatchObject({ resolution: 'evidence', winner: 'newer', newerScore: 1, olderScore: 0 });
      expect(m.activities).toEqual(b.activities);
      expectSeamless(m);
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

describe('mergeTimelines at off-minute edges and with several files (SRC-07)', () => {
  it('a boundary Google moved by seconds at the edge of shared time is no conflict', () => {
    const a = fileOf('a', vis('08:00', '09:00', 10), drive('09:00', '09:30:40', 10, 10.1, 11000));
    const b = fileOf('b', vis('08:30', '09:00', 10), drive('09:00', '09:30', 10, 10.1, 11000), vis('09:30', '10:00', 10.1));
    const m = mergeTimelines([a, b], NO_CHECK, []);
    expect(m.stretches).toEqual([]);
    expect(m.activities).toHaveLength(1);
    expectSeamless(m);
  });

  it('leaves no hole where the newer file covers only part of the minute it is given', () => {
    const a = fileOf('a', vis('09:30', '10:00:50', 10));
    const b = fileOf('b', drive('10:00:20', '10:20', 10, 10.1, 11000), vis('10:20', '11:00', 10.1));
    const m = mergeTimelines([a, b], NO_CHECK, []);
    expect(m.visits.map((v) => [v.start, v.end])).toEqual([[at('09:30'), at('10:00') + 20_000], [at('10:20'), at('11:00')]]);
    expectSeamless(m);
  });

  it('joins a visit cut at a seam with the next file visit that starts exactly there', () => {
    const a = fileOf('a', vis('09:00', '10:00:50', 10));
    const b = fileOf('b', vis('10:00:40', '11:00', 10));
    const m = mergeTimelines([a, b], NO_CHECK, []);
    expect(m.visits).toHaveLength(1);
    expect(m.visits[0]).toMatchObject({ start: at('09:00'), end: at('11:00'), cut: true });
  });

  it('keeps one zero-length segment that two identical exports share', () => {
    const segs = [vis('08:00', '08:30', 10), drive('08:30', '08:30', 10, 10.05, 5000)];
    const m = mergeTimelines([fileOf('a', ...segs), fileOf('b', ...segs)], NO_CHECK, []);
    expect(m.activities).toHaveLength(1);
  });

  it('switches phones off the minute without a hole, with one joined visit', () => {
    const a = fileOf('a', vis('08:00', '09:00:20', 10), drive('09:00:20', '09:20:40', 10, 10.1, 11000), vis('09:20:40', '12:00:30', 10.1));
    const b = fileOf('b', vis('11:00:15', '13:00:40', 10.1), drive('13:00:40', '13:20:10', 10.1, 10.2, 11100), vis('13:20:10', '18:00', 10.2));
    const m = mergeTimelines([a, b], NO_CHECK, []);
    expect(m.stretches).toEqual([]);
    expect(m.visits.map((v) => [v.start, v.end])).toEqual([[at('08:00'), at('09:00') + 20_000], [at('09:20') + 40_000, at('13:00') + 40_000], [at('13:20') + 10_000, at('18:00')]]);
    expect(m.activities).toHaveLength(2);
    expectSeamless(m);
  });

  it('keeps a stretch where a later file only agrees with the provisional owner', () => {
    const a = fileOf('a', vis('08:00', '09:00', 10));
    const segs = [vis('08:00', '08:20', 10), drive('08:20', '08:40', 10, 10.1, 1000), vis('08:40', '09:00', 10.1)];
    const m = mergeTimelines([a, fileOf('b', ...segs), fileOf('c', ...segs)], NO_CHECK, []);
    expect(m.stretches).toMatchObject([{ newerFile: 'b', resolution: 'pending', start: at('08:20'), end: at('09:00') }]);
    expect(m.activities).toHaveLength(1);
  });

  describe('an answer that names one of several older files (issue #448)', () => {
    // a: a 12 km drive 08:10-08:20; c, imported next: a drive 08:50-09:00 and nothing before 08:25; b, the newest: one stay elsewhere.
    const files = [
      fileOf('a', vis('08:00', '08:10', 10), drive('08:10', '08:20', 10, 10.1, 12_000), vis('08:20', '08:50', 10.1)),
      fileOf('c', vis('08:25', '08:50', 10.1), drive('08:50', '09:00', 10.1, 10.2, 13_000), vis('09:00', '09:30', 10.2)),
      fileOf('b', vis('08:00', '09:30', 11)),
    ];
    const whole = { start: at('08:00'), end: at('09:30') };
    const go = (...answers: { start: number; end: number; fileId: string }[]) => mergeTimelines(files, NO_CHECK, answers);
    const shape = (m: TimelineFacts) => m.stretches.map((s) => [s.start, s.end, s.resolution]);

    it('decides only the time that file covers; the rest, where the other files disagree, still asks', () => {
      expect(shape(go())).toEqual([[whole.start, whole.end, 'pending']]);
      const m = go({ ...whole, fileId: 'c' });
      expect(shape(m)).toEqual([[at('08:00'), at('08:25'), 'pending'], [at('08:25'), at('09:30'), 'answer']]);
      expect(m.stretches[0]).toMatchObject({ newerFile: 'b', olderFiles: ['a'] });
      expect(m.activities.map((x) => x.distanceMeters)).toEqual([13_000]); // never a's drive, which the user did not choose
      const n = go({ ...whole, fileId: 'a' });
      expect(n.activities.map((x) => x.distanceMeters)).toEqual([12_000]);
      expect(shape(n)).toEqual([[at('08:00'), at('08:50'), 'answer'], [at('08:50'), at('09:30'), 'pending']]);
    });

    it('a second answer settles the rest; choosing the newest file settles all at once', () => {
      const m = go({ ...whole, fileId: 'c' }, { start: at('08:00'), end: at('08:25'), fileId: 'a' });
      expect(m.stretches.map((s) => s.resolution)).toEqual(['answer', 'answer']);
      expect(m.activities.map((x) => x.distanceMeters)).toEqual([12_000, 13_000]);
      expect(shape(go({ ...whole, fileId: 'b' }))).toEqual([[whole.start, whole.end, 'answer']]);
    });

    it('an answer about one older file does not bring back its drive outside its range, which the user rejected', () => {
      const x = fileOf('x', vis('08:00', '08:10', 10), drive('08:10', '08:40', 10, 10.1, 12_000), vis('08:40', '08:50', 10.1), drive('08:50', '09:00', 10.1, 10.2, 8000), vis('09:00', '09:10', 10.2));
      const y = fileOf('y', vis('08:00', '09:10', 10.1)), z = fileOf('z', vis('08:00', '09:10', 12));
      const answers = [{ start: at('08:00'), end: at('08:40'), fileId: 'x' }, { start: at('08:50'), end: at('09:10'), fileId: 'y' }];
      expect(mergeTimelines([x, y], NO_CHECK, answers).activities.map((d) => d.distanceMeters)).toEqual([12_000]);
      const m = mergeTimelines([x, y, z], NO_CHECK, answers);
      expect(m.activities.map((d) => d.distanceMeters)).toEqual([12_000]);
      expect(shape(m)).toEqual([[at('08:00'), at('08:42'), 'answer'], [at('08:42'), at('08:48'), 'pending'], [at('08:48'), at('09:10'), 'answer']]);
      expectSeamless(m);
    });

    it('a question narrowed by a later file closes when it is answered (issue #451)', () => {
      const three = [fileOf('a', vis('08:00', '08:10', 10), drive('08:10', '08:20', 10, 10.1, 12_000), vis('08:20', '10:00', 10.1)), fileOf('b', vis('08:00', '10:00', 11)), fileOf('c', vis('08:30', '10:00', 12))];
      const open = mergeTimelines(three, NO_CHECK, []);
      expect(open.stretches[0]).toMatchObject({ start: at('08:00'), end: at('08:30'), resolution: 'pending' });
      const m = mergeTimelines(three, NO_CHECK, [{ start: at('08:00'), end: at('08:30'), fileId: 'a' }]);
      expect(shape(m)).toEqual([[at('08:00'), at('08:30'), 'answer'], [at('08:30'), at('10:00'), 'pending']]);
      expect(m.activities.map((d) => d.distanceMeters)).toEqual([12_000]);
    });

    it('an answer to one question neither overrides nor closes the question next to it (issue #451)', () => {
      const three = [
        fileOf('a', vis('08:00', '08:10', 10), drive('08:10', '08:20', 10, 10.1, 12_000), vis('08:20', '10:00', 10.1)),
        fileOf('b', vis('08:00', '08:05', 11), drive('08:05', '08:15', 11, 11.05, 7000), vis('08:15', '10:00', 11.05)),
        fileOf('c', vis('08:30', '10:00', 12)),
      ];
      const first = { start: at('08:00'), end: at('08:30'), fileId: 'a' }, second = { start: at('08:30'), end: at('10:00'), fileId: 'b' };
      const both = mergeTimelines(three, NO_CHECK, [first, second]);
      expect(both.stretches.every((s) => s.resolution === 'answer')).toBe(true);
      expect(both.activities.map((d) => d.distanceMeters)).toEqual([12_000]);
      const one = mergeTimelines(three, NO_CHECK, [second]).stretches.filter((s) => s.resolution === 'pending');
      expect(one).toHaveLength(1);
      expect(one[0]!.start).toBe(at('08:00'));
    });

    it('a narrowed question offers only the files with a record in what is left of it', () => {
      const four = [fileOf('a', vis('08:00', '08:50', 10)), fileOf('c', vis('08:50', '09:30', 10)), fileOf('b', vis('08:00', '09:30', 11)), fileOf('d', vis('08:40', '09:30', 12))];
      expect(mergeTimelines(four, NO_CHECK, []).stretches[0]).toMatchObject({ start: at('08:00'), end: at('08:40'), newerFile: 'b', olderFiles: ['a'] });
    });
  });

  it('issue #435: what each file shows in a pending stretch: its own drives, a crossing drive by its share of time', () => {
    // The older file: one long drive 08:10 to 09:10, half of it after 08:40. The newer: a stay to 08:40, then a drive of no distance (straight line) and a walk.
    const a = fileOf('a', vis('08:00', '08:10', 10), drive('08:10', '09:10', 10, 10.3, 36_000), vis('09:10', '10:00', 10.3));
    const walk = { ...drive('09:20', '09:30', 10.1, 10.11, 1200), activity: { ...drive('09:20', '09:30', 10.1, 10.11, 1200).activity, topCandidate: { type: 'WALKING' } } };
    const none = drive('08:40', '08:50', 10, 10.1, 0);
    const b = fileOf('b', vis('08:00', '08:40', 10), { ...none, activity: { ...none.activity, distanceMeters: undefined } }, vis('08:50', '09:20', 10.1), walk);
    const [s] = mergeTimelines([a, b], NO_CHECK, []).stretches;
    expect(s).toMatchObject({ resolution: 'pending', start: at('08:10'), end: at('09:30') });
    expect(s!.shows!.map((x) => [x.fileId, x.drives!.count, Math.round(x.drives!.meters / 100)])).toEqual([['b', 1, 111], ['a', 1, 360]]);
    // The same older file cut at a stay both files agree on: only the drive's part inside counts.
    const c = fileOf('c', vis('08:40', '09:40', 10));
    const [cut] = mergeTimelines([fileOf('a', vis('08:00', '08:10', 10), drive('08:10', '09:10', 10, 10.3, 36_000)), c], NO_CHECK, []).stretches;
    expect(cut).toMatchObject({ start: at('08:40'), end: at('09:10') });
    expect(cut!.shows).toEqual([{ fileId: 'c', drives: { count: 0, meters: 0, untyped: 0 } }, { fileId: 'a', drives: { count: 1, meters: 18_000, untyped: 0 } }]);
  });

  it('issue #435: a drive never shows less than its straight line, a movement of no type is named, a file with no record there is not offered', () => {
    const short = drive('08:10', '08:20', 10, 10.1, 500);
    const untyped = { ...drive('08:30', '08:40', 10.1, 10.2, 11_000), activity: { ...drive('08:30', '08:40', 10.1, 10.2, 11_000).activity, topCandidate: {} } };
    const [s] = mergeTimelines([fileOf('a', vis('08:00', '09:00', 11)), fileOf('b', vis('08:00', '08:10', 10), short, vis('08:20', '08:30', 10.1), untyped, vis('08:40', '09:00', 10.2))], NO_CHECK, []).stretches;
    expect(s!.shows![0]!.drives).toMatchObject({ count: 1, untyped: 1 });
    expect(s!.shows![0]!.drives!.meters).toBeGreaterThan(11_000);
    // A later conflict takes 08:30-09:00, so the first stretch is narrowed to a half hour in which o2 has no record.
    const m = mergeTimelines([fileOf('o1', vis('08:00', '08:30', 10)), fileOf('o2', vis('08:30', '09:00', 10)), fileOf('n1', vis('08:00', '09:00', 11)), fileOf('n2', vis('08:30', '09:00', 12))], NO_CHECK, []);
    expect(m.stretches[0]).toMatchObject({ start: at('08:00'), end: at('08:30') });
    expect(m.stretches[0]!.shows!.map((x) => x.fileId)).toEqual(['n1', 'o1']);
  });

  it('issue #435: a drive of a DIST-02 distance shows the path from the stay before to the stay after, not only between its points', () => {
    const path = { startTime: iso('08:12'), endTime: iso('08:18'), timelinePath: [{ point: ll(10.05), time: iso('08:14') }, { point: ll(10.051), time: iso('08:15') }] };
    const [s] = mergeTimelines([fileOf('a', vis('08:00', '09:00', 11)), fileOf('b', vis('08:00', '08:10', 10), drive('08:10', '08:20', 10, 10.1, 200), path, vis('08:20', '09:00', 10.1))], NO_CHECK, []).stretches;
    expect(s!.shows![0]!.drives!.count).toBe(1);
    expect(Math.round(s!.shows![0]!.drives!.meters / 100)).toBe(111);
  });

  it('narrows a stretch to where no later conflict decided it again, and keeps the later one', () => {
    const a = fileOf('a', vis('08:00', '09:00', 10));
    const b = fileOf('b', vis('08:00', '08:20', 10), drive('08:20', '08:40', 10, 10.1, 11000), vis('08:40', '09:00', 10.1));
    const c = fileOf('c', vis('08:00', '08:20', 10), drive('08:20', '08:40', 10, 10.1, 11000), vis('08:40', '08:45', 10.1),
      drive('08:45', '08:55', 10.1, 10.05, 9000), vis('08:55', '09:00', 10.05));
    const m = mergeTimelines([a, b, c], { orderEventTimes: [], dashcamRuns: [{ start: at('08:46'), end: at('08:54') }] }, []);
    expect(m.stretches).toMatchObject([
      { newerFile: 'b', resolution: 'pending', start: at('08:20'), end: at('08:45') },
      { newerFile: 'c', resolution: 'evidence', winner: 'newer', start: at('08:45'), end: at('09:00') },
    ]);
    expect(m.activities.map((x) => x.distanceMeters)).toEqual([11000, 9000]);
    expectSeamless(m);
  });

  it('takes path points from the owner of their time, never interleaved, dropped ones too', () => {
    const STEP = 0.0054;
    const line = (from: number, to: number, spike: number) => ({
      startTime: iso('08:00'), endTime: iso('10:00'),
      timelinePath: Array.from({ length: to - from + 1 }, (_, i) => {
        const min = from + i;
        const hm = `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
        return { point: `${10 + (min - 480) * STEP}°, ${min === spike ? 20.02 : 20}°`, time: iso(hm) };
      }),
    });
    const a = fileOf('a', vis('08:00', '09:00', 10), line(480, 539, 490), line(480, 539, 525));
    const b = fileOf('b', vis('08:30', '10:00', 10), line(510, 569, 530));
    const m = mergeTimelines([a, b], NO_CHECK, []);
    const owner = m.points.map((p) => p.origin.fileId);
    expect(owner.join('').replace(/a+b+/, '')).toBe('');
    expect(m.points.map((p) => p.time)).toEqual([...m.points.map((p) => p.time)].sort((x, y) => x - y));
    expect(m.droppedPoints.map((p) => [p.origin.fileId, p.time])).toEqual([['a', at('08:10')], ['b', at('08:50')]]);
  });
});

describe('raw positions (SRC-01, SRC-05, SRC-07, DIST-10; D-54)', () => {
  const secs = (hms: string) => Date.parse(`2026-03-02T${hms}Z`);
  it('keeps exactly the positions of at most 50 m, once, with accuracy, source, speed and signal origin', () => {
    const f = read('r', rawPositions);
    expect(f.positions.map((p) => [p.time, p.accuracy, p.source, p.speed, p.origin])).toEqual([
      [secs('08:10:30'), 9, 'GPS', 5, { fileId: 'r', signal: 0 }],
      [secs('08:12:00'), 20, 'WIFI', 4, { fileId: 'r', signal: 1 }],
      [secs('08:14:00'), 9, 'GPS', 6, { fileId: 'r', signal: 8 }],
    ]);
    expect(f.droppedPositions).toEqual([]);
    expect(f.warnings.map((w) => w.code)).toEqual([]); // records left out raise no warnings
    expect(f.points).toHaveLength(3); // the path points are a stream of their own
  });
  it('a file with no rawSignals has no positions', () => {
    expect(read('p', validDay).positions).toEqual([]);
  });
  it('DIST-10 drops a lone far position on the positions stream alone', () => {
    const p = (m: number, lat: number) => ({ position: { LatLng: `${lat}°, 20°`, timestamp: `2026-03-02T08:${String(m).padStart(2, '0')}:00Z`, accuracyMeters: 5, source: 'WIFI' } });
    const f = read('o', JSON.stringify({ semanticSegments: [], rawSignals: [p(0, 10), p(1, 10.001), p(2, 10.5), p(3, 10.003), p(4, 10.004)] }));
    expect(f.droppedPositions.map((x) => x.origin.signal)).toEqual([2]);
    expect(f.positions).toHaveLength(4);
  });
  it('SRC-07: positions come from the latest file with positions in the minute, and the track holds both streams', () => {
    const a = read('a', rawPositions);
    const m = mergeTimelines([a], NO_CHECK, []);
    expect(m.positions).toEqual(a.positions);
    // DIST-11: the path points at 08:12:00 and 08:15:00 have a position within 60 s (08:12:00, 08:14:00) and add nothing; 08:18:00 stays.
    expect(m.track.map((p) => p.time)).toEqual([secs('08:10:30'), secs('08:12:00'), secs('08:14:00'), secs('08:18:00')]);
  });
  it('SRC-07: positions never change which path points survive (D-54; issue #183)', () => {
    const path = (id: string, hm: string) => read(id, JSON.stringify({ semanticSegments: [
      vis('08:00', '08:10', 10),
      { startTime: iso('09:00'), endTime: iso('09:05'), timelinePath: [{ point: ll(10.5), time: iso(`${hm}:00`) }] },
    ] }));
    const a = path('a', '09:01');
    const pos = { position: { LatLng: ll(10.6), timestamp: iso('09:01:30'), accuracyMeters: 5, source: 'GPS' } };
    const b = read('b', JSON.stringify({ semanticSegments: [vis('08:00', '08:10', 10)], rawSignals: [pos] }));
    expect(a.points).toHaveLength(1);
    expect(b.positions).toHaveLength(1);
    const alone = mergeTimelines([a], NO_CHECK, []);
    const both = mergeTimelines([a, b], NO_CHECK, []);
    expect(both.points).toEqual(alone.points);
    expect(both.points).toHaveLength(1);
  });
  it('a version-1 copy has no positions and still parses; version 3 or a bad signalIndex is TL_BAD_COPY', () => {
    const v1 = JSON.stringify(JSON.parse(v1Copy));
    const r = read('c', v1);
    expect(r.positions).toEqual([]);
    expect(r.visits.length).toBeGreaterThan(0);
    const copy = (o: object) => JSON.stringify({ format: 'tripsheet-timeline', version: 2, segmentIndex: [], semanticSegments: [], signalIndex: [3, 9], rawSignals: [{}, {}], ...o });
    expect(parseTimeline('c', copy({}))).toMatchObject({ ok: true });
    for (const bad of [{ version: 3 }, { signalIndex: [3] }, { signalIndex: [9, 3] }, { signalIndex: [3, 3] }, { signalIndex: undefined }, { rawSignals: undefined }]) {
      expect(parseTimeline('c', copy(bad))).toMatchObject({ ok: false, warning: { code: 'TL_BAD_COPY' } });
    }
  });
});

describe('positionDays (STO-10, D-57)', () => {
  const at = (iso: string): { time: number; lat: number; lng: number } => ({ time: Date.parse(iso), lat: 0, lng: 0 });
  it('groups consecutive local dates and splits on a date with no position', () => {
    const ps = [at('2026-11-03T12:00:00Z'), at('2026-11-01T12:00:00Z'), at('2026-11-02T23:59:00Z'), at('2026-11-05T01:00:00Z')];
    expect(positionDays(ps, 'UTC')).toEqual([{ first: '2026-11-01', last: '2026-11-03' }, { first: '2026-11-05', last: '2026-11-05' }]);
    expect(positionDays([], 'UTC')).toEqual([]);
  });
  it('uses the local date, also at a quarter-hour offset and across the year end', () => {
    // 2026-12-31T18:20Z is 2027-01-01 00:05 in Kathmandu (+05:45); 18:10Z is still 2026-12-31 23:55.
    expect(positionDays([at('2026-12-31T18:10:00Z'), at('2026-12-31T18:20:00Z')], 'Asia/Kathmandu'))
      .toEqual([{ first: '2026-12-31', last: '2027-01-01' }]);
    expect(positionDays([at('2026-11-02T03:00:00Z')], 'America/Los_Angeles')).toEqual([{ first: '2026-11-01', last: '2026-11-01' }]);
  });
});

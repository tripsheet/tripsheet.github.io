import { describe, expect, it } from 'vitest';
import { parseTimeline, type Origin, type TimelineFile, type TimelineParse } from '../../src/core/timeline';
import { createTimelineCompactor, positionsOnlyCopy, timelineKeepFrom, upgradeCopy, type CompactResult } from '../../src/core/timelineCompact';
import rawPositions from '../fixtures/synthetic/SRC-01-raw-positions.json?raw';
import v1Copy from '../fixtures/synthetic/SRC-11-v1-copy.json?raw';
import cutoffFixture from '../fixtures/synthetic/SRC-11-cutoff.json?raw';

const fixtures = import.meta.glob<string>('../fixtures/synthetic/*.json', { query: '?raw', import: 'default', eager: true });

const compact = (text: string, cutoffMs = -Infinity, chunk = Infinity, limits?: { output: number; segment: number }): CompactResult => {
  const c = createTimelineCompactor(cutoffMs, limits);
  if (chunk === Infinity) c.push(text);
  else for (let i = 0; i < text.length; i += chunk) if (!c.push(text.slice(i, i + chunk))) break;
  return c.end();
};
const copyOf = (text: string, cutoffMs = -Infinity): string => {
  const r = compact(text, cutoffMs);
  if (!r.ok) throw new Error(r.code);
  return r.text;
};
const isTimeline = (text: string): boolean => {
  try { const j = JSON.parse(text) as { semanticSegments?: unknown }; return Array.isArray(j.semanticSegments); } catch { return false; }
};
const doc = (segs: string): string => `{"semanticSegments":[${segs}]}`;
const SEG = '{"startTime":"2026-03-02T08:00:00Z","endTime":"2026-03-02T09:00:00Z","visit":{"topCandidate":{"placeLocation":{"latLng":"10.0°, 20.0°"}}}}';

describe('SRC-11 compact copy parses as the original (regression for SRC-01, SRC-05)', () => {
  const timelines = Object.entries(fixtures).filter(([, t]) => isTimeline(t));
  it('covers the synthetic Timeline fixtures', () => { expect(timelines.length).toBeGreaterThan(10); });
  for (const [path, text] of timelines) {
    it(`${path.split('/').pop()}: same facts, warnings and origins`, () => {
      expect(parseTimeline('f', copyOf(text))).toEqual(parseTimeline('f', text));
    });
  }
});

describe('timelineKeepFrom (SRC-11)', () => {
  const ny = 'America/New_York';
  it('keeps from January 1 two years before the year six months back', () => {
    expect(timelineKeepFrom(Date.UTC(2026, 11, 15), ny).date).toBe('2024-01-01');
    expect(timelineKeepFrom(Date.UTC(2027, 2, 10), ny).date).toBe('2024-01-01');
    expect(timelineKeepFrom(Date.parse('2027-06-30T23:59:00-04:00'), ny).date).toBe('2024-01-01');
    expect(timelineKeepFrom(Date.parse('2027-07-01T00:00:00-04:00'), ny).date).toBe('2025-01-01');
  });
  it('is local midnight of that date in the zone', () => {
    expect(timelineKeepFrom(Date.UTC(2026, 11, 15), ny).ms).toBe(Date.UTC(2024, 0, 1, 5));
    expect(timelineKeepFrom(Date.UTC(2026, 11, 15), 'UTC').ms).toBe(Date.UTC(2024, 0, 1));
    expect(timelineKeepFrom(Date.UTC(2026, 11, 15), 'Asia/Tokyo').ms).toBe(Date.UTC(2023, 11, 31, 15));
  });
  it('uses the zone for the import date', () => {
    // 2027-07-01 03:00 UTC is still June 30 in New York, already July 1 in UTC.
    expect(timelineKeepFrom(Date.UTC(2027, 6, 1, 3), ny).date).toBe('2024-01-01');
    expect(timelineKeepFrom(Date.UTC(2027, 6, 1, 3), 'UTC').date).toBe('2025-01-01');
  });
});

describe('SRC-11 cutoff boundary', () => {
  const cut = timelineKeepFrom(Date.UTC(2026, 11, 15), 'America/New_York');
  it('keeps exactly the segments not ending before the cutoff, with their original indexes', () => {
    const r = compact(cutoffFixture, cut.ms);
    if (!r.ok) throw new Error(r.code);
    const c = JSON.parse(r.text) as { segmentIndex: number[]; semanticSegments: unknown[] };
    // 0 ends 1 ms before; 1 ends exactly at the cutoff; 2, 6 and 8 end earlier; 7 has a bad end time (kept, warns).
    expect(c.segmentIndex).toEqual([1, 3, 4, 5, 7, 9, 10]);
    expect(c.semanticSegments).toHaveLength(7);
    expect([r.kept, r.dropped]).toEqual([7, 4]);
  });

  it('parses as the original without the left-out segments, origins mapped back', () => {
    const r = compact(cutoffFixture, cut.ms);
    if (!r.ok) throw new Error(r.code);
    const idx = (JSON.parse(r.text) as { segmentIndex: number[] }).segmentIndex;
    const original = JSON.parse(cutoffFixture) as { semanticSegments: unknown[] };
    const restricted = JSON.stringify({ semanticSegments: idx.map((i) => original.semanticSegments[i]) });
    const expected = parseTimeline('f', restricted);
    if (!expected.ok) throw new Error('fixture');
    const back = (o: Origin): Origin => ({ ...o, segment: idx[o.segment]! });
    const mapFile = (f: TimelineFile): TimelineFile => ({
      ...f,
      visits: f.visits.map((v) => ({ ...v, origins: v.origins.map(back) })),
      activities: f.activities.map((a) => ({ ...a, origins: a.origins.map(back) })),
      points: f.points.map((p) => ({ ...p, origin: back(p.origin) })),
      droppedPoints: f.droppedPoints.map((p) => ({ ...p, origin: back(p.origin) })),
      // SRC-05: the original files carry no copy index, so a raw position's origin is the same in both parses.
      warnings: f.warnings.map((w) => {
        const o = w.origin ? back(w.origin) : undefined;
        // The text names the segment index: rebuild it from the original index.
        const text = o ? w.text.replace(/(egment |of segment )\d+/, `$1${o.segment}`) : w.text;
        return { ...w, text, ...(o ? { origin: o } : {}) };
      }),
    });
    const got = parseTimeline('f', r.text);
    if (!got.ok) throw new Error('copy');
    // The segment numbers in warning texts are the original indexes (SRC-05), not the position in the copy.
    expect(got.file).toEqual(mapFile(expected.file));
    expect(got.file.warnings.map((w) => w.origin?.segment)).toEqual([5, 7, 9]);
    expect(got.file.points.map((p) => p.origin.segment)).toContain(4);
  });

  it('refuses a file of which every segment is older', () => {
    const r = compact(doc(SEG), Date.UTC(2030, 0, 1));
    expect(r).toEqual({ ok: false, code: 'TL_ALL_OLD' });
  });
  it('an empty segment list is stored, not refused', () => {
    expect(compact(doc(''), Date.UTC(2030, 0, 1))).toMatchObject({ ok: true, kept: 0, dropped: 0 });
  });
  it('holds no text of fields SRC-01 does not read', () => {
    const r = compact(cutoffFixture, cut.ms);
    if (!r.ok) throw new Error(r.code);
    for (const s of ['devicesRecords', 'probableActivities', 'altitudeMeters', 'probability', 'userLocationProfile', 'hierarchyLevel', 'frequentPlaces']) expect(r.text).not.toContain(s);
  });
});

describe('SRC-11 chunking', () => {
  it('gives the same copy for any chunk size', () => {
    const whole = copyOf(cutoffFixture);
    for (const size of [1, 2, 3, 7, 64]) {
      const r = compact(cutoffFixture, -Infinity, size);
      expect(r).toEqual({ ok: true, text: whole, kept: 11, dropped: 0, positions: 0 });
    }
  });
  it('handles tokens, literals and escapes split across chunks', () => {
    const text = '{"a":[-12.5e+3,true,false,null,"x\\u00e9\\n"],"semanticSegments":[1,"s",null,true,-0,{"endTime":"2020-01-01T00:00:00Z"},[]],"z":1}';
    const whole = copyOf(text);
    for (const size of [1, 2, 3, 5]) expect(compact(text, -Infinity, size)).toMatchObject({ ok: true, text: whole });
  });
});

describe('SRC-11 strictness (the reader rejects what JSON.parse rejects)', () => {
  const invalid: [string, string][] = [
    ['trailing comma in array', '{"semanticSegments":[1,]}'],
    ['trailing comma in object', '{"semanticSegments":[],}'],
    ['comment', '{"semanticSegments":[] /* c */}'],
    ['line comment', '{"semanticSegments":[]}// c'],
    ['leading zero', '{"semanticSegments":[01]}'],
    ['leading dot', '{"semanticSegments":[.5]}'],
    ['trailing dot', '{"semanticSegments":[1.]}'],
    ['lone minus', '{"semanticSegments":[-]}'],
    ['NaN', '{"semanticSegments":[NaN]}'],
    ['Infinity', '{"semanticSegments":[Infinity]}'],
    ['plus sign', '{"semanticSegments":[+1]}'],
    ['single quotes', "{'semanticSegments':[]}"],
    ['unquoted key', '{semanticSegments:[]}'],
    ['raw tab in string', '{"semanticSegments":["a\tb"]}'],
    ['raw newline in string', '{"semanticSegments":["a\nb"]}'],
    ['bad escape', '{"semanticSegments":["\\x"]}'],
    ['short unicode escape', '{"semanticSegments":["\\u12"]}'],
    ['bad hex in unicode escape', '{"semanticSegments":["\\u12G4"]}'],
    ['unclosed string', '{"semanticSegments":["abc]}'],
    ['two top-level values', '{"semanticSegments":[]}{}'],
    ['top-level value then text', '{"semanticSegments":[]} x'],
    ['truncated', '{"semanticSegments":[{"a":1},'],
    ['truncated in key', '{"semanticSeg'],
    ['empty', ''],
    ['only spaces', '  '],
    ['missing colon', '{"semanticSegments" []}'],
    ['missing comma', '{"semanticSegments":[1 2]}'],
    ['colon in array', '{"semanticSegments":[1:2]}'],
    ['mismatched close', '{"semanticSegments":[}'],
    ['bad literal', '{"semanticSegments":[tru]}'],
    ['capital literal', '{"semanticSegments":[True]}'],
    ['double comma', '{"semanticSegments":[1,,2]}'],
    ['key without value', '{"semanticSegments":}'],
    ['value in key position', '{"semanticSegments":[],1}'],
    ['exponent without digits', '{"semanticSegments":[1e]}'],
  ];
  for (const [name, text] of invalid) {
    it(`${name}: TL_NOT_JSON, and JSON.parse throws too`, () => {
      expect(() => JSON.parse(text)).toThrow();
      expect(compact(text)).toEqual({ ok: false, code: 'TL_NOT_JSON' });
      for (const size of [1, 3]) expect(compact(text, -Infinity, size)).toEqual({ ok: false, code: 'TL_NOT_JSON' });
    });
  }

  it('valid oddities read as JSON.parse reads them', () => {
    const seg = (extra: string) => `{"startTime":"2026-03-02T08:00:00Z","endTime":"2026-03-02T09:00:00Z","activity":{"start":{"latLng":"10.0°, 20.0°"},"end":{"latLng":"10.1°, 20.0°"},"distanceMeters":${extra}}}`;
    const texts = [
      `{"semanticSegments":[${seg('-0')}]}`,
      `{"semanticSegments":[${seg('1E+2')}]}`,
      `{"semanticSegments":[${seg('1e400')}]}`,
      `{"semanticSegments":[{"startTime":"2026-03-02T08:00:00Z","endTime":"2026-03-02T09:00:00Z","visit":{"topCandidate":{"placeLocation":{"latLng":"10.0°, 20.0°"},"placeId":"a\\/b \\ud83d\\ude00 😀 \\"q\\""}}}]}`,
      '{"\\u0073emanticSegments":[]}',
      `{"semanticSegments":"x","semanticSegments":[${SEG}]}`,
      `{"semanticSegments":[${SEG}],"semanticSegments":[]}`,
      `{"semanticSegments":[{"startTime":"2026-03-02T08:00:00Z","startTime":"x","endTime":"2026-03-02T09:00:00Z","visit":{}}]}`,
      `  \n{"x":{"semanticSegments":[1]},"semanticSegments":[${SEG}] }\r\n`,
      `{"semanticSegments":[[],{},0,"s",true,false,null,1.5e-3,{"visit":[1]},{"timelinePath":{"a":1}},{"timelinePath":[1,null,{"point":5,"time":{}}]},{"activity":null,"visit":"x"}]}`,
    ];
    for (const t of texts) {
      const original = parseTimeline('f', t);
      expect(original.ok).toBe(true);
      expect(parseTimeline('f', copyOf(t))).toEqual(original);
    }
    // -0 stays -0 (toEqual tells them apart).
    const f = parseTimeline('f', copyOf(`{"semanticSegments":[${seg('-0')}]}`)) as Extract<TimelineParse, { ok: true }>;
    expect(Object.is(f.file.activities[0]!.distanceMeters, -0)).toBe(true);
  });

  it('the last repeated semanticSegments wins, even when it is not a list', () => {
    expect(compact(`{"semanticSegments":[${SEG}],"semanticSegments":{}}`)).toEqual({ ok: false, code: 'TL_NO_SEGMENTS' });
    const r = compact(`{"semanticSegments":[${SEG},${SEG}],"semanticSegments":[${SEG}]}`);
    expect(r).toMatchObject({ ok: true, kept: 1 });
  });
});

describe('SRC-11 hostile input stays bounded', () => {
  it('nesting deeper than the cap fails, streamed in small chunks', () => {
    const c = createTimelineCompactor(-Infinity);
    let ok = true, fed = 0;
    for (; ok && fed < 100_000; fed++) ok = c.push('[[[[[[[[');
    expect(ok).toBe(false);
    expect(fed).toBeLessThan(100);
    expect(c.end()).toEqual({ ok: false, code: 'TL_NOT_JSON' });
  });
  it('a number or literal that never ends fails once past the bound, across chunks', () => {
    for (const start of ['{"a":1', '{"a":tru', '{"a":-']) {
      const c = createTimelineCompactor(-Infinity);
      c.push(start);
      let ok = true, fed = 0;
      for (; ok && fed < 100_000; fed++) ok = c.push('1111111111');
      expect(ok).toBe(false);
      expect(fed).toBeLessThan(200);
      expect(c.end()).toEqual({ ok: false, code: 'TL_NOT_JSON' });
    }
    // A long but legal number inside the bound still reads.
    expect(compact(`{"semanticSegments":[${'1'.repeat(1000)}]}`)).toMatchObject({ ok: true });
  });
});

describe('SRC-11 shapes and limits', () => {
  it('a top level that is not an object, or has no list, is not a Timeline', () => {
    for (const t of ['[]', '[{"semanticSegments":[]}]', '5', '"semanticSegments"', '{"semanticSegments":{}}', '{"semanticSegments":null}', '{"a":[]}', '{}']) {
      expect(compact(t)).toEqual({ ok: false, code: 'TL_NO_SEGMENTS' });
    }
  });
  it('a segment over the segment limit, or a copy over the output limit, is too large', () => {
    expect(compact(doc(SEG), -Infinity, Infinity, { output: 1_000_000, segment: 50 })).toEqual({ ok: false, code: 'TL_TOO_LARGE' });
    expect(compact(doc(SEG), -Infinity, 7, { output: 1_000_000, segment: 50 })).toEqual({ ok: false, code: 'TL_TOO_LARGE' });
    expect(compact(doc(`${SEG},${SEG}`), -Infinity, Infinity, { output: 250, segment: 1_000_000 })).toEqual({ ok: false, code: 'TL_TOO_LARGE' });
    expect(compact(doc(SEG), -Infinity, Infinity, { output: 1_000_000, segment: 1_000_000 })).toMatchObject({ ok: true });
  });
  it('stops the caller at the first error', () => {
    const c = createTimelineCompactor(-Infinity);
    expect(c.push('{"semanticSegments":[')).toBe(true);
    expect(c.push('x')).toBe(false);
    expect(c.push('1')).toBe(false);
    expect(c.end()).toEqual({ ok: false, code: 'TL_NOT_JSON' });
  });
});

describe('parseTimeline reads a compact copy (SRC-01, SRC-05)', () => {
  const copy = (o: object): string => JSON.stringify({ format: 'tripsheet-timeline', version: 1, segmentIndex: [4, 9], semanticSegments: [JSON.parse(SEG), JSON.parse(SEG)], ...o });
  it('takes the segment index from the copy', () => {
    const r = parseTimeline('f', copy({}));
    if (!r.ok) throw new Error(r.warning.text);
    expect(r.file.visits.map((v) => v.origins)).toEqual([[{ fileId: 'f', segment: 4 }], [{ fileId: 'f', segment: 9 }]]);
  });
  it('rejects a damaged copy with TL_BAD_COPY', () => {
    for (const bad of [{ version: 2 }, { version: undefined }, { segmentIndex: [4] }, { segmentIndex: [9, 4] }, { segmentIndex: [4, 4] }, { segmentIndex: [4, 1.5] }, { segmentIndex: [-1, 3] }, { segmentIndex: 'x' }, { segmentIndex: [4, '9'] }, { segmentIndex: [4, 2 ** 60] }]) {
      expect(parseTimeline('f', copy(bad))).toMatchObject({ ok: false, warning: { code: 'TL_BAD_COPY' } });
    }
  });
  it('a file without the marker is read as before', () => {
    const r = parseTimeline('f', JSON.stringify({ segmentIndex: [4], semanticSegments: [JSON.parse(SEG)] }));
    expect(r.ok && r.file.visits[0]!.origins).toEqual([{ fileId: 'f', segment: 0 }]);
  });
});

describe('SRC-11 raw positions in the copy (D-54, design 0029)', () => {
  it('keeps the positions SRC-01 keeps with their original indexes, and nothing else of rawSignals', () => {
    const r = compact(rawPositions);
    if (!r.ok) throw new Error(r.code);
    const c = JSON.parse(r.text) as { version: number; signalIndex: number[]; rawSignals: { position: Record<string, unknown> }[] };
    expect(c.version).toBe(2);
    expect(c.signalIndex).toEqual([0, 1, 5, 8]); // the duplicate (5) is in the copy; parsing keeps the first
    expect(r.positions).toBe(4);
    for (const s of ['devicesRecords', 'probableActivities', 'altitudeMeters', 'activityRecord', 'wifiScan', 'CELL']) expect(r.text).not.toContain(s);
    expect(Object.keys(c.rawSignals[0]!.position)).toEqual(['LatLng', 'timestamp', 'accuracyMeters', 'source', 'speedMetersPerSecond']);
  });
  it('a position before the cutoff is left out, and positions never make a file "all old"', () => {
    const cut = Date.parse('2026-03-02T08:12:00Z');
    const r = compact(rawPositions, cut);
    if (!r.ok) throw new Error(r.code);
    expect((JSON.parse(r.text) as { signalIndex: number[] }).signalIndex).toEqual([1, 8]);
    const onlyOld = JSON.stringify({ semanticSegments: [JSON.parse(SEG)], rawSignals: JSON.parse(rawPositions).rawSignals });
    expect(compact(onlyOld, Date.UTC(2030, 0, 1))).toEqual({ ok: false, code: 'TL_ALL_OLD' });
  });
  it('gives the same copy for any chunk size, and a repeated rawSignals key keeps the last', () => {
    const whole = copyOf(rawPositions);
    for (const size of [1, 5, 64]) expect(compact(rawPositions, -Infinity, size)).toMatchObject({ ok: true, text: whole });
    const twice = rawPositions.replace('"rawSignals"', '"rawSignals": 7, "rawSignals"');
    expect(copyOf(twice)).toBe(whole);
    expect(parseTimeline('f', copyOf(rawPositions.replace('"rawSignals"', '"rawSignals": 7, "x"')))).toMatchObject({ ok: true });
  });
  it('upgradeCopy keeps the stored segments exactly and takes the positions of the new read', () => {
    const stored = JSON.stringify(JSON.parse(v1Copy));
    const up = upgradeCopy(stored, copyOf(rawPositions));
    const o = JSON.parse(up) as Record<string, unknown>;
    const s = JSON.parse(stored) as Record<string, unknown>;
    expect(o.version).toBe(2);
    expect(o.segmentIndex).toEqual(s.segmentIndex);
    expect(o.semanticSegments).toEqual(s.semanticSegments);
    expect(o.signalIndex).toEqual([0, 1, 5, 8]);
    expect(parseTimeline('f', up)).toMatchObject({ ok: true });
  });
  it('positionsOnlyCopy (D-55): empties the segments, keeps the positions; null for a v1 copy, a full file or a trimmed copy', () => {
    const full = copyOf(rawPositions);
    const cut = positionsOnlyCopy(full);
    if (cut === null) throw new Error('no copy');
    const o = JSON.parse(cut) as Record<string, unknown>, f = JSON.parse(full) as Record<string, unknown>;
    expect(o).toEqual({ ...f, segmentIndex: [], semanticSegments: [] });
    expect(parseTimeline('f', cut)).toMatchObject({ ok: true });
    expect(positionsOnlyCopy(cut)).toBeNull();
    expect(positionsOnlyCopy(rawPositions)).toBeNull();
    expect(positionsOnlyCopy(JSON.stringify(JSON.parse(v1Copy)))).toBeNull();
    // -0 stays -0
    const neg = copyOf(rawPositions.replace('"speedMetersPerSecond": 5.0', '"speedMetersPerSecond": -0'));
    expect(positionsOnlyCopy(neg)).toContain('"speedMetersPerSecond":-0');
  });
});

import { describe, expect, it } from 'vitest';
import { parseDashcam } from '../../src/core/dashcam';
import { parseDoorDash } from '../../src/core/doordash';
import { KEPT_RULES, type Stop, type Trip } from '../../src/core/items';
import { isKept, NO_ANSWERS, runPipeline, type PipelineInput } from '../../src/core/pipeline';
import { distanceText } from '../../src/core/geo';
import { checkTimeline } from '../../src/core/segment';
import { roadAnswer, roadPlan, type RoadAnswer } from '../../src/core/road';
import { readSmsFile } from '../../src/core/sms';
import { parseTimeline, type TimelineFile } from '../../src/core/timeline';
import type { VehiclePeriod } from '../../src/core/vehicles';
import { stopOffers } from '../../src/worker/days';
import { stopFinder } from '../../src/worker/replaced';
import { expand } from '../helpers/dashcamScenario';
import fewVotesScenario from '../fixtures/synthetic/SRC-06-few-votes.json';
import orders from '../fixtures/synthetic/SRC-03-normal.csv?raw';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';
import cfA from '../fixtures/synthetic/SRC-07-conflict-a.json?raw';
import cfB from '../fixtures/synthetic/SRC-07-conflict-b.json?raw';

const given = { timeZone: 'UTC', labels: [], flexMarks: [] };
const base: PipelineInput = { timeline: [], doordash: [], dashcam: [], sms: [], given, answers: NO_ANSWERS };

describe('runPipeline (design 0016)', () => {
  it('runs the raw synthetic files: SEG-01 holds and every drive trip has a distance and a category', () => {
    const t = parseTimeline('in1', day);
    const d = parseDoorDash('in2', orders);
    if (!t.ok || !d.ok) throw new Error('fixture does not parse');
    const r = runPipeline({ ...base, timeline: [t.file], doordash: [d.file] });
    expect(r.items.length).toBeGreaterThan(0);
    expect(checkTimeline(r.items)).toEqual([]);
    const drives = r.items.filter((i) => i.kind === 'trip' && i.mode === 'drive');
    expect(drives.length).toBeGreaterThan(0);
    for (const t of drives) {
      if (t.kind !== 'trip') continue;
      expect(t.distance).not.toBeNull();
      expect(t.category).not.toBeNull();
    }
  });

  it('texts: an offer pairs with its order (EVT-08 a), the other texts are information, and SEG-01 holds', () => {
    const t = parseTimeline('in1', day);
    const d = parseDoorDash('in2', orders);
    const sms = readSmsFile(JSON.stringify({ listSms: [
      { adress: '+15550000000', body: 'New Order: Go to Test Burger', time: Date.UTC(2026, 2, 2, 17, 55, 0), type: 1 },
      { adress: '+15550000000', body: 'New Order: Go to Sample Tacos and 1 other store', time: Date.UTC(2026, 2, 2, 19, 0, 0), type: 1 },
    ] }), 'in3');
    if (!t.ok || !d.ok || !sms.ok) throw new Error('fixture does not parse');
    const plain = runPipeline({ ...base, timeline: [t.file], doordash: [d.file] });
    const r = runPipeline({ ...base, timeline: [t.file], doordash: [d.file], sms: [sms.file] });
    expect(r.offers.map((o) => o.text.others)).toEqual([0]);
    // Information because Cafe Alpha's order is in hand at 19:00 (EVT-08 a; the Sample Tacos order is also created after the text).
    expect(r.info.map((x) => x.others)).toEqual([1]);
    expect(checkTimeline(r.items)).toEqual([]);
    expect(r.items.flatMap((i) => i.reviews).length).toBe(plain.items.flatMap((i) => i.reviews).length);
  });

  it('empty inputs give an empty result and do not throw', () => {
    const r = runPipeline(base);
    expect(r.items).toEqual([]);
    expect(r.sessions).toEqual([]);
    expect(r.blocks).toEqual([]);
    expect(r.dashcam.periods).toEqual([]);
    expect(r.clockReviews).toEqual([]);
  });

  describe('a pending SRC-07 stretch (issue #159)', () => {
    const at = (hm: string) => Date.parse(`2026-03-02T${hm}:00Z`);
    const files = () => {
      const a = parseTimeline('a', cfA), b = parseTimeline('b', cfB);
      if (!a.ok || !b.ok) throw new Error('fixture does not parse');
      return [a.file, b.file];
    };
    const inStretch = (r: ReturnType<typeof runPipeline>) =>
      r.items.filter((i) => i.kind === 'trip' && i.mode === 'drive' && i.start < at('09:00') && i.end > at('08:20'));

    it('asks which file is right and its drive trips wait for the answer (SRC-07, OUT-01)', () => {
      const r = runPipeline({ ...base, timeline: files() });
      expect(checkTimeline(r.items)).toEqual([]);
      expect(r.facts.stretches.map((s) => s.resolution)).toEqual(['pending']);
      const drives = inStretch(r);
      expect(drives.length).toBeGreaterThan(0);
      for (const t of drives) if (t.kind === 'trip') expect(t).toMatchObject({ awaiting: 'SRC-07', confidence: 0.5 });
      const asked = r.items.flatMap((i) => i.reviews).filter((v) => v.rule === 'SRC-07');
      expect(asked).toEqual([expect.objectContaining({ key: { start: at('08:20'), end: at('09:00') }, files: ['b', 'a'],
        shows: [{ fileId: 'b', drives: { count: 1, meters: expect.closeTo(11_120, -1), untyped: 0 } }, { fileId: 'a', drives: { count: 0, meters: 0, untyped: 0 } }] })]);
    });

    it('issue #435: the question speaks of miles only when a file shows a drive', () => {
      const question = (r: ReturnType<typeof runPipeline>) => r.items.flatMap((i) => i.reviews).find((v) => v.rule === 'SRC-07')!.question;
      expect(question(runPipeline({ ...base, timeline: files() }))).toContain("The miles shown are each file's own");
      const elsewhere = parseTimeline('c', cfA.replaceAll('10.0000', '11.0000'));
      if (!elsewhere.ok) throw new Error('fixture does not parse');
      expect(question(runPipeline({ ...base, timeline: [files()[0]!, elsewhere.file] }))).toMatch(/until you choose\. Which file is right\?$/);
    });

    it('two drives in the stretch: each waits and each carries the one question', () => {
      const visit = (s: string, e: string, lat: string) => ({ startTime: `2026-03-02T${s}:00Z`, endTime: `2026-03-02T${e}:00Z`,
        visit: { topCandidate: { placeId: 'p', semanticType: 'UNKNOWN', placeLocation: { latLng: `${lat}°, 20.0000°` } } } });
      const drive = (s: string, e: string, from: string, to: string) => ({ startTime: `2026-03-02T${s}:00Z`, endTime: `2026-03-02T${e}:00Z`,
        activity: { start: { latLng: `${from}°, 20.0000°` }, end: { latLng: `${to}°, 20.0000°` }, distanceMeters: 11000, topCandidate: { type: 'IN_PASSENGER_VEHICLE' } } });
      const b = parseTimeline('b', JSON.stringify({ semanticSegments: [
        visit('08:00', '08:20', '10.0000'), drive('08:20', '08:30', '10.0000', '10.1000'), visit('08:30', '08:40', '10.1000'),
        drive('08:40', '08:50', '10.1000', '10.0000'), visit('08:50', '09:00', '10.0000'),
      ] }));
      if (!b.ok) throw new Error('fixture does not parse');
      const r = runPipeline({ ...base, timeline: [files()[0]!, b.file] });
      expect(checkTimeline(r.items)).toEqual([]);
      expect(r.facts.stretches.map((s) => s.resolution)).toEqual(['pending']);
      const drives = inStretch(r);
      expect(drives).toHaveLength(2);
      for (const t of drives) {
        if (t.kind !== 'trip') continue;
        expect(t.awaiting).toBe('SRC-07');
        expect(t.reviews.filter((v) => v.rule === 'SRC-07')).toEqual([expect.objectContaining({ files: ['b', 'a'] })]);
      }
    });

    it('an answer settles it: no question, nothing waits', () => {
      const r = runPipeline({ ...base, timeline: files(), answers: { ...NO_ANSWERS, stretches: [{ start: at('08:20'), end: at('09:00'), fileId: 'b' }] } });
      expect(r.facts.stretches.map((s) => s.resolution)).toEqual(['answer']);
      expect(r.items.flatMap((i) => i.reviews).filter((v) => v.rule === 'SRC-07')).toEqual([]);
      expect(r.items.filter((i) => i.kind === 'trip' && i.awaiting === 'SRC-07')).toEqual([]);
      expect(inStretch(r).length).toBeGreaterThan(0);
    });
  });
});

describe('SRC-06 (c) a Timeline point held by several files votes once', () => {
  it('the same points in two files give the same dashcam periods as in one', () => {
    const x = expand(fewVotesScenario);
    const files = x.files.map((text, i) => {
      const r = parseDashcam(`d${i}`, text);
      if (!r.ok) throw new Error(r.warning.text);
      return r.file;
    });
    const timeline = (id: string): TimelineFile => ({
      fileId: id, visits: [], activities: [], droppedPoints: [], positions: [], droppedPositions: [], duplicatePoints: 0, warnings: [],
      points: x.timeline.map((p) => ({ ...p, origin: { fileId: id, segment: 0 } })),
    });
    const run = (tls: TimelineFile[]) => runPipeline({
      timeline: tls, doordash: [], dashcam: files, sms: [], given: { timeZone: 'UTC', labels: [], flexMarks: [] }, answers: NO_ANSWERS,
    }).dashcam.periods;
    const once = run([timeline('t1')]);
    // Twice the votes would settle the weak period (20 <= votes < 100 becomes >= 100 when doubled, in the old code).
    expect(once[1]!.status).toBe('review');
    expect(run([timeline('t1'), timeline('t2')])).toEqual(once);
    // SRC-06 (c), D-54: raw positions vote as well. A position equal to a path point votes once; a different one adds votes.
    const withPositions = (shift: number): TimelineFile => ({
      ...timeline('t1'),
      positions: x.timeline.map((p, i) => ({ ...p, time: p.time + shift, origin: { fileId: 't1', signal: i }, accuracy: 5, source: 'GPS', speed: null })),
    });
    expect(run([withPositions(0)])).toEqual(once);
    expect(run([withPositions(1000)])[1]!.status).toBe('settled');
  });
});

describe('REV-08: a kept answer closes its review item and nothing else (design 0027)', () => {
  const csv = 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n'
    + '2026-03-02 08:31:00,2026-03-02 08:35:00,2026-03-02 08:40:00,Test Burger (00001),2,1500,Order Delivered\n';
  const t = parseTimeline('in1', day);
  const d = parseDoorDash('in2', csv);
  if (!t.ok || !d.ok) throw new Error('fixture does not parse');
  const withKept = (kept: PipelineInput['answers']['kept']) => runPipeline({ ...base, timeline: [t.file], doordash: [d.file], answers: { ...NO_ANSWERS, kept } });
  const plain = withKept([]);
  const first = plain.items.flatMap((i) => i.reviews).find((r) => r.rule === 'EVT-02')!;
  const answer = { rule: 'EVT-02' as const, start: first.key.start, end: first.key.end, position: first.key.position };
  const rules = (r: ReturnType<typeof withKept>) => r.items.flatMap((i) => i.reviews.map((x) => `${x.rule}@${x.key.start}`)).sort();

  it('removes only that item, adds the evidence line and leaves everything else as it was', () => {
    const r = withKept([answer]);
    expect(rules(r)).toEqual(rules(plain).filter((x) => x !== `EVT-02@${first.key.start}`));
    const carrier = r.items.find((i) => i.evidence.some((e) => e.rule === 'REV-08'))!;
    expect(carrier.evidence.at(-1)).toEqual({ rule: 'REV-08', note: 'left as computed by your answer (EVT-02)' });
    expect(carrier.closed).toEqual([{ rule: 'EVT-02', key: first.key }]); // design 0052
    const strip = (x: typeof r) => JSON.stringify({ ...x, items: x.items.map((i) => ({ ...i, reviews: [], evidence: [], closed: undefined })) });
    expect(strip(r)).toBe(strip(plain));
    expect(checkTimeline(r.items)).toEqual([]);
  });

  it('a shift over 2 min, over 200 m, another rule or a rule outside KEPT_RULES leaves the item', () => {
    const open = rules(plain);
    expect(rules(withKept([{ ...answer, start: answer.start + 121_000 }]))).toEqual(open);
    expect(withKept([{ ...answer, start: answer.start + 121_000 }]).items.some((i) => i.closed !== undefined)).toBe(false); // design 0052
    expect(rules(withKept([{ ...answer, position: { lat: answer.position!.lat + 0.003, lng: answer.position!.lng } }]))).toEqual(open);
    expect(rules(withKept([{ ...answer, position: undefined }]))).toEqual(open);
    expect(rules(withKept([{ ...answer, rule: 'CAN-05' }]))).toEqual(open);
    const cls09 = plain.items.flatMap((i) => i.reviews).find((r) => r.rule === 'CLS-09')!;
    expect(rules(withKept([{ rule: 'CLS-09' as 'EVT-02', start: cls09.key.start, end: cls09.key.end }]))).toEqual(open);
  });
});

describe('SEG-07 "No stop here" through runPipeline (design 0048)', () => {
  // A 50 min drive of about 10 km with a 20 min standstill in the middle, away from every known place (SEG-07 b).
  const ll = (lat: number): string => `${lat.toFixed(4)}°, 20.0000°`;
  const pt = (hh: number, mm: number, lat: number) => ({ point: ll(lat), time: `2026-03-02T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z` });
  const seg = (a: string, b: string, extra: object) => ({ startTime: `2026-03-02T${a}:00Z`, endTime: `2026-03-02T${b}:00Z`, ...extra });
  const visit = (id: string, lat: number) => ({ visit: { topCandidate: { placeId: id, semanticType: 'UNKNOWN', placeLocation: { latLng: ll(lat) } } } });
  const text = JSON.stringify({ semanticSegments: [
    seg('08:00', '08:30', visit('a', 10)),
    seg('08:30', '09:20', { activity: { start: { latLng: ll(10) }, end: { latLng: ll(10.09) }, topCandidate: { type: 'IN_PASSENGER_VEHICLE' } } }),
    seg('09:20', '10:00', visit('b', 10.09)),
    seg('08:30', '09:20', { timelinePath: [pt(8, 30, 10), pt(8, 35, 10.011), pt(8, 40, 10.022), pt(8, 45, 10.034), pt(8, 50, 10.045), pt(8, 55, 10.045), pt(9, 0, 10.045), pt(9, 5, 10.045), pt(9, 10, 10.045), pt(9, 15, 10.07), pt(9, 20, 10.09)] }),
  ] });
  const parsed = parseTimeline('in1', text);
  if (!parsed.ok) throw new Error('fixture does not parse');
  const go = (kept: PipelineInput['answers']['kept']) => runPipeline({ ...base, timeline: [parsed.file], answers: { ...NO_ANSWERS, kept } });
  const drives = (r: ReturnType<typeof go>) => r.items.filter((i) => i.kind === 'trip' && i.mode === 'drive');

  it('the answer on the item key leaves one whole drive and no SEG-07 item; the same answer shifted 3 min changes nothing', () => {
    const plain = go([]);
    const item = plain.items.flatMap((i) => i.reviews).find((r) => r.rule === 'SEG-07');
    if (!item) throw new Error('the fixture day has no SEG-07 item');
    expect(drives(plain)).toHaveLength(2);
    const answer = { rule: 'SEG-07' as const, start: item.key.start, end: item.key.end, position: item.key.position, noStop: true as const };
    const r = go([answer]);
    expect(drives(r)).toHaveLength(1);
    expect(r.items.flatMap((i) => i.reviews).some((x) => x.rule === 'SEG-07')).toBe(false);
    expect(checkTimeline(r.items)).toEqual([]);
    expect(r.items.some((i) => i.evidence.some((e) => e.rule === 'REV-08'))).toBe(false); // the REV-08 step ignores noStop
    const late = go([{ ...answer, start: answer.start + 3 * 60_000 }]);
    expect(drives(late)).toHaveLength(2);
    expect(late.items.flatMap((i) => i.reviews).some((x) => x.rule === 'SEG-07')).toBe(true);
    expect(late.items.some((i) => i.evidence.some((e) => e.rule === 'REV-08'))).toBe(false);
  });

  it('only a SEG-07 answer is a rejection: noStop on another rule does nothing', () => {
    const item = go([]).items.flatMap((i) => i.reviews).find((r) => r.rule === 'SEG-07')!;
    const r = go([{ rule: 'SEG-08', start: item.key.start, end: item.key.end, position: item.key.position, noStop: true }]);
    expect(drives(r)).toHaveLength(2);
  });
});

describe('FLX-01, FLX-02, REV-08: a suggested Flex block answered (design 0036)', () => {
  // A synthetic Timeline day: home, the Flex station, three short stops, home.
  const ll = (lat: number): string => `${lat.toFixed(4)}°, 20.0000°`;
  const visit = (a: string, b: string, lat: number, type = 'UNKNOWN') => ({ startTime: `2026-03-02T${a}:00Z`, endTime: `2026-03-02T${b}:00Z`, visit: { topCandidate: { placeId: `p${lat}`, semanticType: type, placeLocation: { latLng: ll(lat) } } } });
  const drive = (a: string, b: string, from: number, to: number) => ({ startTime: `2026-03-02T${a}:00Z`, endTime: `2026-03-02T${b}:00Z`, activity: { start: { latLng: ll(from) }, end: { latLng: ll(to) }, distanceMeters: Math.abs(to - from) * 111_000, topCandidate: { type: 'IN_PASSENGER_VEHICLE' } } });
  const file = parseTimeline('flx', JSON.stringify({ semanticSegments: [
    visit('08:00', '08:10', 10, 'HOME'), drive('08:10', '08:16', 10, 10.03), visit('08:16', '08:30', 10.03),
    drive('08:30', '08:36', 10.03, 10.06), visit('08:36', '08:40', 10.06), drive('08:40', '08:46', 10.06, 10.09), visit('08:46', '08:50', 10.09),
    drive('08:50', '08:56', 10.09, 10.12), visit('08:56', '09:00', 10.12), drive('09:00', '09:08', 10.12, 10), visit('09:08', '09:30', 10, 'HOME'),
  ] }));
  if (!file.ok) throw new Error('fixture does not parse');
  const labels = [{ id: 'st', kind: 'flex_station' as const, name: 'Station', center: { lat: 10.03, lng: 20 }, radius: 150 }];
  const go = (flexMarks: { start: number; end: number }[], kept: PipelineInput['answers']['kept'] = []) =>
    runPipeline({ ...base, timeline: [file.file], given: { timeZone: 'UTC', labels, flexMarks }, answers: { ...NO_ANSWERS, kept } });
  const flx02 = (r: ReturnType<typeof go>) => r.items.flatMap((i) => i.reviews).filter((x) => x.rule === 'FLX-02');
  const flexTrips = (r: ReturnType<typeof go>) => r.items.filter((i) => i.kind === 'trip' && i.category?.value === 'flex').length;

  it('main path: the suggested range as a mark leaves no FLX-02 item and the run\'s trips are flex', () => {
    const open = go([]);
    const item = flx02(open);
    expect(item).toHaveLength(1);
    expect(flexTrips(open)).toBe(0);
    const marked = go([{ start: item[0]!.key.start, end: item[0]!.key.end }]);
    expect(flx02(marked)).toEqual([]);
    expect(flexTrips(marked)).toBeGreaterThan(0);
    expect(checkTimeline(marked.items)).toEqual([]);
  });

  it('critical failure path: a kept answer ("No") leaves no item and no block', () => {
    const item = flx02(go([]))[0]!;
    const kept = go([], [{ rule: 'FLX-02', start: item.key.start, end: item.key.end, position: item.key.position }]);
    expect(flx02(kept)).toEqual([]);
    expect(flexTrips(kept)).toBe(0);
  });

  it('D-106 (issue #419): an applied mark without the station is asked about; each of the three answers closes the item', () => {
    const own = { start: Date.UTC(2026, 2, 2, 8, 46), end: Date.UTC(2026, 2, 2, 9, 0) }; // the last two short stops
    const open = go([own]);
    const { key } = flx02(open)[0]!;
    const no = [{ rule: 'FLX-02' as const, ...key }];
    const redefined = go([{ start: key.start, end: key.end }]), left = go([own], no), removed = go([], no);
    expect([redefined, left, removed].map((r) => flx02(r).length)).toEqual([0, 0, 0]);
    expect([open, redefined, left, removed].map(flexTrips)).toEqual([1, 3, 1, 0]);
  });
});

describe('SRC-06 (e), REV-08: a clock item is returned and a kept answer never closes it (design 0039)', () => {
  const x = expand(fewVotesScenario);
  const files = x.files.map((text, i) => {
    const r = parseDashcam(`d${i}`, text);
    if (!r.ok) throw new Error(r.warning.text);
    return r.file;
  });
  const tl: TimelineFile = {
    fileId: 't1', visits: [], activities: [], droppedPoints: [], positions: [], droppedPositions: [], duplicatePoints: 0, warnings: [],
    points: x.timeline.map((p) => ({ ...p, origin: { fileId: 't1', segment: 0 } })),
  };
  const run = (answers = NO_ANSWERS) => runPipeline({ ...base, timeline: [tl], dashcam: files, answers });

  it('returns one item for the weak period and keeps SEG-01', () => {
    const r = run();
    expect(r.clockReviews).toHaveLength(1);
    expect(r.clockReviews[0]!.clock!.key).toEqual(r.dashcam.periods[1]!.key);
    expect(checkTimeline(r.items)).toEqual([]);
  });

  it('a kept SRC-06 answer with the item\'s times does not close it; a clock answer does', () => {
    const item = run().clockReviews[0]!;
    const kept = { rule: 'SRC-06' as const, start: item.key.start, end: item.key.end };
    expect(isKept(item, [kept])).toBe(false);
    expect(isKept({ ...item, clock: undefined }, [kept])).toBe(true); // the overlap item of the same rule still closes
    expect(run({ ...NO_ANSWERS, kept: [kept] }).clockReviews).toHaveLength(1);
    expect(run({ ...NO_ANSWERS, clock: [{ ...item.clock!.key, offsetMs: 3_600_000 }] }).clockReviews).toEqual([]);
  });
});

describe('CAN-07 and REV-08 (design 0050): the "Personal stop" answer', () => {
  const key = { start: 1_000_000, end: 2_000_000, position: { lat: 10, lng: 20 } };
  it('is a kept answer the vault accepts, but this step never closes a CAN-07 item: classify reads the answer, and an item still open means it did nothing', () => {
    expect(KEPT_RULES).toContain('CAN-07');
    expect(isKept({ rule: 'CAN-07', question: 'q', key }, [{ rule: 'CAN-07', ...key }])).toBe(false);
    expect(isKept({ rule: 'CAN-05', question: 'q', key }, [{ rule: 'CAN-05', ...key }])).toBe(true);
  });
});

describe('SEG-05 "OK" through runPipeline (REV-08, D-107 (4), design 0069)', () => {
  // An invented plane, minutes from 08:00 UTC. A 3 min drive of 400 m that no drive follows; and a 12 km Google drive of a 4 km path
  // with a pickup 1.1 min in and lost movement after it: Google's distance for the first piece is not counted.
  const ll = (x: number): string => `10.000000°, ${(20 + x / (111_195 * Math.cos((10 * Math.PI) / 180))).toFixed(6)}°`;
  const time = (m: number): string => new Date(Date.UTC(2026, 2, 2, 8) + m * 60_000).toISOString();
  const visit = (a: number, b: number, x: number) => ({ startTime: time(a), endTime: time(b), visit: { topCandidate: { placeId: `p${a}`, semanticType: 'UNKNOWN', placeLocation: { latLng: ll(x) } } } });
  const drive = (a: number, b: number, from: number, to: number, meters: number) =>
    [{ startTime: time(a), endTime: time(b), activity: { start: { latLng: ll(from) }, end: { latLng: ll(to) }, distanceMeters: meters, topCandidate: { type: 'IN_PASSENGER_VEHICLE' } } },
      { startTime: time(a), endTime: time(b), timelinePath: Array.from({ length: (b - a) * 2 + 1 }, (_, k) => ({ point: ll(from + (to - from) * k / ((b - a) * 2)), time: time(a + k / 2) })) }];
  const timeline = parseTimeline('in1', JSON.stringify({ semanticSegments: [
    visit(0, 10, 0), ...drive(10, 20, 0, 4000, 12_000), visit(30, 40, 9000), ...drive(40, 50, 9000, 13_000, 5000), visit(50, 60, 13_000), ...drive(60, 63, 13_000, 13_400, 420), visit(63, 80, 13_400),
  ] }));
  const csv = 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n'
    + '2026-03-02 08:01:00,2026-03-02 08:11:06,2026-03-02 08:55:00,Test Burger,1,900,Order Delivered\n';
  const d = parseDoorDash('in2', csv);
  if (!timeline.ok || !d.ok) throw new Error('fixture does not parse');
  const go = (kept: PipelineInput['answers']['kept']) => runPipeline({ ...base, timeline: [timeline.file], doordash: [d.file], answers: { ...NO_ANSWERS, kept } });
  const asked = (r: ReturnType<typeof go>) => r.items.flatMap((i) => i.reviews).filter((x) => x.rule === 'SEG-05');
  const plain = go([]);

  it('closes the one item it answers and changes nothing else: every distance, category and carried meter stays', () => {
    const open = asked(plain);
    expect(open.map((x) => x.question.replace(/^.*?[\d.]+ mi /, ''))).toEqual([
      "of Google's distance around this stop is not counted, because the app cannot tell whether your car drove it.",
      'at this stop is not in any drive, so its miles are not counted.',
    ]);
    const bare = (r: typeof plain) => JSON.stringify({ ...r, items: r.items.map((i) => ({ ...i, reviews: [], evidence: [], closed: undefined })) });
    open.forEach((item, k) => {
      const r = go([{ rule: 'SEG-05', start: item.key.start, end: item.key.end, ...(item.key.position ? { position: item.key.position } : {}) }]);
      expect(asked(r)).toEqual([open[1 - k]]);
      expect(r.items.flatMap((i) => i.closed ?? [])).toEqual([{ rule: 'SEG-05', key: item.key }]);
      expect(bare(r)).toBe(bare(plain));
    });
  });

  it('failure path: an answer without the position never closes the item that has one', () => {
    const last = asked(plain)[1]!;
    expect(asked(go([{ rule: 'SEG-05', start: last.key.start, end: last.key.end }]))).toEqual(asked(plain));
  });
});

describe('SEG-05, DIST-09 through runPipeline: a road distance accepted before a short move at the stop (issue #507)', () => {
  // Minutes from 08:00 UTC: a winding 3600 m drive over 3 km, 400 m more to the pickup at 24 to 40, then 3.1 km on.
  const ll = (x: number): string => `10.000000°, ${(20 + x / (111_195 * Math.cos((10 * Math.PI) / 180))).toFixed(6)}°`;
  const ms = (m: number): number => Date.UTC(2026, 2, 2, 8) + m * 60_000, time = (m: number): string => new Date(ms(m)).toISOString();
  const visit = (a: number, b: number, x: number) => ({ startTime: time(a), endTime: time(b), visit: { topCandidate: { placeId: `p${a}`, semanticType: 'UNKNOWN', placeLocation: { latLng: ll(x) } } } });
  const drive = (a: number, b: number, from: number, to: number, meters: number) =>
    [{ startTime: time(a), endTime: time(b), activity: { start: { latLng: ll(from) }, end: { latLng: ll(to) }, distanceMeters: meters, topCandidate: { type: 'IN_PASSENGER_VEHICLE' } } },
      { startTime: time(a), endTime: time(b), timelinePath: Array.from({ length: (b - a) * 2 + 1 }, (_, k) => ({ point: ll(from + (to - from) * k / ((b - a) * 2)), time: time(a + k / 2) })) }];
  const t = parseTimeline('in1', JSON.stringify({ semanticSegments: [
    visit(0, 10, -3000), ...drive(10, 20, -3000, 0, 3600), ...drive(22, 24, 0, 400, 400), visit(24, 40, 400), ...drive(40, 50, 400, 3400, 3100), visit(50, 60, 3400),
  ] }));
  const d = parseDoorDash('in2', 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n'
    + '2026-03-02 08:14:00,2026-03-02 08:30:00,2026-03-02 08:55:00,Sample Tacos,1,900,Order Delivered\n');
  const text = readSmsFile(JSON.stringify({ listSms: [{ adress: '+15550000000', body: 'New Order: Go to Sample Tacos', time: ms(15), type: 1 }] }), 'in3');
  if (!t.ok || !d.ok || !text.ok) throw new Error('fixture does not parse');
  const go = (offer: boolean, roads: readonly RoadAnswer[] = []) => runPipeline({ ...base, timeline: [t.file], doordash: [d.file], sms: offer ? [text.file] : [], answers: { ...NO_ANSWERS, roads } });
  const drives = (r: ReturnType<typeof go>) => r.items.filter((i): i is Trip => i.kind === 'trip' && i.mode === 'drive');
  const seen = (r: ReturnType<typeof go>) => drives(r).map((x) => [x.distance!.source, Math.round(x.distance!.value)]);
  /** The road distance `meters` accepted for the last drive before the pickup. */
  const accept = (r: ReturnType<typeof go>, meters: number): RoadAnswer => {
    const i = r.items.indexOf(drives(r).at(-2)!);
    return roadAnswer(roadPlan(r.items[i]!, r.items[i - 1], r.items[i + 1], r.facts, r.dashcam.periods)!, { ok: true, meters, confidence: 1, sent: 2, ignored: 0, empty: 0, routes: [] }, '0'.repeat(64), 0);
  };

  it('counts it once, for a whole drive and for the part after an offer point', () => {
    const whole = go(false), split = go(true);
    expect(seen(whole)).toEqual([['activity', 3600], ['activity', 3500]]);
    expect(seen(go(false, [accept(whole, 4100)]))).toEqual([['road', 4100], ['activity', 3100]]);
    expect(seen(split).map(([, m]) => m).at(-1)).toBe(3500);
    expect(drives(split)).toHaveLength(3);
    expect(seen(go(true, [accept(split, 2300)])).slice(1)).toEqual([['road', 2300], ['activity', 3100]]);
  });
});

describe('CAN-07 through runPipeline: personalBreaks, SES-02, EVT-08, classify and REV-08 together (design 0050)', () => {
  // The CAN-07 "long-time" day on an invented plane (minutes from 08:00 UTC): a delivery at 08:12, a 42 min stop, the next pickup at 09:15.
  const ll = (x: number, y: number): string => `${(10 + y / 111_195).toFixed(6)}°, ${(20 + x / (111_195 * Math.cos((10 * Math.PI) / 180))).toFixed(6)}°`;
  const time = (m: number): string => `2026-03-02T${String(8 + Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00Z`;
  const visit = (a: number, b: number, x: number, y: number) => ({ startTime: time(a), endTime: time(b), visit: { topCandidate: { placeId: `p${a}`, semanticType: 'UNKNOWN', placeLocation: { latLng: ll(x, y) } } } });
  const drive = (a: number, b: number, from: [number, number], to: [number, number], meters: number) =>
    ({ startTime: time(a), endTime: time(b), activity: { start: { latLng: ll(...from) }, end: { latLng: ll(...to) }, distanceMeters: String(meters), topCandidate: { type: 'IN_PASSENGER_VEHICLE' } } });
  const t = parseTimeline('in1', JSON.stringify({ semanticSegments: [
    visit(0, 4, 0, 0), drive(4, 10, [0, 0], [2000, 0], 2100), visit(10, 14, 2000, 0), drive(14, 18, [2000, 0], [3000, 500], 1174),
    visit(18, 60, 3000, 500), drive(60, 66, [3000, 500], [5000, 0], 2165), visit(66, 80, 5000, 0), drive(80, 86, [5000, 0], [7000, 0], 2100), visit(86, 96, 7000, 0),
  ] }));
  const csv = 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n'
    + '2026-03-02 07:55:00,2026-03-02 08:02:00,2026-03-02 08:12:00,Test Burger,1,900,Order Delivered\n'
    + '2026-03-02 08:50:00,2026-03-02 09:15:00,2026-03-02 09:30:00,Sample Tacos,1,900,Order Delivered\n';
  const d = parseDoorDash('in2', csv);
  // An offer for the second order, 09:00:30: it exists only once the break makes that order a session's first, and it lands on the stop in the window (EVT-08 b).
  const sms = readSmsFile(JSON.stringify({ listSms: [{ adress: '+15550000000', body: 'New Order: Go to Sample Tacos', time: Date.UTC(2026, 2, 2, 9, 0, 30), type: 1 }] }), 'in3');
  if (!t.ok || !d.ok || !sms.ok) throw new Error('fixture does not parse');
  const go = (kept: PipelineInput['answers']['kept']) => runPipeline({ ...base, timeline: [t.file], doordash: [d.file], sms: [sms.file], answers: { ...NO_ANSWERS, kept } });
  const stopOf = (r: ReturnType<typeof go>) => r.items.find((i) => i.kind === 'stop' && i.evidence.some((e) => e.rule === 'CAN-07'))!;

  it('unanswered: the item is asked; "Personal stop": two sessions, the offer lands on the window stop, window trips personal, no item left', () => {
    const open = go([]);
    expect(open.sessions).toHaveLength(1);
    expect(open.items.filter((i) => i.kind === 'stop').flatMap((i) => i.reviews).filter((r) => r.rule === 'CAN-07')).toHaveLength(1);
    const s = stopOf(open);
    const answer = { rule: 'CAN-07' as const, start: s.start, end: s.end, position: (s as Stop).position.value };
    const r = go([answer]);
    expect(checkTimeline(r.items)).toEqual([]);
    expect(r.sessions.map((x) => x.endedBy)).toEqual(['personal', 'last']);
    expect((stopOf(open) as Stop).offer).toBeNull();
    expect((stopOf(r) as Stop).offer).not.toBeNull(); // placeOffers ran on the sessions the break made
    expect((stopOf(r) as Stop).personal).toBe('long');
    expect(r.items.flatMap((i) => i.reviews).filter((x) => x.rule === 'CAN-07')).toEqual([]);
    const personal = r.items.filter((i) => i.kind === 'trip' && i.category?.evidence[0]?.rule === 'CAN-07');
    expect(personal.length).toBeGreaterThanOrEqual(2);
    expect(personal.every((i) => i.kind === 'trip' && i.category!.value === 'personal' && !i.reviews.some((x) => x.rule === 'CAN-07'))).toBe(true);
  });
});

describe('CAN-07 (b), DIST-09 (issue #455): the question, the button and the split use one window, by the accepted road distances', () => {
  // An invented plane, minutes from 08:00 UTC: a delivery at 08:12, a stop S from 08:18 to 08:28, the next pickup at 08:45. The window is 33 min
  // and 3000 m in a straight line, so only a detour (over 6000 m) makes it long. The drive out of S has a path point every minute.
  const east = 111_195 * Math.cos((10 * Math.PI) / 180);
  const pos = ([x, y]: [number, number]) => ({ lat: 10 + y / 111_195, lng: 20 + x / east });
  const ll = (p: [number, number]): string => `${pos(p).lat.toFixed(6)}°, ${pos(p).lng.toFixed(6)}°`;
  const ms = (m: number): number => Date.UTC(2026, 2, 2, 8) + m * 60_000;
  const time = (m: number): string => new Date(ms(m)).toISOString();
  const visit = (a: number, b: number, p: [number, number]) => ({ startTime: time(a), endTime: time(b), visit: { topCandidate: { placeId: `p${a}`, semanticType: 'UNKNOWN', placeLocation: { latLng: ll(p) } } } });
  const drive = (a: number, b: number, from: [number, number], to: [number, number], meters: number) =>
    ({ startTime: time(a), endTime: time(b), activity: { start: { latLng: ll(from) }, end: { latLng: ll(to) }, distanceMeters: meters, topCandidate: { type: 'IN_PASSENGER_VEHICLE' } } });
  const A: [number, number] = [2000, 0], S: [number, number] = [3000, 500], B: [number, number] = [5000, 0], M: [number, number] = [4000, 1500];
  const csv = 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n'
    + '2026-03-02 07:55:00,2026-03-02 08:02:00,2026-03-02 08:12:00,Test Burger,1,900,Order Delivered\n'
    + '2026-03-02 08:15:00,2026-03-02 08:45:00,2026-03-02 09:00:00,Sample Tacos,1,900,Order Delivered\n';
  type Answers = PipelineInput['answers'];
  const go = (meters: { in: number; out: number }, answers: Partial<Answers>, offerAt?: number, labels: PipelineInput['given']['labels'] = [], pathIn = false, second = false, pickup = 45) => {
    const t = parseTimeline('in1', JSON.stringify({ semanticSegments: [
      visit(0, 4, [0, 0]), drive(4, 10, [0, 0], A, 2100), visit(10, 14, A), drive(14, 18, A, S, meters.in),
      ...(pathIn ? [{ startTime: time(14), endTime: time(18), timelinePath: Array.from({ length: 5 }, (_, k) => ({ point: ll([A[0] + (S[0] - A[0]) * k / 4, A[1] + (S[1] - A[1]) * k / 4]), time: time(14 + k) })) }] : []), visit(18, 28, S), ...(second ? [drive(28, 30, S, M, meters.out / 2), visit(30, 34, M), drive(34, 36, M, B, meters.out / 2)] : [drive(28, 36, S, B, meters.out),
      { startTime: time(28), endTime: time(36), timelinePath: Array.from({ length: 9 }, (_, k) => ({ point: ll([S[0] + (B[0] - S[0]) * k / 8, S[1] + (B[1] - S[1]) * k / 8]), time: time(28 + k) })) }]),
      visit(36, 50, B), drive(50, 56, B, [7000, 0], 2100), visit(56, 66, [7000, 0]),
    ] }));
    const d = parseDoorDash('in2', csv.replace('08:45:00', `08:${pickup}:00`));
    const sms = readSmsFile(JSON.stringify({ listSms: offerAt === undefined ? [] : [{ adress: '+15550000000', body: 'New Order: Go to Sample Tacos', time: ms(offerAt), type: 1 }] }), 'in3');
    if (!t.ok || !d.ok || (offerAt !== undefined && !sms.ok)) throw new Error('fixture does not parse');
    return runPipeline({ ...base, given: { ...base.given, labels }, timeline: [t.file], doordash: [d.file], sms: sms.ok && offerAt !== undefined ? [sms.file] : [], answers: { ...NO_ANSWERS, ...answers } });
  };
  type Run = ReturnType<typeof go>;
  const road = (start: number, end: number, from: { lat: number; lng: number }, to: { lat: number; lng: number }, meters: number, replaced: number): Answers['roads'][number] =>
    ({ start, end, from, to, gaps: [], meters, replaced: { meters: replaced, rules: ['DIST-05'] }, cacheKey: 'k', fetchedAt: 0, confidence: 1, sent: 2, ignored: 0 });
  const stopOf = (r: Run) => r.items.find((i): i is Stop => i.kind === 'stop' && i.start === ms(18))!;
  const personalStop = (r: Run) => { const s = stopOf(r); return { rule: 'CAN-07' as const, start: s.start, end: s.end, position: s.position.value }; };
  const turned = (r: Run) => r.items.filter((i): i is Trip => i.kind === 'trip' && i.category?.evidence[0]?.rule === 'CAN-07');
  const asked = (r: Run) => r.items.some((i) => i.reviews.some((x) => x.rule === 'CAN-07'));
  const sum = (ts: Trip[]) => ts.reduce((n, t) => n + t.distance!.value, 0);

  it('a road distance that removes the detour: the stop is passed through, and "Personal stop" changes no drive', () => {
    const meters = { in: 9000, out: 2165 }, roads = [road(ms(14), ms(18), pos(A), pos(S), 2200, 9000)];
    expect(asked(go(meters, {}))).toBe(true); // without the road distance it is a detour
    const open = go(meters, { roads });
    expect(open.items.filter((i): i is Trip => i.kind === 'trip').map((t) => t.distance?.source)).toContain('road');
    expect(asked(open)).toBe(false);
    expect(stopOf(open).ifPersonal).toMatchObject({ drives: 0, business: true });
    const r = go(meters, { roads, kept: [personalStop(open)] });
    expect(r.sessions).toHaveLength(1);
    expect(turned(r)).toEqual([]);
    expect(stopOf(r).personal).toBe('short');
  });

  it('a road distance that makes a detour: the stop is asked, and "Personal stop" makes the drives of its button personal', () => {
    const meters = { in: 2100, out: 2165 }, roads = [road(ms(14), ms(18), pos(A), pos(S), 9000, 2100)];
    expect(asked(go(meters, {}))).toBe(false);
    const open = go(meters, { roads });
    expect(asked(open)).toBe(true);
    const r = go(meters, { roads, kept: [personalStop(open)] });
    expect(checkTimeline(r.items)).toEqual([]);
    expect(asked(r)).toBe(false);
    expect(r.sessions.map((x) => x.endedBy)).toEqual(['personal', 'last']);
    expect(stopOf(r).personal).toBe('long');
    expect(turned(r)).toHaveLength(2);
    expect(stopOf(open).ifPersonal).toMatchObject({ drives: 2, meters: sum(turned(r)) });
  });

  it('CAN-07 (g): at a labeled place the button and the split follow the road distances too, both ways', () => {
    const labels = [{ id: 'gym', kind: 'other' as const, name: 'Gym', center: pos(S), radius: 100 }];
    for (const [before, after, drives] of [[9000, 2200, 0], [2100, 9000, 2]] as const) {
      const meters = { in: before, out: 2165 }, roads = [road(ms(14), ms(18), pos(A), pos(S), after, before)];
      const open = go(meters, { roads }, undefined, labels);
      expect(stopOf(open)).toMatchObject({ asks: 'CAN-02', ifPersonal: { drives } });
      const r = go(meters, { roads, kept: [personalStop(open)] }, undefined, labels);
      expect(turned(r)).toHaveLength(drives);
      expect(stopOf(r)).toMatchObject({ asks: 'CAN-02', personal: drives === 0 ? null : 'long', reviews: [] });
    }
  });

  // Issue #520: [the drive in by Timeline, by road, does "Personal stop" split with the road distance?]
  const flips = [[9000, 2200, false], [2100, 9000, true]] as const;
  const places = [['CAN-07 (a)', []], ['CAN-07 (g), a labeled place', [{ id: 'gym', kind: 'other' as const, name: 'Gym', center: pos(S), radius: 100 }]]] as const;
  const button = (r: Run) => stopOffers(stopOf(r), r.items[r.items.indexOf(stopOf(r)) - 1])[3]!.value as unknown as Answers['kept'][number];
  const held = (r: Run) => r.items.filter((i): i is Trip => i.kind === 'trip' && i.reviews.some((x) => x.rule === 'CAN-07'));

  it.each(places.flatMap(([where, labels]) => flips.flatMap(([line, byRoad, splits]) => (['accepted', 'undone'] as const).map((what) => ({ where, labels, line, byRoad, splits, what })))))(
    'CAN-07 (h), issue #520: $where, a road distance $what ($line m by Timeline, $byRoad m by road): the stop asks again, and the new answer holds', ({ labels, line, byRoad, splits, what }) => {
      const meters = { in: line, out: 2165 }, roads = [road(ms(14), ms(18), pos(A), pos(S), byRoad, line)];
      const [before, after] = what === 'accepted' ? [[], roads] : [roads, []], now = what === 'accepted' ? splits : !splits;
      const run = (r: typeof roads, kept: Answers['kept'] = []) => go(meters, { roads: r, kept }, undefined, [...labels]);
      const given = button(run(before));
      expect(given.split).toBe(!now);
      const settled = run(before, [given]);
      expect(asked(settled)).toBe(false); // the distance it was given on: nothing to ask
      expect(turned(settled)).toHaveLength(now ? 0 : 2);
      const r = run(after, [given]);
      expect(checkTimeline(r.items)).toEqual([]);
      expect(r.sessions).toHaveLength(1);
      expect(turned(r)).toEqual([]);
      expect(held(r)).toHaveLength(2); // neither business nor personal until it is answered
      expect(held(r).every((t) => t.category!.confidence === 0.5)).toBe(true);
      expect(stopOf(r).reviews.map((x) => x.rule)).toEqual(['CAN-07']);
      expect(stopOf(r).reviews[0]!.question).toContain(`the same answer would now ${now ? 'make' : 'count'} 2 drives (${distanceText(sum(held(r)))}) ${now ? 'personal' : 'as business'}. Until`);
      const [cancel, , wait, personal] = stopOffers(stopOf(r), r.items[r.items.indexOf(stopOf(r)) - 1]).map((o) => o.label);
      expect(personal).toBe(`Personal stop (${now ? `2 drives, ${distanceText(sum(held(r)))}, become personal` : 'the drives stay business'})`);
      expect([cancel, wait]).toEqual(['Cancelled order (business)', labels.length === 0 ? 'Waiting for an order, or went back for one (business)' : 'Waiting for an order, or went back for one (the drives count again as the app works them out)']);
      const again = run(after, [button(r)]);
      expect(asked(again)).toBe(false);
      expect(turned(again)).toHaveLength(now ? 2 : 0);
      expect(asked(run(before, [given]))).toBe(false); // the distance is back: so is what the answer did
    });

  it('CAN-07 (h): an answer saved before it stored what it did follows the window, as before; a drive with its own answer is not counted', () => {
    const meters = { in: 9000, out: 2165 }, roads = [road(ms(14), ms(18), pos(A), pos(S), 2200, 9000)];
    const given = button(go(meters, {})), { split: _, ...old } = given;
    expect(stopOf(go(meters, { kept: [old] })).personal).toBe('long');
    expect(asked(go(meters, { kept: [old], roads }))).toBe(false);
    expect(stopOf(go(meters, { kept: [old], roads })).personal).toBe('short');
    const r = go(meters, { kept: [given], roads, categories: [{ start: ms(28), end: ms(36), category: 'personal' }] });
    expect(stopOf(r).reviews[0]!.question).toContain('would now count 1 drive (');
    expect(held(r).map((t) => t.start)).toEqual([ms(14)]); // and it does not wait
    expect(stopOffers(stopOf(r), r.items[r.items.indexOf(stopOf(r)) - 1])[3]!.label).toBe('Personal stop (the drives count again as the app works them out)'); // not "no drive changes"
    expect(asked(go(meters, { kept: [{ ...old, waiting: true }], roads }))).toBe(false); // the other answers never ask again
  });

  it.each(places)('CAN-07 (h), %s: where every drive has an answer of its own, taking the split back asks nothing and holds nothing', (_, labels) => {
    const meters = { in: 9000, out: 2165 }, roads = [road(ms(14), ms(18), pos(A), pos(S), 2200, 9000)];
    const categories = [{ start: ms(14), end: ms(18), category: 'delivery' as const }, { start: ms(28), end: ms(36), category: 'to_pickup' as const }];
    const kept = [button(go(meters, { categories }, undefined, [...labels]))];
    expect(kept[0]!.split).toBe(true);
    const r = go(meters, { categories, kept, roads }, undefined, [...labels]);
    expect(asked(r)).toBe(false);
    expect(r.items.filter((i): i is Trip => i.kind === 'trip' && i.start >= ms(14) && i.end <= ms(36)).map((t) => [t.category!.value, t.reviews.length])).toEqual([['delivery', 0], ['to_pickup', 0]]);
  });

  it('CAN-07 (g), (h): a label with orders within 15 min on both sides, where CAN-02 does not ask, takes no "Personal stop" back in silence', () => {
    const meters = { in: 1174, out: 8000 }, labels = [...places[1][1]];
    const day = (kept: Answers['kept'], named: boolean, out = 8000, pickup = 40) => go({ ...meters, out }, { kept }, undefined, named ? labels : [], false, false, pickup);
    const given = button(day([], false));
    expect(turned(day([given], false))).toHaveLength(2);
    expect(stopOf(day([], true)).asks).toBeUndefined(); // without an answer nothing asks there
    const r = day([given], true);
    expect(turned(r)).toHaveLength(2);
    expect(stopOf(r)).toMatchObject({ asks: 'CAN-02', personal: 'long', reviews: [] });
    const short = day([given], true, 2165);
    expect(asked(short)).toBe(true);
    expect(held(short)).toHaveLength(2);
    // An order moved next to the stop by an import.
    const far = button(day([], true, 8000, 45));
    expect(far.split).toBe(true);
    expect(turned(day([far], true))).toHaveLength(2);
  });

  it('issue #458: "Cancelled order" after "Personal stop" is about the whole drive in, which an offer point cut only for the split', () => {
    const meters = { in: 1174, out: 8000 }, offerAt = 16.3;
    const open = go(meters, {}, offerAt, [], true);
    const split = go(meters, { kept: [personalStop(open)] }, offerAt, [], true);
    const k = split.items.indexOf(stopOf(split));
    expect(split.items[k - 2]).toMatchObject({ kind: 'stop', offerPoint: true, start: ms(16.3) });
    const value = stopOffers(stopOf(split), split.items[k - 1])[0]!.value as unknown as Answers['categories'][number];
    expect(value).toEqual({ start: ms(14), end: ms(18), category: 'cancelled_order' });
    // The stop is found by it before the next run.
    expect(stopFinder(split.items)({ kind: 'categories', value: { ...value } })).toBe(k);
    const r = go(meters, { categories: [value] }, offerAt, [], true);
    expect(r.items.flatMap((i) => i.reviews).filter((x) => x.rule === 'CLS-13' || x.rule === 'CAN-07')).toEqual([]);
    expect(r.items[r.items.indexOf(stopOf(r)) - 1]).toMatchObject({ start: ms(14), category: { value: 'cancelled_order' } });
    expect(stopOf(open).cancels ?? stopOf(r).cancels).toBeUndefined();
  });

  it.each(['cancelled_order', 'delivery'] as const)('issue #487 (1): "%s" on the first part of the cut drive is about that part only, though the rest is under 2 min', (category) => {
    const meters = { in: 1174, out: 8000 }, offerAt = 16.3;
    const kept = [personalStop(go(meters, {}, offerAt, [], true))];
    const categories = [{ start: ms(14), end: ms(offerAt), category }];
    const r = go(meters, { kept, categories }, offerAt, [], true);
    const k = r.items.indexOf(stopOf(r));
    expect(stopOf(r).personal).toBe('long'); // the split stays
    expect(r.items[k - 3]).toMatchObject({ start: ms(14), end: ms(offerAt), category: { value: category } });
    expect(turned(r).map((t) => t.start)).toEqual([ms(offerAt), ms(28)]);
    expect(r.items.flatMap((i) => i.reviews).filter((x) => x.rule === 'CLS-13' || x.rule === 'CAN-07')).toEqual([]);
    // Once "Personal stop" is undone the part is gone: the answer asks instead of taking the whole drive.
    const undone = go(meters, { categories }, offerAt, [], true);
    const whole = undone.items[undone.items.indexOf(stopOf(undone)) - 1] as Trip;
    expect(whole.start).toBe(ms(14));
    expect(whole.category!.evidence.map((e) => e.rule)).not.toContain('CLS-13');
    expect(whole.reviews.map((x) => x.rule)).toEqual(expect.arrayContaining(['CLS-13', 'CAN-07']));
  });

  it('issue #487 (4): with two "Personal stop" answers in one window, "Cancelled order" on the first is about its whole drive in, and stays when the other changes', () => {
    const meters = { in: 1174, out: 8000 }, offerAt = 16.3;
    const day = (answers: Partial<Answers>) => go(meters, answers, offerAt, [], true, true);
    const keyOf = (r: Run, m: number) => { const s = r.items.find((i): i is Stop => i.kind === 'stop' && i.start === ms(m))!; return { rule: 'CAN-07' as const, start: s.start, end: s.end, position: s.position.value }; };
    const open = day({}), first = keyOf(open, 18), second = keyOf(open, 30);
    const both = day({ kept: [first, second] });
    const k = both.items.indexOf(stopOf(both));
    expect(both.items[k - 2]).toMatchObject({ offerPoint: true });
    const value = stopOffers(stopOf(both), both.items[k - 1])[0]!.value as unknown as Answers['categories'][number];
    expect(value).toMatchObject({ start: ms(14), end: ms(18) });
    const one = day({ kept: [second], categories: [value] });
    expect(one.items[one.items.indexOf(stopOf(one)) - 1]).toMatchObject({ start: ms(14), category: { value: 'cancelled_order' } });
    expect(turned(one).map((t) => t.start)).toEqual([ms(28), ms(34)]); // the second answer still splits the dash
    const none = day({ kept: [{ ...second, waiting: true }], categories: [value] });
    expect(none.items.flatMap((i) => i.reviews).filter((x) => x.rule === 'CLS-13' || x.rule === 'CAN-07')).toEqual([]);
  });

  it('a road distance accepted on a part of a drive the split itself cut (EVT-08) does not take the split back', () => {
    const meters = { in: 1174, out: 8000 };
    const open = go(meters, {}, 31);
    const kept = [personalStop(open)];
    const first = go(meters, { kept }, 31);
    const k = first.items.findIndex((i) => i.kind === 'stop' && i.offerPoint);
    expect(k).toBeGreaterThan(0); // the offer cuts the drive out of S only once the dash is split
    expect(open.items.some((i) => i.kind === 'stop' && i.offerPoint)).toBe(false);
    const [point, last, end] = [first.items[k] as Stop, first.items[k + 1] as Trip, first.items[k + 2] as Stop];
    const r = go(meters, { kept, roads: [road(last.start, last.end, point.position.value, end.position.value, 1600, last.distance!.value)] }, 31);
    expect(r.items.some((i) => i.kind === 'trip' && i.distance?.source === 'road')).toBe(true);
    expect(stopOf(r).personal).toBe('long');
    expect(turned(r)).toHaveLength(3);
    expect(sum(turned(r))).toBeLessThan(6000); // no detour by this run's own distances
    expect(turned(r)[0]!.category!.evidence[0]!.note).toContain('long: a detour');
    expect(asked(r)).toBe(false);
  });
});

describe('VEH-03 (a), EVT-08: vehicle answers about the parts of a drive split at an offer point (issue #436)', () => {
  // An invented straight drive from 08:30 to 08:50 into a pickup, with a path point every minute; the offer comes at 08:40.
  const time = (m: number): string => new Date(Date.UTC(2026, 2, 2, 8, m)).toISOString();
  const at = (m: number): number => Date.parse(time(m));
  const ll = (lng: number): string => `10.000000°, ${(20 + lng).toFixed(6)}°`;
  const visit = (a: number, b: number, lng: number) => ({ startTime: time(a), endTime: time(b), visit: { topCandidate: { placeId: `p${a}`, semanticType: 'UNKNOWN', placeLocation: { latLng: ll(lng) } } } });
  const rawTimeline = JSON.stringify({ semanticSegments: [
    visit(0, 30, 0),
    { startTime: time(30), endTime: time(50), activity: { start: { latLng: ll(0) }, end: { latLng: ll(0.1) }, distanceMeters: '11000', topCandidate: { type: 'IN_PASSENGER_VEHICLE' } } },
    { startTime: time(30), endTime: time(50), timelinePath: Array.from({ length: 21 }, (_, i) => ({ point: ll(i * 0.005), time: time(30 + i) })) },
    visit(50, 60, 0.1),
  ] });
  const t = parseTimeline('in1', rawTimeline);
  const rawOrders = 'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS\n'
    + '2026-03-02 08:35:00,2026-03-02 08:55:00,2026-03-02 08:58:00,Test Burger,1,900,Order Delivered\n';
  const d = parseDoorDash('in2', rawOrders);
  const sms = readSmsFile(JSON.stringify({ listSms: [{ adress: '+15550000000', body: 'New Order: Go to Test Burger', time: at(40), type: 1 }] }), 'in3');
  if (!t.ok || !d.ok || !sms.ok) throw new Error('fixture does not parse');
  const car = (id: string) => ({ id, name: id, ownership: 'owned' as const, inService: null, line34: null, line35: null, line36: null });
  const vehicles = { vehicles: [car('a'), car('b')], periods: [{ id: 'p', vehicle: 'a', first: '2026-03-01', last: null }], defaults: [] };
  const go = (tripVehicles: PipelineInput['answers']['tripVehicles'], texts = true, periods = vehicles.periods as VehiclePeriod[], timeZone = 'UTC') =>
    runPipeline({ ...base, given: { ...given, timeZone, vehicles: { ...vehicles, periods } }, timeline: [t.file], doordash: [d.file], sms: texts ? [sms.file] : [], answers: { ...NO_ANSWERS, tripVehicles } });
  const parts = (r: ReturnType<typeof go>) => {
    expect(checkTimeline(r.items)).toEqual([]);
    return r.items.filter((i): i is Trip => i.kind === 'trip').map((x) => [x.start, x.end, x.vehicle?.value ?? x.mode]);
  };
  const answer = (a: number, b: number, vehicle: string) => ({ start: at(a), end: at(b), vehicle });

  it('an answer for one part applies to that part only, whichever it is, and the drive stays split', () => {
    expect(parts(go([]))).toEqual([[at(30), at(40), 'a'], [at(40), at(50), 'a']]);
    for (const v of ['taxi', 'b']) {
      expect(parts(go([answer(30, 40, v)]))).toEqual([[at(30), at(40), v], [at(40), at(50), 'a']]);
      const second = go([answer(40, 50, v)]);
      expect(parts(second)).toEqual([[at(30), at(40), 'a'], [at(40), at(50), v]]);
      expect(second.vehicleReviews).toEqual([]); // the answer is not lost
    }
    expect(parts(go([answer(30, 50, 'a'), answer(30, 40, 'taxi')]))).toEqual([[at(30), at(40), 'taxi'], [at(40), at(50), 'a']]);
  });
  it('an answer for the whole drive holds every part; "no car" keeps the drive whole', () => {
    expect(parts(go([answer(30, 50, 'b')]))).toEqual([[at(30), at(40), 'b'], [at(40), at(50), 'b']]);
    expect(parts(go([answer(30, 50, 'taxi')]))).toEqual([[at(30), at(50), 'taxi']]);
  });
  it('without a split, an answer that holds the start of the drive applies to it', () => {
    expect(parts(go([answer(30, 40, 'taxi')], false))).toEqual([[at(30), at(50), 'taxi']]);
  });
  it('an answer for one part also holds only that part where the drive would ask about its vehicle', () => {
    const period = (id: string, vehicle: string, first: string, last: string | null): VehiclePeriod => ({ id, vehicle, first, last });
    const two = [period('p', 'a', '2026-03-01', null), period('q', 'b', '2026-03-01', null)]; // VEH-03 (d)
    const none = [period('p', 'a', '2026-02-01', '2026-02-10'), period('q', 'a', '2026-03-10', null)]; // VEH-04: a worked day inside the span
    for (const [periods, rule] of [[two, 'VEH-03'], [none, 'VEH-04']] as const) {
      const both = go([answer(40, 50, 'a'), answer(30, 40, 'taxi')], true, periods);
      expect(parts(both)).toEqual([[at(30), at(40), 'taxi'], [at(40), at(50), 'a']]);
      expect(both.vehicleReviews).toEqual([]);
      for (const [mine, open] of [[[30, 40], [40, 50]], [[40, 50], [30, 40]]] as const) {
        const r = go([answer(mine[0], mine[1], 'taxi')], true, periods);
        expect(r.vehicleReviews).toEqual([]);
        const trips = r.items.filter((i): i is Trip => i.kind === 'trip');
        expect(trips.find((x) => x.start === at(mine[0]))).toMatchObject({ mode: 'taxi', end: at(mine[1]) });
        const asked = trips.find((x) => x.start === at(open[0]))!;
        expect([asked.mode, asked.vehicle, asked.reviews.filter((x) => x.rule === rule).map((x) => x.key)]).toEqual(['drive', null, [{ start: at(open[0]), end: at(open[1]) }]]);
      }
    }
  });
  it('each part follows its own answer beside a wider one, in either order', () => {
    for (const [part, wide, want] of [
      [answer(30, 40, 'b'), 'taxi', ['b', 'taxi']], [answer(40, 50, 'a'), 'taxi', ['taxi', 'a']], [answer(40, 50, 'taxi'), 'b', ['b', 'taxi']],
    ] as const) {
      for (const list of [[part, answer(20, 55, wide)], [answer(20, 55, wide), part]]) {
        const r = go(list);
        expect(parts(r)).toEqual([[at(30), at(40), want[0]], [at(40), at(50), want[1]]]);
        expect(r.vehicleReviews).toEqual([]);
      }
    }
  });
  it('an answer about one part of a drive does not change which answer another split drive follows', () => {
    // The same drive with its order and offer on the next day too; both answers start before the first drive and end inside the second.
    const D = 86_400_000, shift = (x: string): string => x.replaceAll('2026-03-02', '2026-03-03');
    const t2 = parseTimeline('in4', shift(rawTimeline)), d2 = parseDoorDash('in5', shift(rawOrders));
    const sms2 = readSmsFile(JSON.stringify({ listSms: [{ adress: '+15550000000', body: 'New Order: Go to Test Burger', time: at(40) + D, type: 1 }] }), 'in6');
    if (!t2.ok || !d2.ok || !sms2.ok) throw new Error('fixture does not parse');
    const r = runPipeline({ ...base, given: { ...given, vehicles }, timeline: [t.file, t2.file], doordash: [d.file, d2.file], sms: [sms.file, sms2.file],
      answers: { ...NO_ANSWERS, tripVehicles: [{ start: at(20), end: at(35) + D, vehicle: 'taxi' }, { start: at(20), end: at(45) + D, vehicle: 'b' }] } });
    expect(parts(r).filter((x) => (x[0] as number) >= at(30) && (x[1] as number) <= at(50))).toEqual([[at(30), at(50), 'taxi']]);
    expect(parts(r).filter((x) => (x[0] as number) >= at(30) + D)).toEqual([[at(30) + D, at(40) + D, 'taxi'], [at(40) + D, at(50) + D, 'b']]);
  });
  it('a split across midnight changes no vehicle when no answer is about one part (D-45 (3))', () => {
    // Local midnight falls inside the drive, at 08:35 UTC, before the offer.
    const zone = '+15:25';
    const periods: VehiclePeriod[] = [{ id: 'p', vehicle: 'a', first: '2026-03-01', last: '2026-03-02' }, { id: 'q', vehicle: 'b', first: '2026-03-03', last: null }];
    expect(parts(go([], true, periods, zone))).toEqual([[at(30), at(40), 'a'], [at(40), at(50), 'a']]);
  });
  it('a split changes only the vehicle fields of an answered part', () => {
    const plain = go([]).items, r = go([answer(30, 40, 'b')]).items;
    const strip = (items: typeof plain) => items.map((i) => (i.kind === 'trip' ? { ...i, vehicle: null } : i));
    expect(strip(r)).toEqual(strip(plain));
  });
});

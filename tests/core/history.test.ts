// STO-13 (design 0041): the cut of each kind, the preserved facts, and that the years kept do not change. Synthetic fixtures only.
import { describe, expect, it } from 'vitest';
import { mergeDashcam, parseDashcam, type DashcamFile } from '../../src/core/dashcam';
import { parseDoorDash } from '../../src/core/doordash';
import { before } from '../../src/core/cleanup';
import { cutDashcamText, cutDoorDashText, cutSmsText, cutSource, cutTimelineText, extractFacts, factRows, factsOf, keptDifference, localYearStart, type PreservedFacts } from '../../src/core/history';
import type { OdometerReading } from '../../src/core/items';
import { NO_ANSWERS, runPipeline, type PipelineInput } from '../../src/core/pipeline';
import { buildReport, tripsToPreserve, type ReportInput } from '../../src/core/report';
import { checkTimeline } from '../../src/core/segment';
import { readSmsFile } from '../../src/core/sms';
import { parseTimeline } from '../../src/core/timeline';
import { ASSUMED_CAR } from '../../src/core/vehicles';
import { expand, type Scenario } from '../helpers/dashcamScenario';
import timelineText from '../fixtures/synthetic/STO-13-timeline.json?raw';
import doordashText from '../fixtures/synthetic/STO-13-doordash.csv?raw';
import smsText from '../fixtures/synthetic/STO-13-sms.json?raw';

const TZ = 'America/New_York';
const K = localYearStart(2024, TZ);
const T = K.ms; // no work day holds K in the fixture (the car is home), so the seam is K itself
const D = (s: string): number => Date.parse(s);

describe('STO-13 localYearStart', () => {
  it('is local midnight of January 1, a zone offset apart from UTC', () => {
    expect(K).toEqual({ date: '2024-01-01', ms: D('2024-01-01T05:00:00Z') });
    expect(localYearStart(2024, 'UTC').ms).toBe(D('2024-01-01T00:00:00Z'));
  });
});

describe('STO-13 the cut of each kind keeps every original index', () => {
  it('DoorDash: a row delivered before the seam becomes an empty line, a row crossing it stays whole, row numbers stay', () => {
    const r = cutDoorDashText(doordashText, before(T));
    expect(r.kind).toBe('cut');
    if (r.kind !== 'cut') return;
    const cut = parseDoorDash('f', r.text), full = parseDoorDash('f', doordashText);
    if (!cut.ok || !full.ok) throw new Error('does not parse');
    // Row 2 (Dec 29) is gone; the quoted line break order (rows 3 and 4 as lines, one row) and Jan 2 keep their row numbers.
    expect(full.file.orders.map((o) => o.origins[0]!.row)).toEqual([2, 3, 4]);
    expect(cut.file.orders.map((o) => [o.store, o.origins[0]!.row])).toEqual([['Store "B",\nMain St', 3], ['Store A', 4]]);
    expect(r.text.split('\n').length).toBe(doordashText.split('\n').length);
  });

  it('DoorDash: a file with nothing delivered at or after the seam is removed whole; an untouched one stays whole', () => {
    expect(cutDoorDashText(doordashText, before(D('2024-02-01T00:00:00Z')))).toEqual({ kind: 'remove' });
    expect(cutDoorDashText(doordashText, before(D('2023-01-01T00:00:00Z')))).toEqual({ kind: 'whole' });
    expect(cutDoorDashText('not a csv', before(T))).toEqual({ kind: 'whole' });
  });

  it('texts: a message before the seam becomes a sent message of the same sender and time; indexes and the sender test stay', () => {
    const r = cutSmsText(smsText, before(T));
    expect(r.kind).toBe('cut');
    if (r.kind !== 'cut') return;
    const list = (JSON.parse(r.text) as { listSms: { adress: string; body: string; time: number; type: number }[] }).listSms;
    expect(list.slice(0, 2)).toEqual([
      { adress: '+15550000000', body: '', time: 1703862000000, type: 2 }, { adress: '+15550000000', body: '', time: 1703865600000, type: 2 },
    ]);
    expect(list.slice(2)).toEqual((JSON.parse(smsText) as { listSms: unknown[] }).listSms.slice(2));
    const full = readSmsFile(smsText, 'f'), cut = readSmsFile(r.text, 'f');
    if (!full.ok || !cut.ok) throw new Error('does not read');
    expect(cut.file.texts).toEqual(full.file.texts.filter((t) => t.time >= T));
  });

  it('Timeline: segments ending before the seam minus 12 h go, the rest keeps its original index; a full file becomes a version-2 copy', () => {
    const r = cutTimelineText(timelineText, before(T));
    expect(r.kind).toBe('cut');
    if (r.kind !== 'cut') return;
    const full = parseTimeline('f', timelineText), cut = parseTimeline('f', r.text);
    if (!full.ok || !cut.ok) throw new Error('does not parse');
    // Everything ended before 2023-12-31T17:00Z goes: the six segments of Dec 29 before the long HOME visit.
    expect(cut.file.visits.map((v) => v.start)).toEqual(full.file.visits.filter((v) => v.start >= D('2023-12-29T16:30:00Z')).map((v) => v.start));
    expect(cut.file.visits[0]!.origins).toEqual(full.file.visits.find((v) => v.start === D('2023-12-29T16:30:00Z'))!.origins); // original segment index
    expect(JSON.parse(r.text)).toMatchObject({ format: 'tripsheet-timeline', version: 2 });
    // Cutting the copy again at the same instant changes nothing.
    expect(cutTimelineText(r.text, before(T))).toEqual({ kind: 'whole' });
    expect(cutTimelineText(timelineText, before(D('2025-01-01T00:00:00Z')))).toEqual({ kind: 'remove' });
  });
});

// ---- Dashcam ----
const dashScenario = (): Scenario => ({ segments: [{ utc: '2024-01-01T01:00:00Z', seconds: 14_000, offsetSec: 28_800 }] });
describe('STO-13 dashcam cut', () => {
  const x = expand(dashScenario());
  const text = x.files[0]!;
  const parsed = (t: string): DashcamFile => { const r = parseDashcam('f', t); if (!r.ok) throw new Error(r.warning.text); return r.file; };
  const file = parsed(text);
  const facts = mergeDashcam([file], x.timeline, []);
  const cutAt = D('2024-01-01T04:00:00Z'); // fix index 10 800
  const cut = cutDashcamText(text, before(cutAt), 'f', file, facts);

  it('blanks a prefix of whole blocks that ends 1 770 fixes before the block of the first fix at the seam and leaves 3 600', () => {
    expect(cut.kind).toBe('cut');
    if (cut.kind !== 'cut') return;
    const lines = cut.text.split('\n');
    expect(lines.length).toBe(text.split('\n').length);
    const blank = lines.findIndex((l, i) => i >= 1 && l !== '');
    const prefix = blank - 1; // lines 2 .. blank are empty, one per fix here
    expect(prefix % 60).toBe(0);
    expect(prefix).toBe(9000); // floor((10 800 - 1 770) / 60) * 60
    expect(lines[0]).toBe('$V02');
    expect(lines.slice(blank)).toEqual(text.split('\n').slice(blank)); // the rest byte for byte, line numbers unchanged
    const after = parsed(cut.text);
    expect(after.fixes[0]!.origin.line).toBe(prefix + 2);
    expect(after.fixes.length + after.glitches.length).toBe(14_000 - prefix);
  });

  it('SRC-06: the votes, periods and corrected time of every fix at or after the seam are those of the whole file', () => {
    if (cut.kind !== 'cut') throw new Error('not cut');
    const timeline = x.timeline.filter((p) => p.time >= cutAt - 12 * 3_600_000);
    const after = mergeDashcam([parsed(cut.text)], timeline, [], factsOfClocks(facts, cutAt));
    const timesFrom = (f: typeof facts) => f.periods.flatMap((p) => p.fixes).filter((q) => q.time >= cutAt).map((q) => [q.origin.line, q.time]);
    expect(timesFrom(after)).toEqual(timesFrom(facts));
    expect(after.periods).toHaveLength(1);
    expect(after.periods[0]!.status).toBe('settled');
  });

  it('P1: a longer copy of the growing file, imported after the removal, still finds the kept clock (matched by the fix it contains)', () => {
    if (cut.kind !== 'cut') throw new Error('not cut');
    const longer = expand({ segments: [{ utc: '2024-01-01T01:00:00Z', seconds: 16_000, offsetSec: 28_800 }] });
    const whole = mergeDashcam([parsed(longer.files[0]!)], longer.timeline, []);
    const timeline = longer.timeline.filter((p) => p.time >= cutAt - 12 * 3_600_000);
    const clocks = factsOfClocks(facts, cutAt);
    const after = mergeDashcam([parsed(cut.text), parsed(longer.files[0]!)], timeline, [], clocks);
    expect(after.periods).toHaveLength(1);
    expect(after.periods[0]!.status).toBe('settled');
    const byEpoch = (f: typeof whole) => new Map(f.periods.flatMap((p) => p.fixes).filter((q) => q.time >= cutAt).map((q) => [q.epoch, q.time] as const));
    expect(byEpoch(after)).toEqual(byEpoch(whole));
    // Without the kept clock the period would lose the votes of the removed hours.
    const bare = mergeDashcam([parsed(cut.text), parsed(longer.files[0]!)], timeline, []);
    expect(bare.periods[0]!.dayOffsets).not.toEqual(after.periods[0]!.dayOffsets);
  });

  it('P2: a "keep the computed offsets" answer given after the removal keeps the kept anchors in use', () => {
    if (cut.kind !== 'cut') throw new Error('not cut');
    const timeline = x.timeline.filter((p) => p.time >= cutAt - 12 * 3_600_000);
    const clocks = factsOfClocks(facts, cutAt);
    const cutFile = parsed(cut.text);
    const first = cutFile.fixes[0]!; // the period's first fix in the cut copy: the key the question would carry now
    const plain = mergeDashcam([cutFile], timeline, [], clocks);
    const answered = mergeDashcam([cutFile], timeline, [{ epoch: first.epoch, lat: first.lat, lng: first.lng, offsetMs: null }], clocks);
    expect(answered.periods[0]!.status).toBe('answer');
    expect(answered.periods[0]!.dayOffsets).toEqual(plain.periods[0]!.dayOffsets);
    expect(answered.periods[0]!.dayOffsets).toEqual(clocks[0]!.anchors.concat(answered.periods[0]!.dayOffsets.slice(clocks[0]!.anchors.length)));
  });

  it('P2: a file wholly before the seam is removed although it holds glitch lines', () => {
    const withGlitch: DashcamFile = { ...file, glitches: [{ ...file.fixes[0]!, origin: { ...file.fixes[0]!.origin, line: 100_000 } }] };
    expect(cutDashcamText(text, before(D('2024-03-01T00:00:00Z')), 'f', withGlitch, facts)).toEqual({ kind: 'remove' });
  });

  it('P2: a cut that would change the glitch percentage of the file (SRC-06 e) leaves the file whole', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ ...file.fixes[0]!, origin: { ...file.fixes[0]!.origin, line: 100_000 + i } }));
    // 60 glitch lines after the cut point: 0.4% of the whole file, 1.2% of what would be left.
    expect(cutDashcamText(text, before(cutAt), 'f', { ...file, glitches: many }, facts)).toEqual({ kind: 'whole' });
    expect(cutDashcamText(text, before(cutAt), 'f', { ...file, glitches: many.slice(0, 5) }, facts).kind).toBe('cut');
  });

  it('without the preserved clock, the cut period loses its anchors before the seam (why the clock is kept)', () => {
    if (cut.kind !== 'cut') throw new Error('not cut');
    const timeline = x.timeline.filter((p) => p.time >= cutAt - 12 * 3_600_000);
    const bare = mergeDashcam([parsed(cut.text)], timeline, []);
    // The day's anchor is the median of its votes; without the votes of the removed hours it is a different one.
    expect(bare.periods[0]!.dayOffsets).not.toEqual(facts.periods[0]!.dayOffsets);
  });

  it('a file that cannot leave 3 600 fixes, a period in review and a file wholly before the seam', () => {
    const short = expand({ segments: [{ utc: '2024-01-01T01:00:00Z', seconds: 3000, offsetSec: 28_800 }] }).files[0]!;
    const f = parsed(short);
    expect(cutDashcamText(short, before(D('2024-01-01T01:30:00Z')), 'f', f, mergeDashcam([f], [], []))).toEqual({ kind: 'whole' });
    const review = mergeDashcam([file], [], []); // no Timeline: no winner, the period is in review, so it is never cut
    expect(review.periods[0]!.status).toBe('review');
    expect(cutDashcamText(text, before(cutAt), 'f', file, review)).toEqual({ kind: 'whole' });
    expect(cutDashcamText(text, before(D('2024-03-01T00:00:00Z')), 'f', file, facts)).toEqual({ kind: 'remove' });
  });

  it('cutSource dispatches by kind; dashcam without its facts stays whole', () => {
    expect(cutSource('dashcam', 'f', text, before(cutAt))).toEqual({ kind: 'whole' });
    expect(cutSource('doordash', 'f', doordashText, before(T)).kind).toBe('cut');
  });
});

/** The preserved clock of the period crossing the seam, as extractFacts keeps it. */
function factsOfClocks(f: ReturnType<typeof mergeDashcam>, at: number) {
  const full = { dashcam: f, facts: { visits: [] }, timeline: { registry: { observations: [] } } } as unknown as Parameters<typeof extractFacts>[0];
  return extractFacts(full, at, 'UTC', [], [], null).clocks;
}

// ---- The pipeline: the years kept do not change ----
describe('STO-13 removing history does not change the years kept', () => {
  const given = { timeZone: TZ, labels: [], flexMarks: [] };
  const read = <T,>(r: { ok: true; file: T } | { ok: false }): T => { if (!r.ok) throw new Error('does not parse'); return r.file; };
  const full: PipelineInput = {
    timeline: [read(parseTimeline('tl', timelineText))], doordash: [read(parseDoorDash('dd', doordashText))], dashcam: [],
    sms: [read(readSmsFile(smsText, 'sm'))], given, answers: NO_ANSWERS,
  };
  const F = runPipeline(full);
  const readings: OdometerReading[] = [
    { id: 'r1', vehicle: 'my-car', at: D('2023-10-01T12:00:00Z'), miles: 1000, source: 'manual', note: '' },
    { id: 'r2', vehicle: 'my-car', at: D('2024-03-01T12:00:00Z'), miles: 1100, source: 'manual', note: '' },
  ];
  const reportOf = (r: ReturnType<typeof runPipeline>, preserved?: PreservedFacts): ReportInput => ({
    items: r.items, timeZone: TZ, vehicles: [ASSUMED_CAR], periods: [], readings, explained: [], settings: new Map(), homeUnconfirmed: false,
    preserved: preserved === undefined ? null : { at: preserved.at, trips: preserved.trips },
  });

  const cutFiles = (): PipelineInput => {
    const tl = cutTimelineText(timelineText, before(T)), dd = cutDoorDashText(doordashText, before(T)), sm = cutSmsText(smsText, before(T));
    if (tl.kind !== 'cut' || dd.kind !== 'cut' || sm.kind !== 'cut') throw new Error('not cut');
    return { ...full, timeline: [read(parseTimeline('tl', tl.text))], doordash: [read(parseDoorDash('dd', dd.text))], sms: [read(readSmsFile(sm.text, 'sm'))] };
  };
  const facts = extractFacts(F, T, TZ, [{ fileId: 'dd', kind: 'doordash', fileName: 'orders.csv' }], tripsToPreserve(reportOf(F), T), null);

  it('the fixture is a valid timeline with pickups on both sides of the seam', () => {
    expect(checkTimeline(F.items)).toEqual([]);
    expect(F.timeline.registry.observations.map((o) => o.stop.start < T)).toEqual([true, true, false]);
  });

  it('extractFacts keeps the pickups, HOME visits, odometer trips and files before the seam, and nothing after it', () => {
    expect(facts.at).toBe(T);
    expect(facts.pickups).toHaveLength(2);
    expect(facts.pickups.every((o) => o.stop.start < T)).toBe(true);
    expect(facts.visits.map((v) => v.semanticType)).toEqual(['HOME', 'HOME']);
    expect(facts.visits.every((v) => v.start < T)).toBe(true);
    expect(facts.trips.length).toBeGreaterThan(0);
    expect(facts.trips.every((t) => t.start < T && t.vehicle === 'my-car')).toBe(true);
    expect(facts.clocks).toEqual([]);
    expect(facts.files).toEqual([{ fileId: 'dd', kind: 'doordash', fileName: 'orders.csv' }]);
    expect(factsOf(factRows(facts))).toEqual(facts);
  });

  it('with the preserved facts, items, review items, homes, the registry and the 2024 report equal the full run (origins included)', () => {
    const R = runPipeline({ ...cutFiles(), given: { ...given, preserved: facts } });
    expect(checkTimeline(R.items)).toEqual([]);
    const reports = { full: buildReport(reportOf(F)), cut: buildReport(reportOf(R, facts)), fromYear: 2024 };
    expect(keptDifference(F, R, T, reports)).toBeNull();
    // P2: an odometer interval ending at or after the seam is compared too (here: a factor that differs in the last bit).
    const iv = (factor: number) => ({ years: [], intervals: [{ to: { at: T + 1 }, factor, drive: { miles: 1, trips: [] }, business: { miles: 1, trips: [] } }] });
    expect(keptDifference(F, R, T, { full: iv(1), cut: iv(1 + Number.EPSILON), fromYear: 2024 })).toBe('odometer intervals');
    expect(keptDifference(F, R, T, { full: iv(1), cut: iv(1), fromYear: 2024 })).toBeNull();
    // The facts are used and say so (VEN-01, LOC-01, OUT-06).
    expect(R.timeline.registry.venues[0]!.evidence.some((e) => e.rule === 'STO-13')).toBe(true);
    expect(R.home.homes[0]!.evidence.some((e) => e.rule === 'STO-13')).toBe(true);
    expect(R.timeline.registry.venues[0]!.folded).toEqual(F.timeline.registry.venues[0]!.folded);
  });

  it('regression: without the preserved facts the same cut changes the store registry, the home window and the 2024 year start', () => {
    const R = runPipeline(cutFiles());
    const reports = { full: buildReport(reportOf(F)), cut: buildReport(reportOf(R)), fromYear: 2024 };
    const why = keptDifference(F, R, T, reports);
    expect(why).not.toBeNull();
    expect(R.timeline.registry.venues[0]!.folded.length).toBeLessThan(F.timeline.registry.venues[0]!.folded.length);
    expect(R.home.homes[0]!.from).toBeGreaterThan(F.home.homes[0]!.from!);
    const y = (rep: ReturnType<typeof buildReport>) => rep.years.find((v) => v.year === 2024)!.rows[0]!.total.start.miles;
    expect(y(reports.cut)).not.toBe(y(reports.full));
    // ... and with only the odometer trips kept, the year start is the full run's again.
    const R2 = runPipeline(cutFiles());
    expect(y(buildReport(reportOf(R2, facts)))).toBeCloseTo(y(reports.full), 6);
  });

  it('VEH-07, VEH-09, OUT-06: the year start counts the kept trips as one line, "N trips before the seam from removed history"', () => {
    const R = runPipeline({ ...cutFiles(), given: { ...given, preserved: facts } });
    const rep = buildReport(reportOf(R, facts));
    const iv = rep.intervals[0]!;
    expect(iv.drive.trips.filter((t) => t.seq < 0)).toEqual([expect.objectContaining({ seq: -1, rule: 'STO-13', count: facts.trips.length })]);
    expect(iv.drive.miles).toBeCloseTo(buildReport(reportOf(F)).intervals[0]!.drive.miles, 6);
    // A second removal keeps the first one's trips: tripsToPreserve reads the kept ones too.
    expect(tripsToPreserve(reportOf(R, facts), T).length).toBe(facts.trips.length);
  });

  it('the seam stands for the removed data even when it is not the start of the data: a later run with it reads the same facts', () => {
    const again = extractFacts(runPipeline({ ...cutFiles(), given: { ...given, preserved: facts } }), T, TZ, [], tripsToPreserve(reportOf(F), T), facts);
    expect(again.pickups).toEqual(facts.pickups);
    expect(again.visits).toEqual(facts.visits);
    expect(again.files).toEqual(facts.files);
  });
});

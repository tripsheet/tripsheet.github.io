import { describe, expect, it } from 'vitest';
import { parseDashcam, type DashcamFile } from '../../src/core/dashcam';
import { parseDoorDash, type DoorDashFile } from '../../src/core/doordash';
import { NO_ANSWERS, runPipeline, type PipelineAnswers, type PipelineInput, type PipelineResult } from '../../src/core/pipeline';
import { sameOutcome, supersededCandidates } from '../../src/core/supersede';
import { parseTimeline, type TimelineFile } from '../../src/core/timeline';
import { expand } from '../helpers/dashcamScenario';
import growingScenario from '../fixtures/synthetic/SRC-06-growing-copy.json';
import weekA from '../fixtures/synthetic/STO-09-week-a.json?raw';
import weekB from '../fixtures/synthetic/STO-09-week-b.json?raw';
import weekC from '../fixtures/synthetic/STO-09-week-c.json?raw';
import conflictOrders from '../fixtures/synthetic/STO-09-conflict-orders.csv?raw';
import posOlder from '../fixtures/synthetic/SRC-07-positions-older.json?raw';
import posNewer from '../fixtures/synthetic/SRC-07-positions-newer.json?raw';
import cfA from '../fixtures/synthetic/SRC-07-conflict-a.json?raw';
import cfB from '../fixtures/synthetic/SRC-07-conflict-b.json?raw';
import ordersA from '../fixtures/synthetic/SRC-07-orders-a.csv?raw';
import ordersB from '../fixtures/synthetic/SRC-07-orders-b.csv?raw';

const tl = (id: string, text: string): TimelineFile => {
  const r = parseTimeline(id, text);
  if (!r.ok) throw new Error(r.warning.text);
  return r.file;
};
const dd = (id: string, text: string): DoorDashFile => {
  const r = parseDoorDash(id, text);
  if (!r.ok) throw new Error(r.warning.text);
  return r.file;
};
const dc = (id: string, text: string): DashcamFile => {
  const r = parseDashcam(id, text);
  if (!r.ok) throw new Error(r.warning.text);
  return r.file;
};
const input = (p: Partial<Pick<PipelineInput, 'timeline' | 'doordash' | 'dashcam'>>, answers: PipelineAnswers = NO_ANSWERS): PipelineInput => ({
  timeline: [], doordash: [], dashcam: [], sms: [], ...p, given: { timeZone: 'UTC', labels: [], flexMarks: [] }, answers,
});
/** The same input without the given files. */
const without = (i: PipelineInput, drop: Set<string>): PipelineInput => ({
  ...i, timeline: i.timeline.filter((f) => !drop.has(f.fileId)), doordash: i.doordash.filter((f) => !drop.has(f.fileId)),
  dashcam: i.dashcam.filter((f) => !drop.has(f.fileId)),
});
const dropOrigins = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (k, x: unknown) => (k === 'origin' || k === 'origins' ? undefined : x)));

/** The candidates, and for them the regression: with and without cleanup is the same outcome. */
function check(i: PipelineInput, expected: string[]): PipelineResult {
  const full = runPipeline(i);
  const { remove: cands } = supersededCandidates(i, full);
  expect([...cands].sort()).toEqual(expected);
  if (cands.size > 0) {
    const w = runPipeline(without(i, cands));
    expect(sameOutcome(full, w)).toBe(true);
    expect(dropOrigins(w.items)).toEqual(dropOrigins(full.items));
  }
  return full;
}

describe('supersededCandidates (STO-09)', () => {
  it('a Timeline export that a newer one repeats is a candidate; the proof agrees', () => {
    check(input({ timeline: [tl('a', weekA), tl('b', weekB)] }), ['a']);
  });

  it('a Timeline export of other days is kept, and so is the newest file', () => {
    check(input({ timeline: [tl('b', weekB), tl('c', weekC)] }), []);
  });

  it('a file that won a stretch by evidence, or sits in a pending one, is kept', () => {
    const files = { timeline: [tl('a', cfA), tl('b', cfB)] };
    const won = check(input({ ...files, doordash: [dd('o', conflictOrders)] }), []);
    expect(won.facts.stretches.map((s) => s.resolution)).toEqual(['evidence']);
    const pending = check(input(files), []);
    expect(pending.facts.stretches.map((s) => s.resolution)).toEqual(['pending']);
  });

  it('a stretch answered for the newer file: the older file loses everywhere and is removed', () => {
    const answers = { ...NO_ANSWERS, stretches: [{ start: Date.parse('2026-03-02T08:20:00Z'), end: Date.parse('2026-03-02T09:00:00Z'), fileId: 'b' }] };
    check(input({ timeline: [tl('a', cfA), tl('b', cfB)] }, answers), ['a']);
  });

  it('SRC-07, STO-09 (issue #183): a newer file with the older one\'s segments but not its positions: the older one is trimmed, not removed', () => {
    const i = input({ timeline: [tl('a', posOlder), tl('b', posNewer)] });
    const full = runPipeline(i);
    const day = (n: number): number => Date.parse(`2026-03-0${n}T00:00:00Z`);
    const from = (id: string, d: number): number => full.facts.positions.filter((p) => p.origin.fileId === id && p.time >= day(d) && p.time < day(d + 1)).length;
    expect([from('a', 2), from('a', 3), from('b', 3), from('b', 4)]).toEqual([5, 0, 5, 5]);
    expect(supersededCandidates(i, full)).toEqual({ remove: new Set(), trim: new Set(['a']) });
    // Miles regression (DIST-11): the day-2 drive is measured through the older file's positions; without them it is not covered.
    const drive = (r: PipelineResult): { distance: { source: string; value: number; evidence: { rule: string }[] } | null } => {
      const t = r.items.find((it) => it.kind === 'trip' && it.mode === 'drive' && it.start === Date.parse('2026-03-02T09:00:00Z'));
      if (t?.kind !== 'trip') throw new Error('no day-2 drive');
      return t as never;
    };
    const day2 = full.facts.positions.filter((p) => p.origin.fileId === 'a' && p.time < day(3)).map((p) => p.time);
    expect(day2).toHaveLength(5);
    const trackTimes = new Set(full.facts.track.map((p) => p.time));
    for (const t of day2) expect(trackTimes.has(t)).toBe(true);
    const covered = drive(full).distance!;
    expect(covered.evidence[0]!.rule).toBe('DIST-11');
    expect(covered.source).toBe('points');
    const onlyB = drive(runPipeline(input({ timeline: [tl('b', posNewer)] }))).distance!;
    expect(onlyB.evidence.map((e) => e.rule)).not.toContain('DIST-11');
  });

  it('DoorDash: an older subset is removed; the other way round nothing is', () => {
    check(input({ doordash: [dd('a', ordersA), dd('b', ordersB)] }), ['a']);
    check(input({ doordash: [dd('b', ordersB), dd('a', ordersA)] }), []);
  });

  it('dashcam: an older prefix of the growing copy is removed', () => {
    const x = expand(growingScenario);
    const lines = x.files[0]!.split('\n');
    const prefix = `${lines.slice(0, 1 + Math.round((lines.length - 2) * 0.6)).join('\n')}\n`;
    const i = input({ dashcam: [dc('A', prefix), dc('B', x.files[0]!)] });
    // The Timeline points come from the scenario, held by a file of their own.
    const points = x.timeline.map((p) => ({ ...p, origin: { fileId: 't', segment: 0 } }));
    const base = { ...tl('t', weekA), points, visits: [], activities: [] };
    check({ ...i, timeline: [base] }, ['A']);
  });
});

describe('sameOutcome (STO-09)', () => {
  const i = input({ timeline: [tl('a', weekA)], doordash: [dd('o', ordersA)] });
  const full = runPipeline(i);

  it('ignores origins', () => {
    const copy = JSON.parse(JSON.stringify(full)) as PipelineResult;
    for (const v of copy.facts.visits) v.origins = [{ fileId: 'zzz', segment: 99 }];
    expect(sameOutcome(full, copy)).toBe(true);
  });

  it('a trip 1 m longer is a different outcome', () => {
    const copy = JSON.parse(JSON.stringify(full)) as PipelineResult;
    const trip = copy.items.find((it) => it.kind === 'trip' && it.distance !== null);
    if (trip?.kind !== 'trip' || trip.distance === null) throw new Error('no trip with a distance');
    trip.distance.value += 1;
    expect(sameOutcome(full, copy)).toBe(false);
  });

  it('one review item more is a different outcome', () => {
    const copy = JSON.parse(JSON.stringify(full)) as PipelineResult;
    copy.items.pop();
    expect(sameOutcome(full, copy)).toBe(false);
  });
});

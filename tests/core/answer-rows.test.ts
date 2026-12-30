// REV-05 (design 0066): the row each SEG-12 and SRC-07 answer acts on. Invented scenarios only.
import { describe, expect, it } from 'vitest';
import { answerRows } from '../../src/core/answer-rows';
import type { Item } from '../../src/core/items';
import { NO_ANSWERS, runPipeline } from '../../src/core/pipeline';
import { buildTimeline } from '../../src/core/segment';
import { driveAnswer } from '../../src/core/segment-google';
import { parseTimeline, type ConflictStretch, type StretchAnswer, type TimelineFile } from '../../src/core/timeline';
import { expandDay, type DayScenario } from '../helpers/dayScenario';
import edgeDrive from '../fixtures/synthetic/SEG-12-edge-drive.json';
import edgeRun from '../fixtures/synthetic/SEG-12-edge-run.json';
import notMoved from '../fixtures/synthetic/SEG-12-not-moved-drive.json';
import standing from '../fixtures/synthetic/SEG-12-standing-drive.json';
import camera from '../fixtures/synthetic/REV-07-camera.json';
import cfA from '../fixtures/synthetic/SRC-07-conflict-a.json?raw';
import cfB from '../fixtures/synthetic/SRC-07-conflict-b.json?raw';

const pick = (f: unknown, name: string): DayScenario => (f as { cases: DayScenario[] }).cases.find((c) => c.name === name)!;
/** What each answer's row is, as "mode of the row", with the answers' keys checked. */
function shown(sc: DayScenario): string[] {
  const input = expandDay(sc);
  const tl = buildTimeline(input);
  const rows = answerRows(tl.items, input.facts.activities, input.answers.drives, []);
  for (const r of rows) expect(input.answers.drives.some((d) => d.start === r.start && d.end === r.end)).toBe(true);
  return rows.map((r) => { const it = tl.items[r.seq]!; return it.kind === 'stop' ? 'stop' : it.mode; });
}

describe('answerRows, SEG-12', () => {
  it('(a) an edge drive, (c) a drive over recorded standing: the trip the answer made', () => {
    expect(shown(pick(edgeDrive, 'own car'))).toEqual(['drive']);
    expect(shown(pick(edgeDrive, 'taxi'))).toEqual(['taxi']);
    expect(shown(pick(standing, 'own car'))).toEqual(['drive']);
    expect(shown(pick(standing, 'taxi'))).toEqual(['taxi']);
  });
  it('(b) a silence where the car did not move: own car on its drive, taxi or other on the stop that stays', () => {
    const own = pick(notMoved, 'own car');
    expect(shown(own)).toEqual(['drive']);
    for (const answer of ['taxi', 'other'] as const) expect(shown({ ...own, drives: [{ start: 15, end: 35, answer }] })).toEqual(['stop']);
  });
  it('REV-07 (c): an answer over camera runs lands once, on the run it turned; one that only reaches a run, on its overhang', () => {
    expect(shown(pick(camera, 'taxi over a run'))).toEqual(['taxi']);
    expect(shown(pick(camera, 'one taxi answer over two runs'))).toEqual(['taxi']);
    expect(shown(pick(edgeRun, 'long overhang answered taxi'))).toEqual(['taxi']);
  });
  it('failure path: an answer that matches no Google drive has no row; one about a drive too short to ask is on the stop that stayed', () => {
    const own = pick(notMoved, 'own car');
    expect(shown({ ...own, drives: [{ start: 18, end: 35, answer: 'taxi' }] })).toEqual([]);
    expect(shown({ ...pick(notMoved, '0.4 mi is nothing'), drives: [{ start: 15, end: 35, answer: 'taxi' }] })).toEqual(['stop']);
  });
  it('a drive cut into a sliver of a stop and a trip: the trip', () => {
    const sc: DayScenario = { car: [{ stand: 3 }, { off: 12, file: true }, { stand: 10 }], carStart: 6, google: [{ drive: [2, 15], from: [0, 0], to: [8000, 0] }] };
    expect(shown({ ...sc, drives: [{ start: 2, end: 15, answer: 'taxi' }] })).toEqual(['taxi']);
    expect(shown({ ...sc, drives: [{ start: 2, end: 15, answer: 'own_car' }] })).toEqual(['drive']);
  });
  it('an answer about no Google drive of now: only a trip that says it was answered', () => {
    const drive = (note: string): Item[] => [{ kind: 'stop', start: 0, end: 100, reviews: [], evidence: [] }, { kind: 'trip', mode: 'taxi', start: 100, end: 200, reviews: [], evidence: [{ rule: 'SEG-12', note }] }] as unknown as Item[];
    const answers = [{ start: 90, end: 200, answer: 'taxi' as const }];
    expect(answerRows(drive('the user answered a taxi or ride-share'), [], answers, [])).toEqual([{ kind: 'drives', start: 90, end: 200, seq: 1 }]);
    expect(answerRows(drive('something else'), [], answers, [])).toEqual([]);
  });
  it('an old own-car answer next to the one about the same drive as Google shows it now: only the current one has a row', () => {
    const sc: DayScenario = { carStart: 40, carAt: [8000, 0], car: [{ stand: 20 }], google: [{ drive: [5, 25], from: [0, 0], to: [8000, 0] }],
      drives: [{ start: 10, end: 25, answer: 'own_car' }, { start: 5, end: 25, answer: 'own_car' }] };
    const input = expandDay(sc), { items } = buildTimeline(input);
    const rows = answerRows(items, input.facts.activities, input.answers.drives, []);
    expect(rows.map((r) => r.start)).toEqual([input.answers.drives[1]!.start]);
    expect(items[rows[0]!.seq]).toMatchObject({ kind: 'trip', mode: 'drive' });
  });
  it('every fixture case: an answer about a Google drive has one row, and an open item about it is on that row', () => {
    const files = import.meta.glob(['../fixtures/synthetic/SEG-12-*.json', '../fixtures/synthetic/SEG-17-*.json', '../fixtures/synthetic/REV-07-camera.json'], { eager: true, import: 'default' }) as Record<string, { cases: DayScenario[] }>;
    let checked = 0;
    for (const c of Object.values(files).flatMap((f) => f.cases).filter((x) => (x.drives ?? []).length > 0)) {
      const input = expandDay(c), { items } = buildTimeline(input), all = input.answers.drives;
      const rows = answerRows(items, input.facts.activities, all, []);
      for (const d of all) {
        const mine = rows.filter((r) => r.start === d.start && r.end === d.end);
        const about = (it: Item): boolean => it.reviews.some((r) => r.about?.kind === 'drives' && r.about.value.start === d.start && r.about.value.end === d.end);
        if (input.facts.activities.some((a) => a.mode === 'IN_PASSENGER_VEHICLE' && driveAnswer(all, a) === d)) { expect(mine, c.name).toHaveLength(1); checked++; }
        if (items.some(about)) expect(about(items[mine[0]!.seq]!), c.name).toBe(true);
      }
    }
    expect(checked).toBeGreaterThan(100);
  });
});

describe('answerRows, SRC-07', () => {
  const read = (id: string, text: string): TimelineFile => { const r = parseTimeline(id, text); if (!r.ok) throw new Error(r.warning.text); return r.file; };
  const s = Date.parse('2026-03-02T08:20:00Z'), e = Date.parse('2026-03-02T09:00:00Z');
  const go = (stretches: StretchAnswer[]) => runPipeline({ timeline: [read('a', cfA), read('b', cfB)], doordash: [], dashcam: [], sms: [], given: { timeZone: 'UTC', labels: [], flexMarks: [] }, answers: { ...NO_ANSWERS, stretches } });

  it('main path: either file chosen, the answer is on the first drive of the stretch, else its first item', () => {
    for (const fileId of ['a', 'b']) {
      const answer = { start: s + 60_000, end: e, fileId }; // its own range is the key, not the stretch's
      const r = go([answer]);
      const over = r.items.flatMap((it, seq) => (it.start < e && it.end > s ? [{ it, seq }] : []));
      const seq = (over.find(({ it }) => it.kind === 'trip' && it.mode === 'drive') ?? over[0]!).seq;
      expect(r.answerRows, fileId).toEqual([{ kind: 'stretches', start: answer.start, end: answer.end, seq }]);
    }
  });
  it('an answer that decided several stretches is on the first drive in any of them', () => {
    const stop = (start: number, end: number): Item => ({ kind: 'stop', start, end } as Item);
    const items = [stop(0, 10), stop(10, 20), { kind: 'trip', mode: 'drive', start: 20, end: 30 } as Item];
    const stretch = (start: number, end: number): ConflictStretch => ({ start, end, answer: { start: 0, end: 30 } } as ConflictStretch);
    expect(answerRows(items, [], [], [stretch(0, 10), stretch(20, 30)])).toEqual([{ kind: 'stretches', start: 0, end: 30, seq: 2 }]);
  });
  it('failure path: no answer, or one with under half of its range in the stretch, has no row', () => {
    expect(go([]).answerRows).toEqual([]);
    expect(go([{ start: s - 50 * 60_000, end: s + 10 * 60_000, fileId: 'a' }]).answerRows).toEqual([]);
  });
});

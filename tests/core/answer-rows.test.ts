// REV-05 (design 0066): the row each SEG-12 and SRC-07 answer acts on. Invented scenarios only.
import { describe, expect, it } from 'vitest';
import { answerRows } from '../../src/core/answer-rows';
import { NO_ANSWERS, runPipeline } from '../../src/core/pipeline';
import { buildTimeline, type Item } from '../../src/core/segment';
import { parseTimeline, type StretchAnswer, type TimelineFile } from '../../src/core/timeline';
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
  const rows = answerRows(tl.items, tl.answerSpans, []);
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
  it('failure path: an answer that matches no Google drive, or a drive too short to ask, has no row', () => {
    const own = pick(notMoved, 'own car');
    expect(shown({ ...own, drives: [{ start: 18, end: 35, answer: 'taxi' }] })).toEqual([]);
    expect(shown({ ...pick(notMoved, '0.4 mi is nothing'), drives: [{ start: 15, end: 35, answer: 'taxi' }] })).toEqual([]);
  });
  it('several spans, the first absorbed into a stop: the trip a later span made wins over that stop', () => {
    const sc: DayScenario = { car: [{ stand: 3 }, { off: 12, file: true }, { stand: 10 }], carStart: 6, google: [{ drive: [2, 15], from: [0, 0], to: [8000, 0] }] };
    expect(shown({ ...sc, drives: [{ start: 2, end: 15, answer: 'taxi' }] })).toEqual(['taxi']);
    expect(shown({ ...sc, drives: [{ start: 2, end: 15, answer: 'own_car' }] })).toEqual(['drive']);
  });
  it('(c) a drive that reaches just into a moved silence (issue #304): the trip the answer made', () => {
    const sc: DayScenario = { car: [{ stand: 30 }, { off: 20, east: 3000 }, { stand: 20 }], google: [{ drive: [12, 32], from: [0, 0], to: [8000, 0] }] };
    for (const [answer, mode] of [['own_car', 'drive'], ['taxi', 'taxi'], ['other', 'other']] as const) expect(shown({ ...sc, drives: [{ start: 12, end: 32, answer }] }), answer).toEqual([mode]);
  });
  it('(c) two answered drives over the same time: the one whose time the other holds is on the trip there', () => {
    const sc: DayScenario = { car: [{ stand: 60 }], google: [{ drive: [12, 40], from: [0, 0], to: [8000, 0] }, { drive: [18, 30], from: [1000, 0], to: [6000, 0] }] };
    for (const answer of ['own_car', 'taxi'] as const) expect(shown({ ...sc, drives: [{ start: 12, end: 40, answer: 'own_car' }, { start: 18, end: 30, answer }] }), answer).toEqual(['drive', 'drive']);
    // The second drive reaches into a moved silence, whose own drive it did not make.
    const into: DayScenario = { car: [{ stand: 40 }, { off: 30, east: 3000 }, { stand: 20 }], google: [{ drive: [10, 30], from: [0, 0], to: [8000, 0] }, { drive: [20, 42], from: [1000, 0], to: [6000, 0] }] };
    expect(shown({ ...into, drives: [{ start: 10, end: 30, answer: 'taxi' }, { start: 20, end: 42, answer: 'own_car' }] })).toEqual(['taxi', 'taxi']);
  });
  it('(c) an answered drive whose time an unanswered Google drive holds: the trip there', () => {
    const sc: DayScenario = { car: [{ stand: 60 }], google: [{ drive: [20, 50], from: [0, 0], to: [8000, 0] }, { drive: [25, 40], from: [1000, 0], to: [6000, 0] }] };
    expect(shown({ ...sc, drives: [{ start: 25, end: 40, answer: 'taxi' }] })).toHaveLength(1);
  });
  it('a drive another rule gave a new mode: the trip, not the stop before it', () => {
    const items = [{ kind: 'stop', start: 0, end: 100 }, { kind: 'trip', mode: 'taxi', start: 100, end: 200 }] as unknown as Item[];
    expect(answerRows(items, [{ start: 90, end: 200, answer: { start: 1, end: 2 }, made: 'drive' }], [])[0]!.seq).toBe(1);
  });
  it('a trip that was absorbed later: the item that holds its time', () => {
    const items = [{ kind: 'stop', start: 0, end: 100 }, { kind: 'trip', mode: 'walk', start: 100, end: 200 }, { kind: 'stop', start: 200, end: 300 }] as unknown as Item[];
    expect(answerRows(items, [{ start: 220, end: 240, answer: { start: 1, end: 2 }, made: 'taxi' }], [])).toEqual([{ kind: 'drives', start: 1, end: 2, seq: 2 }]);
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
  it('failure path: no answer, or one that covers under half of the stretch, has no row', () => {
    expect(go([]).answerRows).toEqual([]);
    expect(go([{ start: s, end: s + 10 * 60_000, fileId: 'a' }]).answerRows).toEqual([]);
  });
});

// STO-02, D-86 (4) (design 0064, 4.3): the mark `suggested` on a saved answer. It is shown to the user and changes no result.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { describe, expect, it } from 'vitest';
import type { Review } from '../../src/core/segment';
import { PIPELINE_VERSION, type PipelineResult } from '../../src/core/pipeline';
import { addRawSource, migrateVault, putAnswer, readAnswers, type AnswerKind } from '../../src/storage/vault';
import { SUGGESTED_KINDS } from '../../src/storage/vaultFile';
import { writeWork } from '../../src/storage/work';
import { computedAt, readItems } from '../../src/worker/days';
import { applyAnswer, readQueue } from '../../src/worker/queue';
import { recompute } from '../../src/worker/recompute';
import { readLog, readReport } from '../../src/worker/report';
import { undoRequest } from '../../src/app/itemText';
import { expand } from '../helpers/dashcamScenario';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';
import fewVotes from '../fixtures/synthetic/SRC-06-few-votes.json';

const at = (hm: string, d = 2): number => Date.parse(`2026-03-0${d}T${hm}:00Z`);
const visit = (from: string, to: string, lat: string, semanticType = 'UNKNOWN') => ({ startTime: from, endTime: to,
  visit: { topCandidate: { placeId: `p${lat}`, semanticType, placeLocation: { latLng: `${lat}°, 20.0000°` } } } });
const drive = (from: string, to: string, a: string, b: string) => ({ startTime: from, endTime: to,
  activity: { start: { latLng: `${a}°, 20.0000°` }, end: { latLng: `${b}°, 20.0000°` }, distanceMeters: 11000, topCandidate: { type: 'IN_PASSENGER_VEHICLE' } } });
const file = (...semanticSegments: object[]): string => JSON.stringify({ semanticSegments });
const D = (d: number, hm: string): string => `2026-03-0${d}T${hm}:00Z`;

/** Two files that disagree about 08:20 to 09:00 (SRC-07). */
const STAYED = file(visit(D(2, '08:00'), D(2, '09:00'), '10.0000'));
const DROVE = file(visit(D(2, '08:00'), D(2, '08:20'), '10.0000'), drive(D(2, '08:20'), D(2, '08:30'), '10.0000', '10.1000'), visit(D(2, '08:30'), D(2, '08:40'), '10.1000'),
  drive(D(2, '08:40'), D(2, '08:50'), '10.1000', '10.0000'), visit(D(2, '08:50'), D(2, '09:00'), '10.0000'));
/** Three nights at one place, so the app takes it for home (LOC-01). */
const NIGHTS = file(...[2, 3, 4].flatMap((d) => [visit(D(d, '23:30'), D(d + 1, '08:00'), '10.0000'), drive(D(d + 1, '08:00'), D(d + 1, '08:15'), '10.0000', '10.1000'),
  visit(D(d + 1, '08:15'), D(d + 1, '23:15'), '10.1000'), drive(D(d + 1, '23:15'), D(d + 1, '23:30'), '10.1000', '10.0000')]));
/** Two visits with nothing between them: "did you drive?" (SEG-03). */
const GAP = file(visit(D(2, '08:00'), D(2, '08:30'), '10.0000'), visit(D(2, '09:00'), D(2, '10:00'), '10.1000'));
const CAMERA = expand(fewVotes);
const CAMERA_DAY = JSON.stringify({ semanticSegments: [visit('2026-03-02T00:00:00Z', '2026-03-04T00:00:00Z', '9.0000'),
  { startTime: '2026-03-02T00:00:00Z', endTime: '2026-03-04T00:00:00Z', timelinePath: CAMERA.timeline.map((p) => ({ point: `${p.lat}°, ${p.lng}°`, time: new Date(p.time).toISOString() })) }] });

type Source = [kind: 'timeline' | 'dashcam', text: string];
const TRIP = { start: at('08:30'), end: at('08:45') }, DAY: Source[] = [['timeline', day]];
const P = { lat: 10.05, lng: 20 };
/** For each kind an answer that changes the results of its files; a function reads it from the question's own offers. */
const CASES: Record<string, { sources: Source[]; value: object | ((vault: Database, work: Database) => unknown) }> = {
  categories: { sources: DAY, value: { ...TRIP, category: 'delivery' } },
  drives: { sources: DAY, value: { ...TRIP, answer: 'taxi' } },
  stretches: { sources: [['timeline', STAYED], ['timeline', DROVE]], value: { start: at('08:20'), end: at('09:00'), fileId: 'b'.repeat(64) } },
  gas: { sources: DAY, value: { start: at('08:33'), end: at('08:33'), position: { lat: 10.0162, lng: 20 }, placeId: null, tap: true } },
  flexMarks: { sources: DAY, value: { start: at('08:00'), end: at('10:30') } },
  clock: { sources: [['timeline', CAMERA_DAY], ...CAMERA.files.map((t): Source => ['dashcam', t])], value: (v, w) => readQueue(v, w).items.find((i) => i.clock !== undefined)?.offers[0]?.value },
  labels: { sources: DAY, value: { id: 'L1', kind: 'home', name: 'Home', center: P, radius: 150 } },
  notHome: { sources: [['timeline', NIGHTS]], value: { lat: 10, lng: 20 } },
  kept: { sources: [['timeline', GAP]], value: (v, w) => readQueue(v, w).items.find((i) => i.rule === 'SEG-03')?.offers.at(-1)?.value },
  tripVehicles: { sources: DAY, value: { ...TRIP, vehicle: 'taxi' } },
  odometerIntervals: { sources: DAY, value: { vehicle: 'my-car', from: at('00:00', 1), to: at('00:00', 4), answer: 'explained' } },
};

async function open(sources: readonly Source[]): Promise<{ vault: Database; work: Database }> {
  const vault = await memoryDb(), work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  sources.forEach(([kind, text], i) => addRawSource(vault, { kind, fileName: `f${i}`, sha256: 'abcdef'.charAt(i).repeat(64), importedAt: i + 1, bytes: new TextEncoder().encode(text) }));
  putAnswer(vault, 'odometer', { id: 'r1', vehicle: 'my-car', at: at('00:00', 1), miles: 1000, source: 'manual', note: '' });
  putAnswer(vault, 'odometer', { id: 'r2', vehicle: 'my-car', at: at('00:00', 4), miles: 1100, source: 'manual', note: '' });
  await recompute(vault, work, 1000);
  return { vault, work };
}
/** Everything the user sees computed. An item's `about` holds the stored answer itself, so its mark is left out; the report and the IRS log must not hold one at all. */
function results(vault: Database, work: Database): string {
  const without = (v: unknown, ...keys: string[]): string => JSON.stringify(v, (k, x: unknown) => (keys.includes(k) ? undefined : x));
  return without(readItems(work), 'suggested') + without([readReport(vault, work), readLog(vault, work, 2026)], 'computedAt');
}

describe('the mark `suggested` changes no result', () => {
  it('has a case for each of the 11 kinds', () => expect(Object.keys(CASES).sort()).toEqual([...SUGGESTED_KINDS].sort()));

  it.each(SUGGESTED_KINDS)('%s: the same categories, miles and totals with and without it, and nothing left "not applied yet"', async (kind) => {
    const { sources, value: given } = CASES[kind]!;
    const { vault, work } = await open(sources);
    const before = results(vault, work);
    const value = typeof given === 'function' ? given(vault, work) as object : given;
    expect(value).toBeDefined();
    const run = async (v: object, now: number): Promise<string> => {
      putAnswer(vault, kind, v as never);
      await recompute(vault, work, now);
      const saved = readQueue(vault, work).answers.filter((a) => a.kind === kind);
      expect(saved.map((a) => [a.value, a.pending])).toEqual([[v, undefined]]);
      return results(vault, work);
    };
    const plain = await run(value, 2000);
    expect(plain).not.toBe(before); // the answer does something here
    expect(await run({ ...value, suggested: true }, 3000)).toBe(plain);
  });
});

describe('the mark through a save', () => {
  const save = (vault: Database, work: Database, put: { kind: AnswerKind; value: unknown }[], remove: { kind: AnswerKind; key: string }[] = []) =>
    applyAnswer(vault, work, 5000, () => 'id', { computedAt: computedAt(work), put, remove });

  it('is stored with the answer, dropped by another answer to the same question, and removed with it by Undo', async () => {
    const { vault, work } = await open(DAY);
    const value = { ...TRIP, category: 'delivery' }, stored = () => readAnswers(vault, ['categories']).map((r) => r.value);
    await save(vault, work, [{ kind: 'categories', value: { ...value, suggested: true } }]);
    expect(stored()).toEqual([{ ...value, suggested: true }]);
    await save(vault, work, [{ kind: 'categories', value: { ...TRIP, category: 'personal' } }]);
    expect(stored()).toEqual([{ ...TRIP, category: 'personal' }]);
    await save(vault, work, [{ kind: 'categories', value: { ...value, suggested: true } }]);
    await save(vault, work, ...undoRequest(readQueue(vault, work).answers.find((a) => a.kind === 'categories')!));
    expect(stored()).toEqual([]);
    await expect(save(vault, work, [{ kind: 'categories', value: { ...value, suggested: false } }])).rejects.toThrow('wrong shape');
    await expect(save(vault, work, [{ kind: 'venues', value: { store: 'x', position: P, suggested: true } }])).rejects.toThrow('wrong shape');
  });

  /** A working DB with one question about the stored drive answer or denial. */
  async function asking(review: Review): Promise<{ vault: Database; work: Database }> {
    const { vault, work } = await open(DAY);
    const items = readItems(work).map((it) => ({ ...it, reviews: it.kind === 'trip' && it.start === TRIP.start ? [review] : [] }));
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 4000, [], new Map());
    return { vault, work };
  }

  it('REV-07: "Yes, keep" keeps the mark of the answer stored now, and "No, it was" has none', async () => {
    const taxi = { ...TRIP, answer: 'taxi' as const }, marked = { ...taxi, suggested: true }, fact = `dashcam:${'c'.repeat(64)}`;
    const { vault, work } = await asking({ rule: 'REV-07', question: 'q', key: TRIP, facts: [fact], about: { kind: 'drives', value: marked }, computed: 'own_car' });
    const offers = () => readQueue(vault, work).items.find((i) => i.rule === 'REV-07')!.offers.map((o) => o.value);
    putAnswer(vault, 'drives', marked);
    expect(offers()).toEqual([{ ...taxi, keptFacts: [fact], suggested: true }, { ...TRIP, answer: 'own_car' }, { ...TRIP, answer: 'other' }]);
    await save(vault, work, [{ kind: 'drives', value: offers()[0] }]);
    expect(readAnswers(vault, ['drives']).map((r) => r.value)).toEqual([{ ...taxi, keptFacts: [fact], suggested: true }]);
    // Changed since the run, which still holds the marked answer: Keep brings no mark back.
    putAnswer(vault, 'drives', taxi);
    expect(offers()[0]).toEqual({ ...taxi, keptFacts: [fact] });
    putAnswer(vault, 'drives', { ...TRIP, answer: 'other', suggested: true } as never);
    expect(offers()[0]).toEqual({ ...taxi, keptFacts: [fact] });
  });

  it.each([['categories', { category: 'personal' }], ['tripVehicles', { vehicle: 'taxi' }]] as const)('REV-07: "Yes, keep" on %s keeps the mark, and has none after an Undo', async (kind, choice) => {
    const value = { ...TRIP, ...choice, suggested: true }, fact = kind === 'categories' ? 'order:o1' : `dashcam:${'c'.repeat(64)}`;
    const about = kind === 'categories' ? { about: { kind, value } } : { answer: value };
    const { vault, work } = await asking({ rule: 'REV-07', question: 'q', key: TRIP, facts: [fact], ...about } as unknown as Review);
    const keep = () => readQueue(vault, work).items.find((i) => i.rule === 'REV-07')!.offers[0]!.value;
    expect(keep()).toEqual({ ...TRIP, ...choice, keptFacts: [fact] });
    putAnswer(vault, kind, value as never);
    await save(vault, work, [{ kind, value: keep() }]);
    expect(readAnswers(vault, [kind]).map((r) => r.value)).toEqual([{ ...value, keptFacts: [fact] }]);
  });

  it('design 0071: "Yes, it was my car" to a lost denial has no mark; the question still shows the marked denial', async () => {
    const said = { rule: 'SEG-03' as const, ...TRIP, position: P, drove: 'none' as const, suggested: true };
    const { vault, work } = await asking({ rule: 'SEG-03', question: 'q', key: TRIP, ask: 'lost', about: { kind: 'kept', value: said } });
    putAnswer(vault, 'kept', said);
    const item = () => readQueue(vault, work).items.find((i) => i.rule === 'SEG-03')!;
    expect(item().lost).toMatchObject({ kind: 'kept', value: said });
    const { suggested: _mark, ...plain } = said;
    expect(item().offers[0]!.value).toEqual({ ...plain, drove: 'car' });
    await save(vault, work, [item().offers[0]!]);
    expect(item().lost).toBeUndefined();
    await save(vault, work, ...undoRequest(item().answered!)); // Undo puts the denial back as it was
    expect(readAnswers(vault, ['kept']).map((r) => r.value)).toEqual([said]);
  });
});

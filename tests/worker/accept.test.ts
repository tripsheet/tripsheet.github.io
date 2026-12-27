// AI-04 (design 0064, section 7): from a question's text through a pasted reply to the stored answer, once for each of the 11 kinds. Synthetic days only.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { describe, expect, it } from 'vitest';
import { askedQuestions, type AskedQuestion } from '../../src/ai/pack';
import { matchReply, readReply, type Matched } from '../../src/ai/reply';
import { undoRequest } from '../../src/app/itemText';
import { replacedBy } from '../../src/app/suggestionNotes';
import { offerRequest, withoutHeld } from '../../src/app/suggestions';
import { PIPELINE_VERSION, type PipelineResult } from '../../src/core/pipeline';
import type { Item, Review } from '../../src/core/segment';
import { addRawSource, migrateVault, putAnswer, readAnswers, type AnswerKind } from '../../src/storage/vault';
import { SUGGESTED_KINDS } from '../../src/storage/vaultFile';
import { writeWork } from '../../src/storage/work';
import { computedAt, readItems, readWorkDay, readWorkDays } from '../../src/worker/days';
import { applyAnswer, readQueue } from '../../src/worker/queue';
import { recompute } from '../../src/worker/recompute';
import { expand } from '../helpers/dashcamScenario';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';
import fewVotes from '../fixtures/synthetic/SRC-06-few-votes.json';

const at = (hm: string): number => Date.parse(`2026-03-02T${hm}:00Z`);
const TRIP = { start: at('08:30'), end: at('08:45') }, P = { lat: 10.05, lng: 20 };
const CAMERA = expand(fewVotes);
const CAMERA_DAY = JSON.stringify({ semanticSegments: [{ startTime: '2026-03-02T00:00:00Z', endTime: '2026-03-04T00:00:00Z', visit: { topCandidate: { placeId: 'p', semanticType: 'UNKNOWN', placeLocation: { latLng: '9.0000°, 20.0000°' } } } },
  { startTime: '2026-03-02T00:00:00Z', endTime: '2026-03-04T00:00:00Z', timelinePath: CAMERA.timeline.map((p) => ({ point: `${p.lat}°, ${p.lng}°`, time: new Date(p.time).toISOString() })) }] });
const review = (rule: string, extra: Partial<Review> = {}): Review => ({ rule, question: 'q', key: TRIP, ...extra });
const isTrip = (it: Item): boolean => it.kind === 'trip' && it.start === TRIP.start, isStop = (it: Item): boolean => it.kind === 'stop' && it.start === TRIP.end;
/** The question that offers each kind: on the drive, on the stop after it, on no row (LOC-01), or one the run itself asks. */
const ASKS: Record<string, { on?: (it: Item) => boolean; review?: Review; real?: string }> = {
  categories: { on: isTrip, review: review('CLS-09') },
  drives: { on: isTrip, review: review('SEG-12') },
  stretches: { on: isTrip, review: review('SRC-07', { files: ['a'.repeat(64), 'b'.repeat(64)] }) },
  gas: { on: isStop, review: review('CAN-07') },
  flexMarks: { on: isStop, review: review('FLX-02') },
  clock: { real: 'SRC-06' },
  labels: { review: review('LOC-01', { key: { ...TRIP, position: P } }) },
  notHome: { review: review('LOC-01', { key: { ...TRIP, position: P } }) },
  kept: { on: isStop, review: review('EVT-02') },
  tripVehicles: { on: isTrip, review: review('VEH-03') },
  odometerIntervals: { real: 'VEH-09' },
};

interface Dbs { vault: Database; work: Database }
async function open(kind: string): Promise<Dbs> {
  const { on, review: r, real } = ASKS[kind]!;
  const vault = await memoryDb(), work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  const files: [('timeline' | 'dashcam'), string][] = kind === 'clock' ? [['timeline', CAMERA_DAY], ...CAMERA.files.map((t): ['dashcam', string] => ['dashcam', t])] : [['timeline', day]];
  files.forEach(([k, text], i) => addRawSource(vault, { kind: k, fileName: `f${i}`, sha256: 'abcdef'.charAt(i).repeat(64), importedAt: i + 1, bytes: new TextEncoder().encode(text) }));
  if (kind === 'odometerIntervals') for (const [id, d, miles] of [['r1', 1, 1000], ['r2', 4, 1100]] as const) putAnswer(vault, 'odometer', { id, vehicle: 'my-car', at: Date.UTC(2026, 2, d), miles, source: 'manual', note: '' });
  await recompute(vault, work, 1000);
  if (real === undefined) {
    const items = readItems(work).map((it) => ({ ...it, reviews: on?.(it) === true ? [r!] : [] }));
    writeWork(work, { items, home: { homes: [], warnings: [], reviews: on === undefined ? [r!] : [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 4000, [], new Map());
  }
  return { vault, work };
}
/** The questions as the panel builds them from the worker's replies. */
function current({ vault, work }: Dbs): AskedQuestion[] {
  const index = readWorkDays(vault, work);
  return askedQuestions(readQueue(vault, work), new Map(index.days.map((d) => [d.key, readWorkDay(vault, work, { computedAt: index.computedAt, first: d.first, last: d.last })!])));
}
const pasted = (dbs: Dbs, question: string, answer: string): Matched => {
  const r = readReply(JSON.stringify({ format: 'tripsheet-answers', version: 1, text: '', suggestions: [{ question, answer, reason: 'because' }] }));
  return matchReply(r.ok ? r.suggestions : [], current(dbs))[0]!;
};
const save = ({ vault, work }: Dbs, put: { kind: AnswerKind; value: unknown }[], remove: { kind: AnswerKind; key: string }[], results = computedAt(work)) =>
  applyAnswer(vault, work, 5000, () => 'id', { computedAt: results, put, remove });
const stored = ({ vault }: Dbs) => readAnswers(vault, SUGGESTED_KINDS).map(({ kind, key, value }) => ({ kind, key, value }));

describe('AI-04: accepting a suggestion', () => {
  it('has a question for each of the 11 kinds', () => expect(Object.keys(ASKS).sort()).toEqual([...SUGGESTED_KINDS].sort()));

  it.each(SUGGESTED_KINDS)('%s: stores what the button stores, and the mark; Undo removes it; a second paste and a changed result store nothing', async (kind) => {
    const dbs = await open(kind), rule = ASKS[kind]!.real ?? ASKS[kind]!.review!.rule;
    const q = current(dbs).find((x) => x.item.rule === rule && x.answers.some((a) => a.offer.kind === kind))!;
    const m = pasted(dbs, q.id, q.answers.find((a) => a.offer.kind === kind)!.key);
    if (m.kind !== 'suggestion') throw new Error(JSON.stringify(m));
    const now = computedAt(dbs.work)!, waiting = { computedAt: now, list: [m] };

    await expect(save(dbs, ...offerRequest(m.offer, now, waiting), now + 1)).rejects.toThrow('The results changed');
    expect(stored(dbs)).toEqual([]);

    await save(dbs, ...offerRequest(m.offer, now)); // the usual button, with no suggestion waiting
    const plain = stored(dbs);
    expect(plain).toHaveLength(1);
    await save(dbs, [], plain);
    await save(dbs, ...offerRequest(m.offer, now, waiting));
    expect(stored(dbs)).toEqual(plain.map((a) => ({ ...a, value: { ...(a.value as object), suggested: true } })));

    // After a reload the ids still match, and the question is answered (an odometer question is gone at once).
    expect(pasted(dbs, q.id, 'a1').kind).toBe('refused');
    const queue = readQueue(dbs.vault, dbs.work);
    expect(withoutHeld(queue.items, waiting).filter((i) => i.approve !== null && i.answered === null && i.rule === rule)).toEqual([]); // nothing for "Accept N" to overwrite it with
    await save(dbs, ...offerRequest(m.offer, now, waiting));
    expect(stored(dbs)).toHaveLength(1);

    await save(dbs, ...undoRequest(queue.answers.find((a) => a.kind === kind)!));
    expect(stored(dbs)).toEqual([]);
    expect(pasted(dbs, q.id, 'a1').kind).toBe('suggestion');
  });

  /** The scenario's drive asks CLS-07, and the stop it leads into is unexplained; `cancels`: the drive is the last part of a longer one (issue #458). */
  async function cancelledCase(cancels?: { start: number; end: number }): Promise<Dbs> {
    const dbs = await open('categories');
    const items = readItems(dbs.work).map((it) => ({ ...it, reviews: isTrip(it) ? [review('CLS-07')] : isStop(it) ? [review('CAN-07')] : [], ...(isStop(it) ? { evidence: [{ rule: 'CAN-07', note: '' }], ...(cancels ? { cancels } : {}) } : {}) }));
    writeWork(dbs.work, { items, home: { homes: [], warnings: [], reviews: [] }, timeline: { unattached: [] } } as unknown as PipelineResult, [], PIPELINE_VERSION, 4000, [], new Map());
    return dbs;
  }
  // Etc/GMT+9: midnight falls into the drive, so the stop opens the next work day.
  it.each([['personal', false, 'UTC', 'CLS-07'], ['waiting', false, 'UTC', 'CLS-07'], ['gas', false, 'UTC', 'CLS-07'], ['personal', true, 'UTC', 'CLS-07'], ['personal', false, 'Etc/GMT+9', 'CLS-07'], ['gas', true, 'Etc/GMT+9', 'CLS-07'],
    ['personal', true, 'Etc/GMT+9', 'CAN-07']] as const)('names exactly the answers that "Cancelled order" on a drive or the stop after it deletes: %s, whole drive %s, %s, %s', async (before, whole, zone, rule) => {
    const dbs = await cancelledCase(whole ? { start: TRIP.start - 3_600_000, end: TRIP.end } : undefined);
    dbs.vault.exec({ sql: "UPDATE setting SET json = ? WHERE key = 'timeZone'", bind: [JSON.stringify(zone)] });
    const s = readItems(dbs.work).find(isStop) as Extract<Item, { kind: 'stop' }>, position = s.position.value, range = { start: s.start, end: s.end, position };
    putAnswer(dbs.vault, before === 'gas' ? 'gas' : 'kept', (before === 'gas' ? { ...range, placeId: null } : { ...range, rule: 'CAN-07', ...(before === 'waiting' ? { waiting: true } : {}) }) as never);
    putAnswer(dbs.vault, 'categories', { start: TRIP.start, end: TRIP.end, category: 'delivery' } as never);
    if (whole) putAnswer(dbs.vault, 'categories', { start: TRIP.start - 3_600_000, end: TRIP.end, category: 'personal' } as never);
    const queue = readQueue(dbs.vault, dbs.work), item = queue.items.find((i) => i.rule === rule)!, offer = item.offers.find((o) => (o.value as { category?: string }).category === 'cancelled_order')!;
    const index = readWorkDays(dbs.vault, dbs.work), d = index.days.find((x) => x.key === item.day)!;
    if (zone !== 'UTC') expect(index.days.some((x) => readItems(dbs.work)[x.first] !== undefined && isStop(readItems(dbs.work)[x.first]!))).toBe(true);
    const named = replacedBy(offer, item, { first: d.first, detail: readWorkDay(dbs.vault, dbs.work, { computedAt: index.computedAt, first: d.first, last: d.last })! }, queue.answers).answers.map((a) => `${a.kind}/${a.key}`);
    const old = stored(dbs);
    await save(dbs, ...offerRequest(offer, computedAt(dbs.work)!));
    const left = stored(dbs), gone = old.filter((a) => !left.some((b) => JSON.stringify(a) === JSON.stringify(b))).map((a) => `${a.kind}/${a.key}`);
    expect(gone).toHaveLength(whole ? 3 : 2);
    expect(named.sort()).toEqual(gone.sort());
  });
});

// REV-07 (D-47, design 0019): contradicted answers still apply and raise one item; kept facts never ask again.
import { describe, expect, it } from 'vitest';
import { classify } from '../../src/core/classify';
import { buildSessions } from '../../src/core/sessions';
import { buildTimeline, checkTimeline, type Item, type Trip } from '../../src/core/segment';
import { expandDay, type DayScenario } from '../helpers/dayScenario';
import orderFile from '../fixtures/synthetic/REV-07-order-in-hand.json';
import cameraFile from '../fixtures/synthetic/REV-07-camera.json';
import edgeFile from '../fixtures/synthetic/SEG-12-edge-run.json';

const pick = (f: { cases: unknown[] }, name: string): DayScenario => (f.cases as (DayScenario & { name: string })[]).find((c) => c.name === name)!;
function run(sc: DayScenario): Item[] {
  const input = expandDay(sc);
  const tl = buildTimeline(input);
  expect(checkTimeline(tl.items)).toEqual([]); // SEG-01
  // These tests are about REV-07, not CAN-07 (design 0050): every stop is answered "Personal stop" (the windows here are short), so no CAN-07 item sits on the trips.
  const kept = tl.items.flatMap((it) => (it.kind === 'stop' ? [{ start: it.start, end: it.end, position: it.position.value }] : []));
  const items = classify({ kept, items: tl.items, orders: input.orders, sessions: buildSessions(input.orders, tl.items, input.places, []), places: input.places, registry: tl.registry,
    blocks: [], gas: input.gas, answers: input.categoryAnswers, info: [], breaks: [], points: { facts: input.facts, periods: input.periods } });
  expect(checkTimeline(items)).toEqual([]);
  return items;
}
const trips = (items: readonly Item[]): Trip[] => items.filter((i): i is Trip => i.kind === 'trip');
const rev07 = (t: Trip) => t.reviews.filter((r) => r.rule === 'REV-07');

describe('REV-07 (a): a category answer against an order in hand', () => {
  it('keeps the answer at confidence 1 and raises one item naming the order, D-26 and the computed category', () => {
    const t = trips(run(pick(orderFile, 'order in hand, answered personal')))[0]!;
    expect(t.category).toMatchObject({ value: 'personal', confidence: 1 });
    const [r] = rev07(t);
    expect(r).toMatchObject({ facts: ['order:o0'], computed: 'delivery', about: { kind: 'categories', value: { category: 'personal' } } });
    expect(r!.question).toContain('D-26');
    expect(t.category!.evidence.some((e) => e.rule === 'REV-07' && e.note.startsWith('order from Store 0'))).toBe(true);
  });
  it('the same order kept: no item, the answer still applies', () => {
    const t = trips(run(pick(orderFile, 'kept same evidence')))[0]!;
    expect(rev07(t)).toEqual([]);
    expect(t.category).toMatchObject({ value: 'personal', confidence: 1 });
  });
  it('a second order in hand after a keep asks again, naming both', () => {
    expect(rev07(trips(run(pick(orderFile, 'new order after keep')))[0]!)[0]!.facts).toEqual(['order:o0', 'order:o1']);
  });
});

describe('REV-07 (b), (c): SEG-12 answers against the camera', () => {
  it('(b) own car over recorded standing: the drive counts, one item naming the camera file', () => {
    const t = trips(run(pick(cameraFile, 'own car over standing'))).find((x) => x.mode === 'drive')!;
    expect(t.awaiting).toBeNull();
    expect(t.distance).not.toBeNull();
    expect(rev07(t)).toEqual([expect.objectContaining({ facts: ['dashcam:file-0'], computed: null, about: { kind: 'drives', value: expect.objectContaining({ answer: 'own_car' }) } })]);
  });
  it('(c) taxi over a run: the run trip is taxi, counts in no total, one item; kept: no item, still other', () => {
    const t = trips(run(pick(cameraFile, 'taxi over a run')))[0]!;
    expect(t).toMatchObject({ mode: 'taxi', distance: null, category: null });
    expect(rev07(t)).toEqual([expect.objectContaining({ facts: ['dashcam:file-0'], computed: 'own_car' })]);
    const kept = trips(run(pick(cameraFile, 'other over a run, kept')))[0]!;
    expect(kept.mode).toBe('other');
    expect(rev07(kept)).toEqual([]);
  });
  it('(c) reading: an edge drive that only reaches a run keeps its taxi answer on its overhang; the run stays a drive, no item', () => {
    const ts = trips(run(pick(edgeFile, 'long overhang answered taxi')));
    expect(ts.map((t) => t.mode)).toEqual(['taxi', 'drive']);
    expect(ts.flatMap(rev07)).toEqual([]);
  });
});

describe('REV-07 (c): a taxi run among other trips (SEG-01)', () => {
  it('a taxi run never merges with a drive on either side; the drive keeps its miles', () => {
    for (const name of ['taxi run, then an unanswered Google drive', 'Google drive, then a taxi run']) {
      const ts = trips(run(pick(cameraFile, name)));
      expect(ts.map((t) => t.mode).sort(), name).toEqual(['drive', 'taxi']);
      expect(ts.find((t) => t.mode === 'drive')!.distance!.value, name).toBeGreaterThan(5000);
      expect(ts.filter((t) => t.mode === 'taxi').flatMap(rev07), name).toHaveLength(1);
    }
  });
  it('one taxi answer over two runs and the traffic halt between them: one taxi trip, one item naming both files', () => {
    const ts = trips(run(pick(cameraFile, 'one taxi answer over two runs')));
    expect(ts.map((t) => t.mode)).toEqual(['taxi']);
    expect(rev07(ts[0]!).map((r) => r.facts)).toEqual([['dashcam:file-0', 'dashcam:file-1']]);
  });
});

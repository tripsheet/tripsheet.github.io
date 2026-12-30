// REV-07 (D-47, design 0019): contradicted answers still apply and raise one item; kept facts never ask again.
import { describe, expect, it } from 'vitest';
import { classify } from '../../src/core/classify';
import type { Item, Trip } from '../../src/core/items';
import { buildSessions } from '../../src/core/sessions';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { at, expandDay, type DayScenario } from '../helpers/dayScenario';
import { withSplits } from '../helpers/splits';
import orderFile from '../fixtures/synthetic/REV-07-order-in-hand.json';
import cameraFile from '../fixtures/synthetic/REV-07-camera.json';
import edgeFile from '../fixtures/synthetic/SEG-12-edge-run.json';

const pick = (f: { cases: unknown[] }, name: string): DayScenario => (f.cases as (DayScenario & { name: string })[]).find((c) => c.name === name)!;
function run(sc: DayScenario): Item[] {
  const input = expandDay(sc);
  const tl = buildTimeline(input);
  expect(checkTimeline(tl.items)).toEqual([]); // SEG-01
  const items = classify(withSplits({ timeZone: 'UTC', items: tl.items, orders: input.orders, sessions: buildSessions(input.orders, tl.items, input.places, []), places: input.places, registry: tl.registry,
    blocks: [], gas: input.gas, answers: input.categoryAnswers, info: [], offers: [], kept: [], points: { facts: input.facts, periods: input.periods } }));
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
    expect(r!.question).toBe('You said "personal", but you had an order with you on this drive, which makes it business. Is your answer still right?');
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
  it('(c) a taxi answer with time outside dashcam time applies to a run it covers half of or more; one that covers less leaves it to the car, with an item (D-95, Q4, issues #366, #407)', () => {
    const built = (f: { cases: unknown[] }, name: string) => trips(run(pick(f, name))).map((t) => [t.awaiting ? 'waits' : t.mode, t.start, t.end, t.distance !== null,
      t.reviews.filter((r) => r.about?.kind === 'drives').map((r) => `${r.rule} ${r.about?.kind === 'drives' ? r.about.value.answer : ''}`)]);
    const past = ['taxi', at(40), at(75), false, []];
    expect(built(cameraFile, 'a taxi over a whole run, on past the end of the record')).toEqual([['taxi', at(20), at(40), false, ['REV-07 taxi']], past]);
    expect(built(cameraFile, 'a taxi between two camera files, over most of the next run')).toEqual([['taxi', at(28), at(40), false, []], ['taxi', at(40), at(60), false, ['REV-07 taxi']]]);
    expect(built(edgeFile, 'long overhang answered taxi').map((t) => t[0])).toEqual(['taxi', 'taxi']);
    // It covers 6 of 20 min: the run stays the car's drive, with an item to keep or change the answer, unless an own-car answer covers more of it.
    const part = 'a taxi from the last part of a run, on past the end of the record';
    expect(built(cameraFile, part)).toEqual([['drive', at(20), at(40), true, ['REV-07 taxi']], past]);
    expect(rev07(trips(run(pick(cameraFile, part)))[0]!)[0]).toMatchObject({ ask: 'part', question: expect.stringContaining('covers less than half of a drive the camera recorded') });
    expect(built(cameraFile, `${part}, kept`)).toEqual([['drive', at(20), at(40), true, []], past]);
    expect(built(cameraFile, `${part}, own car over the rest`)).toEqual([['drive', at(20), at(40), true, []], past]);
    expect(built(cameraFile, 'a taxi over most of a run, on past the end of the record, own car over all of it')).toEqual([['waits', at(20), at(40), true, ['SEG-12 own_car', 'SEG-12 taxi']], ['waits', at(40), at(75), true, []]]); // the drives share 13 min (Q1)
    // The taxi answers count together: 18 and 8 of 40 min.
    // REV-09: the own car answer's item names both answers that together make the recorded drive a taxi.
    expect(run(pick(cameraFile, 'a run with a taxi from before the record, own car in the middle and a taxi past the record')).flatMap((i) => i.reviews).find((r) => r.rule === 'SEG-12')!.question)
      .toMatch(/counts as a taxi by your answers about the drives \d\d:\d\d - \d\d:\d\d and \d\d:\d\d - \d\d:\d\d, so this one does not count\.$/);
    expect(built(cameraFile, 'a run with a taxi from before the record, own car in the middle and a taxi past the record')).toEqual([['taxi', at(-30), at(0), false, []], ['taxi', at(0), at(40), false, ['REV-07 taxi']], past]);
    // Applied to one run, not to the next: the queue shows one item per answer, so both say the same.
    const both = trips(run(pick(cameraFile, 'a taxi from before the record over one run and the first part of the next'))).filter((t) => rev07(t).length > 0);
    expect(both.map((t) => t.mode)).toEqual(['taxi', 'drive']);
    expect(new Set(both.map((t) => rev07(t)[0]!.question)).size).toBe(1);
    expect(rev07(both[0]!)[0]!.question).toContain("stays your car's");
    expect(rev07(both[0]!)[0]!.ask).toBeUndefined();
    // Q1: a run that both drives reach waits, however little of it each covers.
    expect(built(cameraFile, 'a taxi from before the record over one run and the first part of the next, an own car drive shares the silence between').map((t) => t.slice(0, 3)))
      .toEqual([['waits', at(-20), at(0)], ['waits', at(0), at(10)], ['waits', at(26), at(36)]]);
  });
  it('(c) of a taxi and an own-car answer about one run, the one that covers more of it decides it (D-100, issue #367)', () => {
    const items = (name: string) => trips(run(pick(cameraFile, name)));
    const built = (name: string) => items(name).map((t) => [t.mode, t.start, t.end, t.distance === null ? null : Math.round(t.distance.value / 1000), rev07(t).length]);
    const first = 'a taxi from a silence into the first minutes of a run, own car over the rest';
    expect(built(first)).toEqual([['drive', at(40), at(100), 36, 0]]);
    expect(items(first)[0]!.evidence.filter((e) => e.rule === 'REV-07').map((e) => e.note)).toEqual([expect.stringContaining('D-100')]);
    expect(built('own car over most of a run, a taxi from its last minutes into a silence')).toEqual([['drive', at(10), at(70), 36, 0]]);
    expect(built('a taxi over most of a run, own car over the rest')).toEqual([['taxi', at(10), at(70), null, 1]]);
    // The two drives overlap: the run waits until the user settles which answer is right (Q1, #407).
    const over = 'a taxi over the first part of a run, an overlapping own car drive over most of it';
    expect(built(over)).toEqual([['drive', at(10), at(70), 36, 0]]);
    expect(items(over)[0]!.awaiting).toBe('SEG-12');
    // Google may split a drive: the answers of each side count together.
    expect(built('two taxis over most of a run, own car over a longer part than each')).toEqual([['taxi', at(10), at(100), null, 1]]);
    expect(built('two own car drives over most of a run, a taxi over a longer part than each')).toEqual([['drive', at(10), at(100), 54, 0]]);
    // Next to a run that is a taxi the move waits for its own answer (D-97), so the other run has no item.
    const two = 'a taxi over a run and a moved silence into the next run, own car over the rest';
    expect(items(two).map((t) => [t.mode, t.start, t.end, t.awaiting, rev07(t).length])).toEqual([['taxi', at(10), at(40), null, 1], ['drive', at(40), at(55), 'SEG-12', 0], ['drive', at(55), at(115), null, 0]]);
    expect(rev07(items(two)[0]!)[0]!.question).not.toContain('own car');
  });
  it('SEG-13 d: next to a run that stays the car\'s, a move in time answered as a taxi waits and counts nowhere (D-102, issue #368)', () => {
    const built = (name: string) => trips(run(pick(cameraFile, name))).map((t) => [t.mode, t.start, t.end, t.distance === null ? null : Math.round(t.distance.value / 1000), t.awaiting, rev07(t).length]);
    const wait = (from: number, to: number) => ['drive', at(from), at(to), 3, 'SEG-12', 0], car = (from: number, to: number, km: number) => ['drive', at(from), at(to), km, null, 0];
    expect(built('a taxi over a short moved silence into the first minutes of a run, own car over the rest')).toEqual([wait(20, 24), car(24, 84, 36)]);
    expect(built('own car over most of a run, a taxi from its last minutes over a short moved silence')).toEqual([car(10, 70, 36), wait(70, 74)]);
    const inside = 'a taxi inside a moved silence before an own car run';
    expect(built(inside)).toEqual([wait(20, 40), car(40, 100, 36)]);
    expect(trips(run(pick(cameraFile, inside)))[0]!.reviews).toEqual([expect.objectContaining({ rule: 'SEG-12', key: { start: at(20), end: at(40) }, ask: 'move', question: expect.stringMatching(/^Your car moved 1\.86 mi between \d\d:\d\d and \d\d:\d\d while the camera was off, but you said the drive \d\d:\d\d - \d\d:\d\d was a taxi\. Who moved the car\?$/) })]);
    // Its own answer settles the move.
    expect(built(`${inside}, the move answered own car`)).toEqual([car(20, 100, 39)]);
    expect(trips(run(pick(cameraFile, `${inside}, the move answered own car`)))[0]!.reviews.map((r) => r.rule)).toEqual(['DIST-07']);
    expect(built(`${inside}, the move answered taxi`)).toEqual([['taxi', at(20), at(40), null, null, 0], car(40, 100, 36)]);
    expect(built('a taxi inside a moved silence between two runs')).toEqual([car(10, 40, 18), wait(40, 60), car(60, 90, 18)]);
    expect(built('a stop in a moved silence, then a taxi into an own car run')).toEqual([wait(30, 40), car(40, 100, 36)]);
    // A Google stop in the silence splits the move: each way is decided on its own, also the shorter one.
    const near = 'a stop near the end of a moved silence, then a taxi into an own car run';
    expect(built(near)).toEqual([car(20, 28, 7), ['drive', at(32), at(40), 2, 'SEG-12', 0], car(40, 100, 36)]);
    expect(built(`${near}, the way answered own car`)).toEqual([car(20, 28, 7), car(32, 100, 39)]);
    expect(built('a stop in a moved silence between two own car runs, a taxi only after it')).toEqual([car(10, 48, 25), ['taxi', at(52), at(60), null, null, 0], car(60, 120, 36)]);
    expect(built('a taxi to a stop near the start of a moved silence, then an own car run')).toEqual([['taxi', at(20), at(28), null, null, 0], car(32, 100, 43)]);
  });
  it('(c) drives that share 2 min or less are weighed by D-100; with more overlap the run waits and both answers are asked about (Q1, D-101, issues #397, #407)', () => {
    const built = (name: string) => trips(run(pick(cameraFile, `a taxi into the first minutes of a run and an own car drive over the rest share ${name}`)))
      .map((t) => [t.awaiting ? 'waits' : t.mode, t.start, t.end, t.distance === null ? null : Math.round(t.distance.value / 1000), t.reviews.map((r) => [r.rule, r.about?.kind === 'drives' ? r.about.value.answer : null])]);
    expect(built('2 min')).toEqual([['drive', at(40), at(100), 36, []]]);
    expect(built('more than 2 min')).toEqual([['waits', at(40), at(100), 36, [['SEG-12', 'own_car'], ['SEG-12', 'taxi']]]]);
    // Also with time outside the camera's record, and with two taxi answers, of which one overlaps.
    const both = (name: string) => trips(run(pick(cameraFile, name))).filter((t) => t.start >= at(0)).map((t) => [t.awaiting ? 'waits' : t.mode, t.reviews.map((r) => (r.about?.kind === 'drives' ? `${r.rule} ${r.about.value.answer}` : r.rule)).sort()]);
    expect(both('a taxi from before the record into a run, an overlapping own car drive over most of it')).toEqual([['waits', ['SEG-12 own_car', 'SEG-12 taxi']]]);
    // The taxi that differs from no answer waits with the run, so it is asked about too (SEG-17 (7), issue #409).
    expect(both('two taxis over a run, own car overlaps the one saved first')).toEqual([['waits', ['SEG-12 own_car', 'SEG-12 taxi', 'SEG-12 taxi']]]);
  });
  it('(c) a taxi or other answer with time in a silence next to the run still applies to the run, with its item (issue #361)', () => {
    const built = (name: string) => trips(run(pick(cameraFile, name))).map((t) => [t.mode, t.start, t.end, t.distance !== null, rev07(t).map((r) => (r.about?.kind === 'drives' ? r.about.value.answer : null))]);
    const own = ['drive', at(5), at(28), true, ['own_car']], ride = ['taxi', at(28), at(40), false, []];
    expect(built('own car opens a silence, a taxi from it over the run')).toEqual([own, ride, ['taxi', at(40), at(60), false, ['taxi']]]);
    expect(built('own car opens a silence, a taxi from it over the run, kept')).toEqual([own, ride, ['taxi', at(40), at(60), false, []]]);
    expect(built('another vehicle over a run into a silence that own car opens')).toEqual([['other', at(0), at(20), false, ['other']], ['other', at(20), at(32), false, []], ['drive', at(32), at(55), true, ['own_car']]]);
    expect(built('a taxi from a moved silence over the run')).toEqual([['taxi', at(20), at(60), false, ['taxi']]]);
    expect(built('a taxi over two runs and the moved silence between them')).toEqual([['taxi', at(5), at(65), false, ['taxi']]]);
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

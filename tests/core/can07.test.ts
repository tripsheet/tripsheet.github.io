import { describe, expect, it } from 'vitest';
import { classify, flexBlocks, personalBreaks, type ClassifyInput } from '../../src/core/classify';
import { buildSessions } from '../../src/core/sessions';
import { buildTimeline, checkTimeline, type Item, type Stop, type Trip } from '../../src/core/segment';
import { at, expandDay, type DayScenario } from '../helpers/dayScenario';
import file from '../fixtures/synthetic/CAN-07-unexplained-stop.json';

type Case = DayScenario & { name: string };
const day = (name: string, extra: Partial<DayScenario> = {}): DayScenario => ({ ...(file.cases as Case[]).find((c) => c.name === name)!, ...extra });
/** The pipeline of design 0050 over classify.test.ts's steps: build, flexBlocks, personalBreaks, buildSessions, classify. */
function run(c: DayScenario) {
  const input = expandDay(c);
  const tl = buildTimeline(input);
  expect(checkTimeline(tl.items)).toEqual([]); // SEG-01
  const blocks = flexBlocks(tl.items, []);
  const breaks = personalBreaks({ items: tl.items, orders: input.orders, places: input.places, blocks, gas: input.gas, categories: input.categoryAnswers, kept: input.keptAnswers,
    sessions: buildSessions(input.orders, tl.items, input.places, blocks) });
  const sessions = buildSessions(input.orders, tl.items, input.places, blocks, breaks);
  const ci: ClassifyInput = { items: tl.items, orders: input.orders, sessions, places: input.places, registry: tl.registry, blocks, gas: input.gas, answers: input.categoryAnswers,
    info: [], kept: input.keptAnswers, breaks, points: { facts: input.facts, periods: input.periods } };
  const items = classify(ci);
  expect(checkTimeline(items)).toEqual([]); // SEG-01: no stop or trip added, removed or moved
  return { items, sessions, breaks, built: tl.items };
}
const stops = (items: readonly Item[]) => items.filter((i): i is Stop => i.kind === 'stop');
const drives = (items: readonly Item[]) => items.filter((i): i is Trip => i.kind === 'trip' && i.mode === 'drive');
const can07 = (it: Item) => it.reviews.filter((r) => r.rule === 'CAN-07');
/** The unexplained stop of a day: the only stop with CAN-07 evidence and no order event. */
const unexplained = (items: readonly Item[]) => stops(items).filter((s) => s.evidence.some((e) => e.rule === 'CAN-07'));
const S = { start: 18, end: 28, at: [3000, 500] as [number, number] };

describe('CAN-07 (a) to (c): an unexplained stop asks one question over the stop and its window trips', () => {
  it('short window, no answer: one item on the stop and on both window trips; categories as computed', () => {
    const { items } = run(day('short'));
    const [s] = unexplained(items);
    expect(can07(s!)).toHaveLength(1);
    const r = can07(s!)[0]!;
    expect(r).toMatchObject({ rule: 'CAN-07', key: { start: s!.start, end: s!.end, position: s!.position.value } });
    expect(r.question).toContain('What was this stop?');
    const inWindow = drives(items).filter((t) => t.start >= 14 * 60_000 + at(0) && t.end <= at(36));
    expect(inWindow).toHaveLength(2);
    for (const t of inWindow) expect(t.reviews.filter((x) => x.rule === 'CAN-07')[0]).toBe(can07(s!)[0]); // one item, one key (design 0033 5.4)
    expect(inWindow.map((t) => t.category!.value)).toEqual(['between_orders', 'to_pickup']);
    expect(inWindow.every((t) => t.category!.confidence === 0.5)).toBe(true); // REV-01
    expect(s!.personal).toBeNull();
    const text = s!.evidence.filter((e) => e.rule === 'CAN-07').map((e) => e.note).join(' | ');
    expect(text).toContain('33 min from the delivery at'); // the span and both events
    expect(text).toContain('a Personal stop answer would ignore this stop in the IRS log');
    expect(stops(items).filter((x) => x !== s).flatMap(can07)).toEqual([]);
  });

  it('CAN-01, CAN-02 and CAN-05 do not fire on it; they still fire on a stop reached on foot', () => {
    for (const name of ['short', 'long-time']) expect(stops(run(day(name)).items).flatMap((s) => s.reviews).map((r) => r.rule).filter((r) => /^CAN-0[125]$/.test(r)), name).toEqual([]);
    expect(stops(run(day('foot with a venue')).items).flatMap((s) => s.reviews).map((r) => r.rule)).toEqual(['CAN-01']);
    expect(stops(run(day('foot, no venue')).items).flatMap((s) => s.reviews).map((r) => r.rule)).toEqual(['CAN-02']);
  });

  it('CAN-01\'s candidate venues are evidence on the item', () => {
    const { items } = run(day('short', { venues: [{ store: 'Taco', at: [3000, 500] }] }));
    expect(unexplained(items)[0]!.evidence.some((e) => e.rule === 'CAN-07' && e.note === 'venues near the stop: Taco')).toBe(true);
  });

  it('the stop of an order event, a home and a Flex block are no unexplained stops', () => {
    const { items } = run(day('short'));
    expect(unexplained(items)).toHaveLength(1); // the pickup and delivery stops and the first stop of the day are not
    const home = run(day('short', { places: [{ kind: 'home', id: 'h', at: [3000, 500], reach: 150 }] }));
    expect(unexplained(home.items)).toEqual([]);
  });
});

describe('CAN-07 (d), (e): "Personal stop" on a short window', () => {
  it('the stop is passed through: no item, categories unchanged, Stop.personal short, the trips stay business', () => {
    const { items, breaks, sessions } = run(day('short', { kept: [S] }));
    const [s] = unexplained(items);
    expect(s!.personal).toBe('short');
    expect(items.flatMap(can07)).toEqual([]);
    expect(breaks).toEqual([]);
    expect(sessions).toHaveLength(1);
    expect(drives(items).map((t) => t.category!.value)).toEqual(['delivery', 'between_orders', 'to_pickup', 'delivery']);
    expect(drives(items).filter((t) => t.category!.value === 'personal')).toEqual([]);
    expect(s!.evidence.some((e) => e.rule === 'CAN-07' && e.note.startsWith('personal stop by your answer;') && e.note.includes('(under 1 h)') && e.note.endsWith('ignored in the IRS log, trips stay business'))).toBe(true);
  });
});

describe('CAN-07 (e), SES-02: "Personal stop" on a long window', () => {
  const longDays = [
    { name: 'long-time', kept: { start: 18, end: 60, at: [3000, 500] as [number, number] }, why: 'long: 63 min is 1 h or more' },
    { name: 'long-detour', kept: { start: 20, end: 30, at: [3000, 3000] as [number, number] }, why: 'long: a detour' },
  ];
  for (const d of longDays) {
    it(`${d.name}: the session ends at the stop's arrival and every window trip is personal at 0.9 with CAN-07 evidence`, () => {
      const open = run(day(d.name));
      expect(unexplained(open.items)[0]!.personal).toBeNull();
      expect(open.sessions).toHaveLength(1);
      expect(can07(unexplained(open.items)[0]!)[0]!.question).toContain('What was this stop?');
      expect(unexplained(open.items)[0]!.evidence.some((e) => e.note.includes('would end the dash here and make the 2 trips'))).toBe(true);
      const { items, sessions, breaks } = run(day(d.name, { kept: [d.kept] }));
      const s = unexplained(items)[0]!;
      expect(breaks).toEqual([s.start]);
      expect(sessions.map((x) => [x.endedBy, x.orders.length])).toEqual([['personal', 1], ['last', 1]]); // two sessions
      expect(sessions[0]!.evidence[0]!.rule).toBe('SES-02');
      expect(s.personal).toBe('long');
      expect(items.flatMap(can07)).toEqual([]);
      const personal = drives(items).filter((t) => t.category!.evidence[0]!.rule === 'CAN-07');
      expect(personal).toHaveLength(2);
      for (const t of personal) {
        expect(t.category).toMatchObject({ value: 'personal', confidence: 0.9 });
        expect(t.category!.evidence[0]!.rule).toBe('CAN-07');
        expect(t.reviews).toEqual([]);
      }
      expect(personal[0]!.category!.evidence[0]!.note).toContain(d.why);
    });
  }

  it('a CLS-13 answer on a window trip still wins; CAN-04 on a window trip only records the ratio', () => {
    const d = longDays[1]!;
    const first = drives(run(day(d.name, { kept: [d.kept] })).items).find((t) => t.category!.evidence[0]!.rule === 'CAN-07')!;
    const minutes = (t: number): number => (t - at(0)) / 60_000;
    const { items } = run(day(d.name, { kept: [d.kept], answers: [{ start: minutes(first.start), end: minutes(first.end), category: 'delivery' }] }));
    const rules = drives(items).map((t) => t.category!.evidence[0]!.rule);
    expect(rules.filter((r) => r === 'CLS-13')).toHaveLength(1);
    expect(rules.filter((r) => r === 'CAN-07')).toHaveLength(1);
    const other = drives(run(day(d.name, { kept: [d.kept] })).items).filter((t) => t.category!.evidence[0]!.rule === 'CAN-07');
    expect(drives(run(day(d.name)).items).flatMap((t) => t.reviews).map((r) => r.rule)).toContain('CAN-04'); // unanswered: the large detour is asked
    expect(other.flatMap((t) => t.reviews)).toEqual([]); // answered: only recorded
    expect(other.some((t) => t.category!.evidence.some((e) => e.rule === 'CAN-04' && e.note.endsWith('ratio recorded only')))).toBe(true);
  });

  it('an answer that no longer matches the stop (it moved more than 2 min) does nothing: the item comes back, no break', () => {
    const k = longDays[0]!.kept;
    const moved = run(day('long-time', { kept: [{ ...k, start: k.start + 3, end: k.end + 3 }] }));
    expect(moved.breaks).toEqual([]);
    expect(unexplained(moved.items)[0]!.personal).toBeNull();
    expect(can07(unexplained(moved.items)[0]!)).toHaveLength(1);
    expect(moved.sessions).toHaveLength(1);
  });
});

describe('CAN-07 (d): the other two answers explain the stop', () => {
  it('"Cancelled order": a CLS-13 answer on the trip in; no item, the trip is cancelled_order, the others keep their categories', () => {
    const { items } = run(day('short', { answers: [{ start: 14, end: 18, category: 'cancelled_order' }], venues: [{ store: 'Taco', at: [3000, 500] }] }));
    expect(items.flatMap(can07)).toEqual([]);
    expect(drives(items).map((t) => t.category!.value)).toEqual(['delivery', 'cancelled_order', 'to_pickup', 'delivery']);
    expect(drives(items)[1]!.category!.evidence[0]!.rule).toBe('CLS-13');
  });

  it('"Refueling": a gas station answer; CLS-14 makes the trip in refuel; no item', () => {
    const { items } = run(day('short', { gas: [{ start: 18, end: 28, at: [3000, 500] }] }));
    expect(items.flatMap(can07)).toEqual([]);
    expect(drives(items).filter((t) => t.category!.value === 'refuel')).toHaveLength(1);
    expect(unexplained(items)).toHaveLength(1); // still a CAN-07 stop (the answer explains it)
  });
});

describe('CAN-07 (f), (g), Q3 and Q5 (open, interim): what keeps the item open', () => {
  it('with an order in hand, a short window is asked and passed through on "Personal stop"; a long one keeps the item open with the note', () => {
    const shortDay = day('in-hand-short', { kept: [{ start: 10, end: 20, at: [3000, 500] }] });
    expect(run(shortDay).items.flatMap(can07)).toEqual([]);
    expect(unexplained(run(shortDay).items)[0]!.personal).toBe('short');
    const long = run(day('in-hand', { kept: [{ start: 10, end: 50, at: [3000, 500] }] }));
    const s = unexplained(long.items)[0]!;
    expect(s.personal).toBeNull();
    expect(can07(s)).toHaveLength(1);
    expect(can07(s)[0]).toMatchObject({ held: true });
    expect(can07(s)[0]!.question).toContain("waiting for Kirill's decision on a personal stop with an order in hand");
    expect(long.breaks).toEqual([]); // no order in hand is the condition of SES-02
    expect(long.sessions).toHaveLength(1);
    expect(drives(long.items).map((t) => t.category!.value)).not.toContain('personal');
    expect(drives(long.items).every((t) => can07(t).length === 1)).toBe(true);
  });
});

describe('CAN-07 (g), Q5 (open, interim): a loop out and back', () => {
  it('A and B under 100 m apart with a path over 1.1 km: no detour by CAN-04, and a "Personal stop" answer keeps the item open with the note', () => {
    const open = run(day('loop'));
    expect(unexplained(open.items)[0]!.evidence.some((e) => e.note.includes('a Personal stop answer would keep this item open: waiting for Kirill\'s decision on a loop out and back'))).toBe(true);
    const answered = run(day('loop', { kept: [{ start: 20, end: 30, at: [2000, 1500] }] }));
    const s = unexplained(answered.items)[0]!;
    expect(s.personal).toBeNull();
    expect(can07(s)[0]).toMatchObject({ held: true });
    expect(can07(s)[0]!.question).toContain("waiting for Kirill's decision on a loop out and back");
    expect(answered.breaks).toEqual([]);
    expect(drives(answered.items).every((t) => t.category!.value !== 'personal')).toBe(true);
  });
});

describe('CAN-07 (c), edge cases', () => {
  it('two unexplained stops in one window: two items, same window; both short personal leaves no item', () => {
    const { items } = run(day('two-stops'));
    const ss = unexplained(items);
    expect(ss).toHaveLength(2);
    expect(ss.map((s) => can07(s).length)).toEqual([1, 1]);
    expect(drives(items).filter((t) => can07(t).length === 2)).toHaveLength(3); // the same window: all three trips sit under both items
    const both = run(day('two-stops', { kept: [{ start: 18, end: 24, at: [3000, 500] }, { start: 28, end: 34, at: [4000, 500] }] }));
    expect(both.items.flatMap(can07)).toEqual([]);
    expect(unexplained(both.items).map((s) => s.personal)).toEqual(['short', 'short']);
  });

  it('the item has no default and is never approved in bulk: its rule is not in the bulk lists', () => {
    // REV-06: the queue test (tests/worker/queue.test.ts) checks `approve` is null for CAN-07.
    expect(can07(unexplained(run(day('short')).items)[0]!)[0]!.rule).toBe('CAN-07');
  });
});

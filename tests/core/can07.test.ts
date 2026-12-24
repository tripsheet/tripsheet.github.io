import { describe, expect, it } from 'vitest';
import { classify, flexBlocks, personalBreaks, type ClassifyInput } from '../../src/core/classify';
import { buildSessions } from '../../src/core/sessions';
import { buildTimeline, checkTimeline, type Item, type Stop, type Trip } from '../../src/core/segment';
import { at, expandDay, type DayScenario } from '../helpers/dayScenario';
import file from '../fixtures/synthetic/CAN-07-unexplained-stop.json';

type Case = DayScenario & { name: string };
const day = (name: string, extra: Partial<DayScenario> = {}): DayScenario => ({ ...(file.cases as Case[]).find((c) => c.name === name)!, ...extra });
/** The pipeline of design 0050 over classify.test.ts's steps: build, flexBlocks, personalBreaks, buildSessions, classify. */
function run(c: DayScenario, edit: (items: Item[]) => Item[] = (x) => x) {
  const input = expandDay(c);
  const tl = { ...buildTimeline(input) };
  tl.items = edit(tl.items);
  expect(checkTimeline(tl.items)).toEqual([]); // SEG-01
  const blocks = flexBlocks(tl.items, []);
  const splits = personalBreaks({ items: tl.items, orders: input.orders, places: input.places, blocks, gas: input.gas, categories: input.categoryAnswers, kept: input.keptAnswers,
    sessions: buildSessions(input.orders, tl.items, input.places, blocks) });
  const sessions = buildSessions(input.orders, tl.items, input.places, blocks, splits.breaks);
  const ci: ClassifyInput = { timeZone: 'UTC', items: tl.items, orders: input.orders, sessions, places: input.places, registry: tl.registry, blocks, gas: input.gas, answers: input.categoryAnswers,
    info: [], offers: [], kept: input.keptAnswers, splits, points: { facts: input.facts, periods: input.periods } };
  const items = classify(ci);
  expect(checkTimeline(items)).toEqual([]); // SEG-01: no stop or trip added, removed or moved
  return { items, sessions, breaks: splits.breaks, built: tl.items };
}
const stops = (items: readonly Item[]) => items.filter((i): i is Stop => i.kind === 'stop');
const drives = (items: readonly Item[]) => items.filter((i): i is Trip => i.kind === 'trip' && i.mode === 'drive');
const can07 = (it: Item) => it.reviews.filter((r) => r.rule === 'CAN-07');
/** The unexplained stop of a day: the only stop with CAN-07 evidence and no order event. */
const unexplained = (items: readonly Item[]) => stops(items).filter((s) => s.evidence.some((e) => e.rule === 'CAN-07'));
const LONG_TIME = { start: 18, end: 60, at: [3000, 500] as [number, number] };
const LONG_DETOUR = { start: 20, end: 30, at: [3000, 3000] as [number, number] };
const SHORT = { start: 18, end: 28, at: [3000, 500] as [number, number] };
const minutes = (t: number): number => (t - at(0)) / 60_000;

describe('CAN-07 (a) to (c), Q1 (b): a long window asks one question over the stop and its window trips', () => {
  it('long by time, no answer: one item on the stop and on both window trips; categories as computed, held at 0.5', () => {
    const { items } = run(day('long-time'));
    const [s] = unexplained(items);
    expect(can07(s!)).toHaveLength(1);
    const r = can07(s!)[0]!;
    expect(r).toMatchObject({ rule: 'CAN-07', key: { start: s!.start, end: s!.end, position: s!.position.value } });
    expect(r.question).toContain('What was this stop?');
    const inWindow = drives(items).filter((t) => can07(t).length > 0);
    expect(inWindow).toHaveLength(2);
    for (const t of inWindow) expect(can07(t)[0]).toBe(r); // one item, one key (design 0033 5.4)
    expect(inWindow.map((t) => t.category!.value)).toEqual(['between_orders', 'to_pickup']);
    expect(inWindow.every((t) => t.category!.confidence === 0.5)).toBe(true); // REV-01
    expect(s!.personal).toBeNull();
    const text = s!.evidence.filter((e) => e.rule === 'CAN-07').map((e) => e.note).join(' | ');
    expect(text).toContain('63 min from the delivery at'); // the span and both events
    expect(text).toContain('a Personal stop answer would end the dash here');
    expect(stops(items).filter((x) => x !== s).flatMap(can07)).toEqual([]);
  });

  it('short, no answer: passed through with no item; the trips stay business at their own confidence; the evidence says no answer is needed', () => {
    const { items, sessions } = run(day('short'));
    const [s] = unexplained(items);
    expect(items.flatMap(can07)).toEqual([]);
    expect(s!.personal).toBe('short');
    expect(sessions).toHaveLength(1);
    expect(drives(items).map((t) => [t.category!.value, t.category!.confidence, t.reviews.length])).toEqual([['delivery', 0.9, 0], ['between_orders', 0.9, 0], ['to_pickup', 0.9, 0], ['delivery', 0.9, 0]]);
    const text = s!.evidence.filter((e) => e.rule === 'CAN-07').map((e) => e.note);
    expect(text[0]).toMatch(/^no answer needed: under 1 h and no detour; 33 min from the delivery at .*ignored in the IRS log, trips stay business$/);
  });

  it('CAN-01, CAN-02 and CAN-05 do not fire on these stops; they still fire on a stop reached on foot', () => {
    for (const name of ['short', 'long-time']) expect(stops(run(day(name)).items).flatMap((s) => s.reviews).map((r) => r.rule).filter((r) => /^CAN-0[125]$/.test(r)), name).toEqual([]);
    expect(stops(run(day('foot with a venue')).items).flatMap((s) => s.reviews).map((r) => r.rule)).toEqual(['CAN-01']);
    expect(stops(run(day('foot, no venue')).items).flatMap((s) => s.reviews).map((r) => r.rule)).toEqual(['CAN-02']);
  });

  it('CAN-01\'s candidate venues are evidence on the stop, asked or passed through', () => {
    for (const name of ['short', 'long-time']) {
      const { items } = run(day(name, { venues: [{ store: 'Taco', at: [3000, 500] }] }));
      expect(unexplained(items)[0]!.evidence.some((e) => e.rule === 'CAN-07' && e.note === 'venues near the stop: Taco'), name).toBe(true);
    }
  });

  it('the stop of an order event, a home and a Flex block are no unexplained stops', () => {
    expect(unexplained(run(day('short')).items)).toHaveLength(1); // the pickup and delivery stops and the first stop of the day are not
    expect(unexplained(run(day('short', { places: [{ kind: 'home', id: 'h', at: [3000, 500], reach: 150 }] })).items)).toEqual([]);
  });
});

describe('CAN-07 (d), (e): "Personal stop"', () => {
  it('short window: passed through as without an answer; Stop.personal short, the trips stay business', () => {
    const { items, breaks, sessions } = run(day('short', { kept: [SHORT] }));
    const [s] = unexplained(items);
    expect(s!.personal).toBe('short');
    expect(items.flatMap(can07)).toEqual([]);
    expect(breaks).toEqual([]);
    expect(sessions).toHaveLength(1);
    expect(drives(items).map((t) => t.category!.value)).toEqual(['delivery', 'between_orders', 'to_pickup', 'delivery']);
    expect(s!.evidence.some((e) => e.rule === 'CAN-07' && e.note.startsWith('personal stop by your answer;') && e.note.endsWith('ignored in the IRS log, trips stay business'))).toBe(true);
  });

  for (const d of [
    { name: 'long-time', kept: LONG_TIME, why: 'long: 63 min is 1 h or more' },
    { name: 'long-detour', kept: LONG_DETOUR, why: 'long: a detour' },
  ]) {
    it(`${d.name}: the session ends at the stop's arrival and every window trip is personal at 0.9 with CAN-07 evidence`, () => {
      const open = run(day(d.name));
      expect(unexplained(open.items)[0]!.personal).toBeNull();
      expect(open.sessions).toHaveLength(1);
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
        expect(t.reviews).toEqual([]);
      }
      expect(personal[0]!.category!.evidence[0]!.note).toContain(d.why);
    });
  }

  it('a CLS-13 answer on a window trip still wins; CAN-04 on a window trip only records the ratio', () => {
    const d = LONG_DETOUR;
    const mine = drives(run(day('long-detour', { kept: [d] })).items);
    const first = mine.find((t) => t.category!.evidence[0]!.rule === 'CAN-07')!;
    expect(drives(run(day('long-detour')).items).flatMap((t) => t.reviews).map((r) => r.rule)).toContain('CAN-04'); // unanswered: the large detour is asked
    const { items } = run(day('long-detour', { kept: [d], answers: [{ start: minutes(first.start), end: minutes(first.end), category: 'delivery' }] }));
    const rules = drives(items).map((t) => t.category!.evidence[0]!.rule);
    expect(rules.filter((r) => r === 'CLS-13')).toHaveLength(1);
    expect(rules.filter((r) => r === 'CAN-07')).toHaveLength(1);
    const other = mine.filter((t) => t.category!.evidence[0]!.rule === 'CAN-07');
    expect(other.flatMap((t) => t.reviews)).toEqual([]); // answered: only recorded
    expect(other.some((t) => t.category!.evidence.some((e) => e.rule === 'CAN-04' && e.note.endsWith('ratio recorded only')))).toBe(true);
  });

  it('an answer that no longer matches the stop (it moved more than 2 min) does nothing: the item comes back, no break', () => {
    const k = LONG_TIME;
    const moved = run(day('long-time', { kept: [{ ...k, start: k.start + 3, end: k.end + 3 }] }));
    expect(moved.breaks).toEqual([]);
    expect(unexplained(moved.items)[0]!.personal).toBeNull();
    expect(can07(unexplained(moved.items)[0]!)).toHaveLength(1);
    expect(moved.sessions).toHaveLength(1);
  });
});

describe('CAN-07 (d), Q2 (b): "Waiting for the next order"', () => {
  it('on a long window: the trips stay business, the session stays whole, the stop is passed through whatever the span', () => {
    const { items, breaks, sessions } = run(day('long-time', { kept: [{ ...LONG_TIME, waiting: true }] }));
    const [s] = unexplained(items);
    expect(items.flatMap(can07)).toEqual([]);
    expect(breaks).toEqual([]);
    expect(sessions).toHaveLength(1);
    expect(s!.personal).toBe('short');
    expect(drives(items).map((t) => t.category!.value)).toEqual(['delivery', 'between_orders', 'to_pickup', 'delivery']);
    expect(s!.evidence.some((e) => e.note.startsWith('waiting for the next order, by your answer;'))).toBe(true);
  });
  it('on a detour: the same', () => {
    const { items, breaks } = run(day('long-detour', { kept: [{ ...LONG_DETOUR, waiting: true }] }));
    expect(items.flatMap(can07)).toEqual([]);
    expect(breaks).toEqual([]);
    expect(drives(items).every((t) => t.category!.value !== 'personal')).toBe(true);
  });
});

describe('CAN-07 (d): the other two answers explain the stop', () => {
  it('VEN-06 (design 0063): a place picked with "Cancelled order" sits on the stop with evidence and changes no category or distance', () => {
    const venue = { name: 'Taco', id: null };
    const answer = (extra: object) => run(day('long-time', { answers: [{ start: 14, end: 18, category: 'cancelled_order', ...extra }] })).items;
    const plain = answer({}), items = answer({ venue });
    const [s] = unexplained(items);
    expect(s!.picked).toEqual(venue);
    expect(s!.evidence.some((e) => e.rule === 'VEN-06' && e.note.includes('"Taco"'))).toBe(true);
    expect(stops(plain).every((x) => x.picked === undefined)).toBe(true);
    expect(drives(items)).toEqual(drives(plain));
    // Two stored answers match the trip (an old vault file): the later one wins whole, so the first one's place does not stay.
    for (const category of ['cancelled_order', 'delivery'] as const) {
      const both = run(day('long-time', { answers: [{ start: 13, end: 17, category: 'cancelled_order', venue }, { start: 15, end: 18, category }] })).items;
      expect(stops(both).every((x) => x.picked === undefined && !x.evidence.some((e) => e.rule === 'VEN-06'))).toBe(true);
    }
  });

  it('"Cancelled order": a CLS-13 answer on the trip in; no item, the trip is cancelled_order, the others keep their categories', () => {
    const { items } = run(day('long-time', { answers: [{ start: 14, end: 18, category: 'cancelled_order' }], venues: [{ store: 'Taco', at: [3000, 500] }] }));
    expect(items.flatMap(can07)).toEqual([]);
    expect(drives(items).map((t) => t.category!.value)).toEqual(['delivery', 'cancelled_order', 'to_pickup', 'delivery']);
    expect(drives(items)[1]!.category!.evidence[0]!.rule).toBe('CLS-13');
  });

  it('"Refueling": a gas station answer; CLS-14 makes the trip in refuel; no item', () => {
    const { items } = run(day('long-time', { gas: [{ start: 18, end: 60, at: [3000, 500] }] }));
    expect(items.flatMap(can07)).toEqual([]);
    expect(drives(items).filter((t) => t.category!.value === 'refuel')).toHaveLength(1);
    expect(unexplained(items)).toHaveLength(1); // still a CAN-07 stop (the answer explains it)
  });
});

describe('CAN-07 (f), Q3 (c): an order in hand at arrival', () => {
  it('a long window by time alone is passed through with no item, and no session split', () => {
    const { items, breaks, sessions } = run(day('in-hand'));
    expect(items.flatMap(can07)).toEqual([]);
    expect(unexplained(items)[0]!.personal).toBe('short');
    expect(unexplained(items)[0]!.evidence.find((e) => e.rule === 'CAN-07')!.note).toContain('no answer needed: an order in hand and no detour');
    expect(breaks).toEqual([]);
    expect(sessions).toHaveLength(1);
    expect(drives(items).map((t) => t.category!.value)).toEqual(['delivery', 'delivery']);
  });

  it('"Personal stop" on it changes nothing: the trips stay delivery (D-26), no split', () => {
    const { items, breaks, sessions } = run(day('in-hand', { kept: [{ start: 10, end: 50, at: [3000, 500] }] }));
    expect(items.flatMap(can07)).toEqual([]);
    expect(breaks).toEqual([]);
    expect(sessions).toHaveLength(1);
    expect(drives(items).map((t) => t.category!.value)).toEqual(['delivery', 'delivery']);
    expect(unexplained(items)[0]!.evidence.find((e) => e.rule === 'CAN-07')!.note).toContain('an order was in hand on arrival (D-26)');
  });

  it('with a detour the item is asked; "Personal stop" then still keeps the trips delivery with no split', () => {
    const open = run(day('in-hand-detour'));
    expect(can07(unexplained(open.items)[0]!)).toHaveLength(1);
    expect(drives(open.items).map((t) => t.category!.value)).toEqual(['delivery', 'delivery']);
    const answered = run(day('in-hand-detour', { kept: [{ start: 12, end: 22, at: [3000, 3000] }] }));
    expect(answered.items.flatMap(can07)).toEqual([]);
    expect(answered.breaks).toEqual([]);
    expect(drives(answered.items).map((t) => t.category!.value)).toEqual(['delivery', 'delivery']);
  });
});

describe('CAN-07, REV-09: what the button "Personal stop" promises is what the answer does', () => {
  for (const [name, kept, drivesTurned] of [
    ['short', SHORT, 0], ['long-time', LONG_TIME, 2], ['long-detour', LONG_DETOUR, 2],
    ['in-hand', { start: 10, end: 50, at: [3000, 500] }, 0], ['in-hand-detour', { start: 12, end: 22, at: [3000, 3000] }, 0],
  ] as [string, typeof SHORT, number][]) {
    it(name, () => {
      const said = unexplained(run(day(name)).items)[0]!.ifPersonal!;
      const answered = drives(run(day(name, { kept: [kept] })).items);
      const personal = answered.filter((t) => t.category!.value === 'personal');
      expect(said.drives).toBe(drivesTurned);
      expect(personal).toHaveLength(said.drives);
      expect(said.meters).toBeCloseTo(personal.reduce((sum, t) => sum + t.distance!.value, 0), 6);
      expect(said.business).toBe(true);
    });
  }
});

describe('CAN-07 (b), Q5 (b): a loop out and back', () => {
  it('A and B 50 m apart with a path of 3.2 km: the line counts as 100 m, so it is a detour and a long window', () => {
    const open = run(day('loop'));
    const s = unexplained(open.items)[0]!;
    expect(can07(s)).toHaveLength(1);
    expect(s.evidence.some((e) => e.note.includes('a detour by CAN-04'))).toBe(true);
    const answered = run(day('loop', { kept: [{ start: 20, end: 30, at: [2000, 1500] }] }));
    expect(unexplained(answered.items)[0]!.personal).toBe('long');
    expect(drives(answered.items).filter((t) => t.category!.value === 'personal')).toHaveLength(2);
  });
});

describe('CAN-07 (b): an unknown path', () => {
  it('counts as long, so a short-looking stop is asked, with the distance said to be unknown (CLAUDE.md rule 5)', () => {
    const noDistance = (items: Item[]): Item[] => items.map((it) => (it.kind === 'trip' && it.mode === 'drive' && it.start > at(12) && it.end < at(37) ? { ...it, distance: null } : it));
    const { items } = run(day('short'), noDistance);
    const s = unexplained(items)[0]!;
    expect(can07(s)).toHaveLength(1);
    expect(s.personal).toBeNull();
    expect(s.evidence.some((e) => e.rule === 'CAN-07' && e.note.includes('distance of the window trips unknown, so it counts as long'))).toBe(true);
  });
});

describe('CAN-07 (c), edge cases', () => {
  it('two unexplained stops in one long window: two items, same window; a long answer on one ends the session there', () => {
    const { items } = run(day('two-stops'));
    const ss = unexplained(items);
    expect(ss.map((s) => can07(s).length)).toEqual([1, 1]);
    expect(drives(items).filter((t) => can07(t).length === 2)).toHaveLength(3); // the same window: all three trips sit under both items
    const first = run(day('two-stops', { kept: [{ start: 18, end: 24, at: [3000, 500] }] }));
    expect(first.breaks).toHaveLength(1);
    expect(unexplained(first.items).map((s) => s.personal)).toEqual(['long']); // the second stop is no longer in a session: not a candidate
    expect(first.items.flatMap(can07).length).toBe(0); // the other stop is no longer in a session: not asked
  });

  it('two short stops in one window: no item, both passed through', () => {
    const { items } = run(day('two-stops-short'));
    expect(items.flatMap(can07)).toEqual([]);
    expect(unexplained(items).map((s) => s.personal)).toEqual(['short', 'short']);
  });
});

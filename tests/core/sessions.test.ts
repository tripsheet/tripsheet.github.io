import { describe, expect, it } from 'vitest';
import type { Stop } from '../../src/core/items';
import { buildSessions, sessionContext, SESSION_GAP_MS, type Session } from '../../src/core/sessions';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { mergeStops } from '../../src/core/segment-google';
import { at, expandDay, type DayScenario } from '../helpers/dayScenario';

interface Case extends DayScenario { name: string; count: number }
const files = import.meta.glob('../fixtures/synthetic/SES-*.json', { eager: true, import: 'default' }) as Record<string, { rule: string; cases: Case[] }>;
const fixture = (file: string, name: string): Case => files[`../fixtures/synthetic/${file}.json`]!.cases.find((c) => c.name.startsWith(name))!;

/** The pipeline of design 0013: build the timeline, then the sessions over it. */
function sessionsOf(c: DayScenario): Session[] {
  const input = expandDay(c);
  const tl = buildTimeline(input);
  expect(checkTimeline(tl.items)).toEqual([]);
  return buildSessions(input.orders, tl.items, input.places, (c.flex ?? []).map(([start, end]) => ({ start: at(start), end: at(end) })));
}
const run = (file: string, name: string) => sessionsOf(fixture(file, name));

describe('fixtures: session counts', () => {
  for (const [path, f] of Object.entries(files)) {
    for (const c of f.cases) it(`${path.split('/').pop()}: ${c.name}`, () => expect(sessionsOf(c).length).toBe(c.count));
  }
});

describe('SES-01: the 180 min gap', () => {
  it('181 min ends the session by gap, 180 min does not', () => {
    const two = run('SES-01-gap', '181 min');
    expect(two.map((s) => [s.orders, s.endedBy, s.confidence])).toEqual([[['o0'], 'gap', 1], [['o1'], 'last', 1]]);
    expect(two[0]).toMatchObject({ start: at(0), end: at(10) });
    expect(two[0]!.evidence[0]!.rule).toBe('SES-01');
    expect(two[0]!.evidence[0]!.note).toContain('181 min');
    expect(run('SES-01-gap', '180 min')[0]).toMatchObject({ orders: ['o0', 'o1'], endedBy: 'last', end: at(200) });
  });

  it('an order in hand never ends a session, however long the gap since the last pickup', () => {
    const s = run('SES-01-gap', 'an order in hand');
    expect(s.length).toBe(1);
    expect(s[0]).toMatchObject({ start: at(0), end: at(300), orders: ['o0', 'o1', 'o2'] });
  });

  it('no orders: no sessions; orders are taken by pickup, then id', () => {
    expect(buildSessions([], [], [], [])).toEqual([]);
    const input = expandDay({ orders: [{ pickup: 20, delivery: 30 }, { pickup: 5, delivery: 10 }] });
    expect(buildSessions(input.orders, [], [], [])[0]!.orders).toEqual(['o1', 'o0']);
  });
});

describe('SES-02: a visit home', () => {
  it('30 min at home between orders ends the session at the arrival, confidence 0.9, evidence the stop', () => {
    const s = run('SES-02-home', '30 min at home');
    expect(s.map((x) => [x.orders, x.endedBy, x.confidence])).toEqual([[['o0'], 'home', 0.9], [['o1'], 'last', 1]]);
    expect(s[0]!.evidence[0]!.rule).toBe('SES-02');
  });

  it('an order in hand on arrival, or an order event during the visit, does not end it', () => {
    expect(run('SES-02-home', 'an order in hand').map((x) => x.endedBy)).toEqual(['last']);
    expect(run('SES-02-home', 'an order event during').map((x) => x.endedBy)).toEqual(['last']);
  });

  it('a home break and a gap over 180 min both end it: endedBy home, confidence 1, both evidence', () => {
    const input = expandDay({ ...fixture('SES-02-home', '30 min at home'), orders: [{ pickup: 12, delivery: 30 }, { pickup: 300, delivery: 320 }] });
    const tl = buildTimeline(input);
    const s = buildSessions(input.orders, tl.items, input.places, []);
    expect(s[0]).toMatchObject({ endedBy: 'home', confidence: 1 });
    expect(s[0]!.evidence.map((e) => e.rule)).toEqual(['SES-02', 'SES-01']);
  });

  it('a visit to the second of two homes ends the session too (D-38)', () => {
    const c = fixture('SES-02-home', '30 min at home');
    const places = [{ kind: 'home' as const, id: 'home-1', at: [9000, 0] as [number, number] }, ...c.places!.map((p) => ({ ...p, id: 'home-2' }))];
    expect(sessionsOf({ ...c, places }).map((x) => x.endedBy)).toEqual(['home', 'last']);
  });

  it('a stop at a home outside its validity window is no visit home (LOC-01, issue #85)', () => {
    const c = fixture('SES-02-home', '30 min at home');
    const input = expandDay(c);
    const tl = buildTimeline(input);
    const home = tl.items.find((i): i is Stop => i.kind === 'stop' && i.type.value === 'home')!;
    const until = (t: number) => input.places.map((p) => (p.kind === 'home' ? { ...p, until: t } : p));
    expect(buildSessions(input.orders, tl.items, until(home.start - 1), []).map((x) => x.endedBy)).toEqual(['last']);
    expect(buildSessions(input.orders, tl.items, until(home.start), []).map((x) => x.endedBy)).toEqual(['home', 'last']);
    const gone = buildTimeline({ ...input, places: until(home.start - 1) }); // SEG-10: no home type outside the window
    expect(gone.items.some((i) => i.kind === 'stop' && i.type.value === 'home')).toBe(false);
    const from = input.places.map((p) => (p.kind === 'home' ? { ...p, from: home.end + 1 } : p));
    expect(buildSessions(input.orders, tl.items, from, []).map((x) => x.endedBy)).toEqual(['last']);
  });

  it('a home stop of any length breaks, even a zero-length one', () => {
    const c = fixture('SES-02-home', '30 min at home');
    const input = expandDay(c);
    const tl = buildTimeline(input);
    const home = tl.items.find((i): i is Stop => i.kind === 'stop' && i.type.value === 'home')!;
    const short = { ...home, start: home.start, end: home.start };
    const items = tl.items.map((i) => (i === home ? short : i));
    expect(buildSessions(input.orders, items, input.places, []).length).toBe(2);
  });
});

describe('SES-04: Flex blocks', () => {
  it('a block between orders ends the session by flex at its start', () => {
    const s = run('SES-04-flex', 'a block between');
    expect(s.map((x) => [x.endedBy, x.confidence])).toEqual([['flex', 1], ['last', 1]]);
    expect(s[0]!.evidence[0]!.rule).toBe('SES-04');
  });

  it('a pickup during the block starts the later session; an order in hand stays, so the sessions overlap', () => {
    expect(run('SES-04-flex', 'a pickup during')[1]!.start).toBe(at(60));
    const s = run('SES-04-flex', 'an order in hand');
    expect(s.map((x) => x.orders)).toEqual([['o0'], ['o1']]);
    expect(s[0]!.end).toBeGreaterThan(s[1]!.start);
  });
});

describe('SES-03: sessionContext', () => {
  const mk = (start: number, end: number): Session => ({ start: at(start), end: at(end), orders: [], endedBy: 'gap', confidence: 1, evidence: [] });
  const sessions = [mk(0, 100), mk(300, 400)];
  it('takes the nearer boundary within 180 min, and the next session on a tie', () => {
    expect(sessionContext(sessions, at(120))!.session).toBe(0);
    expect(sessionContext(sessions, at(280))!.session).toBe(1);
    expect(sessionContext(sessions, at(200))!.session).toBe(1); // exact tie
    expect(sessionContext(sessions, at(200))!.evidence.rule).toBe('SES-03');
  });
  it('181 min from any session is no context', () => {
    expect(sessionContext([mk(0, 100)], at(100) + SESSION_GAP_MS + 60_000)).toBeNull();
    expect(sessionContext([mk(0, 100)], at(100) + SESSION_GAP_MS)!.session).toBe(0);
    expect(sessionContext([], at(0))).toBeNull();
  });
});

describe('design 0013 helpers', () => {
  it('mergeStops keeps the events of both stops in time order', () => {
    const input = expandDay({ google: [{ visit: [0, 10], at: [0, 0] }, { visit: [10, 20], at: [0, 0] }], orders: [{ pickup: 15, delivery: 30 }, { pickup: 5, delivery: 40 }] });
    const tl = buildTimeline(input);
    expect(tl.items.length).toBe(1);
    expect((tl.items[0] as Stop).events.filter((e) => e.kind === 'pickup').map((e) => e.time)).toEqual([at(5), at(15)]);
    const a = { ...(tl.items[0] as Stop), src: 'google' as const, synthetic: false, split: false, events: [{ time: 9, kind: 'pickup' as const, order: 'x', rule: 'EVT-01' as const, confidence: 1, evidence: [] }] };
    const b = { ...a, events: [{ ...a.events[0]!, time: 3, order: 'y' }] };
    mergeStops(a, b);
    expect(a.events.map((e) => e.order)).toEqual(['y', 'x']);
  });

  it('typeOfStop sees EVT-07 events attached from outside the stop range', () => {
    const c = { car: [{ stand: 10 }, { drive: 10, east: 3000 }, { stand: 10 }], carStart: 0, orders: [{ pickup: 14, delivery: 25 }] };
    const tl = buildTimeline(expandDay(c));
    const s = tl.items[0] as Stop;
    expect(s.end).toBeLessThan(at(14));
    expect(s.type.value).toBe('venue');
  });
});

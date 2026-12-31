import { describe, expect, it } from 'vitest';
import { orderEvents } from '../../src/core/doordash';
import { haversineMeters } from '../../src/core/geo';
import type { Item, Stop, Trip } from '../../src/core/items';
import { buildTimeline, checkTimeline } from '../../src/core/segment';
import { at, expandDay, pattern, plane, type DayScenario } from '../helpers/dayScenario';

interface Case extends DayScenario { name: string; expect: string; reviews: string[] }
const files = import.meta.glob('../fixtures/synthetic/EVT-*.json', { eager: true, import: 'default' }) as Record<string, { rule: string; cases: Case[] }>;
const fixture = (file: string, name: string): Case => files[`../fixtures/synthetic/${file}.json`]!.cases.find((c) => c.name.startsWith(name))!;
const build = (c: DayScenario) => buildTimeline(expandDay(c));
const run = (file: string, name: string) => build(fixture(file, name));
const stops = (items: readonly Item[]) => items.filter((i): i is Stop => i.kind === 'stop');
const trips = (items: readonly Item[]) => items.filter((i): i is Trip => i.kind === 'trip');
const reviewsOf = (items: readonly Item[]) => items.flatMap((i) => i.reviews.map((r) => r.rule)).sort();
const near = (p: { lat: number; lng: number }, x: number, y: number) => haversineMeters(p, plane(x, y));

/** SEG-01 and EVT-01: every built timeline is valid and every event in the span is on exactly one stop. */
function assertEvents(c: DayScenario, label: string): void {
  const input = expandDay(c);
  const tl = buildTimeline(input);
  expect(checkTimeline(tl.items), label).toEqual([]);
  const placed = stops(tl.items).flatMap((s) => s.events);
  for (const e of orderEvents(input.orders)) {
    const n = placed.filter((p) => p.order === e.order && p.kind === e.kind).length;
    const out = tl.unattached.some((u) => u.order === e.order && u.kind === e.kind);
    expect(n + (out ? 1 : 0), `${label}: ${e.kind} of ${e.order}`).toBe(1);
    if (out) expect(tl.items.length === 0 || e.time < tl.items[0]!.start || e.time > tl.items[tl.items.length - 1]!.end).toBe(true);
  }
  for (const s of stops(tl.items)) for (const e of s.events) {
    expect(e.evidence.length).toBeGreaterThan(0);
    expect(e.confidence).toBeGreaterThan(0);
    expect(e.confidence).toBeLessThanOrEqual(1);
  }
}

describe('fixtures: pattern, reviews, SEG-01 and EVT-01 on every scenario', () => {
  for (const [path, f] of Object.entries(files)) {
    for (const c of f.cases) {
      it(`${path.split('/').pop()}: ${c.name}`, () => {
        const tl = build(c);
        expect(pattern(tl.items)).toBe(c.expect);
        expect(reviewsOf(tl.items)).toEqual([...c.reviews].sort());
        assertEvents(c, c.name);
      });
    }
  }
});

describe('EVT-01: several orders at one stop', () => {
  it('one visit holds 3 pickups of 2 stores and a delivery, all by time, as venue+customer', () => {
    const s = stops(run('EVT-01-many-orders', 'one visit').items)[0]!;
    expect(s.events.map((e) => e.kind)).toEqual(['pickup', 'pickup', 'pickup', 'delivery']);
    expect(s.events.every((e) => e.rule === 'EVT-01' && e.confidence === 1)).toBe(true);
    expect(s.type.value).toBe('venue+customer');
  });

  it('ends are included: an event at the end of the stop is on it, not on the next', () => {
    const tl = run('EVT-01-many-orders', 'an event at the end');
    expect(tl.items[0]!.end).toBe(at(60));
    expect(stops(tl.items)[0]!.events.map((e) => e.kind)).toEqual(['pickup']);
  });

  it('events outside the data go to unattached, with no review (D-39)', () => {
    const tl = run('EVT-01-many-orders', 'an event before the data');
    expect(tl.unattached).toEqual([{ time: at(-5), kind: 'pickup', order: 'o0' }]);
    expect(reviewsOf(tl.items)).toEqual([]);
  });

  it('no data at all: every event is unattached', () => {
    const tl = build({ orders: [{ pickup: 1, delivery: 2 }] });
    expect(tl.items).toEqual([]);
    expect(tl.unattached.length).toBe(2);
  });
});

describe('EVT-02: an event splits a trip', () => {
  it('SEG-05 tests a split piece between the stops\' positions, not Google\'s activity end (issue #94)', () => {
    const tl = run('EVT-02-split', 'the last piece home');
    const s = stops(tl.items);
    expect(s[1]!.events.map((e) => e.kind)).toEqual(['delivery']);
    expect(s[2]!.events).toEqual([]);
    expect(near(s[2]!.position.value, 6000, 0)).toBeLessThan(5);
    expect(trips(tl.items)[1]!.distance!.value).toBeGreaterThan(2500);
  });
  it('splits a 20 min Google drive at the delivery: a zero-length stop on the track, no review', () => {
    const tl = run('EVT-02-split', 'a delivery in the middle');
    const s = stops(tl.items)[1]!;
    expect([s.start, s.end]).toEqual([at(20), at(20)]);
    expect(near(s.position.value, 3000, 0)).toBeLessThan(5);
    expect(s.position).toMatchObject({ source: 'interpolated', confidence: 0.7 });
    expect(s.events).toMatchObject([{ kind: 'delivery', rule: 'EVT-02', confidence: 0.7 }]);
    expect(s.type.value).toBe('customer');
    expect(trips(tl.items).map((t) => [t.start, t.end])).toEqual([[at(10), at(20)], [at(20), at(30)]]);
    expect(trips(tl.items).every((t) => t.activities.length === 1 && t.mode === 'drive')).toBe(true);
  });

  it('review at 0.5 when the waypoints are 6 min apart, or none, or the event is before the first', () => {
    for (const name of ['waypoints 6 min apart', 'no waypoints', 'the event before the first']) {
      const s = stops(run('EVT-02-split', name).items)[1]!;
      expect(s.reviews.map((r) => r.rule), name).toEqual(['EVT-02']);
      expect(s.confidence, name).toBe(0.5);
      expect(s.events[0]!.confidence, name).toBe(0.5);
    }
    expect(stops(run('EVT-02-split', 'waypoints 6 min apart').items)[1]!.reviews[0]!.question).toMatch(/^The app had to guess where the (pickup|delivery) at \d\d:\d\d was: the recorded points around that time are more than 5 minutes apart\.$/);
    expect(near(stops(run('EVT-02-split', 'waypoints 6 min apart').items)[1]!.position.value, 3100, 0)).toBeLessThan(5);
    expect(near(stops(run('EVT-02-split', 'no waypoints').items)[1]!.position.value, 3000, 0)).toBeLessThan(5);
    expect(near(stops(run('EVT-02-split', 'the event before the first').items)[1]!.position.value, 3000 * (5 / 10.5), 0)).toBeLessThan(5);
  });

  it('the fallbacks lean toward the stops\' positions, not Google\'s activity endpoints (SEG-14, issue #103)', () => {
    expect(near(stops(run('EVT-02-split', 'no waypoints, Google').items)[1]!.position.value, 3000, 0)).toBeLessThan(5);
    expect(near(stops(run('EVT-02-split', 'the event before the first waypoint, Google').items)[1]!.position.value, 3000 * (5 / 10.5), 0)).toBeLessThan(5);
  });

  it('two pickups of one store seconds apart share one split stop at the first time (issue #134)', () => {
    const tl = run('EVT-02-split', 'two pickups of one store 20 s apart');
    const s = stops(tl.items)[1]!;
    expect([s.start, s.end]).toEqual([at(20), at(20)]);
    expect(s.events.map((e) => [e.order, e.rule])).toEqual([['o0', 'EVT-02'], ['o1', 'EVT-02']]);
    expect(s.events[1]!.evidence.map((x) => x.note).join(' ')).toContain('20 s after the stop');
  });

  it('D-107 (4): the statement names every order event of the stop, its time and why the place is a guess', () => {
    // A 20 min Google drive with no recorded points, or with the first one late; the orders are what changes.
    const asked = (orders: DayScenario['orders'], name = 'no waypoints: time fraction') => stops(build({ ...fixture('EVT-02-split', name), orders }).items).flatMap((s) => s.reviews.filter((r) => r.rule === 'EVT-02').map((r) => r.question));
    const few = 'fewer than 2 points were recorded on this trip.';
    expect(asked([{ pickup: 20, delivery: 60, store: 'Taco' }, { pickup: 21, delivery: 61, store: 'Taco' }])[0]).toBe(`The app had to guess where the 2 pickups at 12:20 and 12:21 were: ${few}`);
    expect(asked([{ pickup: 20, delivery: 60, store: 'Taco' }, { pickup: 5, delivery: 20, store: 'Pizza' }])[0]).toBe(`The app had to guess where the pickup and delivery at 12:20 were: ${few}`);
    expect(asked(fixture('EVT-02-split', 'the event before the first waypoint').orders, 'the event before the first waypoint')[0]).toContain(' was: the time is before the first recorded point of this trip.');
  });

  it('events at one instant stay together when a later pickup cannot join the stop before (issue #134)', () => {
    const s = stops(run('EVT-02-split', 'a pickup, then a pickup of the same store and a delivery').items);
    expect(s.slice(1, 3).map((x) => x.events.map((e) => e.order))).toEqual([['o0'], ['o1', 'o2']]);
  });

  it('events at the same instant share one split stop (pickup and delivery: venue+customer)', () => {
    const c = { ...fixture('EVT-02-split', 'a delivery in the middle'), orders: [{ pickup: 5, delivery: 20 }, { pickup: 20, delivery: 40 }] };
    const tl = build(c);
    expect(stops(tl.items)[1]!.events.map((e) => e.kind)).toEqual(['pickup', 'delivery']);
    expect(stops(tl.items)[1]!.type.value).toBe('venue+customer');
    assertEvents(c, 'same instant');
  });

  it('VEN-03: with 3 earlier visits the mid-drive pickup moves to their mean; with 2 it stays interpolated; never an observation', () => {
    const three = run('EVT-02-venue-center', '3 visits');
    const split = stops(three.items).find((s) => s.start === s.end && s.events.some((e) => e.kind === 'pickup'))!;
    expect(near(split.position.value, 1020, 0)).toBeLessThan(2);
    expect(split.position.evidence.map((e) => e.rule)).toContain('VEN-03');
    expect(split.position.source).toBe('interpolated');
    expect(three.registry.venues[0]).toMatchObject({ store: 'Taco', folded: ['o0', 'o1', 'o2'] });
    expect(three.registry.skipped).toMatchObject([{ order: 'o3' }]);
    expect(three.registry.skipped[0]!.reason).toContain('EVT-02');
    const two = run('EVT-02-venue-center', '2 visits');
    const split2 = stops(two.items).find((s) => s.start === s.end && s.events.some((e) => e.kind === 'pickup'))!;
    expect(split2.position.evidence.map((e) => e.rule)).not.toContain('VEN-03');
    expect(near(split2.position.value, 2000, 3000)).toBeLessThan(1500);
    expect(two.registry.venues[0]!.folded).toEqual(['o0', 'o1']);
    // D-51: a second place of the store (2 km away) means no single center; the stop stays interpolated and says why.
    const far = run('EVT-02-venue-center', '3 visits and one 2 km away');
    expect(far.registry.venues.map((v) => v.folded)).toEqual([['o0', 'o1', 'o2'], ['o4']]);
    const split3 = stops(far.items).find((s) => s.start === s.end && s.events.some((e) => e.kind === 'pickup'))!;
    expect(near(split3.position.value, 1020, 0)).toBeGreaterThan(1000);
    expect(split3.position.evidence.find((e) => e.rule === 'VEN-03')?.note).toContain('2 sites');
    // Issue #164: a second place under 1 km away (a Google pin) is the same site; the pickup moves to the main place.
    const pin = run('EVT-02-venue-center', '3 visits and a Google pin 500 m away');
    expect(pin.registry.venues.map((v) => [v.folded, v.site])).toEqual([[['o0', 'o1', 'o2'], 0], [['o4'], 0]]);
    const split4 = stops(pin.items).find((s) => s.start === s.end && s.events.some((e) => e.kind === 'pickup'))!;
    expect(near(split4.position.value, 1020, 0)).toBeLessThan(2);
    expect(split4.position.evidence.map((e) => e.rule)).toContain('VEN-03');
  });
});

describe('EVT-03: an event at a trip edge moves the boundary', () => {
  it('40 s after the start: the stop before ends at the event, the trip keeps its activity', () => {
    const tl = run('EVT-03-edges', '40 s after the start');
    const t = at(10.666667);
    expect(tl.items[0]!.end).toBe(t);
    expect(tl.items[1]!.start).toBe(t);
    expect(tl.items[1]!.end).toBe(at(20));
    expect(trips(tl.items)[0]).toMatchObject({ activities: [0], mode: 'drive' });
    expect(stops(tl.items)[0]!.events.map((e) => [e.kind, e.rule, e.confidence])).toEqual([['pickup', 'EVT-03', 0.9]]);
    expect(stops(tl.items)[0]!.events[0]!.evidence[0]!.rule).toBe('EVT-03');
  });

  it('40 s before the end: the stop after starts at the event', () => {
    const tl = run('EVT-03-edges', '40 s before the end');
    const t = at(19.333333);
    expect(tl.items[1]!.end).toBe(t);
    expect(tl.items[2]!.start).toBe(t);
    expect(stops(tl.items)[1]!.events.map((e) => [e.kind, e.rule])).toEqual([['delivery', 'EVT-03']]);
  });

  it('several events at one end move the boundary to the farthest of them', () => {
    const c = { ...fixture('EVT-03-edges', '40 s after'), orders: [{ pickup: 10.2, delivery: 30 }, { pickup: 10.666667, delivery: 30 }] };
    const tl = build(c);
    expect(tl.items[0]!.end).toBe(at(10.666667));
    expect(stops(tl.items)[0]!.events.length).toBe(2);
    assertEvents(c, 'two at the start');
  });

  it('a clip on a part of a drive gives the clipped time to the stop: the parts still add up to Google\'s total (DIST-05, issue #126)', () => {
    const tl = run('EVT-03-edges', '40 s after a SEG-07 piece starts');
    const ts = trips(tl.items);
    expect(ts.map((t) => [t.start, t.end])).toEqual([[at(0), at(10)], [at(40.666667), at(50)]]);
    expect(ts.every((t) => t.distance!.source === 'activity')).toBe(true);
    expect(ts[0]!.distance!.value + ts[1]!.distance!.value).toBeCloseTo(6000, 0);
    // 2500 m of path each side of the dwell: the car stood through the clip, so the leg after it is the second piece's (issue #135).
    expect(ts[0]!.distance!.value).toBeCloseTo(3000, 0);
    expect(ts[1]!.distance!.value).toBeCloseTo(3000, 0);
  });

  it('90 s after the start, pickup to pickup 300 m: each stop holds its own pickup, so the drive stays (D-42, issue #98)', () => {
    const tl = run('EVT-03-edges', '90 s, pickup to pickup');
    const s = stops(tl.items);
    expect(s[0]!.events.map((e) => [e.order, e.rule])).toEqual([['o0', 'EVT-01']]);
    expect(s[1]).toMatchObject({ start: at(11.5), end: at(11.5) });
    expect(s[1]!.events.map((e) => [e.order, e.rule])).toEqual([['o1', 'EVT-02']]);
    expect(trips(tl.items).map((t) => [t.start, t.end, t.carryInMeters])).toEqual([[at(10), at(11.5), 0], [at(11.5), at(20), 0]]);
  });

  it('90 s after the start, no event at the stop before: split, then joined to the stop by SEG-05, attached by EVT-02', () => {
    const tl = run('EVT-03-edges', '90 s, no event at the stop before');
    const s = stops(tl.items)[0]!;
    expect(s.end).toBe(at(11.5));
    expect(s.events.map((e) => [e.order, e.rule])).toEqual([['o0', 'EVT-02']]);
    expect(s.events[0]!.evidence.map((e) => e.rule)).toEqual(['EVT-02', 'SEG-05']);
    expect(trips(tl.items)[0]!.start).toBe(at(11.5));
    expect(trips(tl.items)[0]!.carryInMeters).toBeGreaterThan(250);
    // VEN-01: an event that reached its stop by EVT-02 is no observation, even at a real stop.
    expect(tl.registry.skipped.map((x) => x.order)).toContain('o0');
  });

  it('90 s after the start, pickup then delivery: the venue-to-customer exception keeps the split', () => {
    const tl = run('EVT-03-edges', '90 s, pickup then delivery');
    expect(stops(tl.items)[1]).toMatchObject({ start: at(11.5), end: at(11.5) });
    expect(stops(tl.items)[1]!.events[0]).toMatchObject({ kind: 'delivery', rule: 'EVT-02' });
  });
});

describe('EVT-07: a dashcam run trip', () => {
  const late = (name: string) => run('EVT-07-late-pickup', name);

  it('a pickup tapped 4 min, and exactly 5 min, after leaving attaches back to the stop: 0.8, no split, no review', () => {
    for (const name of ['pickup 4 min', 'pickup exactly 5 min']) {
      const tl = late(name);
      const s = stops(tl.items)[0]!;
      expect(s.events).toMatchObject([{ kind: 'pickup', rule: 'EVT-07', confidence: 0.8 }]);
      expect(s.events[0]!.evidence[0]!.rule).toBe('EVT-07');
      expect(s.end).toBe(at(10));
      expect(tl.items.length).toBe(3);
      expect(reviewsOf(tl.items)).toEqual([]);
      expect(s.type.value).toBe('venue');
    }
  });

  it('a pickup 6 min after leaving splits at the fix; none from home (never attached to home)', () => {
    for (const name of ['pickup 6 min', 'pickup 4 min after leaving home']) {
      const tl = late(name);
      expect(stops(tl.items)[0]!.events).toEqual([]);
      const split = stops(tl.items)[1]!;
      expect(split.events[0]).toMatchObject({ kind: 'pickup', rule: 'EVT-07' });
      expect(split.position.source).toBe('event_fix');
      expect(split.start).toBe(split.end);
    }
  });

  it('a drive-through pickup soon after a customer splits at the car, never onto the customer stop (issue #113)', () => {
    const tl = late('drive-through pickup');
    const [, customer, window] = stops(tl.items);
    expect(customer!.events.map((e) => e.kind)).toEqual(['delivery']);
    expect(customer!.type.value).toBe('customer');
    expect(window).toMatchObject({ start: at(33.5), end: at(33.5) });
    expect(window!.events).toMatchObject([{ kind: 'pickup', order: 'o1', rule: 'EVT-07', confidence: 0.95 }]);
    expect(near(window!.position.value, 4200, 0)).toBeLessThan(2);
  });

  it('a customer stop takes the late pickup back when the car is still within 150 m, or the stop holds that store', () => {
    expect(stops(late('pickup 24 s after leaving a customer').items)[1]!.events.map((e) => [e.kind, e.rule]))
      .toEqual([['delivery', 'EVT-01'], ['pickup', 'EVT-07']]);
    const s = stops(late('stacked pickup of the same store').items)[1]!;
    expect(s.events.map((e) => [e.kind, e.rule])).toEqual([['delivery', 'EVT-01'], ['pickup', 'EVT-01'], ['pickup', 'EVT-07']]);
  });

  it('once an event has split the trip, a later pickup splits too, however soon', () => {
    const c = { ...fixture('EVT-07-late-pickup', 'pickup 6 min'), orders: [{ pickup: 16, delivery: 25 }, { pickup: 16.5, delivery: 26 }] };
    const tl = build(c);
    expect(stops(tl.items).filter((s) => s.start === s.end).length).toBe(2);
    expect(stops(tl.items)[0]!.events).toEqual([]);
    assertEvents(c, 'later pickups');
  });

  it('a delivery 40 s into a run: EVT-07 split, not EVT-03 (run trips move no boundary)', () => {
    const c = { ...fixture('EVT-07-moving', 'a delivery 3 min'), orders: [{ pickup: 5, delivery: 10.666667 }] };
    const tl = build(c);
    expect(tl.items[0]!.end).toBe(at(10));
    expect(stops(tl.items)[1]!.events[0]!.rule).toBe('EVT-07');
    assertEvents(c, 'near the start');
  });
});

describe('EVT-07: an event while the car moves (critical failure path)', () => {
  it('a delivery 3 min into a drive is split at the nearest fix and reviewed; never attached backward', () => {
    const tl = run('EVT-07-moving', 'a delivery 3 min');
    const s = stops(tl.items)[1]!;
    expect(s).toMatchObject({ start: at(13), end: at(13), confidence: 0.5 });
    expect(s.position.source).toBe('event_fix');
    expect(near(s.position.value, 900, 0)).toBeLessThan(2);
    expect(s.reviews).toMatchObject([{ rule: 'EVT-07' }]);
    expect(s.reviews[0]!.key).toMatchObject({ start: at(13), end: at(13) });
    expect(s.reviews[0]!.question).toBe('You marked the delivery at 12:13 while the car was moving. The app put it where the car was then.');
    expect(s.events).toMatchObject([{ kind: 'delivery', rule: 'EVT-07', confidence: 0.5 }]);
    expect(stops(tl.items)[0]!.events.map((e) => e.kind)).toEqual(['pickup']);
    expect(s.type.value).toBe('customer');
  });

  it('a delivery during a 40 s curb pause splits with no review, at 0.95', () => {
    const s = stops(run('EVT-07-moving', 'a delivery during a 40 s').items)[1]!;
    expect(s.reviews).toEqual([]);
    expect(s).toMatchObject({ confidence: 0.95 });
    expect(s.position.source).toBe('event_fix');
  });

  it('an event in a silence with no fix within 60 s follows EVT-02 over the fixes and Timeline points', () => {
    const tl = run('EVT-07-moving', 'a delivery in a silence');
    const s = stops(tl.items)[1]!;
    expect(s.position.source).toBe('interpolated');
    expect(s.events[0]!.rule).toBe('EVT-02');
    expect(near(s.position.value, 900 + 750 * (1.25 / 2.5), 0)).toBeLessThan(10);
    expect(trips(tl.items).length).toBe(2);
  });
});

describe('EVT-06: close events at different stops', () => {
  it('2 min apart at two stops: the later stop and event drop to 0.5 with a review; same stop or 3 min: none', () => {
    const tl = run('EVT-06-close-events', 'pickups 2 min apart at two stops');
    const later = stops(tl.items)[1]!;
    expect(later.reviews.map((r) => r.rule)).toEqual(['EVT-06', 'SEG-19']); // the scenario's order is delivered where it was picked up
    expect(later.confidence).toBe(0.5);
    expect(later.events.find((e) => e.kind === 'pickup')).toMatchObject({ confidence: 0.5 });
    expect(later.reviews[0]!.question).toBe('Two pickups, at 12:09 and 12:11, are 1.24 mi apart, too far to drive in that time. One of the times may be wrong. The app keeps both stops.');
    const oneMinute = build({ google: [{ visit: [0, 10.1], at: [0, 0] }, { drive: [10.1, 10.9], from: [0, 0], to: [2000, 0] }, { visit: [10.9, 40], at: [2000, 0] }], orders: [{ pickup: 10.1, delivery: 35 }, { pickup: 10.9, delivery: 36 }] });
    expect(stops(oneMinute.items)[1]!.reviews.filter((r) => r.rule === 'EVT-06').map((r) => r.question)).toEqual(['Two pickups, both at 12:10, are 1.24 mi apart, too far to drive in that time. One of the times may be wrong. The app keeps both stops.']);
    expect(stops(tl.items)[0]!.reviews).toEqual([]);
    expect(reviewsOf(run('EVT-06-close-events', 'pickups 2 min apart at one stop').items)).toEqual(['SEG-19']);
    expect(reviewsOf(run('EVT-06-close-events', 'pickups exactly 3 min').items)).toEqual(['SEG-19']);
  });

  it('deliveries 2 min apart at stops 300 m apart (an easy drive, issue #229): evidence only, no review, confidence kept', () => {
    const tl = run('EVT-06-close-events', 'deliveries 2 min apart at stops 300 m');
    expect(reviewsOf(tl.items)).toEqual(['SEG-19']); // one order was delivered where it was picked up
    const d = stops(tl.items)[1]!.events.find((e) => e.kind === 'delivery' && e.evidence.some((x) => x.rule === 'EVT-06'))!;
    expect(d.confidence).toBe(1);
    expect(d.evidence.find((x) => x.rule === 'EVT-06')!.note).toContain('0.19 mi away, 120 s after leaving it (27 s at 25 mph): the move is plausible');
  });
});

describe('SEG-01 and EVT-01 on seeded days with events anywhere', () => {
  // A small seeded generator (mulberry32); randomness lives in the test only.
  const rng = (seed: number) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  it('every built timeline passes checkTimeline and every event in the span is on exactly one stop (200 days)', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const r = rng(seed);
      const pick = (n: number) => Math.floor(r() * n);
      const sc: DayScenario = { car: [], google: [], orders: [], places: [{ kind: 'home', id: 'home', at: [0, 0] }] };
      let t = 0, x = 0;
      if (r() < 0.6) sc.carStart = 0;
      for (let k = 0, n = 2 + pick(5); k < n; k++) {
        const kind = pick(5);
        const len = 4 + pick(20);
        if (kind === 0) { sc.car!.push({ stand: len }); sc.google!.push({ visit: [t, t + len], at: [x, 0] }); t += len; }
        else if (kind === 1) { const d = 1000 + pick(4000), m = 4 + pick(8); sc.car!.push({ drive: m, east: d }); sc.google!.push({ drive: [t, t + m], from: [x, 0], to: [x + d, 0] }); x += d; t += m; }
        else if (kind === 2) { sc.car!.push({ off: len, east: 600 }); x += 600; t += len; }
        else if (kind === 3) { sc.car!.push({ stand: len }); sc.google!.push({ walk: [t + 1, t + 1 + Math.min(len - 2, 6)], from: [x, 0], to: [x + 300, 0] }); t += len; }
        else { sc.google!.push({ drive: [t, t + 12], from: [x, 0], to: [x + 3000, 0] }); x += 3000; t += 12; }
      }
      if (sc.carStart === undefined) sc.car = [];
      for (let k = 0, n = 1 + pick(5); k < n; k++) { const p = pick(t + 20) - 5 + r(); sc.orders!.push({ pickup: p, delivery: p + pick(8) + r() }); }
      assertEvents(sc, `seed ${seed}`);
    }
  });
});

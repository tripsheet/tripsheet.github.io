// EVT-01 to EVT-03, EVT-06 and EVT-07 over the stitched working items (design 0013). Pure.
// Every order event inside the data's span ends up on exactly one stop; trips are split where an event has no stop.
// LOC-07 (design 0065): a gas station stop the user added at a fuel payment splits its drive here too, in the same pass.
import type { ClockPeriod } from './dashcam';
import type { OrderEvent } from './doordash';
import { carAt, distanceText, haversineMeters, placeHolds, type LatLng } from './geo';
import type { AttachedEvent, AttachRule, Evidence, PositionSource, Review, Src, WItem, WStop, WTrip } from './items';
import { addStanding, addVia, clipTrip, footTimes, EVENT_EDGE_MS as EDGE_MS, joinStops, splitTrip, travelMs, type GoogleCtx } from './segment-google';
import { listed, timeIn } from './time';
import { carPoints, pathMeters, pointsIn, type TimedPoint, SHORT_METERS } from './track';

// ---- Numbers (starting values, to check on golden data; design 0013) ----
const MINUTE_MS = 60_000;
/** EVT-07: a pickup this long after leaving the stop before the trip attaches back to it. */
const LATE_PICKUP_MS = 5 * MINUTE_MS;
/** EVT-07: the car is still at the stop before when its fix at the event is this close (SEG-13 a's threshold). */
const STILL_THERE_M = 150;
/** EVT-07, SEG-14 a: the nearest fix must be this close to the event. */
const EVENT_FIX_MS = 60_000;
/** EVT-07: the car is moving at the fix when its step is over this speed (as SEG-11). */
const MOVING_MPS = 2;
/** EVT-02: waypoints farther apart than this ask. */
const WAYPOINT_GAP_MS = 5 * MINUTE_MS;
/** EVT-06: two events of one kind closer than this at different stops are checked for a plausible move. */
const CLOSE_EVENTS_MS = 3 * MINUTE_MS;
/** EVT-02: pickups of one store this close to the first event of a split stop share it (issue #134). */
const SHARE_STOP_MS = 2 * MINUTE_MS;
const REVIEW_CONFIDENCE = 0.5;
const FIX_CONFIDENCE = 0.95;
export const INTERPOLATED_CONFIDENCE = 0.7;
const EVT03_CONFIDENCE = 0.9;
const EVT07_ATTACH_CONFIDENCE = 0.8;
/** LOC-07: an added stop is the user's answer; its place is the payment's. */
const TAP_STOP_CONFIDENCE = 0.9;
const TAP_PLACE_CONFIDENCE = 0.7;
/** LOC-07: an order event or an added stop this close already makes the stop. */
const TAP_NEAR_MS = 2 * MINUTE_MS;

export interface EventCtx extends GoogleCtx {
  periods: readonly ClockPeriod[];
  /** EVT-07: the store of each order, by order id. */
  storeOf: ReadonlyMap<string, string>;
  /** LOC-07: added gas station stops, in time order. */
  taps: readonly { time: number; position: LatLng }[];
}

const ev = (rule: string, note: string): Evidence => ({ rule, note });
const fmtRange = (s: { start: number; end: number }): string => `${new Date(s.start).toISOString()} to ${new Date(s.end).toISOString()}`;

function attach(stop: WStop, e: OrderEvent, rule: AttachRule, confidence: number, note: string): AttachedEvent {
  const a: AttachedEvent = { ...e, rule, confidence, evidence: [ev(rule, note)] };
  stop.events.push(a);
  return a;
}

const lerp = (a: LatLng, b: LatLng, f: number): LatLng => ({ lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f });

function lowerBound(xs: readonly { time: number }[], t: number): number {
  let lo = 0, hi = xs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[mid]!.time < t) lo = mid + 1; else hi = mid; }
  return lo;
}

/** REV-09 (e): the events a statement is about with their times and the verb after them: "pickup at 08:20" was, "2 pickups at 08:20 and 08:21" were. */
function eventsText(evs: readonly OrderEvent[], timeZone: string, near: number): { text: string; was: string } {
  const kinds = ([['pickup', 'pickups'], ['delivery', 'deliveries']] as const).flatMap(([kind, many]) => {
    const n = evs.filter((e) => e.kind === kind).length;
    return n === 0 ? [] : [n === 1 ? kind : `${n} ${many}`];
  });
  const times = [...new Set(evs.map((e) => timeIn(e.time, timeZone, near)))];
  return { text: `${listed(kinds)} at ${listed(times)}`, was: evs.length === 1 ? 'was' : 'were' };
}

/** Events at the same instant, in time order. */
function groupByTime(evs: readonly OrderEvent[]): { time: number; events: OrderEvent[] }[] {
  const groups: { time: number; events: OrderEvent[] }[] = [];
  for (const e of evs) {
    const g = groups[groups.length - 1];
    if (g && g.time === e.time) g.events.push(e); else groups.push({ time: e.time, events: [e] });
  }
  return groups;
}

/**
 * EVT-02 (issue #134): the events at one instant share a split stop; a later instant within 2 min of the stop's first
 * event joins it when every event of both is a pickup of one named store (a double order tapped seconds apart).
 */
function groupClose(evs: readonly OrderEvent[], storeOf: ReadonlyMap<string, string>): { time: number; events: OrderEvent[] }[] {
  const groups: { time: number; events: OrderEvent[] }[] = [];
  const store = (e: OrderEvent): string => (e.kind === 'pickup' ? storeOf.get(e.order) ?? '' : '');
  for (const g of groupByTime(evs)) {
    const prev = groups[groups.length - 1];
    const one = store(g.events[0]!);
    if (prev && g.time - prev.time <= SHARE_STOP_MS && one !== '' && [...prev.events, ...g.events].every((e) => store(e) === one)) prev.events.push(...g.events);
    else groups.push({ time: g.time, events: [...g.events] });
  }
  return groups;
}

/** SEG-05 (issue #417): where a trip left the stop before it and came to the stop after it: a drive at the car's place, a walk at the stop's position. */
const leftFrom = (t: WTrip, s: WStop): LatLng => s.leave ?? (t.mode === 'drive' ? carAt(s) : s.position.value);
const cameTo = (t: WTrip, s: WStop): LatLng => s.arrive ?? (t.mode === 'drive' ? carAt(s) : s.position.value);

interface SplitResult { stop: WStop; rule: 'EVT-02' | 'EVT-07' }

function splitStop(src: Src, t: number, pos: LatLng, source: PositionSource, posConfidence: number, posNote: string,
  rule: 'EVT-02' | 'EVT-07' | 'LOC-07', confidence: number, note: string, review: Omit<Review, 'key'> | null): WStop {
  return {
    kind: 'stop', start: t, end: t, src, synthetic: true, split: true,
    position: { value: pos, confidence: posConfidence, evidence: [ev('SEG-14', posNote)], source },
    type: { value: 'stop', confidence: 0.5, evidence: [], place: null },
    visit: null, halt: null, carryMeters: 0, offer: null, offerPoint: false, personal: null, events: [],
    confidence, evidence: [ev(rule, note)],
    reviews: review ? [{ ...review, key: { start: t, end: t, position: pos } }] : [],
  };
}

/**
 * EVT-02 position: between the bracketing waypoints by time; before the first or after the last, between the end
 * stop's position (SEG-14) and that waypoint; fewer than 2 waypoints, by time fraction. Review in all but the plain case.
 */
export function interpolate(wps: readonly TimedPoint[], t: number, from: LatLng, to: LatLng, t0: number, t1: number): { pos: LatLng; why: string | null; note: string } {
  const frac = (a: number, b: number): number => (b > a ? Math.min(1, Math.max(0, (t - a) / (b - a))) : 0);
  if (wps.length < 2) return { pos: lerp(from, to, frac(t0, t1)), why: 'fewer than 2 points were recorded on this trip', note: 'by time fraction between the end stops' };
  const i = lowerBound(wps, t);
  const next = wps[i], prev = next !== undefined && next.time === t ? next : wps[i - 1];
  if (!prev) return { pos: lerp(from, next!, frac(t0, next!.time)), why: 'the time is before the first recorded point of this trip', note: 'between the start stop and the first waypoint' };
  if (!next) return { pos: lerp(prev, to, frac(prev.time, t1)), why: 'the time is after the last recorded point of this trip', note: 'between the last waypoint and the end stop' };
  if (prev === next) return { pos: { lat: prev.lat, lng: prev.lng }, why: null, note: 'at the waypoint with the event time' };
  const why = next.time - prev.time > WAYPOINT_GAP_MS ? 'the recorded points around that time are more than 5 minutes apart' : null;
  return { pos: lerp(prev, next, frac(prev.time, next.time)), why, note: 'by time between the bracketing waypoints' };
}

/** SEG-19 (issue #566): a stop that holds the pickup and the delivery of one order asks whether a drive is missing; nothing is built or moved. */
export function askOneStopOrders(items: readonly WItem[], timeZone: string): void {
  for (const s of items) {
    if (s.kind !== 'stop') continue;
    const pairs = s.events.flatMap((d) => {
      const p = d.kind === 'delivery' ? s.events.find((x) => x.kind === 'pickup' && x.order === d.order) : undefined;
      return p ? [`picked up at ${timeIn(p.time, timeZone, s.start)} and delivered at ${timeIn(d.time, timeZone, s.start)}`] : [];
    });
    if (pairs.length === 0) continue; // the stop itself is not in doubt, so it keeps its confidence
    s.evidence.push(ev('SEG-19', `${pairs.length} order(s) picked up and delivered at this one stop, with no drive between`));
    s.reviews.push({ rule: 'SEG-19', question: `${pairs.length === 1 ? 'An order was' : 'Orders were'} ${listed([...new Set(pairs)])}, both at this stop, and the app found no drive in between. Did you drive to the customer?`, key: { start: s.start, end: s.end, position: s.position.value } });
  }
}

/**
 * EVT-06: two consecutive events of one kind less than 3 min apart on different stops. Evidence always; a review only when the
 * straight line between the stops at 25 mph (SEG-13 e's city speed) takes longer than the time between the events, so the move is
 * not plausible (issue #229). `finish` calls it once every stop has its final position (VEN-03, VEN-07; issue #450).
 */
export function checkCloseEvents(items: readonly WItem[], timeZone: string): void {
  const placed: { e: AttachedEvent; stop: WStop }[] = [];
  for (const it of items) if (it.kind === 'stop') for (const e of it.events) placed.push({ e, stop: it });
  placed.sort((a, b) => a.e.time - b.e.time);
  const noun = { pickup: 'pickups', delivery: 'deliveries' } as const;
  for (let k = 1; k < placed.length; k++) {
    const a = placed[k - 1]!, b = placed[k]!;
    if (a.e.kind !== b.e.kind || a.stop === b.stop || b.e.time - a.e.time >= CLOSE_EVENTS_MS) continue;
    // The drive starts when the car left the earlier stop, which is before a late tap attached back to it (EVT-02, EVT-07).
    const gap = b.e.time - Math.min(a.e.time, a.stop.end);
    const line = haversineMeters(a.stop.position.value, b.stop.position.value);
    const need = travelMs(a.stop.position.value, b.stop.position.value);
    const plausible = need <= gap;
    b.e.evidence.push(ev('EVT-06', `another ${a.e.kind} ${Math.round((b.e.time - a.e.time) / 1000)} s earlier on a different stop ${distanceText(line)} away, ${Math.round(gap / 1000)} s after leaving it (${Math.round(need / 1000)} s at 25 mph): ${plausible ? 'the move is plausible' : 'too far for the time'}`));
    if (plausible) continue;
    b.e.confidence = Math.min(b.e.confidence, REVIEW_CONFIDENCE);
    b.stop.confidence = Math.min(b.stop.confidence, REVIEW_CONFIDENCE);
    const [from, to] = [a, b].map((x) => timeIn(x.e.time, timeZone, b.stop.start)) as [string, string];
    if (!b.stop.reviews.some((r) => r.rule === 'EVT-06')) b.stop.reviews.push({ rule: 'EVT-06', question: `Two ${noun[b.e.kind]}, ${from === to ? `both at ${from}` : `at ${from} and ${to}`}, are ${distanceText(line)} apart, too far to drive in that time. One of the times may be wrong. The app keeps both stops.`, key: { start: b.stop.start, end: b.stop.end, position: b.stop.position.value } });
  }
}

/**
 * EVT-01 to EVT-03, EVT-07. `items` is the stitched list (SEG-01 holds); the result holds too, because
 * trips are only ever cut with `splitTrip` and `clipTrip`, never repaired afterwards.
 */
export function attachEvents(items: WItem[], ctx: EventCtx): { items: WItem[]; unattached: OrderEvent[] } {
  const unattached: OrderEvent[] = [];
  if (items.length === 0) return { items, unattached: [...ctx.events] };
  const spanStart = items[0]!.start, spanEnd = items[items.length - 1]!.end;
  const home = ctx.places.filter((p) => p.kind === 'home');
  const atHome = (s: WStop): boolean => home.some((h) => placeHolds(h, s.position.value, s.start, s.end));

  // EVT-01: the stop whose range holds the event, ends included; the earlier stop on a shared instant.
  const inside = new Map<number, OrderEvent[]>();
  const ends = items.map((x) => ({ time: x.end }));
  for (const e of ctx.events) {
    if (e.time < spanStart || e.time > spanEnd) { unattached.push(e); continue; }
    let k = lowerBound(ends, e.time);
    // (items are contiguous, so the first item ending at or after the event holds it)
    k = Math.min(k, items.length - 1);
    const it = items[k]!;
    if (it.kind === 'stop') attach(it, e, 'EVT-01', 1, `the event lies in the stop's range, ${fmtRange(it)}`);
    else if (e.time === it.end) attach(items[k + 1] as WStop, e, 'EVT-01', 1, 'the event lies at the start of the stop');
    else { const list = inside.get(k) ?? []; list.push(e); inside.set(k, list); }
  }

  const out: WItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const evs = inside.get(i) ?? [];
    // LOC-07: only a drive the dashcam did not build takes an added stop; inside a camera drive the car was moving.
    const taps = it.kind === 'trip' && it.mode === 'drive' && !it.parts.some((p) => p.source === 'dashcam') ? tapsIn(it, evs) : [];
    if (it.kind === 'stop' || (evs.length === 0 && taps.length === 0)) { out.push(it); continue; }
    const before = out[out.length - 1] as WStop;
    const after = items[i + 1] as WStop;
    if (it.parts.some((p) => p.source === 'dashcam')) runTrip(it, evs, before, after, out);
    else if (otherTrip(it, evs, taps, before, after, out)) i++;
  }

  for (const it of out) if (it.kind === 'stop') it.events.sort((a, b) => a.time - b.time);
  return { items: out, unattached };

  function awayFromEnds(time: number, start: number, end: number): boolean { return time - start > TAP_NEAR_MS && end - time > TAP_NEAR_MS; }

  /** LOC-07 (h): the added stops of a trip, over 2 min from both end stops; one per moment, none next to an order event (its stop takes the answer). */
  function tapsIn(trip: WTrip, evs: readonly OrderEvent[]): { time: number; position: LatLng }[] {
    const out: { time: number; position: LatLng }[] = [];
    let k = lowerBound(ctx.taps, trip.start + 1);
    for (; k < ctx.taps.length && ctx.taps[k]!.time < trip.end; k++) {
      const t = ctx.taps[k]!;
      const last = out[out.length - 1];
      if (!awayFromEnds(t.time, trip.start, trip.end) || (last !== undefined && t.time - last.time <= TAP_NEAR_MS) || evs.some((e) => Math.abs(e.time - t.time) <= TAP_NEAR_MS)) continue;
      out.push(t);
    }
    return out;
  }

  // ---- EVT-07: a trip built from a dashcam run; no boundary moves, no SEG-05 join ----
  function runTrip(trip: WTrip, evs: readonly OrderEvent[], before: WStop, after: WStop, sink: WItem[]): void {
    let split = false;
    const stops: WStop[] = [];
    // Issue #113: the stop before is a customer's, not the store, when it holds a delivery and no pickup of the store.
    const held = [...before.events];
    const store = (e: OrderEvent): string => ctx.storeOf.get(e.order) ?? '';
    const customerOnly = (e: OrderEvent): boolean => held.some((h) => h.kind === 'delivery')
      && !held.some((h) => h.kind === 'pickup' && store(h) !== '' && store(h) === store(e));
    const stillThere = (t: number): boolean => {
      const f = nearestFix(trip, t);
      return f !== null && f.diff <= EVENT_FIX_MS && haversineMeters(f.fix, before.position.value) <= STILL_THERE_M;
    };
    for (const g of groupByTime(evs)) {
      let rest = g.events;
      // A pickup tapped soon after leaving a stop that is not home attaches back to it, while the trip is unsplit,
      // unless that stop is a customer's and the car has already left it (a drive-through pickup, issue #113).
      if (!split && !atHome(before)) {
        const late = rest.filter((e) => e.kind === 'pickup' && e.time - trip.start <= LATE_PICKUP_MS
          && (!customerOnly(e) || stillThere(e.time)));
        for (const e of late) {
          const min = ((e.time - trip.start) / MINUTE_MS).toFixed(1);
          attach(before, e, 'EVT-07', EVT07_ATTACH_CONFIDENCE, `a pickup tapped ${min} min after leaving the stop (${fmtRange(before)})`);
        }
        rest = rest.filter((e) => !late.includes(e));
      }
      if (rest.length === 0) continue;
      split = true;
      const { stop, rule } = runSplit(trip, g.time, rest, before, after);
      for (const e of rest) attach(stop, e, rule, stop.confidence, stop.evidence[0]!.note);
      stops.push(stop);
    }
    let local: WItem[] = [trip];
    for (const s of stops) local = splitTrip(local, local.length - 1, s) as WItem[];
    sink.push(...local);
  }

  /** EVT-07 split at the car's fix nearest the event; with no fix within 60 s, EVT-02 over the fixes and Timeline points. */
  function runSplit(trip: WTrip, t: number, evs: readonly OrderEvent[], before: WStop, after: WStop): SplitResult {
    const best = nearestFix(trip, t);
    const waypoints: TimedPoint[] = [];
    for (const part of trip.parts) {
      if (part.source === 'timeline') waypoints.push(...pointsIn(ctx.facts.points, part.start, part.end));
      else waypoints.push(...ctx.periods[part.period]!.fixes.slice(part.first, part.last + 1));
    }
    if (best && best.diff <= EVENT_FIX_MS) {
      const pos = { lat: best.fix.lat, lng: best.fix.lng };
      const note = `the car's fix nearest the event, ${Math.round(best.diff / 1000)} s away`;
      const stop = splitStop(trip.src, t, pos, 'event_fix', FIX_CONFIDENCE, note, 'EVT-07', best.moving ? REVIEW_CONFIDENCE : FIX_CONFIDENCE,
        best.moving ? 'an order event while the car was moving: split at the nearest fix' : 'an order event while the car stood: split at the nearest fix',
        best.moving ? { rule: 'EVT-07', question: `You marked the ${eventsText(evs, ctx.timeZone, t).text} while the car was moving. The app put it where the car was then.` } : null);
      return { stop, rule: 'EVT-07' };
    }
    waypoints.sort((a, b) => a.time - b.time);
    return { stop: evt02Stop(trip, t, evs, waypoints, before, after), rule: 'EVT-02' };
  }

  /** SEG-14 a: the run's fix nearest `t`, and whether the car was moving there (its step over 2 m/s). */
  function nearestFix(trip: WTrip, t: number): { fix: TimedPoint; diff: number; moving: boolean } | null {
    let best: { fix: TimedPoint; diff: number; moving: boolean } | null = null;
    for (const part of trip.parts) {
      if (part.source === 'timeline') continue;
      const slice = ctx.periods[part.period]!.fixes.slice(part.first, part.last + 1);
      if (slice.length === 0) continue;
      let k = Math.min(slice.length - 1, lowerBound(slice, t));
      if (k > 0 && Math.abs(slice[k - 1]!.time - t) <= Math.abs(slice[k]!.time - t)) k--;
      const diff = Math.abs(slice[k]!.time - t);
      if (best && best.diff <= diff) continue;
      const other = slice[k - 1] ?? slice[k + 1];
      const dt = other ? Math.abs(slice[k]!.time - other.time) / 1000 : 0;
      best = { fix: slice[k]!, diff, moving: other !== undefined && dt > 0 && haversineMeters(slice[k]!, other) / dt > MOVING_MPS };
    }
    return best;
  }

  // SEG-14: the fallbacks lean toward the bracketing stops' positions, not Google's activity endpoints (issue #103).
  function evt02Stop(trip: WTrip, t: number, evs: readonly OrderEvent[], waypoints: readonly TimedPoint[], before: WStop, after: WStop): WStop {
    // SEG-19: such a drive often starts and ends at one place, so a time outside its points away from there takes the nearest of them, never the way back to that place.
    const far = trip.left === 'visit' ? waypoints.filter((w) => haversineMeters(w, trip.from) > SHORT_METERS) : [];
    const guess = interpolate(waypoints, t, leftFrom(trip, before), cameTo(trip, after), trip.start, trip.end);
    const near = far.length === 0 ? undefined : t <= far[0]!.time ? far[0]! : t >= far.at(-1)!.time ? far.at(-1)! : undefined;
    const p = near ? { pos: { lat: near.lat, lng: near.lng }, why: near.time === t ? null : 'no point was recorded at that time, only one shortly before or after', note: 'at the nearest recorded point away from the stop' } : guess;
    const about = eventsText(evs, ctx.timeZone, t);
    const stop = splitStop(trip.src, t, p.pos, 'interpolated', p.why ? REVIEW_CONFIDENCE : INTERPOLATED_CONFIDENCE, `${p.note} (${waypoints.length} waypoints)`,
      'EVT-02', p.why ? REVIEW_CONFIDENCE : INTERPOLATED_CONFIDENCE, `an order event inside a trip: split ${p.note}`,
      p.why ? { rule: 'EVT-02', question: `The app had to guess where the ${about.text} ${about.was}: ${p.why}.` } : null);
    // Issue #461: the points of a walk say where the driver was; the car's place comes from the other points, else from the straight line.
    const own = carPoints({ start: trip.start, end: trip.end, foot: footTimes(ctx.facts, trip) }, waypoints);
    if (own.length < waypoints.length) {
      stop.car = interpolate(own, t, leftFrom(trip, before), cameTo(trip, after), trip.start, trip.end).pos;
      stop.evidence.push(ev('EVT-02', `Google shows a movement without the car here, so ${waypoints.length - own.length} of the points are not the car's: the car's place is ${own.length > 0 ? 'read from the others' : 'on the straight line of the drive'}, by time`));
    }
    return stop;
  }

  // ---- EVT-03 and EVT-02: any other trip. Returns true when it joined the stop after it. ----
  function otherTrip(trip: WTrip, evs: readonly OrderEvent[], taps: readonly { time: number; position: LatLng }[], before: WStop, after: WStop, sink: WItem[]): boolean {
    const atStart: OrderEvent[] = [], atEnd: OrderEvent[] = [], rest: OrderEvent[] = [];
    for (const e of evs) {
      const dS = e.time - trip.start, dE = trip.end - e.time;
      if (dS <= EDGE_MS && dS <= dE) atStart.push(e);
      else if (dE <= EDGE_MS) atEnd.push(e);
      else rest.push(e);
    }
    // EVT-03: the boundary moves to the farthest event at that end. A trip measured whole keeps its distance; a part of
    // a drive (DIST-05 parent) gives the clipped time to the stop, so it carries no share of a DIST-01 total (issue #126).
    let start = trip.start, end = trip.end;
    if (atStart.length > 0) {
      start = Math.max(...atStart.map((e) => e.time));
      for (const e of atStart) attach(before, e, 'EVT-03', EVT03_CONFIDENCE, `the event is ${Math.round((e.time - trip.start) / 1000)} s after the trip starts: the stop ends at ${new Date(start).toISOString()}`);
      before.end = start;
    }
    if (atEnd.length > 0) {
      end = Math.min(...atEnd.map((e) => e.time));
      for (const e of atEnd) attach(after, e, 'EVT-03', EVT03_CONFIDENCE, `the event is ${Math.round((trip.end - e.time) / 1000)} s before the trip ends: the stop starts at ${new Date(end).toISOString()}`);
      after.start = end;
    }
    let t2 = trip;
    if (start !== trip.start || end !== trip.end) {
      t2 = clipTrip(trip, start, end); t2.reviews = [...trip.reviews];
      if (trip.whole) addStanding(trip.whole, { start: trip.start, end: start }, { start: end, end: trip.end });
    }
    // LOC-07: an added stop left outside the drive by EVT-03's boundary move adds nothing.
    const added = taps.filter((t) => awayFromEnds(t.time, start, end));
    if (rest.length === 0 && added.length === 0) { sink.push(t2); return false; }

    // EVT-02: a zero-length stop at each remaining instant; close pickups of one store share it (issue #134).
    const wps = pointsIn(ctx.facts.points, trip.start, trip.end);
    const stops = groupClose(rest, ctx.storeOf).map((g) => {
      const stop = evt02Stop(trip, g.time, g.events, wps, before, after);
      for (const e of g.events) {
        const a = attach(stop, e, 'EVT-02', stop.confidence, stop.evidence[0]!.note);
        if (e.time !== g.time) a.evidence.push(ev('EVT-02', `a pickup of the same store ${Math.round((e.time - g.time) / 1000)} s after the stop's first event: one stop`));
      }
      return stop;
    });
    const fuel = new Set(added.map((t) => splitStop(trip.src, t.time, t.position, 'fuel_tap', TAP_PLACE_CONFIDENCE, "the place of your fuel payment (Google Pay)",
      'LOC-07', TAP_STOP_CONFIDENCE, 'a gas station stop you added at a fuel payment inside this drive', null)));
    stops.push(...fuel);
    stops.sort((a, b) => a.start - b.start);
    let local: WItem[] = [t2];
    for (const s of stops) local = splitTrip(local, local.length - 1, s) as WItem[];
    // DIST-05: the drive's distance is shared along the path through the added stop.
    for (const p of local) if (p.kind === 'trip' && p.whole) { for (const s of fuel) addVia(p.whole, { time: s.start, p: s.position.value }); break; }
    // SEG-05: each piece is measured on its waypoint path (its start stop, waypoints inside, its end stop; SEG-14),
    // then joins like any short movement.
    local.forEach((p, k) => {
      if (p.kind !== 'trip') return;
      const s = (k === 0 ? before : local[k - 1]) as WStop, e = (k === local.length - 1 ? after : local[k + 1]) as WStop;
      p.meters = pathMeters([leftFrom(p, s), ...pointsIn(ctx.facts.points, p.start, p.end), cameTo(p, e)]);
    });
    const join = (s: WStop): void => {
      // LOC-07: a stop the user added is never absorbed as short movement, nor does it absorb.
      const before = sink[sink.length - 2];
      if (s.position.source === 'fuel_tap' || (before?.kind === 'stop' && before.position.source === 'fuel_tap')) { sink.push(s); return; }
      joinStops(ctx, sink, s);
      const top = sink[sink.length - 1]!;
      if (top === s || top.kind !== 'stop') return;
      for (const e of top.events) if (e.rule === 'EVT-02') e.evidence.push(ev('SEG-05', 'the stop was made by this event and joined a stop as short movement'));
    };
    sink.push(local[0]!);
    for (let k = 1; k < local.length; k += 2) { join(local[k] as WStop); sink.push(local[k + 1]!); }
    join(after);
    return true;
  }
}

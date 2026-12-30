// Trip classification (design 0015; rules CLS-01 to CLS-14, FLX-01 to FLX-03, CAN-01 to CAN-05, CAN-07, REV-01 to REV-04).
// Pure: no DOM, network, storage, clock or randomness. Times are epoch ms UTC; distances meters.
import type { DistCtx } from './distance';
import { CATEGORY_NAMES, categoryButton, categoryWords } from './answer-words';
import { orderEvents, type Order, type OrderEvent } from './doordash';
import { distanceText, haversineMeters, placeHolds, type LatLng } from './geo';
import type { Category } from './golden';
import { keptKeyMatches, contradiction, plainMeters, type PickedVenue, type AskRule, type Evidence, type Item, type KnownPlace, type LikelyAnswer, type Review, type Stop, type Trip, type TripChain, type DoorDashText, type Offer } from './items';
import type { GasYes } from './places';
import { sessionContext, SESSION_GAP_MS, type Session } from './sessions';
import { rangeIn } from './time';
import type { TimeRange } from './timeline';
import { pointsIn, type TimedPoint } from './track';
import { venuesNear, type Registry } from './venues';

// ---- Numbers (starting values, to check on golden data; design 0015, section 4) ----
const MINUTE_MS = 60_000;
/** Anchors, CLS-14 b, CAN-01, CAN-05: an order event this close to a stop is "on" it. */
const EVENT_NEAR_MS = 2 * MINUTE_MS;
/** CLS-07, CLS-08, CAN-03, CAN-05. */
const NEAR_EVENT_MS = 180 * MINUTE_MS;
/** CLS-07, CAN-01, CAN-02: events this close on both sides explain a stop or a trip. */
const BRACKET_MS = 15 * MINUTE_MS;
/** CLS-07: a cancelled-order trip is shorter than this. */
const CANCEL_TRIP_MS = 20 * MINUTE_MS;
/** CAN-04, CLS-03 exception. */
const DETOUR_RATIO = 2.0;
const DETOUR_EXTRA_M = 1000;
const DETOUR_MIN_LINE_M = 100;
/** CAN-04, REV-03. */
const LARGE_DETOUR_RATIO = 2.5;
/** CAN-04 (design 0054, D-76): an offer explains a detour when the turn comes at most 15 min after the text; the text may come up to 60 s before the trip. Starting values, checked on golden data. */
const OFFER_TURN_MS = 15 * MINUTE_MS;
const OFFER_EDGE_MS = 60_000;
/** CAN-07 (b): a window is short when its span is under this (and it has no detour). */
const SHORT_SPAN_MS = 60 * MINUTE_MS;
/** CAN-05. */
const LONG_STOP_MS = 120 * MINUTE_MS;
/** REV-02. */
const LONG_DRIVE_MS = 90 * MINUTE_MS;
/** CLS-13, LOC-04 d. */
const ANSWER_MS = 2 * MINUTE_MS;
const ANSWER_M = 200;
/** CAN-06: a cancel or removed text is evidence on a review overlapping this long before it. */
export const CANCEL_EVIDENCE_MS = 60 * MINUTE_MS;
/**
 * CLS-13: an answer matches a drive when its start and end each lie within 2 min of the drive's (SEG-12 uses the same tolerance). An answer that
 * starts or ends exactly at an offer inside the drive was given on a part EVT-08 cut there, so it never matches the whole drive (issue #487).
 */
export const answerMatches = (a: TimeRange, t: TimeRange & { offerTimes?: readonly number[] }): boolean => Math.abs(t.start - a.start) <= ANSWER_MS && Math.abs(t.end - a.end) <= ANSWER_MS
  && t.offerTimes?.some((o) => t.start < o && o < t.end && (o === a.start || o === a.end)) !== true;
/**
 * CLS-13: for each answer, the index in `drives` (sorted by start) of the drive it applies to: of the drives it matches, the one with the
 * smallest total offset (the first on a tie); -1 when it matches none. `applyAnswers`, the day view and the queue's lost answers all use this.
 */
export function answerTargets(answers: readonly TimeRange[], drives: readonly TimeRange[]): number[] {
  const starts = drives.map((d) => d.start);
  return answers.map((a) => {
    let hit = -1, best = Infinity;
    for (let x = lowerBound(starts, a.start - ANSWER_MS); x < drives.length && drives[x]!.start <= a.start + ANSWER_MS; x++) {
      const off = Math.abs(drives[x]!.start - a.start) + Math.abs(drives[x]!.end - a.end);
      if (answerMatches(a, drives[x]!) && off < best) { hit = x; best = off; }
    }
    return hit;
  });
}
/** FLX-02. */
const FLEX_SHORT_STOP_MS = 10 * MINUTE_MS;
const FLEX_MIN_STOPS = 3;
const M_PER_DEG = 111_195;

const SURE = 0.9;
const CONFIDENT_PERSONAL = 0.8;
const WEAK = 0.7;
const IN_REVIEW = 0.5;

// ---- Types (design 0015, section 4) ----
export interface FlexBlock {
  /** Item indices of F and L. */
  first: number; last: number;
  /** F.start .. L.end (what SES-04 reads). */
  start: number; end: number;
  evidence: Evidence[];
}
/** `keptFacts`: REV-07's kept facts, `order:<SRC-04 id>` each. */
export interface CategoryAnswer extends TimeRange { category: Category; keptFacts?: string[]; /** CAN-07 (d), VEN-06: only with `cancelled_order`. */ venue?: PickedVenue }
export interface ClassifyInput {
  /** The user's time zone, for the times in questions (REV-09). */
  timeZone: string;
  items: readonly Item[];
  orders: readonly Order[];
  sessions: readonly Session[];
  places: readonly KnownPlace[];
  registry: Registry;
  blocks: readonly FlexBlock[];
  gas: readonly GasYes[];
  answers: readonly CategoryAnswer[];
  points: Pick<DistCtx, 'facts' | 'periods'>;
  /** CAN-06: the texts that are information only; [] when there are none. */
  info: readonly DoorDashText[];
  /** EVT-08 a: the paired offers, read by CAN-04 (design 0054); [] when there are none. */
  offers: readonly Offer[];
  /** CAN-07 (d): the `kept` answers with rule CAN-07; [] when there are none. */
  kept: readonly StopAnswer[];
  /** CAN-07 (b), (e), SES-02: what `personalBreaks` decided; read here, never worked out again. */
  splits: PersonalSplits;
}

const ev = (rule: string, note: string): Evidence => ({ rule, note });
/** REV-07 (a): answers that an order in hand contradicts (D-26). */
const NOT_BUSINESS: readonly Category[] = ['personal', 'commute_to_dash', 'commute_from_dash', 'commute_to_flex', 'commute_from_flex', 'commute_accepted'];

export function lowerBound(xs: readonly number[], t: number): number {
  let lo = 0, hi = xs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[mid]! < t) lo = mid + 1; else hi = mid; }
  return lo;
}
export function upperBound(xs: readonly number[], t: number): number {
  let lo = 0, hi = xs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[mid]! <= t) lo = mid + 1; else hi = mid; }
  return lo;
}

// ---- FLX-01 ----
/** FLX-01: blocks from the user's marks. A stop is inside a mark when at least half its time is (a zero-length stop: its instant). */
export function flexBlocks(items: readonly Item[], marks: readonly TimeRange[]): FlexBlock[] {
  const sorted = [...marks].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number; n: number }[] = [];
  for (const m of sorted) {
    const last = merged[merged.length - 1];
    if (last && m.start < last.end) { last.end = Math.max(last.end, m.end); last.n++; } else merged.push({ start: m.start, end: m.end, n: 1 });
  }
  const blocks: FlexBlock[] = [];
  for (const m of merged) {
    let first = -1, last = -1;
    items.forEach((it, i) => {
      if (it.kind !== 'stop') return;
      const d = it.end - it.start;
      const inside = d === 0 ? it.start >= m.start && it.start <= m.end : (Math.min(it.end, m.end) - Math.max(it.start, m.start)) * 2 >= d;
      if (!inside) return;
      if (first < 0) first = i;
      last = i;
    });
    if (first < 0) continue; // FLX-01: a mark with no stop makes no block
    blocks.push({
      first, last, start: items[first]!.start, end: items[last]!.end,
      evidence: [ev('FLX-01', `${m.n} mark(s) from ${new Date(m.start).toISOString()} to ${new Date(m.end).toISOString()}; the block runs from the first to the last stop inside`)],
    });
  }
  return blocks;
}

// ---- classify ----
// ---- Chains (Conventions) ----
export interface Chain { from: number | null; to: number | null; trips: number[] }
export interface AnchorFlags { home: boolean[]; hasEv: boolean[]; blockOf: number[] }

/** Conventions: which stops are homes, hold or sit next to an order event, or belong to a Flex block. An offer point (EVT-08 c) is none of them. */
export function anchorFlags(items: readonly Item[], orders: readonly Order[], places: readonly KnownPlace[], blocks: readonly FlexBlock[]): AnchorFlags {
  const times = orderEvents(orders).map((e) => e.time);
  const homes = places.filter((p) => p.kind === 'home');
  const home: boolean[] = new Array(items.length).fill(false);
  const hasEv: boolean[] = new Array(items.length).fill(false);
  const blockOf: number[] = new Array(items.length).fill(-1);
  blocks.forEach((b, bi) => { for (let i = b.first; i <= b.last; i++) blockOf[i] = bi; });
  items.forEach((it, i) => {
    if (it.kind !== 'stop' || it.offerPoint) return;
    home[i] = homes.some((h) => placeHolds(h, it.position.value, it.start, it.end)); // LOC-01: a home during the stop
    const j = lowerBound(times, it.start - EVENT_NEAR_MS);
    hasEv[i] = it.events.length > 0 || (j < times.length && times[j]! <= it.end + EVENT_NEAR_MS);
  });
  return { home, hasEv, blockOf };
}

/** Conventions: the consecutive trips between two anchors; an offer point is passed through, never an end of a chain. */
export function chainsOf(items: readonly Item[], flags: AnchorFlags): Chain[] {
  const chains: Chain[] = [];
  let from: number | null = null, trips: number[] = [];
  items.forEach((it, i) => {
    if (it.kind === 'trip') { trips.push(i); return; }
    if (flags.home[i] || flags.hasEv[i] || flags.blockOf[i]! >= 0) {
      if (trips.length > 0) chains.push({ from, to: i, trips });
      from = i; trips = [];
    }
  });
  if (trips.length > 0) chains.push({ from, to: null, trips });
  return chains;
}

// ---- CAN-07 (design 0050): an unexplained stop during a dash ----
/** LOC-04 d: the gas station answer that matches a stop (start and end within 2 min, position within 200 m). */
export const gasAnswerAt = (gas: readonly GasYes[], it: Stop): GasYes | null =>
  gas.find((g) => Math.abs(g.start - it.start) <= ANSWER_MS && Math.abs(g.end - it.end) <= ANSWER_MS && haversineMeters(g.position, it.position.value) <= ANSWER_M) ?? null;

/** CAN-07 (d): a `kept` answer with rule CAN-07 (REV-08's key: the stop's start, end and position); `waiting`: "Waiting for the next order" (Q2 b), `cancelled`: "Cancelled order" where no drive leads in (g), else "Personal stop". `split`: whether "Personal stop" split the dash by its button (h); absent on answers saved before design 0082. */
export interface StopAnswer extends TimeRange { position?: LatLng; waiting?: true; cancelled?: true; split?: boolean }
const isPersonalStop = (a: StopAnswer | undefined): boolean => a !== undefined && a.waiting !== true && a.cancelled !== true;
export const stopKey = (it: Stop): StopAnswer => ({ start: it.start, end: it.end, position: it.position.value });
const answerOf = (kept: readonly StopAnswer[], it: Stop): StopAnswer | undefined => kept.find((k) => keptKeyMatches(k, stopKey(it)));

/** CAN-07 (b): the window of an unexplained stop, from A's last order event to B's first. */
export interface StopWindow {
  stop: number; a: number; b: number;
  from: number; to: number; fromKind: OrderEvent['kind']; toKind: OrderEvent['kind'];
  /** Item indices of the drive trips between A and B. */
  trips: number[];
  /** Sum of their distances without the road map (DIST-12); null when one has none. `mapped`: the map measures one of them. */
  mapped: boolean; path: number | null; line: number; ratio: number | null;
  /** CAN-04's values. */
  detour: boolean;
  /** Not short: the span is 1 h or more, or a detour. */
  long: boolean;
  /** An order in hand on arrival at the stop (design 0050 Q3). */
  inHand: boolean;
}
interface WinCtx { items: readonly Item[]; evs: readonly OrderEvent[]; times: readonly number[]; hasEv: readonly boolean[]; orders: readonly Order[] }

/** FLX-03 reading: the first and last order event on a stop or within 2 min of it. */
function eventSpanAt(c: WinCtx, i: number): { first: number; last: number } | null {
  const it = c.items[i] as Stop;
  const t = [...it.events.map((e) => e.time), ...c.times.slice(lowerBound(c.times, it.start - EVENT_NEAR_MS), upperBound(c.times, it.end + EVENT_NEAR_MS))];
  return t.length === 0 ? null : { first: Math.min(...t), last: Math.max(...t) };
}

/** CAN-07 (b): A is the last stop before `i` holding an order event, B the first after it; null when either is missing. */
function windowAt(c: WinCtx, i: number): StopWindow | null {
  const { items } = c;
  let a = i - 1, b = i + 1;
  while (a >= 0 && !(items[a]!.kind === 'stop' && c.hasEv[a])) a--;
  while (b < items.length && !(items[b]!.kind === 'stop' && c.hasEv[b])) b++;
  if (a < 0 || b >= items.length) return null;
  const sa = eventSpanAt(c, a), sb = eventSpanAt(c, b);
  if (sa === null || sb === null) return null;
  const trips: number[] = [];
  let path: number | null = 0, mapped = false;
  for (let k = a + 1; k < b; k++) {
    const t = items[k]!;
    if (t.kind !== 'trip' || t.mode !== 'drive') continue;
    trips.push(k);
    path = path === null || t.distance === null ? null : path + plainMeters(t.distance);
    mapped ||= t.distance?.map !== undefined;
  }
  const line = haversineMeters((items[a] as Stop).position.value, (items[b] as Stop).position.value);
  const detour = path !== null && isDetour(line, path);
  const kindAt = (t: number): OrderEvent['kind'] => c.evs[lowerBound(c.times, t)]?.kind ?? 'delivery';
  const arrival = items[i]!.start;
  return {
    stop: i, a, b, from: sa.last, to: sb.first, fromKind: kindAt(sa.last), toKind: kindAt(sb.first), trips, path, mapped, line,
    ratio: path !== null && line > 0 ? path / line : null, detour,
    // CAN-07 (b): an unknown path cannot rule a detour out, so the window counts as long and the stop is asked (CLAUDE.md rule 5).
    long: sb.first - sa.last >= SHORT_SPAN_MS || detour || path === null,
    inHand: c.orders.some((o) => o.pickup < arrival && arrival < o.delivery),
  };
}

/** CAN-07 (b), Q5 (b, Kirill 2026-12-18): CAN-04's values, with a straight line under 100 m counted as 100 m, so a loop out and back is a detour. */
const isDetour = (line: number, path: number): boolean => {
  const l = Math.max(line, DETOUR_MIN_LINE_M);
  return path > DETOUR_RATIO * l && path > l + DETOUR_EXTRA_M;
};

/** CAN-07 (a), the part that does not read categories: no event, no home, no labeled place, no Flex block, a drive trip in, no offer point. */
function unexplainedShape(items: readonly Item[], flags: AnchorFlags, places: readonly KnownPlace[], i: number): boolean {
  const it = items[i]!, into = items[i - 1];
  if (it.kind !== 'stop' || it.offerPoint || i < 2 || into?.kind !== 'trip' || into.mode !== 'drive') return false;
  return !flags.hasEv[i] && !flags.home[i] && flags.blockOf[i]! < 0
    && !places.some((p) => p.kind === 'place' && placeHolds(p, it.position.value, it.start, it.end));
}

/** What CAN-01, CAN-02 and CAN-05 read. */
interface AskCtx { items: readonly Item[]; times: readonly number[]; flags: AnchorFlags; places: readonly KnownPlace[]; registry: Registry; sessions: readonly Session[] }
const between = (times: readonly number[], a: number, b: number): boolean => { const i = lowerBound(times, a); return i < times.length && times[i]! <= b; };
const nearWork = (places: readonly KnownPlace[], p: LatLng): boolean => places.some((k) => k.kind === 'place' && k.tag === 'work' && haversineMeters(k.center, p) <= k.reach);

/** CAN-01, CAN-02, CAN-05: the rule that asks about a stop CAN-07 (a) does not cover (the caller checks that), or null. `given`: the stop has a "Personal stop" answer, so inside a session it stays one of these stops where the rules would not ask (CAN-07 g, h). */
function asksAt({ items, times, flags: { home, hasEv }, places, registry, sessions }: AskCtx, i: number, given: boolean): AskRule | null {
  const it = items[i]!;
  if (it.kind !== 'stop' || it.offerPoint || hasEv[i]) return null; // EVT-08 c: never an offer point
  const pos = it.position.value;
  const long = it.end - it.start > LONG_STOP_MS;
  const inSession = sessions.some((s) => s.start <= it.end && it.start <= s.end);
  if (home[i] || (!long && !inSession)) return null; // CAN-03: never at home
  const venues = venuesNear(registry, pos).length > 0;
  // CAN-05: a stop over 2 h near a venue is not a venue stop.
  if (long && venues) {
    const side = (before: boolean): boolean => {
      const t = times[before ? upperBound(times, it.start) - 1 : lowerBound(times, it.end)];
      if (t === undefined || (before ? it.start - t : t - it.end) > NEAR_EVENT_MS) return true;
      for (let j = i + (before ? -1 : 1); j >= 0 && j < items.length; j += before ? -1 : 1) {
        if (items[j]!.kind === 'stop' && home[j] && (before ? items[j]!.start >= t : items[j]!.end <= t)) return true;
        if (before ? items[j]!.end <= t : items[j]!.start >= t) break;
      }
      return false;
    };
    return side(true) && side(false) && !(given && inSession) ? null : 'CAN-05';
  }
  // CAN-01, CAN-02: a stop during a session with no order event on or near it.
  if (!inSession || (!given && ((nearWork(places, pos) && !between(times, it.start - NEAR_EVENT_MS, it.end + NEAR_EVENT_MS))
    || (between(times, it.start - BRACKET_MS, it.start) && between(times, it.end, it.end + BRACKET_MS))))) return null;
  return venues ? 'CAN-01' : 'CAN-02';
}

/** CAN-07 (b), (e): decided once, on the final distances of the run without splits, so the question, the button "Personal stop" and the split agree (issue #455). */
export interface PersonalSplits {
  /** SES-02: the arrival times of the stops that break the orders. */
  breaks: readonly number[];
  /** By the stop's arrival, the window of every stop with the shape of CAN-07 (a) and of every stop in `outside`. */
  windows: ReadonlyMap<number, StopWindow>;
  /**
   * CAN-07 (g): by arrival, the stops CAN-01, CAN-02 or CAN-05 would ask about where that answer splits the dash, given or not. `own`: the
   * drive in lies inside the session, so the stop is CAN-07 (a)'s unless FLX-03 names that drive; `classify`, which knows its category, tells.
   */
  outside: ReadonlyMap<number, { rule: AskRule; own: boolean }>;
  /** CAN-07 (h): by arrival, the stops where "Personal stop" splits the dash, given or not. */
  would: ReadonlySet<number>;
  /** CAN-07 (d), issue #458: by arrival, the drive into each breaking stop as it is without the breaks. */
  into: ReadonlyMap<number, TimeRange>;
}

/**
 * CAN-07 (e), SES-02: the stops that break the orders: a stop the user answered "Personal stop" whose window is long, with no order in
 * hand on arrival (Q3 c: with one it is passed through), when the trip into it is inside a session (the `between_orders` test of CLS-04)
 * and no gas station or cancelled order answer explains it. The same for a stop outside CAN-07 (a) that lies in a session and in no Flex
 * block (g). An answer that did not split when it was given does not split now: the stop asks again (h). `items` are those of the run without splits, after EVT-08 and the accepted
 * road distances (DIST-09), `blocks` index them, and `sessions` are the sessions without splits.
 */
export function personalBreaks(a: {
  items: readonly Item[]; orders: readonly Order[]; places: readonly KnownPlace[]; blocks: readonly FlexBlock[];
  gas: readonly GasYes[]; categories: readonly CategoryAnswer[]; kept: readonly StopAnswer[]; sessions: readonly Session[]; registry: Registry;
}): PersonalSplits {
  const { items, orders, places, gas, categories, kept, sessions } = a;
  const flags = anchorFlags(items, orders, places, a.blocks);
  const evs = orderEvents(orders);
  const ctx: WinCtx = { items, evs, times: evs.map((e) => e.time), hasEv: flags.hasEv, orders };
  const asks: AskCtx = { items, times: ctx.times, flags, places, registry: a.registry, sessions };
  const breaks: number[] = [];
  const drivesIn = new Map<number, TimeRange>();
  const windows = new Map<number, StopWindow>();
  const outside = new Map<number, { rule: AskRule; own: boolean }>();
  const would = new Set<number>();
  items.forEach((it, i) => {
    if (it.kind !== 'stop' || it.offerPoint || flags.hasEv[i]) return;
    const into = items[i - 1];
    const shape = unexplainedShape(items, flags, places, i), own = shape && into !== undefined && sessions.some((s) => s.start <= into.start && into.end <= s.end) && !flags.home[i - 2];
    const said = answerOf(kept, it), given = isPersonalStop(said) && said!.split !== false;
    // (g): a stop with no order event that overlaps a session lies inside it.
    const rule = flags.blockOf[i]! >= 0 || !sessions.some((s) => s.start <= it.end && it.start <= s.end) ? null : asksAt(asks, i, isPersonalStop(said));
    if (rule === null && !shape) return;
    const w = windowAt(ctx, i);
    if (w === null) return;
    windows.set(it.start, w);
    if ((rule === null && !own) || !w.long || w.inHand) return;
    would.add(it.start);
    if (rule !== null) outside.set(it.start, { rule, own });
    if (!given || gasAnswerAt(gas, it) !== null) return;
    if (into?.kind === 'trip' && into.mode === 'drive' && categories.some((c) => c.category === 'cancelled_order' && answerMatches(c, into))) return;
    breaks.push(it.start);
    if (into?.kind === 'trip' && into.mode === 'drive') drivesIn.set(it.start, { start: into.start, end: into.end });
  });
  return { breaks, windows, outside, would, into: drivesIn };
}

/** A category before it is written into the trip: `rule` is the rule that gave it. */
interface Res { value: Category; confidence: number; evidence: Evidence[]; rule: string; reviews: Review[] }

// D-107 (3): the first answers of a category question.
const yes = (category: Category): LikelyAnswer => ({ label: `Yes, ${categoryWords(category)}`, category });
const no = (category: Category): LikelyAnswer => ({ label: `No, ${categoryWords(category)}`, category });
const plain = (category: Category): LikelyAnswer => ({ label: categoryButton(category), category });
const tripReview = (t: TimeRange, rule: string, question: string, likely?: LikelyAnswer[]): Review => ({ rule, question, key: { start: t.start, end: t.end }, ...(likely === undefined ? {} : { likely }) });
const sure = (value: Category, rule: string, note: string): Res => ({ value, confidence: SURE, evidence: [ev(rule, note)], rule, reviews: [] });
const asked = (value: Category, rule: string, note: string, t: TimeRange, question: string, likely: LikelyAnswer[]): Res =>
  ({ value, confidence: IN_REVIEW, evidence: [ev(rule, note)], rule, reviews: [tripReview(t, rule, question, likely)] });

/** EVT-04 (design 0015 reading): orders in hand at each trip's start, by the stops the events sit on. */
function ordersInHand({ items, orders }: ClassifyInput, pickupStop: ReadonlyMap<string, number>, deliveryStop: ReadonlyMap<string, number>): string[][] {
  const n = items.length;
  const hand: string[][] = items.map(() => []);
  for (const o of orders) {
    const ps = pickupStop.get(o.id), ds = deliveryStop.get(o.id);
    const lo = ps !== undefined ? ps + 1 : o.pickup <= items[0]!.start ? 1 : n;
    const hi = ds !== undefined ? ds - 1 : o.delivery <= items[0]!.start ? 0 : n - 2;
    for (let k = lo; k <= hi; k += 2) hand[k]!.push(o.id);
  }
  return hand;
}

/**
 * CLS-07 to CLS-09 (D-82, design 0058): whether an order event lies in [a, b] on trip k's side of home. A home stop
 * fences the 3 h proximity window: an event at or before the arrival of the latest home stop before the trip, or at or after
 * the departure of the earliest home stop after it, is on the other side of home (as CAN-05 tests it); events during the
 * home stay still count.
 */
function homeFence(items: readonly Item[], home: readonly boolean[], times: readonly number[]): (k: number, a: number, b: number) => boolean {
  const n = items.length;
  const homeArrival: number[] = new Array(n).fill(-Infinity), homeDeparture: number[] = new Array(n).fill(Infinity);
  for (let i = 0; i < n; i++) homeArrival[i] = home[i] ? items[i]!.start : i > 0 ? homeArrival[i - 1]! : -Infinity;
  for (let i = n - 1; i >= 0; i--) homeDeparture[i] = home[i] ? items[i]!.end : i < n - 1 ? homeDeparture[i + 1]! : Infinity;
  return (k, a, b) => between(times, Math.max(a, homeArrival[k - 1]! + 1), Math.min(b, homeDeparture[k + 1]! - 1));
}

/** What every step reads: the input, and the facts worked out from it before any category, with the small helpers that read them. */
type Facts = ReturnType<typeof factsOf>;
function factsOf(input: ClassifyInput) {
  const { items, orders, sessions, places, registry, blocks, gas, splits } = input;
  const n = items.length;
  const stopOf = (i: number): Stop => items[i] as Stop;
  const tripOf = (i: number): Trip => items[i] as Trip;
  // CLS-11: only drive trips get a category; walk, cycle, other and taxi trips stay null.
  const isDrive = (i: number): boolean => i > 0 && i < n - 1 && items[i]!.kind === 'trip' && tripOf(i).mode === 'drive';
  const drives: number[] = [];
  items.forEach((_, i) => { if (isDrive(i)) drives.push(i); });
  const evs = orderEvents(orders);
  const times = evs.map((e) => e.time);
  const anyIn = (a: number, b: number): boolean => between(times, a, b);
  const ordersById = new Map(orders.map((o) => [o.id, o]));
  const homes = places.filter((p) => p.kind === 'home');
  const atHome = (p: LatLng, start: number, end: number): boolean => homes.some((h) => placeHolds(h, p, start, end));
  // Conventions: each place of a store is its own circle (VEN-01, D-51), and so is each group of Google visits the
  // dashcam rule dropped (design 0024); a store is listed once, at its nearest circle.
  const nearVenue = (p: LatLng): { store: string; meters: number }[] => venuesNear(registry, p);
  const workNear = (p: LatLng): boolean => nearWork(places, p);
  const { home, hasEv, blockOf } = anchorFlags(items, orders, places, blocks);
  const gasAt: (GasYes | null)[] = new Array(n).fill(null);
  const pickupStop = new Map<string, number>(), deliveryStop = new Map<string, number>();
  const pickups: number[] = new Array(n).fill(0), deliveries: number[] = new Array(n).fill(0);
  items.forEach((it, i) => {
    if (it.kind !== 'stop' || it.offerPoint) return; // EVT-08 c: an offer point holds nothing
    gasAt[i] = gasAnswerAt(gas, it);
    for (const e of it.events) {
      if (e.kind === 'pickup') { pickupStop.set(e.order, i); pickups[i]!++; } else { deliveryStop.set(e.order, i); deliveries[i]!++; }
    }
  });
  const hand = ordersInHand(input, pickupStop, deliveryStop);
  /** D-107 (3): with an order in hand no answer that is not business is among the first ones, since REV-07 (a) would question it at once (not CLS-03, whose drives it leaves alone). */
  const likelyOf = (k: number, ...answers: LikelyAnswer[]): LikelyAnswer[] => answers.filter((a) => !NOT_BUSINESS.includes(a.category) || hand[k]!.length === 0);
  /** FLX-03: as `likelyOf`, with "delivery" last when an order is in hand (D-26). */
  const likelyFlex = (k: number, delivery: LikelyAnswer, ...answers: LikelyAnswer[]): LikelyAnswer[] => [...likelyOf(k, ...answers), ...(hand[k]!.length > 0 ? [delivery] : [])];
  /** CAN-04, REV-02: "The app treats it as X", with X kept first, `fact` following "This drive" or "It"; without a category the question is what the drive was. */
  const treated = (k: number, x: Category, fact: string): [string, LikelyAnswer[]] => (x === 'unknown'
    ? [`What was this drive? It ${fact}`, likelyOf(k, plain('personal'))]
    : [`This drive ${fact} The app treats it as "${CATEGORY_NAMES[x]}". Is that right?`, [yes(x), ...(x === 'personal' ? [] : likelyOf(k, no('personal')))]]);
  /** An order event in [a, b] on trip k's side of home. */
  const anyNear = homeFence(items, home, times);
  const fenced = (k: number): boolean => anyIn(items[k]!.start - NEAR_EVENT_MS, items[k]!.end + NEAR_EVENT_MS) && !anyNear(k, items[k]!.start - NEAR_EVENT_MS, items[k]!.end + NEAR_EVENT_MS);
  const cls08 = (k: number): Res => ({ value: 'personal', confidence: CONFIDENT_PERSONAL, evidence: [ev('CLS-08', fenced(k) ? 'no order event within 3 hours before or after the trip on its side of home (D-82)' : 'no order event within 3 hours before or after the trip')], rule: 'CLS-08', reviews: [] });
  const spanHas = (t: number): boolean => sessions.some((s) => s.start <= t && t <= s.end);
  const tripInSpan = (k: number): boolean => sessions.some((s) => s.start <= items[k]!.start && items[k]!.end <= s.end);
  const stopInSpan = (i: number, s: Session): boolean => s.start <= items[i]!.end && items[i]!.start <= s.end;
  const wctx: WinCtx = { items, evs, times, hasEv, orders };
  /** FLX-03 reading: the first and last order event on a stop or within 2 min of it. */
  const eventSpan = (i: number): { first: number; last: number } | null => eventSpanAt(wctx, i);
  // Per session: first pickup stop and last delivery (CLS-01, CLS-05, CLS-14).
  interface SessionFacts { first: Order | undefined; last: Order | undefined }
  const sf: SessionFacts[] = sessions.map((s) => {
    const os = s.orders.flatMap((id) => { const o = ordersById.get(id); return o ? [o] : []; });
    return { first: os[0], last: os.reduce<Order | undefined>((a, o) => (a === undefined || o.delivery > a.delivery ? o : a), undefined) };
  });
  const lastDeliveryStops = new Set<number>(), firstPickupStops = new Set<number>();
  for (const f of sf) {
    const d = f.last ? deliveryStop.get(f.last.id) : undefined, p = f.first ? pickupStop.get(f.first.id) : undefined;
    if (d !== undefined) lastDeliveryStops.add(d);
    if (p !== undefined) firstPickupStops.add(p);
  }
  const blockFirst = new Set(blocks.map((b) => b.first)), blockLast = new Set(blocks.map((b) => b.last));
  // Conventions: a chain is the trips between two anchors (a home, a stop with an order event, a block stop).
  const chains = chainsOf(items, { home, hasEv, blockOf });
  const endsAt = new Map<number, Chain>(), startsAt = new Map<number, Chain>();
  for (const c of chains) { if (c.to !== null) endsAt.set(c.to, c); if (c.from !== null) startsAt.set(c.from, c); }
  const brokeAt = new Set(splits.breaks);
  return {
    ...input, n, stopOf, tripOf, isDrive, drives, times, anyIn, ordersById, homes, atHome, nearVenue, workNear, home, hasEv, blockOf, gasAt, pickupStop, deliveryStop, pickups, deliveries, hand, likelyOf, likelyFlex, treated, anyNear, cls08, spanHas, tripInSpan, stopInSpan, wctx, eventSpan, sf, lastDeliveryStops, firstPickupStops, blockFirst, blockLast, chains, endsAt, startsAt, brokeAt,
  };
}

/** OUT-12 (design 0034): per drive trip, whether its chain is straight and which homes hold its end stops. */
function chainsOfDrives(f: Facts): Map<number, TripChain> {
  const { stopOf, isDrive, homes, chains } = f;
  const chainOf = new Map<number, TripChain>();
  for (const c of chains) {
    const inner = c.trips.slice(0, -1).map((k) => k + 1);
    const straight = c.from !== null && c.to !== null && inner.every((i) => stopOf(i).offerPoint);
    const ends = [c.from, c.to].flatMap((i) => (i === null ? [] : [stopOf(i)]));
    const held = homes.filter((h) => ends.some((e) => placeHolds(h, e.position.value, e.start, e.end))).map((h) => h.id);
    for (const k of c.trips) if (isDrive(k)) chainOf.set(k, { straight, homes: held });
  }
  return chainOf;
}

/** CLS-05: every drive trip of a chain home is commute_from_dash. */
function commuteFromDash(f: Facts): Map<number, Res> {
  const { items, sessions, isDrive, home, blockOf, deliveryStop, sf, startsAt } = f;
  const fromDash = new Map<number, Res>();
  sessions.forEach((_, si) => {
    const D = sf[si]!.last;
    const d = D ? deliveryStop.get(D.id) : undefined;
    if (!D || d === undefined || home[d]) return; // reading: a delivery stop at home has no chain home
    const c = startsAt.get(d);
    if (!c || c.to === null) return;
    const into = c.trips[c.trips.length - 1]!;
    if (!home[c.to] || blockOf[c.to]! >= 0 || !isDrive(into) || items[into]!.start - D.delivery > SESSION_GAP_MS) return;
    for (const k of c.trips) {
      if (isDrive(k)) fromDash.set(k, sure('commute_from_dash', 'CLS-05', `after the last delivery of the session (${new Date(D.delivery).toISOString()}); the car reaches home at ${new Date(items[c.to]!.start).toISOString()}`));
    }
  });
  return fromDash;
}

/** CLS-01, CLS-15: the drive trips of the chain that ends at the session's first pickup stop. */
function commuteToDash(f: Facts, fromDash: ReadonlyMap<number, Res>): Map<number, Res> {
  const { items, sessions, tripOf, isDrive, home, pickupStop, likelyOf, anyNear, cls08, sf, endsAt } = f;
  const toDash = new Map<number, Res>();
  sessions.forEach((_, si) => {
    const first = sf[si]!.first;
    const p = first ? pickupStop.get(first.id) : undefined;
    const c = p !== undefined ? endsAt.get(p) : undefined;
    if (!first || !c) return;
    // CLS-15: T' sits on the trip into P; the offer is on the stop whose end is T' (EVT-08 b).
    const tAt = tripOf(c.trips[c.trips.length - 1]!).offerAt;
    const offer = tAt === null ? undefined : items.slice(c.from ?? 0, p).find((it) => it.kind === 'stop' && it.offer !== null && it.end === tAt) as Stop | undefined;
    const offerNote = offer?.offer ? `an order offered at ${new Date(offer.offer.text.time).toISOString()} for ${offer.offer.text.store} (text message), order ${offer.offer.order}` : '';
    for (const k of c.trips) {
      if (!isDrive(k) || fromDash.has(k) || home[k + 1]) continue;
      if (first.pickup - items[k]!.start > SESSION_GAP_MS) {
        // CLS-01 reading (design 0015): the trip into the first pickup that starts too early falls to CLS-08 or CLS-09; CLS-02 must not take it.
        if (k + 1 === p) {
          const t = items[k]!;
          toDash.set(k, anyNear(k, t.start - NEAR_EVENT_MS, t.end + NEAR_EVENT_MS)
            ? asked('unknown', 'CLS-09', 'the drive to the first pickup starts more than 3 hours before it', t, 'What was this drive? The first pickup came more than 3 hours after it started.', likelyOf(k, plain('personal'), plain('commute_to_dash'), plain('commute_from_dash')))
            : cls08(k));
        }
        continue;
      }
      const note = `the drive to the first pickup of the session (${new Date(first.pickup).toISOString()})`;
      // Q1 (answered 2026-12-09, option a): CLS-01 uses the session whose first pickup the chain reaches, whatever SES-03 says.
      const r = sure('commute_to_dash', 'CLS-01', note);
      if (offer && tAt !== null && items[k]!.start >= tAt) {
        // CLS-15: the trip into P from T' on is commute_accepted; the others after the offer only carry it as evidence.
        if (k + 1 === p) toDash.set(k, { ...r, value: 'commute_accepted', rule: 'CLS-15', evidence: [ev('CLS-15', offerNote), ...r.evidence] });
        else { r.evidence.push(ev('CLS-15', `after ${offerNote}`)); toDash.set(k, r); }
      } else toDash.set(k, r);
    }
  });
  return toDash;
}

const stamp = (t: number): string => new Date(t).toISOString();
type SetFlex = (k: number, r: Res) => void;
/** FLX-03 (a): the drives into a Flex block. */
function intoFlex(f: Facts, bi: number, setFlex: SetFlex): void {
  const { items, blocks, isDrive, home, hasEv, blockOf, deliveries, likelyFlex, eventSpan, endsAt } = f;
  const F = blocks[bi]!.first;
  if (F === 0) return;
  const into = F - 1;
  const c = endsAt.get(F)!;
  if (F >= 2 && deliveries[F - 2]! > 0) {
    if (isDrive(into)) setFlex(into, sure('between_gigs', 'FLX-03', 'straight from a DoorDash delivery to the Flex block'));
  } else {
    const o = c.from;
    let gigEnd: number | null = null, fromFlex = false;
    if (o !== null && !home[o]) {
      const e = hasEv[o] ? eventSpan(o) : null;
      const ends = [...(e ? [e.last] : []), ...(blockOf[o]! >= 0 && blockOf[o] !== bi ? [items[o]!.end] : [])];
      if (ends.length > 0) gigEnd = Math.max(...ends);
      fromFlex = gigEnd !== null && (e === null || gigEnd > e.last); // the previous job is another Flex block
    }
    if (gigEnd !== null && items[F]!.start - gigEnd <= SESSION_GAP_MS) {
      if (isDrive(into)) setFlex(into, asked('unknown', 'FLX-03', `the previous gig ended at ${stamp(gigEnd)}, ${Math.round((items[F]!.start - gigEnd) / MINUTE_MS)} min before the block`, items[into]!,
        `Did you drive to the Flex block straight from ${fromFlex ? 'your other Flex block' : 'DoorDash work'}?`, likelyFlex(into, no('delivery'), yes('between_gigs'), no('commute_to_flex'))));
    } else {
      for (const k of c.trips) {
        if (isDrive(k) && (k === into || items[F]!.start - items[k]!.start <= SESSION_GAP_MS)) setFlex(k, sure('commute_to_flex', 'FLX-03', `the drive to the first stop of the Flex block at ${stamp(items[F]!.start)}`));
      }
    }
  }
}

/** FLX-03 (b): the drives out of a Flex block. */
function outOfFlex(f: Facts, bi: number, setFlex: SetFlex): void {
  const { items, blocks, n, isDrive, home, hasEv, blockOf, pickups, likelyFlex, eventSpan, startsAt } = f;
  const L = blocks[bi]!.last;
  if (L + 1 >= n) return;
  const out = L + 1;
  const c = startsAt.get(L)!;
  if (pickups[L + 2]! > 0) {
    if (isDrive(out)) setFlex(out, sure('between_gigs', 'FLX-03', 'straight from the Flex block to a DoorDash pickup'));
  } else {
    const into = c.trips[c.trips.length - 1]!;
    if (c.to !== null && home[c.to] && isDrive(into) && items[into]!.start - items[L]!.end <= SESSION_GAP_MS) {
      for (const k of c.trips) if (isDrive(k)) setFlex(k, sure('commute_from_flex', 'FLX-03', `after the Flex block; the car reaches home at ${stamp(items[c.to]!.start)}`));
    } else if (isDrive(out)) {
      let begin: number | null = null, toFlex = false;
      if (c.to !== null && !home[c.to]) {
        const e = hasEv[c.to] ? eventSpan(c.to) : null;
        const starts = [...(e ? [e.first] : []), ...(blockOf[c.to]! >= 0 && blocks[blockOf[c.to]!]!.first === c.to ? [items[c.to]!.start] : [])];
        if (starts.length > 0) begin = Math.min(...starts);
        toFlex = begin !== null && (e === null || begin < e.first);
      }
      const between = begin !== null && begin - items[L]!.end <= SESSION_GAP_MS;
      setFlex(out, asked('unknown', 'FLX-03', between ? 'the next gig begins within 3 hours of the Flex block' : 'the drive out of the Flex block does not reach home or a gig', items[out]!,
        between ? `Did you drive from the Flex block straight to your next ${toFlex ? 'Flex block' : 'DoorDash work'}?` : 'What was this drive after the Flex block? It did not end at home or at a pickup.',
        between ? likelyFlex(out, no('delivery'), yes('between_gigs'), no('commute_from_flex'), no('personal')) : likelyFlex(out, plain('delivery'), plain('commute_from_flex'), plain('personal'), plain('between_gigs'))));
    }
  }
}

/** FLX-03: Flex categories around each block. A review beats a commute when two blocks mark one trip. */
function flexDrives(f: Facts): Map<number, Res> {
  const flexMark = new Map<number, Res>();
  const setFlex: SetFlex = (k, r) => {
    const old = flexMark.get(k);
    if (!old || (old.reviews.length === 0 && r.reviews.length > 0)) flexMark.set(k, r);
  };
  f.blocks.forEach((_, bi) => { intoFlex(f, bi, setFlex); outOfFlex(f, bi, setFlex); });
  return flexMark;
}

/** CLS-14: refuel at a gas station the user confirmed, between business stops. */
function refuelDrives(f: Facts): Map<number, Res> {
  const { items, sessions, n, stopOf, isDrive, home, hasEv, blockOf, gasAt, hand, stopInSpan, lastDeliveryStops, firstPickupStops, blockFirst, blockLast } = f;
  const refuel = new Map<number, Res>();
  items.forEach((it, g) => {
    if (it.kind !== 'stop' || gasAt[g] === null || hasEv[g] || g < 2) return;
    let N = g + 2;
    while (N <= n - 1 && stopOf(N).offerPoint) N += 2; // EVT-08 c: CLS-14 reads N past an offer point
    if (N > n - 1) return;
    const into = g - 1, P = g - 2;
    if (!isDrive(into) || hand[into]!.length > 0 || home[P] || home[N]) return;
    const si = sessions.findIndex((s) => stopInSpan(P, s) && stopInSpan(N, s));
    const sameBlock = blockOf[P]! >= 0 && blockOf[P] === blockOf[N] && !hasEv[P] && !hasEv[N];
    const pair = (lastDeliveryStops.has(P) && blockFirst.has(N)) || (blockLast.has(P) && firstPickupStops.has(N));
    if (si < 0 && !sameBlock && !pair) return;
    const where = si >= 0 ? 'the same dash session' : sameBlock ? 'the same Flex block' : 'a straight drive between DoorDash and Flex';
    refuel.set(into, sure('refuel', 'CLS-14', `into a gas station the user confirmed, between business stops in ${where}`));
    if (pair && isDrive(g + 1)) refuel.set(g + 1, sure('between_gigs', 'CLS-14', 'out of a confirmed gas station on a straight drive between DoorDash and Flex'));
  });
  return refuel;
}

/** The categories that chains, Flex blocks and gas stations give a drive before the rest of its base category is read. */
interface Marks { fromDash: ReadonlyMap<number, Res>; toDash: ReadonlyMap<number, Res>; flexMark: ReadonlyMap<number, Res>; refuel: ReadonlyMap<number, Res> }

/** CLS-02 to CLS-09, CLS-12: the base category of a drive, first match wins. */
function baseCategory(f: Facts, marks: Marks, k: number, skipRefuel = false): Res {
  const { items, sessions, stopOf, tripOf, nearVenue, home, hasEv, blockOf, gasAt, pickups, hand, likelyOf, anyNear, cls08, tripInSpan, stopInSpan } = f;
  const { fromDash, toDash, flexMark, refuel } = marks;
  const near3h = (): boolean => anyNear(k, items[k]!.start - NEAR_EVENT_MS, items[k]!.start) || anyNear(k, items[k]!.end, items[k]!.end + NEAR_EVENT_MS);
  const t = tripOf(k), S = k - 1, E = k + 1;
  const m14 = skipRefuel ? undefined : refuel.get(k); if (m14) return m14;
  const m12 = flexMark.get(k); if (m12) return m12; // CLS-12
  if (blockOf[S]! >= 0 && blockOf[S] === blockOf[E]) {
    return hasEv[S] || hasEv[E]
      ? asked('flex', 'CLS-12', 'inside a Flex block next to a DoorDash order event', t, 'Was this drive part of your Flex block? There was a DoorDash pickup or delivery at one end of it.', [yes('flex'), no('delivery'), no('to_pickup')])
      : sure('flex', 'CLS-12', 'inside a Flex block');
  }
  const m01 = toDash.get(k); if (m01) return m01;
  if (pickups[E]! > 0) return sure('to_pickup', 'CLS-02', 'ends at a stop that holds a pickup'); // CLS-02
  if (hand[k]!.length > 0) return sure('delivery', 'CLS-03', `${hand[k]!.length} order(s) in hand`); // CLS-03
  if (tripInSpan(k) && !home[S] && !home[E]) return sure('between_orders', 'CLS-04', 'after a delivery, before the next pickup, inside a session'); // CLS-04
  const m05 = fromDash.get(k); if (m05) return m05;
  if (home[E] && sessions.some((s) => stopInSpan(E, s))) { // CLS-06
    return asked('personal', 'CLS-06', 'ends at home while the session continues, no order in hand', t, 'Did you drive home in the middle of a dash, with no order? The app treats this drive as personal.',
      [yes('personal'), { label: 'No, I was working (business)', category: 'between_orders' }]);
  }
  // CLS-07
  const v = nearVenue(stopOf(E).position.value)[0];
  if (v && gasAt[E] === null && t.end - t.start < CANCEL_TRIP_MS && near3h()) {
    const bracketed = anyNear(k, t.start - BRACKET_MS, t.start) && anyNear(k, t.end, t.end + BRACKET_MS) && !home[E];
    const note = `ends ${distanceText(v.meters)} from ${v.store}, no order in hand, an order event within 3 hours`;
    return bracketed
      ? { value: 'cancelled_order', confidence: WEAK, evidence: [ev('CLS-07', `${note}; order events within 15 min on both sides`)], rule: 'CLS-07', reviews: [] }
      : asked('cancelled_order', 'CLS-07', note, t, `Did you drive to ${v.store} for an order that was cancelled? Your DoorDash data has no order for this drive.`, [yes('cancelled_order'), no('personal')]);
  }
  // CLS-08
  if (!anyNear(k, t.start - NEAR_EVENT_MS, t.end + NEAR_EVENT_MS)) return cls08(k);
  // CLS-09
  return asked('unknown', 'CLS-09', 'an order event within 3 hours on the trip\'s side of home but no session context', t, 'What was this drive? There was an order within 3 hours of it, but nothing links this drive to it.',
    likelyOf(k, plain('personal'), plain('commute_to_dash'), plain('commute_from_dash')));
}

/** What the steps find out about the drives and stops, by item index; each step adds to it. */
interface Work {
  /** The drives' categories so far. */
  cat: Map<number, Res>;
  /** CLS-13: by drive, the place in the save order of the answer that applies to it. */
  answered: Map<number, number>;
  /** VEN-06 (design 0063): by the stop after the answered trip. */
  picked: Map<number, PickedVenue>;
  /** CAN-07 (a), (b): the unexplained stops and their windows. */
  unexplained: Map<number, StopWindow>;
  /** CAN-07 (g): the stops outside (a) that CAN-01, CAN-02 or CAN-05 asks about. */
  outside: Map<number, AskRule>;
  /** CAN-07 (d), (g): the stops still without a usable answer; those in `changed` ask through (h). */
  unanswered: Set<number>;
  /** CAN-07 (h): a "Personal stop" whose effect is not the one it had when it was given; by stop, the window it asks about (null: none now). */
  changed: Map<number, StopWindow | null>;
  /** CAN-07 (e). `short`: passed through (the log joins its trips); `long`: the session is split. */
  personal: Map<number, 'short' | 'long'>;
  /** Why a stop was passed through. */
  passedWhy: Map<number, string>;
  /** CAN-07 (g): the windows of the stops in `outside` that a "Personal stop" answer would split at. */
  splitWindow: Map<number, StopWindow>;
  stopReviews: Map<number, Review[]>;
  /** CLS-13: the items of answers that match no drive, on trips that are no drives. */
  otherTrip: Map<number, Review[]>;
  canEvidence: Map<number, Evidence[]>;
  ifPersonal: Map<number, NonNullable<Stop['ifPersonal']>>;
  undoes: Map<number, NonNullable<Stop['undoes']>>;
}

/** CAN-07 (a), (b): the unexplained stops and their windows. */
function findUnexplained(f: Facts, marks: Marks, work: Work): void {
  const { items, places, splits, home, hasEv, blockOf, wctx, brokeAt } = f;
  const { cat, unexplained } = work;
  const { flexMark, refuel } = marks;
  items.forEach((it, i) => {
    if (!unexplainedShape(items, { home, hasEv, blockOf }, places, i)) return;
    // (a): the category of the trip in before CLS-13 and CAN-07 (e), CLS-14 aside (a refuel answer explains the stop, it does not unmake it).
    // A long personal stop that broke the session moved the trip in out of the session: the break itself says it was one.
    const c = refuel.has(i - 1) ? baseCategory(f, marks, i - 1, true) : cat.get(i - 1)!;
    // The same holds for a drive FLX-03 names: its stop is not (a)'s, before the break or after it (g).
    const known = splits.outside.get(it.start);
    const mine = brokeAt.has(it.start) && (known === undefined || (known.own && !flexMark.has(i - 1)));
    if (!mine && c.value !== 'delivery' && c.value !== 'between_orders') return;
    // (b): the window as it was decided; only the item indices are this run's (an offer point can split a drive once the session is split).
    const w = splits.windows.get(it.start), here = windowAt(wctx, i);
    if (w !== undefined && here !== null) unexplained.set(i, { ...w, stop: here.stop, a: here.a, b: here.b, trips: here.trips });
  });
}

/** CAN-07 (g): the stops outside (a) that CAN-01, CAN-02 or CAN-05 asks about; one that split the dash left its session, so its split names it. */
function findOutside(f: Facts, work: Work): void {
  const { items, sessions, places, registry, kept, splits, times, home, hasEv, blockOf, brokeAt } = f;
  const { unexplained, outside } = work;
  const askCtx: AskCtx = { items, times, flags: { home, hasEv, blockOf }, places, registry, sessions };
  items.forEach((it, i) => {
    if (it.kind !== 'stop' || it.offerPoint || unexplained.has(i)) return; // one question per stop
    const rule = asksAt(askCtx, i, isPersonalStop(answerOf(kept, it))) ?? (brokeAt.has(it.start) ? splits.outside.get(it.start)?.rule : undefined);
    if (rule !== undefined && rule !== null) outside.set(i, rule);
  });
}

/** CLS-03: a detour home with an order in hand. Returns the two trips around each home stop sent to review (REV-07 a). */
function askDetourHome(f: Facts, work: Work): Set<number> {
  const { items, n, stopOf, tripOf, home, deliveries } = f;
  const { cat } = work;
  const detour = new Set<number>();
  items.forEach((it, h) => {
    if (it.kind !== 'stop' || !home[h] || deliveries[h]! > 0 || h < 2 || h + 2 > n - 1) return;
    const a = cat.get(h - 1), b = cat.get(h + 1);
    if (a?.rule !== 'CLS-03' || b?.rule !== 'CLS-03') return;
    const d = tripOf(h - 1).distance, e = tripOf(h + 1).distance;
    if (!d || !e) return;
    const line = haversineMeters(stopOf(h - 2).position.value, stopOf(h + 2).position.value);
    const sum = plainMeters(d) + plainMeters(e), byMap = d.map || e.map ? ' without the road map' : ''; // DIST-12: as CAN-04, tested without the map
    if (sum > DETOUR_RATIO * line && sum - line > DETOUR_EXTRA_M) {
      for (const k of [h - 1, h + 1]) {
        detour.add(k);
        cat.get(k)!.reviews.push(tripReview(items[k]!, 'CLS-03', `You had an order with you and went home on the way: ${distanceText(sum)}${byMap} instead of ${distanceText(line)} in a straight line. Does this drive count as delivery?`, [yes('delivery'), no('personal')]));
      }
    }
  });
  return detour;
}

/** CLS-13: an answer that matches no drive, with its place in the save order. */
interface Orphan { a: CategoryAnswer; ai: number }
/** CLS-13: the user's answers about drives. Returns those that match no drive. */
function applyAnswers(f: Facts, work: Work, detour: ReadonlySet<number>): Orphan[] {
  const { items, answers, drives, ordersById, hand } = f;
  const { cat, answered, picked } = work;
  const orphans: Orphan[] = [];
  const targets = answerTargets(answers, drives.map((k) => items[k]!));
  for (const [ai, a] of answers.entries()) {
    const hit = targets[ai]! >= 0 ? drives[targets[ai]!]! : -1;
    if (hit >= 0) {
      const old = cat.get(hit)!;
      // REV-07 (a) (D-26, D-47): a personal or commute answer on a drive with an order in hand, outside CLS-03's detour home.
      const inHand = NOT_BUSINESS.includes(a.category) && !detour.has(hit) ? hand[hit]!.map((id) => ordersById.get(id)!) : [];
      const rev07 = contradiction(a, inHand.map((o) => `order:${o.id}`),
        `You said "${CATEGORY_NAMES[a.category]}", but you had ${inHand.length === 1 ? 'an order' : `${inHand.length} orders`} with you on this drive, which makes it business. Is your answer still right?${a.category === 'personal' ? '' : ' Until you answer, this drive stays out of the IRS log.'}`,
        { about: { kind: 'categories', value: a }, computed: old.value });
      const facts = rev07 === null ? [] : [ev('REV-07', 'an order in hand makes a drive business (D-26)'),
        ...inHand.map((o) => ev('REV-07', `order from ${o.store}: picked up ${new Date(o.pickup).toISOString()}, delivered ${new Date(o.delivery).toISOString()} (EVT-04)`))];
      cat.set(hit, { value: a.category, confidence: 1, rule: 'CLS-13', reviews: rev07 === null ? [] : [rev07], evidence: [ev('CLS-13', `the user answered ${a.category}; computed ${old.value} (${old.confidence})`), ...facts, ...old.evidence] });
      answered.set(hit, ai);
      if (a.category === 'cancelled_order' && a.venue !== undefined) picked.set(hit + 1, a.venue); else picked.delete(hit + 1); // a later answer wins whole
      continue;
    }
    orphans.push({ a, ai });
  }
  return orphans;
}

/** CAN-07 (d), (e), (g), (h): what the user said about each of these stops. */
function readStopAnswers(f: Facts, work: Work): void {
  const { kept, splits, stopOf, gasAt, wctx, brokeAt } = f;
  const { cat, answered, unexplained, outside, unanswered, changed, personal, passedWhy, splitWindow } = work;
  // Taking a split back changes nothing where every drive of the window has an answer of its own: no question then.
  const differs = (it: Stop, a: StopAnswer | undefined, w: StopWindow | null): boolean => isPersonalStop(a) && a!.split !== undefined && a!.split !== splits.would.has(it.start)
    && (a!.split === false || w === null || !w.trips.every((k) => answered.has(k)));
  for (const [i, w] of unexplained) {
    const it = stopOf(i), said = answerOf(kept, it), ans = said?.cancelled === true ? undefined : said; // (g): `cancelled` explains nothing here
    if (gasAt[i] !== null || (answered.has(i - 1) && cat.get(i - 1)!.value === 'cancelled_order')) continue; // "Refueling", "Cancelled order": explained
    const pass = (why: string): void => { personal.set(i, 'short'); passedWhy.set(i, why); };
    if (ans?.waiting === true) pass('waiting for an order, or back for one, by your answer'); // Q2 (b, Kirill 2026-12-18): business whatever the span
    else if (ans !== undefined) { // "Personal stop"
      if (brokeAt.has(it.start)) personal.set(i, 'long');
      else if (differs(it, ans, w) && (ans.split === false || w.inHand || !w.long)) { changed.set(i, w); unanswered.add(i); } // (h)
      else if (w.inHand) pass('personal stop by your answer, but an order was in hand on arrival (D-26): the trips stay delivery'); // Q3 (c)
      else if (!w.long) pass('personal stop by your answer');
      else unanswered.add(i); // the sessions did not break here (the drive in is in no session): ask again rather than guess
    } else if (!w.long) pass('no answer needed: under 1 h and no detour'); // Q1 (b, Kirill 2026-12-18): only long windows are asked
    else if (w.inHand && !w.detour && w.path !== null) pass('no answer needed: an order in hand and no detour (time alone does not matter)'); // Q3 (c)
    else unanswered.add(i);
  }
  // (g): a long "Personal stop" is the split `personalBreaks` made; no other answer here changes a drive.
  for (const i of outside.keys()) {
    const it = stopOf(i), known = splits.outside.has(it.start) ? splits.windows.get(it.start) : undefined, here = windowAt(wctx, i);
    const w = known === undefined || here === null ? null : { ...known, stop: here.stop, a: here.a, b: here.b, trips: here.trips };
    if (w !== null) splitWindow.set(i, w);
    if (w !== null && brokeAt.has(it.start)) personal.set(i, 'long');
    if (gasAt[i] !== null || (answered.has(i - 1) && cat.get(i - 1)!.value === 'cancelled_order')) continue;
    const said = answerOf(kept, it), was = splits.windows.get(it.start);
    const now = was === undefined || here === null ? null : { ...was, stop: here.stop, a: here.a, b: here.b, trips: here.trips };
    if (differs(it, said, now)) changed.set(i, now); // (h)
    else if (said === undefined) unanswered.add(i);
  }
}

const span = (w: StopWindow): string => `${Math.round((w.to - w.from) / MINUTE_MS)} min from the ${w.fromKind} at ${new Date(w.from).toISOString()} to the ${w.toKind} at ${new Date(w.to).toISOString()}`;
const pathText = (w: StopWindow): string => (w.path === null ? '' : `${distanceText(w.path)}${w.mapped ? ' without the road map' : ''}`);
const figures = (w: StopWindow): string => w.path === null || w.ratio === null ? 'distance of the window trips unknown, so it counts as long'
  : `${pathText(w)} for a straight line of ${distanceText(w.line)} (ratio ${w.ratio.toFixed(2)}, ${w.detour ? 'a detour' : 'no detour'} by CAN-04's values)`;
const reason = (w: StopWindow): string => (w.detour ? 'a detour' : w.path === null ? 'distance unknown' : `${Math.round((w.to - w.from) / MINUTE_MS)} min is 1 h or more`);

/** CAN-07 (e): a "Personal stop" that splits the dash makes the drives of its window personal. */
function makePersonal(f: Facts, work: Work): void {
  const { stopOf } = f;
  const { cat, answered, unexplained, personal, splitWindow } = work;
  for (const [i, kind] of personal) {
    const w = (unexplained.get(i) ?? splitWindow.get(i))!;
    if (kind !== 'long') continue;
    for (const k of w.trips) {
      if (answered.has(k)) continue; // a CLS-13 answer on a window trip still wins
      const old = cat.get(k)!;
      cat.set(k, { value: 'personal', confidence: SURE, rule: 'CAN-07', reviews: [],
        evidence: [ev('CAN-07', `personal stop at ${new Date(stopOf(i).start).toISOString()} by your answer; ${span(w)}; ${figures(w)}; long: ${reason(w)}`), ...old.evidence] });
    }
  }
}

/** CLS-10: the follow-up to a commute, once, reading the categories as they are after the answers. */
function followCommutes(f: Facts, work: Work): void {
  const { items, sessions, stopOf, drives, nearVenue, spanHas, firstPickupStops } = f;
  const { cat, answered } = work;
  const snap = new Map([...cat].map(([k, r]) => [k, r.value]));
  const venueAt = (i: number): boolean => nearVenue(stopOf(i).position.value).length > 0;
  for (const k of drives) {
    if (answered.has(k)) continue;
    const r = cat.get(k)!;
    const toDashLike = (v: Category | undefined): boolean => v === 'commute_to_dash' || v === 'commute_accepted'; // CLS-15
    const followed = toDashLike(snap.get(k + 2)), preceded = snap.get(k - 2) === 'commute_from_dash';
    let becomes = false;
    if (r.value === 'unknown' && r.rule === 'CLS-09') {
      const context = spanHas(items[k]!.start) || sessionContext(sessions, items[k]!.start) !== null;
      // CLS-01 reading (design 0015): a too-early trip into a session's first pickup stays in CLS-09's review.
      becomes = (preceded && !firstPickupStops.has(k + 1)) || (followed && !context && !venueAt(k + 1));
    } else if (r.value === 'cancelled_order' && r.reviews.length > 0) becomes = followed || preceded;
    else if (r.value === 'personal' && r.rule === 'CLS-06') becomes = followed || preceded;
    else if (r.value === 'personal') becomes = preceded && r.reviews.length > 0; // a confident CLS-08 trip keeps REV-04
    if (becomes) {
      cat.set(k, { value: 'personal', confidence: WEAK, rule: 'CLS-10', reviews: [], evidence: [ev('CLS-10', `next to a commute trip (${followed ? 'followed by commute_to_dash' : 'preceded by commute_from_dash'}); was ${r.value}`), ...r.evidence] });
    }
  }
}

/** The meters from `p` to the straight line from `a` to `b`. */
const segDist = (p: LatLng, a: LatLng, b: LatLng): number => {
  const k = Math.cos((a.lat * Math.PI) / 180);
  const xy = (q: LatLng): [number, number] => [(q.lng - a.lng) * k * M_PER_DEG, (q.lat - a.lat) * M_PER_DEG];
  const [px, py] = xy(p), [bx, by] = xy(b);
  const len2 = bx * bx + by * by;
  const f = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / len2));
  return Math.hypot(px - f * bx, py - f * by);
};

type ExplainingOffer = (k: number, t: Trip, far: TimedPoint | null) => Offer | null;
/** CAN-04 (design 0054, D-76): finds the earliest paired offer that explains a trip's detour, given its farthest waypoint, or null. */
function offerExplainer(f: Facts): ExplainingOffer {
  const { info, offers, pickupStop, chains } = f;
  // The stop each drive trip's chain ends at, and the cancel and removed texts.
  const chainEnd = new Map<number, number>();
  for (const c of chains) if (c.to !== null) for (const k of c.trips) chainEnd.set(k, c.to);
  const offerTimes = offers.map((o) => o.text.time).sort((a, b) => a - b);
  const byTime = [...offers].sort((a, b) => a.text.time - b.text.time);
  const cancelTimes = info.filter((x) => x.kind !== 'offer').map((x) => x.time).sort((a, b) => a - b);
  return (k, t, far) => {
    if (far === null) return null; // sparse data only keeps a question
    const end = chainEnd.get(k);
    if (end === undefined) return null;
    const c = lowerBound(cancelTimes, t.start);
    if (c < cancelTimes.length && cancelTimes[c]! <= t.end + CANCEL_EVIDENCE_MS) return null; // a cancel or removed text keeps the question
    for (let i = lowerBound(offerTimes, t.start - OFFER_EDGE_MS); i < byTime.length && byTime[i]!.text.time <= t.end; i++) {
      const o = byTime[i]!, T = o.text.time;
      if (pickupStop.get(o.order) === end && far.time >= T && far.time <= T + OFFER_TURN_MS) return o;
    }
    return null;
  };
}

/** REV-04 */
const isConfidentPersonal = (r: Res): boolean => r.value === 'personal' && r.rule === 'CLS-08';
/** CAN-04: a drive of `dist` meters, much longer than the straight line of `line` meters between its stops. */
function reviewDetour(f: Facts, k: number, r: Res, dist: number, line: number, explain: ExplainingOffer): void {
  const { points, stopOf, tripOf, anyIn, atHome, nearVenue, workNear, likelyOf, treated } = f;
  const t = tripOf(k), S = stopOf(k - 1).position.value, E = stopOf(k + 1).position.value;
  const confidentPersonal = isConfidentPersonal(r);
  const ratio = dist / line;
  const byMap = t.distance!.map === undefined ? null : distanceText(t.distance!.value);
  const fact = `distance ${distanceText(dist)}${byMap === null ? '' : ` without the road map (${byMap} by it)`} is ${ratio.toFixed(1)} times the straight line of ${distanceText(line)}`;
  if (r.value === 'to_pickup' || r.value === 'delivery' || r.value === 'flex' || r.value === 'commute_accepted' || confidentPersonal || r.rule === 'CAN-07') { // Q2 (answered 2026-12-09, option b): flex only records the ratio; D-73: commute_accepted too
    r.evidence.push(ev('CAN-04', `${fact}; ratio recorded only`));
  } else {
    const wps: TimedPoint[] = [...pointsIn(points.facts.points, t.start, t.end)];
    for (const part of t.parts) {
      if (part.source === 'dashcam') wps.push(...(points.periods[part.period]?.fixes.slice(part.first, part.last + 1) ?? []));
    }
    let far: TimedPoint | null = null, farM = -1;
    for (const w of wps) { const m = segDist(w, S, E); if (m > farM) { far = w; farM = m; } }
    // CAN-03: no candidate at home, or near a work label with no order event within 3 h of the trip.
    const excluded = far !== null && (atHome(far, t.start, t.end) || (workNear(far) && !anyIn(t.start - NEAR_EVENT_MS, t.end + NEAR_EVENT_MS)));
    const cands = far !== null && !excluded ? nearVenue(far) : [];
    const offer = cands.length > 0 || ratio > LARGE_DETOUR_RATIO ? explain(k, t, far) : null; // only a trip this rule would ask
    if (offer !== null) { // design 0054, D-76 (Q1 a, Q2 a): the offer explains the turn; ratio only, venues listed
      const after = Math.round((far!.time - offer.text.time) / MINUTE_MS);
      const venues = cands.length > 0 ? `; a venue near the farthest point, no review: ${cands.map((c) => c.store).join(', ')}` : '';
      r.evidence.push(ev('CAN-04', `${fact}; ratio recorded only: explained by the order offer at ${new Date(offer.text.time).toISOString()}, ${offer.text.store} (text message), for order ${offer.order}; the car went ${distanceText(farM)} off the straight line ${after} min after the text${venues}`));
    } else if (cands.length > 0) {
      r.evidence.push(ev('CAN-04', `${fact}; a venue near the farthest point: ${cands.map((c) => c.store).join(', ')}`));
      const near = cands.map((c) => c.store).join(' or '), off = `went ${distanceText(farM)} off the straight line`;
      r.reviews.push(r.value === 'unknown' ? tripReview(t, 'CAN-04', ...treated(k, 'unknown', `${off}, near ${near}.`))
        : tripReview(t, 'CAN-04', `Did you drive toward ${near} for an order that was cancelled? The drive ${off}. The app treats it as "${CATEGORY_NAMES[r.value]}".`,
          [yes('cancelled_order'), ...(r.value === 'cancelled_order' ? likelyOf(k, no('personal')) : [{ label: `No, keep ${categoryWords(r.value)}`, category: r.value }])]));
    } else if (ratio > LARGE_DETOUR_RATIO) {
      r.evidence.push(ev('CAN-04', `${fact}; no venue near the farthest point`));
      r.reviews.push(tripReview(t, 'CAN-04', ...treated(k, r.value, byMap === null ? `was ${distanceText(dist)}, and the straight line is ${distanceText(line)}.` : `is ${byMap} by the road map and ${distanceText(dist)} without it, and the straight line is ${distanceText(line)}.`)));
    } else r.evidence.push(ev('CAN-04', `${fact}; no venue near the farthest point, ratio recorded only`));
  }
}

/** CAN-04, REV-02: the questions about long ways and long drives. */
function reviewDrives(f: Facts, work: Work): void {
  const { stopOf, tripOf, drives, anyIn, treated } = f;
  const { cat, answered } = work;
  const explain = offerExplainer(f);
  for (const k of drives) {
    if (answered.has(k)) continue;
    const t = tripOf(k), r = cat.get(k)!;
    const S = stopOf(k - 1).position.value, E = stopOf(k + 1).position.value;
    const line = haversineMeters(S, E), dist = t.distance === null ? undefined : plainMeters(t.distance); // DIST-12: tested without the road map
    if (dist !== undefined && line >= DETOUR_MIN_LINE_M && dist > DETOUR_RATIO * line && dist > line + DETOUR_EXTRA_M) reviewDetour(f, k, r, dist, line, explain); // CAN-04
    // REV-02
    if (t.end - t.start > LONG_DRIVE_MS && !isConfidentPersonal(r) && !anyIn(t.start, t.end)) {
      r.reviews.push(tripReview(t, 'REV-02', ...treated(k, r.value, `lasted ${Math.round((t.end - t.start) / MINUTE_MS)} min with no pickup or delivery during it.`)));
    }
  }
}

/** A question on a stop. */
function stopReview(f: Facts, work: Work, i: number, rule: string, question: string, range?: TimeRange, about?: Review['about']): void {
  const { stopOf } = f;
  const { stopReviews } = work;
  const it = stopOf(i);
  const r: Review = { rule, question, key: { start: range?.start ?? it.start, end: range?.end ?? it.end, position: it.position.value }, ...(about === undefined ? {} : { about }) };
  stopReviews.set(i, [...(stopReviews.get(i) ?? []), r]);
}

/** CAN-01, CAN-02, CAN-05, CAN-07 (g): the question on a stop outside CAN-07 (a). */
function askOutside(f: Facts, work: Work): void {
  const { stopOf, nearVenue } = f;
  const { outside, unanswered } = work;
  for (const [i, rule] of outside) {
    if (!unanswered.has(i)) continue;
    const it = stopOf(i), min = Math.round((it.end - it.start) / MINUTE_MS), near = nearVenue(it.position.value).map((c) => c.store).join(' or ');
    stopReview(f, work, i, rule, `What was this stop? ${rule === 'CAN-05' ? `You stayed ${min} min near ${near}, and your DoorDash data has no order here, but it has one within 3 hours before or after.`
      : rule === 'CAN-01' ? `You stopped for ${min} min during a dash near ${near}, and your DoorDash data has no order here. It may have been a cancelled order.`
        : `You stopped for ${min} min during a dash, and your DoorDash data has no order here. The app knows no store near it.`} Until you answer, the drives around it stay as they are.`);
  }
}

/** CAN-07 (h): one item in the place of (c)'s and (g)'s, on the stop and on the window trips that would change sides, so none does unasked. */
function askAgain(f: Facts, work: Work, i: number, w: StopWindow | null): void {
  const { splits, stopOf, tripOf } = f;
  const { cat, answered, stopReviews } = work;
  const it = stopOf(i), splitsNow = splits.would.has(it.start);
  // The drives that change: not one with an answer of its own, nor one that is not business anyway.
  const turned = (w?.trips ?? []).filter((k) => { const v = cat.get(k)!.value; return !answered.has(k) && v !== 'personal' && (splitsNow || (v !== 'unknown' && !NOT_BUSINESS.includes(v))); });
  const lengths = turned.map((k) => tripOf(k).distance?.value ?? null);
  const which = turned.length === 0 ? 'no drive' : `${turned.length} ${turned.length === 1 ? 'drive' : 'drives'}${lengths.includes(null) ? '' : ` (${distanceText(lengths.reduce<number>((sum, m) => sum + m!, 0))})`}`;
  const question = `What was this stop? You said "Personal stop", ${splitsNow ? 'which left the drives around it as they were' : 'which made the drives around it personal'}. The distances or orders here have changed since: the same answer would now ${splitsNow
    ? `make ${which} personal` : `count ${which} as business`}.${turned.length === 0 ? '' : ` Until you answer, ${turned.length === 1 ? 'this drive stays' : 'these drives stay'} out of the IRS log.`}`;
  const review: Review = { rule: 'CAN-07', question, key: { start: it.start, end: it.end, position: it.position.value } };
  stopReviews.set(i, [...(stopReviews.get(i) ?? []), review]);
  for (const k of turned) cat.get(k)!.reviews.push(review);
}

/** Every one of these drives has a business category. */
const allBusiness = ({ cat }: Work, trips: readonly number[]): boolean => trips.every((k) => { const v = cat.get(k)!.value; return v !== 'unknown' && !NOT_BUSINESS.includes(v); });

/** CAN-07 (c): the evidence on each unexplained stop, what "Personal stop" does there, and one item per open stop, on the stop and on every window trip (one key, design 0033 5.4). */
function reviewUnexplained(f: Facts, work: Work): void {
  const { splits, stopOf, tripOf, nearVenue } = f;
  const { cat, answered, unexplained, unanswered, changed, personal, passedWhy, stopReviews, canEvidence, ifPersonal } = work;
  for (const [i, w] of unexplained) {
    const it = stopOf(i);
    const trips = `${w.trips.length} trip${w.trips.length === 1 ? '' : 's'}`;
    const kind = personal.get(i);
    // REV-09: what the button "Personal stop" does. A drive with an answer of its own keeps it; "Cancelled order" on the drive into the stop goes with a new answer.
    const turned = kind === 'long' || (w.long && !w.inHand) ? w.trips.filter((k) => !answered.has(k) || (k === i - 1 && cat.get(k)!.value === 'cancelled_order')) : [];
    const lengths = turned.map((k) => tripOf(k).distance?.value ?? null);
    ifPersonal.set(i, { splits: splits.would.has(it.start), drives: turned.length, meters: lengths.includes(null) ? null : lengths.reduce<number>((sum, m) => sum + m!, 0),
      business: allBusiness(work, w.trips) });
    const venues = nearVenue(it.position.value).map((c) => c.store);
    const venueLine = venues.length > 0 ? [ev('CAN-07', `venues near the stop: ${venues.join(', ')}`)] : []; // CAN-01's candidates
    if (kind !== undefined) {
      canEvidence.set(i, [ev('CAN-07', `${passedWhy.get(i) ?? `personal stop by your answer`}; ${span(w)}; ${figures(w)}${kind === 'short' ? '' : `; long: ${reason(w)}`}: ${kind === 'short'
        ? 'passed through, trips stay business' : 'the dash session is split here, trips personal'}`), ...venueLine]);
      continue;
    }
    const wouldDo = w.long && !w.inHand ? `a Personal stop answer would end the dash here and make the ${trips}${w.path === null ? '' : `, ${pathText(w)}`} personal (${reason(w)})`
      : `a Personal stop answer would pass this stop through: the ${trips}${w.path === null ? '' : `, ${pathText(w)}`} stay business`;
    canEvidence.set(i, [ev('CAN-07', `no order event on this ${Math.round((it.end - it.start) / MINUTE_MS)} min stop during a dash; ${span(w)}; ${figures(w)}`), ev('CAN-07', wouldDo),
      ...venueLine]);
    if (!unanswered.has(i) || changed.has(i)) continue; // explained by a gas station or cancelled order answer; or (h) asks
    const came = it.back === undefined ? '' : `The car ${it.back === 'start' ? 'came back to the place it had just left' : 'was already at the place where it stopped again later'}. `; // SEG-11 d
    const question = `What was this stop? ${came}${Math.max(1, Math.round((it.end - it.start) / MINUTE_MS))} min during a dash with no order event, ${Math.round((w.to - w.from) / MINUTE_MS)} min between the ${w.fromKind} and the ${w.toKind}.`;
    const review: Review = { rule: 'CAN-07', question, key: { start: it.start, end: it.end, position: it.position.value } };
    stopReviews.set(i, [...(stopReviews.get(i) ?? []), review]);
    for (const k of w.trips) cat.get(k)!.reviews.push(review);
  }
}

/** CAN-07 (g): the evidence and the button's effect on the stops outside (a); the evidence is what the day view finds them by. */
function noteOutside(f: Facts, work: Work): void {
  const { kept, splits, stopOf, tripOf, isDrive, nearVenue, gasAt } = f;
  const { cat, answered, unexplained, outside, unanswered, changed, personal, splitWindow, canEvidence, ifPersonal, undoes } = work;
  for (const i of changed.keys()) undoes.set(i, 'wait'); // (h): any answer ends the wait of the drives
  for (const i of outside.keys()) {
    const it = stopOf(i), w = splitWindow.get(i), long = personal.get(i) === 'long', again = changed.get(i);
    const own = (k: number): boolean => answered.has(k) && !(k === i - 1 && cat.get(k)!.value === 'cancelled_order');
    const turned = w === undefined ? [] : w.trips.filter((k) => !own(k) && (long || cat.get(k)!.value !== 'personal'));
    const lengths = turned.map((k) => tripOf(k).distance?.value ?? null);
    ifPersonal.set(i, { splits: splits.would.has(it.start), drives: turned.length, meters: lengths.includes(null) ? null : lengths.reduce<number>((sum, m) => sum + m!, 0), business: again !== null && again !== undefined && allBusiness(work, again.trips) });
    // REV-09: another answer gives the drives back only where no other split holds them all.
    const held = (k: number): boolean => [...personal].some(([j, kind]) => j !== i && kind === 'long' && (unexplained.get(j) ?? splitWindow.get(j))!.trips.includes(k));
    if (long) { if (!w!.trips.every(held)) undoes.set(i, 'split'); } else if (isDrive(i - 1) && (gasAt[i] !== null || (answered.has(i - 1) && cat.get(i - 1)!.value === 'cancelled_order'))) undoes.set(i, 'drive');
    const venues = nearVenue(it.position.value).map((c) => c.store), ans = answerOf(kept, it);
    const note = long ? `personal stop by your answer; ${span(w!)}; ${figures(w!)}; long: ${reason(w!)}: the dash session is split here, trips personal`
      : changed.has(i) ? `your Personal stop answer would now do something else than when it was given, so it is not used${again ? `; ${span(again)}; ${figures(again)}` : ''}`
      : unanswered.has(i) || ans === undefined ? (w === undefined || turned.length === 0 ? 'a Personal stop answer would change no drive'
        : `a Personal stop answer would end the dash here and make ${turned.length} trip${turned.length === 1 ? '' : 's'} personal; ${span(w)}; ${figures(w)}; ${reason(w)}`)
        : `${ans.waiting === true ? 'waiting for an order, or back for one,' : ans.cancelled === true ? 'cancelled order' : 'personal stop'} by your answer; no drive changed`;
    canEvidence.set(i, [ev('CAN-07', note), ...(venues.length > 0 ? [ev('CAN-07', `venues near the stop: ${venues.join(', ')}`)] : [])]);
  }
}

/** FLX-02: a Flex station followed by a run of short stops suggests a block. */
function suggestFlex(f: Facts, work: Work): void {
  const { timeZone, items, places, n, stopOf, home, hasEv, blockOf } = f;
  items.forEach((it, i) => {
    if (it.kind !== 'stop' || it.offerPoint || blockOf[i]! >= 0) return;
    const pos = it.position.value;
    if (!places.some((p) => p.kind === 'place' && p.tag === 'flex_station' && haversineMeters(p.center, pos) <= p.reach)) return;
    let last = i, run = 0;
    for (let j = i + 2; j < n && items[j]!.end - items[j]!.start < FLEX_SHORT_STOP_MS && !home[j] && !hasEv[j]; j += 2) {
      if (!stopOf(j).offerPoint) { run++; last = j; } // EVT-08 c: an offer point is no stop of the run
    }
    if (run >= FLEX_MIN_STOPS) stopReview(f, work, i, 'FLX-02', `Were you working an Amazon Flex block ${rangeIn({ start: it.start, end: items[last]!.end }, timeZone, it.start)}? You visited the Flex station, then made ${run} short stops.`, { start: it.start, end: items[last]!.end });
  });
}

/**
 * CLS-13 (answered 2026-12-09, option a): an answer that matches no trip sends the drive trips its range overlaps to review;
 * when it overlaps no drive, the stops and other trips it overlaps carry the item, so the answer never vanishes.
 */
function askOrphans(f: Facts, work: Work, orphans: readonly Orphan[]): void {
  const { timeZone, items, drives } = f;
  const { cat, answered, otherTrip } = work;
  for (const { a, ai } of orphans) {
    // On a drive the user can give the answer again; elsewhere it is a statement (REV-09 g).
    // `others`: the other drives this answer is asked about. "Yes" on one leaves them asking; forgetting the answer does not (issue #447).
    const lost = (it: Item, drive: boolean, others = 0): string => `You marked a drive ${rangeIn(a, timeZone, it.start)} as "${CATEGORY_NAMES[a.category]}", but no drive has these times now`
      + (drive ? `. Is this drive, ${rangeIn(it, timeZone, it.start)}, "${CATEGORY_NAMES[a.category]}" too?${others === 0 ? '' : ` This old answer also covers ${others === 1 ? 'another drive' : `${others} other drives`}; forgetting it removes it there too.`}` : ', so your answer is not used.');
    const about = { kind: 'categories' as const, value: a };
    const overlaps = (i: number): boolean => items[i]!.start < a.end && items[i]!.end > a.start;
    // An older answer that applies again (a split drive became one again) does not settle a newer one (issue #447).
    const hit = drives.filter((k) => overlaps(k) && (answered.get(k) ?? -1) < ai);
    if (hit.length > 0) { for (const k of hit) cat.get(k)!.reviews.push({ ...tripReview(items[k]!, 'CLS-13', lost(items[k]!, true, hit.length - 1), [yes(a.category)]), about }); continue; }
    if (drives.some((k) => overlaps(k))) continue;
    items.forEach((it, i) => {
      if (!overlaps(i)) return;
      if (it.kind === 'stop') stopReview(f, work, i, 'CLS-13', lost(it, false), undefined, about);
      else otherTrip.set(i, [...(otherTrip.get(i) ?? []), { ...tripReview(it, 'CLS-13', lost(it, false)), about }]);
    });
  }
}

/**
 * CAN-06: a cancel or removed text is evidence on an existing CAN-01, CAN-07 or CLS-07 item that overlaps the 60 min before it.
 * Texts never add or change a review item, a category or a distance.
 */
function textEvidence(f: Facts, work: Work): Map<number, Evidence[]> {
  const { items, info } = f;
  const { cat, stopReviews } = work;
  const textEv = new Map<number, Evidence[]>();
  const held = items.flatMap((_, i): number[] => (items[i]!.kind === 'stop'
    ? (stopReviews.get(i) ?? []).some((r) => r.rule === 'CAN-01' || r.rule === 'CAN-07')
    : (cat.get(i)?.reviews ?? []).some((r) => r.rule === 'CLS-07')) ? [i] : []);
  for (const t of info) {
    if (t.kind === 'offer') continue;
    for (const i of held) {
      if (items[i]!.start > t.time || items[i]!.end < t.time - CANCEL_EVIDENCE_MS) continue;
      const note = `a ${t.kind === 'cancel' ? 'cancellation' : 'removal'} text${t.store ? ` for ${t.store}` : ''} at ${new Date(t.time).toISOString()} (text message)`;
      textEv.set(i, [...(textEv.get(i) ?? []), ev('CAN-06', note)]);
    }
  }
  return textEv;
}

/** The items with what the steps found; REV-01: a category with a review item is held at 0.5. */
function writeItems(f: Facts, work: Work, chainOf: ReadonlyMap<number, TripChain>, textEv: ReadonlyMap<number, Evidence[]>): Item[] {
  const { items, splits } = f;
  const { cat, picked, outside, personal, stopReviews, canEvidence, ifPersonal, undoes, otherTrip } = work;
  // CAN-07 (d), issue #458: "Cancelled order" is about the whole drive in. An answer about it also keeps EVT-08 from cutting it (issue #487).
  const cancels = (i: number): TimeRange | null => {
    const t = personal.get(i) === 'long' ? splits.into.get(items[i]!.start) : undefined;
    return t !== undefined && t.start !== items[i - 1]!.start ? t : null;
  };
  return items.map((it, i): Item => {
    if (it.kind === 'stop') {
      const more = stopReviews.get(i), tev = textEv.get(i), can = canEvidence.get(i);
      const venue = picked.get(i);
      const pick = venue === undefined ? [] : [ev('VEN-06', `you picked "${venue.name}" (${venue.id === null ? 'a store from your DoorDash pickups' : `OpenStreetMap ${venue.id}`}) for this cancelled order`)];
      const evidence = [...it.evidence, ...(can ?? []), ...(tev ?? []), ...pick];
      return { ...it, evidence, ...(venue === undefined ? {} : { picked: venue }), personal: personal.get(i) ?? null, ...(ifPersonal.has(i) ? { ifPersonal: ifPersonal.get(i)! } : {}), ...(outside.has(i) ? { asks: outside.get(i)! } : {}), ...(undoes.has(i) ? { undoes: undoes.get(i)! } : {}), ...(cancels(i) === null ? {} : { cancels: cancels(i)! }), reviews: more ? [...it.reviews, ...more] : it.reviews };
    }
    const r = cat.get(i);
    if (!r) { const more = otherTrip.get(i); return more ? { ...it, reviews: [...it.reviews, ...more] } : it; }
    // REV-07: an answer keeps confidence 1 while its contradiction item is open (design 0019).
    const confidence = r.reviews.some((x) => x.rule !== 'REV-07') ? Math.min(r.confidence, IN_REVIEW) : r.confidence;
    return { ...it, category: { value: r.value, confidence, evidence: [...r.evidence, ...(textEv.get(i) ?? [])] }, chain: chainOf.get(i) ?? null, reviews: [...it.reviews, ...r.reviews] };
  });
}

/** CLS, FLX, CAN, REV-01 to REV-04: a new item list; drive trips get `category`, trips and stops get their review items. */
export function classify(input: ClassifyInput): Item[] {
  if (input.items.length === 0) return [];
  const f = factsOf(input);
  const fromDash = commuteFromDash(f);
  const marks: Marks = { fromDash, toDash: commuteToDash(f, fromDash), flexMark: flexDrives(f), refuel: refuelDrives(f) };
  const work: Work = {
    cat: new Map(f.drives.map((k) => [k, baseCategory(f, marks, k)])), answered: new Map(), picked: new Map(),
    unexplained: new Map(), outside: new Map(), unanswered: new Set(), changed: new Map(), personal: new Map(), passedWhy: new Map(), splitWindow: new Map(),
    stopReviews: new Map(), otherTrip: new Map(), canEvidence: new Map(), ifPersonal: new Map(), undoes: new Map(),
  };
  findUnexplained(f, marks, work);
  findOutside(f, work);
  const orphans = applyAnswers(f, work, askDetourHome(f, work));
  readStopAnswers(f, work);
  makePersonal(f, work);
  followCommutes(f, work);
  reviewDrives(f, work);
  askOutside(f, work);
  for (const [i, w] of work.changed) askAgain(f, work, i, w);
  reviewUnexplained(f, work);
  noteOutside(f, work);
  suggestFlex(f, work);
  askOrphans(f, work, orphans);
  return writeItems(f, work, chainsOfDrives(f), textEvidence(f, work));
}

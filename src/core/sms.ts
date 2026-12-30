// DoorDash order-offer texts as evidence (design 0018; rules SRC-09, EVT-08, CAN-06). Pure: no DOM, network,
// storage, clock or randomness. Times are epoch ms UTC. Message bodies never leave readSmsFile: only the kept
// fields do (never shown, logged, sent to a service or given to the AI assistant).
import { anchorFlags, answerMatches, chainsOf, type CategoryAnswer, type Chain, type FlexBlock } from './classify';
import { measureInto, type DistCtx } from './distance';
import type { Order } from './doordash';
import { carAt, distanceText, type LatLng } from './geo';
import { splitWay } from './roadMap';
import { interpolate } from './segment-events';
import { splitTrip } from './segment-google';
import { plainMeters, type DriveAnswer, type Evidence, type Item, type KnownPlace, type Stop, type Trip, type WTrip } from './segment';
import type { TimeRange } from './timeline';
import { SESSION_GAP_MS, type Session } from './sessions';
import { pointsIn, type TimedPoint } from './track';

// ---- Numbers (starting values, to check on golden data; design 0018, section 4) ----
const MINUTE_MS = 60_000;
/** EVT-08 a: an order's pickup lies 0 to this long after its offer text. */
export const OFFER_WINDOW_MS = 90 * MINUTE_MS;
/** SRC-09: an offer of the same store this soon after a kept one is a resend. */
export const RESEND_MS = 2 * MINUTE_MS;
const PAIR_CONFIDENCE = 0.9;

// ---- Types (design 0018, section 4) ----
export type TextKind = 'offer' | 'cancel' | 'removed';
export interface DoorDashText {
  kind: TextKind;
  /** Epoch ms UTC. */
  time: number;
  /** offer, cancel: untrusted text (CLAUDE.md rule 7); null for `removed`. */
  store: string | null;
  /** offer: n of "and n other store(s)"; 0 = unstacked. */
  others: number;
  /** SRC-05: the index is the message's place in the stored `listSms`. */
  origin: { fileId: string; index: number };
}
export interface SmsCounts { otherSender: number; sent: number; unused: number }
export interface SmsFile {
  fileId: string;
  texts: DoorDashText[];
  counts: SmsCounts;
  /** SRC-09: what to keep as the raw source, and how many messages were left out of it. */
  stored: { text: string; dropped: number };
}
export type SmsParse = { ok: true; file: SmsFile } | { ok: false; error: string };

// ---- SRC-09: reading one file ----
interface Message { adress: string; body: string; time: number; type: number }
type Template = { kind: TextKind; store: string | null; others: number };

const OFFER_RE = /^New Order: Go to (.+?)(?: and (\d+) other stores?)?[.!]?$/i;
const CANCEL_RE = /\byour order from (.+?) (?:was|has been) cancell?ed\b/i;
const REMOVED_RE = /^You didn.t confirm this delivery in time\. We removed it/i;

/** SRC-09: the template a body matches, with only the kept parts (never a customer's name or address); null for the rest. */
function matchTemplate(body: string): Template | null {
  const text = body.trim();
  const o = OFFER_RE.exec(text);
  if (o) return { kind: 'offer', store: o[1]!.trim(), others: o[2] === undefined ? 0 : Number(o[2]) };
  const c = CANCEL_RE.exec(text);
  if (c) return { kind: 'cancel', store: c[1]!.trim(), others: 0 };
  if (REMOVED_RE.test(text)) return { kind: 'removed', store: null, others: 0 };
  return null;
}

const isMessage = (m: unknown): m is Message => {
  if (typeof m !== 'object' || m === null) return false;
  const r = m as Record<string, unknown>;
  return typeof r.adress === 'string' && typeof r.body === 'string' && typeof r.time === 'number' && Number.isFinite(r.time) && typeof r.type === 'number';
};

/** SRC-09, SRC-05: reads one phone export of DoorDash's conversation into small records. */
export function readSmsFile(text: string, fileId: string): SmsParse {
  let json: unknown;
  try { json = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text); } catch { json = null; }
  const list = typeof json === 'object' && json !== null ? (json as { listSms?: unknown }).listSms : undefined;
  if (!Array.isArray(list) || !list.every(isMessage)) {
    return { ok: false, error: 'This is not a text-message export: it needs a "listSms" list of messages with an address, a body, a time and a type.' };
  }
  const messages = list as Message[];
  const templates = messages.map((m) => (m.type === 1 ? matchTemplate(m.body) : null));
  // DoorDash's sender: at least half of whose received messages match a template (no number is hard-coded).
  const received = new Map<string, { all: number; matched: number }>();
  messages.forEach((m, i) => {
    if (m.type !== 1) return;
    const r = received.get(m.adress) ?? { all: 0, matched: 0 };
    r.all++;
    if (templates[i]) r.matched++;
    received.set(m.adress, r);
  });
  let sender: string | null = null, best = 0;
  for (const [a, r] of received) if (r.matched > best && r.matched * 2 >= r.all) { sender = a; best = r.matched; }
  if (sender === null) return { ok: false, error: 'No messages from DoorDash were found in this file.' };

  const counts: SmsCounts = { otherSender: 0, sent: 0, unused: 0 };
  const kept: Message[] = [];
  const texts: DoorDashText[] = [];
  messages.forEach((m, i) => {
    // Only other senders' messages are left out of the stored copy (D-45 (4)); sent messages in DoorDash's
    // conversation stay stored but are never read.
    if (m.adress !== sender) { counts.otherSender++; return; }
    const index = kept.length;
    kept.push(m);
    if (m.type !== 1) { counts.sent++; return; }
    const t = templates[i];
    if (!t) { counts.unused++; return; }
    texts.push({ kind: t.kind, time: m.time, store: t.store, others: t.others, origin: { fileId, index } });
  });
  // Stored raw source (D-12): the file as imported when nothing is left out, else only DoorDash's messages.
  const dropped = counts.otherSender;
  const stored = dropped === 0 ? text : JSON.stringify({ listSms: kept, size: 0 });
  return { ok: true, file: { fileId, texts, counts, stored: { text: stored, dropped } } };
}

// ---- SRC-09: several files ----
/** SRC-09, SRC-07: identical (kind, time, store) records collapse; an offer of the same store and stack count within 2 min of a kept one is a resend. */
export function mergeSms(files: readonly SmsFile[]): DoorDashText[] {
  const all = files.flatMap((f) => f.texts).sort((a, b) => a.time - b.time || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0)
    || ((a.store ?? '') < (b.store ?? '') ? -1 : (a.store ?? '') > (b.store ?? '') ? 1 : 0));
  const seen = new Set<string>();
  const lastOffer = new Map<string, number>();
  const out: DoorDashText[] = [];
  for (const t of all) {
    const key = `${t.kind}|${t.time}|${t.store ?? ''}`;
    if (seen.has(key)) continue;
    if (t.kind === 'offer') {
      // A changed "n other stores" count is a new batch, never a resend (EVT-08 a, D-73).
      const offerKey = `${t.store!}|${t.others}`;
      const prev = lastOffer.get(offerKey);
      if (prev !== undefined && t.time - prev <= RESEND_MS) continue;
      lastOffer.set(offerKey, t.time);
    }
    seen.add(key);
    out.push(t);
  }
  return out;
}

// ---- EVT-08 (a): pairing ----
export interface Offer { order: string; text: DoorDashText; confidence: number; evidence: Evidence[] }

/** EVT-08 a: the words of a name: case and punctuation ignored, "and" and "&" dropped (D-73). */
const words = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w !== '' && w !== 'and');
/** EVT-08 a: the export's name, without a final " (...)", then without a final " - <code>" or " #<code>" (a code holds a digit). */
const beforeParen = (s: string): string => s.replace(/\s*\([^()]*\)\s*$/, '');
const beforeCode = (s: string): string => s.replace(/\s*(?:\s-\s*|#)[^\s()#-]*\d[^\s()#-]*\s*$/, '');
const startsWith = (a: readonly string[], b: readonly string[]): boolean => b.length <= a.length && b.every((w, i) => a[i] === w);

/**
 * EVT-08 a (D-73): a text names an order's store when, for one of the export name's forms (whole, before a final " (...)",
 * and that without a final code), the words are equal, the letters and digits run together are equal, or one name's words
 * start the other's. A comparison, never a key (VEN-05).
 */
export function sameStore(text: string, store: string): boolean {
  const t = words(text);
  if (t.length === 0) return false;
  const p = beforeParen(store);
  return [store, p, beforeCode(p)].some((form) => {
    const e = words(form);
    return e.length > 0 && (e.join('') === t.join('') || startsWith(t, e) || startsWith(e, t));
  });
}

/**
 * EVT-08 a: offers that pair, in time order, each take the unpaired order of the same store whose pickup lies 0 to 90 min
 * after the text (earliest pickup first) and which was not created after it. An offer pairs when it is unstacked, or when it
 * is stacked ("and n other stores") and no order is in hand at its time (EVT-04: picked up, not yet delivered), so it names
 * one of the offer's own stores (D-45 (1), #136). A later offer of the same store with a smaller stack count means the
 * earlier batch was declined: it takes the earlier offer's order, which turns information; with a larger count the earlier
 * batch was accepted and the later text is information (D-73). `info`: unpaired offers, stacked offers with an order in
 * hand, cancel and removed texts.
 */
export function pairOffers(orders: readonly Order[], texts: readonly DoorDashText[]): { offers: Offer[]; info: DoorDashText[] } {
  const byPickup = [...orders].sort((a, b) => a.pickup - b.pickup);
  const takenBy = new Map<string, DoorDashText>();
  const offerOf = new Map<DoorDashText, Offer>();
  const info: DoorDashText[] = [];
  for (const t of [...texts].sort((a, b) => a.time - b.time)) {
    if (t.kind !== 'offer' || (t.others > 0 && orders.some((o) => o.pickup <= t.time && t.time < o.delivery))) { info.push(t); continue; }
    let lo = 0, hi = byPickup.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (byPickup[mid]!.pickup < t.time) lo = mid + 1; else hi = mid; }
    let hit: Order | undefined;
    for (let i = lo; i < byPickup.length && byPickup[i]!.pickup - t.time <= OFFER_WINDOW_MS; i++) {
      const o = byPickup[i]!;
      if (!sameStore(t.store!, o.store) || (o.created !== null && o.created > t.time)) continue;
      const prev = takenBy.get(o.id);
      const batch = prev !== undefined && prev.others !== t.others && sameStore(t.store!, prev.store!);
      if (batch && prev.others < t.others) break; // D-73: a batch added to an accepted one; the text is information
      if (prev && !batch) continue;
      hit = o;
      break;
    }
    if (!hit) { info.push(t); continue; }
    const prev = takenBy.get(hit.id);
    if (prev) { offerOf.delete(prev); info.push(prev); } // D-73: the earlier, larger batch was declined
    takenBy.set(hit.id, t);
    const min = Math.round((hit.pickup - t.time) / MINUTE_MS);
    offerOf.set(t, {
      order: hit.id, text: t, confidence: PAIR_CONFIDENCE,
      evidence: [{ rule: 'EVT-08', note: `${t.others > 0 ? `an offer text for ${t.store} and ${t.others} other store${t.others > 1 ? 's' : ''}, no order in hand,` : `an unstacked offer text for ${t.store}`} at ${new Date(t.time).toISOString()}, ${min} min before the pickup` }],
    });
  }
  const offers = [...offerOf.values()].sort((a, b) => a.text.time - b.text.time);
  return { offers, info: info.sort((a, b) => a.time - b.time) };
}

// ---- EVT-08 (b): placement ----
/** EVT-08 b: a fix this close to T takes the offer point; T this close to a trip's end or start is taken as the stop there (EVT-03's window). */
const EDGE_MS = 60_000;
const FIX_POINT_CONFIDENCE = 0.95;
const INTERPOLATED_POINT_CONFIDENCE = 0.7;
const ev = (rule: string, note: string): Evidence => ({ rule, note });
const iso = (t: number): string => new Date(t).toISOString();

export interface PlaceInput {
  items: readonly Item[]; orders: readonly Order[]; sessions: readonly Session[]; places: readonly KnownPlace[];
  blocks: readonly FlexBlock[]; offers: readonly Offer[]; ctx: DistCtx;
  /** The user's answers: a trip they touch is never split (CLS-13, SEG-12, DIST-09: an accepted road distance). A VEH-03 answer does not stop a split: each part keeps it (issue #436). */
  answers: { categories: readonly CategoryAnswer[]; drives: readonly DriveAnswer[]; roads?: readonly TimeRange[] };
}

/** The waypoints of a trip: Timeline points over its Timeline parts, fixes over its dashcam parts (as EVT-02 reads them). */
function waypointsOf(trip: Trip, ctx: DistCtx): TimedPoint[] {
  const out: TimedPoint[] = [];
  for (const p of trip.parts) {
    if (p.source === 'timeline') out.push(...pointsIn(ctx.facts.points, p.start, p.end));
    else out.push(...ctx.periods[p.period]!.fixes.slice(p.first, p.last + 1));
  }
  return out.sort((a, b) => a.time - b.time);
}

/** SEG-14 a's reading: the dashcam fix nearest `t` among the trip's dashcam parts. */
function nearestFix(trip: Trip, t: number, ctx: DistCtx): { fix: TimedPoint; diff: number } | null {
  let best: { fix: TimedPoint; diff: number } | null = null;
  for (const p of trip.parts) {
    if (p.source !== 'dashcam') continue;
    const fixes = ctx.periods[p.period]!.fixes.slice(p.first, p.last + 1);
    let lo = 0, hi = fixes.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (fixes[mid]!.time < t) lo = mid + 1; else hi = mid; }
    for (const k of [lo - 1, lo]) {
      const f = fixes[k];
      if (f && (best === null || Math.abs(f.time - t) < best.diff)) best = { fix: f, diff: Math.abs(f.time - t) };
    }
  }
  return best;
}

/** The first item at or after the start of `lo` that holds `t`; a stop wins over the trip that ends at it. */
function holding(items: readonly Item[], lo: number, t: number): number {
  for (let i = lo; i < items.length; i++) if (items[i]!.end >= t) return items[i]!.kind === 'trip' && items[i]!.end === t ? i + 1 : i;
  return -1;
}

/** Drops from a trip the working fields splitTrip needed. */
const plainTrip = (t: WTrip): Trip => ({
  kind: 'trip', start: t.start, end: t.end, mode: t.mode, parts: t.parts, activities: t.activities, route: t.route, awaiting: t.awaiting,
  carryInMeters: t.carryInMeters, offerAt: t.offerAt, distance: t.distance, category: t.category, chain: t.chain, vehicle: t.vehicle, confidence: t.confidence, evidence: t.evidence, reviews: t.reviews, ...(t.closed ? { closed: t.closed } : {}), ...(t.roadCounted !== undefined ? { roadCounted: t.roadCounted } : {}), ...(t.plainCarry !== undefined ? { plainCarry: t.plainCarry } : {}), ...(t.offerTimes !== undefined ? { offerTimes: t.offerTimes } : {}), ...(t.lead ? { lead: t.lead } : {}),
});

/**
 * EVT-08 b, c. After the full buildSessions and before classify: per session, T is the earliest paired offer and P the first
 * pickup stop; only the chain CLS-01 takes (Conventions) is read. The result keeps SEG-01 because trips are only cut with
 * splitTrip; the Flex blocks come back re-indexed for the inserted stops.
 */
export function placeOffers(input: PlaceInput): { items: Item[]; blocks: FlexBlock[] } {
  const { items, orders, sessions, places, blocks, offers, ctx, answers } = input;
  const flags = anchorFlags(items, orders, places, blocks);
  const { blockOf } = flags;
  const chains = chainsOf(items, flags);
  const endsAt = new Map(chains.flatMap((c) => (c.to === null ? [] : [[c.to, c] as const])));
  const ordersById = new Map(orders.map((o) => [o.id, o]));
  const pickupStop = new Map<string, number>();
  items.forEach((it, i) => { if (it.kind === 'stop') for (const e of it.events) if (e.kind === 'pickup') pickupStop.set(e.order, i); });
  // An answer blocks a split only when it matches the whole trip as CLS-13 (categories) and SEG-12 (drives, by the trip or its activity) match it;
  // an answer on a part of an earlier split matches that part again after the next recompute.
  // DIST-09: a road answer blocks a split when it matches the whole trip by start and end (its own 2 min window).
  const touched = (t: Trip): boolean => (answers.roads ?? []).some((a) => answerMatches(a, t)) || answers.categories.some((a) => answerMatches(a, t))
    || answers.drives.some((a) => answerMatches(a, t) || t.activities.some((i) => answerMatches(a, ctx.facts.activities[i]!)));

  interface Plan { P: number; chain: Chain; T: number; offer: Offer; first: Order }
  const plans: Plan[] = [];
  for (const s of sessions) {
    const first = ordersById.get(s.orders[0] ?? '');
    const P = first ? pickupStop.get(first.id) : undefined;
    const chain = P === undefined ? undefined : endsAt.get(P);
    if (!first || P === undefined || !chain) continue;
    const mine = new Set(s.orders);
    const offer = offers.filter((o) => mine.has(o.order)).sort((a, b) => a.text.time - b.text.time)[0];
    if (offer) plans.push({ P, chain, T: offer.text.time, offer, first });
  }

  // Later sessions first: a split shifts only the items after it, so earlier plans keep their indices.
  let cur: Item[] = [...items];
  const splitAt: number[] = [];
  for (const { P, chain, T, offer, first } of plans.sort((a, b) => b.P - a.P)) {
    const into = chain.trips[chain.trips.length - 1]!;
    const last = cur[into] as Trip;
    const lo = chain.from ?? 0;
    // EVT-08 b: the chain CLS-01 takes: its origin is no Flex block stop, P is none either, the trip into P is a drive starting at most 180 min early.
    if (blockOf[P]! >= 0 || (chain.from !== null && blockOf[chain.from]! >= 0)) continue;
    if (last.mode !== 'drive' || first.pickup - last.start > SESSION_GAP_MS) continue;
    if (T < cur[lo]!.start || T >= cur[P]!.start) continue; // T must lie from the origin stop's start to the arrival at P
    const k = holding(cur, lo, T);
    if (k < 0 || k >= P) continue;
    const here = cur[k]!;

    /** The stop whose departure is T' carries the offer. */
    const mark = (j: number): void => {
      const stop = cur[j] as Stop;
      cur[j] = { ...stop, offer, evidence: [...stop.evidence, ev('EVT-08', `the offer of order ${offer.order} (text at ${iso(T)}); the effective point is the departure at ${iso(stop.end)}`)] };
      cur[into] = { ...(cur[into] as Trip), offerAt: stop.end };
    };
    if (here.kind === 'stop') { mark(k); continue; }
    if (touched(here)) continue; // a trip with a user answer: no split, no T'
    const after = (): void => { if (k + 1 !== P) mark(k + 1); }; // as on the stop after it; P gives none
    if (here.mode !== 'drive') { after(); continue; }
    if (first.pickup - here.start > SESSION_GAP_MS) continue;
    const before = cur[k - 1] as Stop, next = cur[k + 1] as Stop;
    const near = nearestFix(here, T, ctx);
    let pos: LatLng, source: 'event_fix' | 'interpolated', confidence: number, note: string;
    if (near && near.diff <= EDGE_MS) {
      pos = { lat: near.fix.lat, lng: near.fix.lng }; source = 'event_fix'; confidence = FIX_POINT_CONFIDENCE;
      note = `the car's fix nearest the offer, ${Math.round(near.diff / 1000)} s away`;
    } else {
      const dS = T - here.start, dE = here.end - T;
      if (dS <= EDGE_MS && dS <= dE) { mark(k - 1); continue; } // within 60 s of the start: the trip's start
      if (dE <= EDGE_MS) { after(); continue; }
      const p = interpolate(waypointsOf(here, ctx), T, carAt(before), carAt(next), here.start, here.end);
      if (p.why !== null) continue; // EVT-02 would ask here: evidence only, no T'
      pos = p.pos; source = 'interpolated'; confidence = INTERPOLATED_POINT_CONFIDENCE; note = `${p.note}, as EVT-02 places an event`;
    }
    // EVT-08 b readings: a trip already in review is not split; a split keeps no review item added or dropped.
    // DIST-12: all this is decided without the road map, so a question only the map raises does not count.
    const asksPlain = (t: Trip): boolean => t.reviews.some((r) => r.mapOnly !== true);
    if (asksPlain(here) || here.distance === null) continue;
    const point: Stop = {
      kind: 'stop', start: T, end: T,
      position: { value: pos, confidence, evidence: [ev('EVT-08', note)], source },
      type: { value: 'stop', confidence: 0.5, evidence: [], place: null }, visit: null, halt: null, carryMeters: 0,
      offer, offerPoint: true, personal: null, events: [], confidence,
      evidence: [ev('EVT-08', `an offer point: the offer of order ${offer.order} (text at ${iso(T)}); the effective point is here`)], reviews: [],
    };
    const wide: WTrip = { ...here, src: 'dash', from: before.leave ?? carAt(before), to: carAt(next), noMode: false, lost: false, meters: null };
    // EVT-08 b, DIST-05 (issue #252): a trip whose Google activity reaches outside it (a part of an earlier split or a trimmed
    // edge) is the parent here; when it took a share of Google's distance, that share is the total its two parts divide.
    const reaches = here.activities.some((i) => { const a = ctx.facts.activities[i]!; return a.start < here.start - EDGE_MS || a.end > here.end + EDGE_MS; });
    if (reaches && (here.distance.map?.source ?? here.distance.source) === 'activity') {
      wide.whole = { start: here.start, end: here.end, from: wide.from, to: wide.to, total: plainMeters(here.distance) - (here.plainCarry ?? here.carryInMeters) };
    }
    wide.evidence = wide.evidence.filter((e) => e.rule !== 'DIST-10');
    const cutItems = splitTrip([...cur.slice(0, k), wide, ...cur.slice(k + 1)], k, point);
    const parts = [k, k + 2].map((x): WTrip => cutItems[x] as WTrip);
    const stops = [before, point, next];
    const noRoutes: DistCtx = here.distance.map ? { ...ctx, map: { release: here.distance.map.release, route: null } } : ctx;
    parts.forEach((part, x) => { part.reviews = []; measureInto(part, stops[x]!, stops[x + 1]!, noRoutes); });
    // D-45 (3): the texts never change the review queue, and DIST-05's parts add up; otherwise the offer stays evidence only.
    const plain = parts.map((part) => plainMeters(part.distance!)), sum = plain[0]! + plain[1]!;
    if (parts.some(asksPlain) || Math.abs(sum - plainMeters(here.distance)) > 1) continue;
    // DIST-12: the parts share the map distance in proportion to their distances without it; the map's own question goes to both.
    const { map, value } = here.distance, ways = map?.way && splitWay(map.way, sum > 0 ? plain[0]! / sum : (T - here.start) / (here.end - here.start)); // DIST-07 h: each part draws its share of the way
    parts.forEach((part, x) => {
      const d = part.distance!, own = plain[x]!, share = sum > 0 ? own / sum : (part.end - part.start) / (here.end - here.start);
      if (here.distance!.source === 'map') {
        part.distance = { ...d, value: value * share, source: 'map', map: { release: map!.release, meters: own, source: d.map?.source ?? d.source, ...(ways ? { way: ways[x]! } : {}) },
          evidence: [ev('DIST-12', `this drive's share of the way on the road map (Overture Maps ${map!.release}) before the offer split it, ${distanceText(value)}; without the map ${distanceText(own)} (${d.evidence[0]!.rule})`), ...d.evidence.filter((e) => e.rule !== 'DIST-12')] };
      }
      part.reviews = here.reviews.map((r) => ({ ...r }));
      if (part.reviews.length > 0) part.distance = { ...part.distance!, confidence: Math.min(part.distance!.confidence, here.distance!.confidence) };
    });
    cur = cutItems.map((x, i) => (i === k || i === k + 2 ? plainTrip(x as WTrip) : x));
    splitAt.push(k);
    cur[into + 2] = { ...(cur[into + 2] as Trip), offerAt: T };
  }
  const shift = (i: number): number => i + 2 * splitAt.filter((k) => k < i).length;
  return { items: cur, blocks: blocks.map((b) => ({ ...b, first: shift(b.first), last: shift(b.last) })) };
}

// ---- EVT-08 (d), CAN-06: map markers ----
export interface OfferMarker {
  time: number; store: string;
  /** 'offered': a paired offer (EVT-08 d); 'info': any other text with a store (CAN-06), shown hollow. */
  kind: 'offered' | 'info';
  position: LatLng;
}

/** The car's position at `t` with no split: the stop holding it, else the trip's fix within 60 s, else EVT-02's interpolation; null outside the data. */
function positionAt(items: readonly Item[], t: number, ctx: DistCtx): LatLng | null {
  if (items.length === 0 || t < items[0]!.start || t > items[items.length - 1]!.end) return null;
  const k = holding(items, 0, t);
  const here = items[k];
  if (!here) return null;
  if (here.kind === 'stop') return here.position.value;
  const near = nearestFix(here, t, ctx);
  if (near && near.diff <= EDGE_MS) return { lat: near.fix.lat, lng: near.fix.lng };
  const endAt = (s: Stop): LatLng => (here.mode === 'drive' ? carAt(s) : s.position.value); // SEG-05 (issue #417)
  return interpolate(waypointsOf(here, ctx), t, endAt(items[k - 1] as Stop), endAt(items[k + 1] as Stop), here.start, here.end).pos;
}

/** EVT-08 d: a marker for each paired offer; CAN-06: one for each other text with a store. Texts outside the data get none (D-39). */
export function offerMarkers(items: readonly Item[], offers: readonly Offer[], info: readonly DoorDashText[], ctx: DistCtx): OfferMarker[] {
  const mark = (t: DoorDashText, kind: OfferMarker['kind']): OfferMarker[] => {
    // EVT-08 d: the stop holding this offer when there is one (the offer point, or the stop whose departure is T'); else the car's position.
    const held = items.find((i): i is Stop => i.kind === 'stop' && i.offer !== null && i.offer.text === t);
    const position = t.store === null ? null : (held ? held.position.value : positionAt(items, t.time, ctx));
    return position && t.store !== null ? [{ time: t.time, store: t.store, kind, position }] : [];
  };
  return [...offers.flatMap((o) => mark(o.text, 'offered')), ...info.flatMap((t) => mark(t, 'info'))].sort((a, b) => a.time - b.time);
}

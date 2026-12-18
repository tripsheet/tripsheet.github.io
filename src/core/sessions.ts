// Dash sessions from orders, home visits and Flex blocks (design 0013; rules SES-01 to SES-04).
// Pure: no DOM, network, storage, clock or randomness. Times are epoch ms UTC.
import type { Order } from './doordash';
import { placeHolds } from './geo';
import type { Evidence, Item, KnownPlace } from './segment';
import type { TimeRange } from './timeline';

/** SES-01, SES-03: a gap over this long between the latest delivery and the next pickup ends a session. */
export const SESSION_GAP_MS = 180 * 60_000;
const MINUTE_MS = 60_000;
const HOME_CONFIDENCE = 0.9;

export interface Session {
  /** First pickup .. latest delivery. */
  start: number; end: number;
  /** Order.id, by pickup. */
  orders: string[];
  endedBy: 'gap' | 'home' | 'flex' | 'personal' | 'last';
  confidence: number; evidence: Evidence[];
}

const ev = (rule: string, note: string): Evidence => ({ rule, note });
const stamp = (t: number): string => new Date(t).toISOString();

interface Break { at: number; cause: 'home' | 'flex' | 'personal'; evidence: Evidence }

/**
 * SES-01 to SES-04. `items` are the built timeline (its stops give SES-02's home visits; [] for SES-01 alone),
 * `flex` the user's Flex blocks (SES-04; [] until phase 3), `personal` the arrival times of long personal stops (SES-02, CAN-07 e; `personalBreaks`).
 */
export function buildSessions(orders: readonly Order[], items: readonly Item[], places: readonly KnownPlace[], flex: readonly TimeRange[], personal: readonly number[] = []): Session[] {
  // SES-02: a stop at home with no order in hand on arrival and no order event on it breaks the orders at its arrival.
  const homes = places.filter((p) => p.kind === 'home');
  const breaks: Break[] = [];
  for (const it of items) {
    if (it.kind !== 'stop' || it.events.length > 0) continue;
    if (!homes.some((h) => placeHolds(h, it.position.value, it.start, it.end))) continue; // LOC-01: a home during the stop
    if (orders.some((o) => o.pickup < it.start && it.start < o.delivery)) continue;
    breaks.push({ at: it.start, cause: 'home', evidence: ev('SES-02', `a visit home from ${stamp(it.start)} to ${stamp(it.end)} with no order in hand and no order event`) });
  }
  // SES-02, CAN-07 (e): a long personal stop breaks the orders at its arrival the same way (the caller checked: no order in hand, no order event on it).
  for (const at of personal) breaks.push({ at, cause: 'personal', evidence: ev('SES-02', `a long personal stop from ${stamp(at)} (your answer, CAN-07) with no order in hand`) });
  // SES-04: a Flex block breaks the orders by pickup at its start, always.
  for (const b of flex) breaks.push({ at: b.start, cause: 'flex', evidence: ev('SES-04', `a Flex block from ${stamp(b.start)} to ${stamp(b.end)}`) });
  breaks.sort((a, b) => a.at - b.at);

  // SES-01: orders by pickup; an order joins unless a break lies after the session's last pickup and up to this one,
  // or its pickup is more than 180 min after the latest delivery so far (an order in hand never ends a session).
  const sorted = [...orders].sort((a, b) => a.pickup - b.pickup || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const sessions: Session[] = [];
  let cur: Session | null = null;
  let lastPickup = 0;
  for (const o of sorted) {
    if (cur) {
      const brk = breaks.find((b) => b.at > lastPickup && b.at <= o.pickup);
      const gap = o.pickup - cur.end;
      if (brk || gap > SESSION_GAP_MS) {
        const gapEv = ev('SES-01', `${Math.round(gap / MINUTE_MS)} min from the latest delivery to the next pickup, over 180`);
        if (brk) {
          // A break and a long gap both end it: the break names the cause, and the certainty of the gap wins.
          const both = gap > SESSION_GAP_MS;
          cur.endedBy = brk.cause; cur.confidence = brk.cause !== 'flex' && !both ? HOME_CONFIDENCE : 1;
          cur.evidence = both ? [brk.evidence, gapEv] : [brk.evidence];
        } else { cur.endedBy = 'gap'; cur.evidence = [gapEv]; }
        sessions.push(cur);
        cur = null;
      }
    }
    if (!cur) cur = { start: o.pickup, end: o.delivery, orders: [], endedBy: 'last', confidence: 1, evidence: [] };
    cur.orders.push(o.id);
    cur.end = Math.max(cur.end, o.delivery);
    lastPickup = o.pickup;
  }
  if (cur) {
    cur.evidence = [ev('SES-01', 'the last session')];
    sessions.push(cur);
  }
  return sessions;
}

/**
 * SES-03: the session a trip outside sessions takes its context from: the last session ending at or before `at` and
 * the first starting after it, each only within 180 min; the nearer boundary wins, a tie goes to the next.
 */
export function sessionContext(sessions: readonly Session[], at: number): { session: number; evidence: Evidence } | null {
  let prev = -1, next = -1;
  sessions.forEach((s, i) => {
    if (s.end <= at && (prev < 0 || s.end > sessions[prev]!.end)) prev = i;
    if (s.start > at && (next < 0 || s.start < sessions[next]!.start)) next = i;
  });
  const dPrev = prev >= 0 ? at - sessions[prev]!.end : Infinity;
  const dNext = next >= 0 ? sessions[next]!.start - at : Infinity;
  const usePrev = dPrev <= SESSION_GAP_MS && dPrev < dNext;
  const useNext = dNext <= SESSION_GAP_MS && !usePrev;
  if (!usePrev && !useNext) return null;
  const session = usePrev ? prev : next;
  const d = usePrev ? dPrev : dNext;
  return { session, evidence: ev('SES-03', `the ${usePrev ? 'previous' : 'next'} session is ${Math.round(d / MINUTE_MS)} min away`) };
}

// DoorDash order-offer texts as evidence (design 0018; rules SRC-09, EVT-08, CAN-06). Pure: no DOM, network,
// storage, clock or randomness. Times are epoch ms UTC. Message bodies never leave readSmsFile: only the kept
// fields do (never shown, logged, sent to a service or given to the AI assistant).
import type { Order } from './doordash';
import type { Evidence } from './segment';

// ---- Numbers (starting values, to check on golden data; design 0018, section 4) ----
const MINUTE_MS = 60_000;
/** EVT-08 a: an order's pickup lies 0 to this long after its offer text. */
export const OFFER_WINDOW_MS = 90 * MINUTE_MS;
/** CAN-06: a cancel or removed text is evidence on a review overlapping this long before it. */
export const CANCEL_EVIDENCE_MS = 60 * MINUTE_MS;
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
    if (m.type !== 1) { counts.sent++; return; }
    if (m.adress !== sender) { counts.otherSender++; return; }
    const index = kept.length;
    kept.push(m);
    const t = templates[i];
    if (!t) { counts.unused++; return; }
    texts.push({ kind: t.kind, time: m.time, store: t.store, others: t.others, origin: { fileId, index } });
  });
  // Stored raw source (D-12): the file as imported when nothing is left out, else only DoorDash's messages.
  const dropped = counts.otherSender + counts.sent;
  const stored = dropped === 0 ? text : JSON.stringify({ listSms: kept, size: 0 });
  return { ok: true, file: { fileId, texts, counts, stored: { text: stored, dropped } } };
}

// ---- SRC-09: several files ----
/** SRC-09, SRC-07: identical (kind, time, store) records collapse; an offer of the same store within 2 min of a kept one is a resend. */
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
      const prev = lastOffer.get(t.store!);
      if (prev !== undefined && t.time - prev <= RESEND_MS) continue;
      lastOffer.set(t.store!, t.time);
    }
    seen.add(key);
    out.push(t);
  }
  return out;
}

// ---- EVT-08 (a): pairing ----
export interface Offer { order: string; text: DoorDashText; confidence: number; evidence: Evidence[] }

/** EVT-08 a: case and punctuation ignored; a comparison, never a key (VEN-05). */
const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const beforeSuffix = (s: string): string => s.replace(/\s*\([^()]*\)\s*$/, '');

/**
 * EVT-08 a: unstacked offers, in time order, each take the unpaired order of the same store whose pickup lies 0 to 90 min
 * after the text (earliest pickup first) and which was not created after it. `info`: unpaired, stacked, cancel and removed texts.
 */
export function pairOffers(orders: readonly Order[], texts: readonly DoorDashText[]): { offers: Offer[]; info: DoorDashText[] } {
  const byStore = new Map<string, Order[]>();
  const add = (k: string, o: Order): void => { if (k !== '') { const l = byStore.get(k); if (l) l.push(o); else byStore.set(k, [o]); } };
  for (const o of orders) {
    const full = norm(o.store), part = norm(beforeSuffix(o.store));
    add(full, o);
    if (part !== full) add(part, o);
  }
  for (const l of byStore.values()) l.sort((a, b) => a.pickup - b.pickup);
  const taken = new Set<string>();
  const offers: Offer[] = [], info: DoorDashText[] = [];
  for (const t of [...texts].sort((a, b) => a.time - b.time)) {
    if (t.kind !== 'offer' || t.others > 0) { info.push(t); continue; }
    const list = byStore.get(norm(t.store!)) ?? [];
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid]!.pickup < t.time) lo = mid + 1; else hi = mid; }
    let hit: Order | undefined;
    for (let i = lo; i < list.length && list[i]!.pickup - t.time <= OFFER_WINDOW_MS; i++) {
      const o = list[i]!;
      if (taken.has(o.id) || (o.created !== null && o.created > t.time)) continue;
      hit = o;
      break;
    }
    if (!hit) { info.push(t); continue; }
    taken.add(hit.id);
    const min = Math.round((hit.pickup - t.time) / MINUTE_MS);
    offers.push({
      order: hit.id, text: t, confidence: PAIR_CONFIDENCE,
      evidence: [{ rule: 'EVT-08', note: `an unstacked offer text for ${t.store} at ${new Date(t.time).toISOString()}, ${min} min before the pickup` }],
    });
  }
  return { offers, info: info.sort((a, b) => a.time - b.time) };
}

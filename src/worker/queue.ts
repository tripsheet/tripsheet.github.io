// The review queue and its answers (design 0027; REV-05, REV-06, STO-02, STO-03).
// `buildQueue` is pure; `readQueue` and `applyAnswer` take sqlite-wasm databases, so Node tests run them.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { answerMatches } from '../core/classify';
import { CATEGORIES, type Category } from '../core/golden';
import { KEPT_RULES, type KeptAnswer } from '../core/pipeline';
import type { HomeResult } from '../core/places';
import type { Evidence, Item, Review } from '../core/segment';
import { SHAPES } from '../storage/vaultFile';
import { deleteAnswer, putAnswer, readAnswers, readSourceNames, type AnswerKind, type AnswerTypes, type StoredRow } from '../storage/vault';
import { computedAt, localDate, otherReviews, outputOf, readItems, readWorkDays } from './days';
import type { Offer, QueueIndex, QueueItem, StorageStatus, StoredAnswer, WorkDaySummary } from './protocol';
import { recompute } from './recompute';

/** The kinds this screen writes (design 0027, section 5). */
const WRITTEN: readonly AnswerKind[] = ['categories', 'drives', 'stretches', 'flexMarks', 'labels', 'notHome', 'kept'];
/** REV-05: rules whose item a CLS-13 category answer resolves (design 0027, table). */
const CATEGORY_RULES: ReadonlySet<string> = new Set(['CLS-03', 'CLS-06', 'CLS-12', 'CAN-04', 'REV-02', 'CLS-07', 'CLS-09', 'FLX-03', 'CLS-13']);
/** REV-06: of those, the rules with a computed category to approve. CLS-07, CLS-09, FLX-03 have none. */
const APPROVE_RULES: ReadonlySet<string> = new Set(['CLS-03', 'CLS-06', 'CLS-12', 'CAN-04', 'REV-02']);
/** D-52: `unknown` is never offered; `cancelled_order` is, but never approved in bulk (OUT-02, REV-06). */
const NOT_OFFERED: readonly Category[] = ['unknown'];
const HOME_RADIUS_METERS = 150; // LOC-01
const label = (c: string): string => c.replaceAll('_', ' ');

export interface QueueInput {
  computedAt: number; timeZone: string;
  items: readonly Item[]; others: readonly Review[]; homeEvidence: readonly Evidence[];
  days: readonly WorkDaySummary[]; weeks: readonly { week: string; monday: string; keys: string[] }[];
  stored: readonly StoredRow[]; sources: ReadonlyMap<string, { fileName: string; importedAt: number }>;
}

/** The "Why" lines of an item, as the day view shows them. */
const evidenceOf = (it: Item): Evidence[] =>
  it.kind === 'trip' ? [...it.evidence, ...(it.category?.evidence ?? []), ...(it.distance?.evidence ?? [])] : [...it.evidence, ...it.type.evidence, ...it.position.evidence];

/** REV-05, REV-06: the answers of one review item, from its rule (design 0027, item table). Items whose rule defines none get none (D-52). */
function offersOf(r: Review, carrier: Item | null, input: QueueInput): { offers: Offer[]; approve: Offer | null } {
  const none = { offers: [], approve: null };
  const range = { start: r.key.start, end: r.key.end };
  if (CATEGORY_RULES.has(r.rule)) {
    if (carrier?.kind !== 'trip' || carrier.mode !== 'drive') return none; // a category answer applies to a drive
    // CLS-13 (D-52): a category answer is offered also on a drive with a CLS-13 item; saving it replaces the old answer.
    const offers: Offer[] = CATEGORIES.filter((c) => !NOT_OFFERED.includes(c)).map((c) => ({ label: label(c), kind: 'categories', value: { ...range, category: c } }));
    const computed = carrier.category?.value;
    // REV-06 (D-52): a drive that also carries a CLS-13 item has a lost answer of the user's; bulk approve never replaces it.
    const hasLostAnswer = carrier.reviews.some((x) => x.rule === 'CLS-13');
    if (r.rule === 'CLS-07') { // D-52: "Keep: cancelled order" is one tap at a time, never an approve
      return { offers: [{ label: 'Keep: cancelled order', kind: 'categories', value: { ...range, category: 'cancelled_order' } }, ...offers.filter((o) => (o.value as { category: string }).category !== 'cancelled_order')], approve: null };
    }
    if (APPROVE_RULES.has(r.rule) && !hasLostAnswer && computed !== undefined && computed !== 'unknown' && computed !== 'cancelled_order') {
      const approve: Offer = { label: `Keep: ${label(computed)}`, kind: 'categories', value: { ...range, category: computed } };
      return { offers: [approve, ...offers], approve };
    }
    return { offers, approve: null };
  }
  if ((KEPT_RULES as readonly string[]).includes(r.rule)) {
    // REV-08: "Leave as computed" closes the item and changes nothing else.
    const value: KeptAnswer = { rule: r.rule as KeptAnswer['rule'], ...range, ...(r.key.position ? { position: r.key.position } : {}) };
    const kept: Offer = { label: r.rule === 'FLX-02' ? 'No, not a Flex block' : 'Leave as computed', kind: 'kept', value };
    if (r.rule !== 'FLX-02') return { offers: [kept], approve: kept };
    const yes: Offer = { label: 'Yes, a Flex block', kind: 'flexMarks', value: range };
    return { offers: [yes, kept], approve: yes }; // REV-06: the suggested mark
  }
  switch (r.rule) {
    case 'SEG-12':
      return { offers: [
        { label: 'My own car, camera off', kind: 'drives', value: { ...range, answer: 'own_car' } },
        { label: 'A taxi or ride-share', kind: 'drives', value: { ...range, answer: 'taxi' } },
        { label: 'Another vehicle, or on foot', kind: 'drives', value: { ...range, answer: 'other' } },
      ], approve: null };
    case 'SRC-07':
      return { offers: (r.files ?? []).map((id) => {
        const s = input.sources.get(id);
        return { label: s ? `${s.fileName}, imported ${localDate(s.importedAt, input.timeZone)}` : `File ${id.slice(0, 8)}`, kind: 'stretches' as const, value: { ...range, fileId: id } };
      }), approve: null };
    case 'LOC-01':
      if (r.key.position === undefined) return none;
      return { offers: [ // the id is assigned by the worker when it stores the label
        { label: 'Yes, this is my home', kind: 'labels', value: { kind: 'home', name: 'Home', center: r.key.position, radius: HOME_RADIUS_METERS } },
        { label: 'No, this is not my home', kind: 'notHome', value: r.key.position },
      ], approve: null };
    default:
      return none; // D-52: no answer is defined for this rule
  }
}

/** CLS-13: the stored category answers that match no drive trip (the "lost" set). */
function lostAnswers(stored: readonly StoredRow[], items: readonly Item[]): StoredRow[] {
  const drives = items.filter((it) => it.kind === 'trip' && it.mode === 'drive');
  return stored.filter((s) => s.kind === 'categories' && !drives.some((t) => answerMatches(s.value as { start: number; end: number }, t)));
}

/** Design 0027, section 5: every open review item with its day, offers and approve, the stored answers and the weekly counts. */
export function buildQueue(input: QueueInput): QueueIndex {
  const { items, days } = input;
  const dayOfSeq = (seq: number): WorkDaySummary | null => days.find((d) => seq >= d.first && seq <= d.last) ?? null;
  const dayOfTime = (t: number): WorkDaySummary | null => {
    const last = days.at(-1);
    if (!last || t < items[days[0]!.first]!.start || t > items[last.last]!.end) return null;
    return days.filter((d) => items[d.first]!.start <= t).at(-1) ?? null;
  };
  // CLS-13: the stored category answers that match no drive trip; only these are offered for Undo.
  const lost = lostAnswers(input.stored, items);
  const queue: QueueItem[] = [];
  const add = (r: Review, seq: number | null, evidence: Evidence[]): void => {
    const carrier = seq === null ? null : items[seq]!;
    const day = seq === null ? dayOfTime(r.key.start) : dayOfSeq(seq);
    const undo = r.rule !== 'CLS-13' ? [] : lost
      .filter((s) => { const v = s.value as { start: number; end: number }; return v.start < r.key.end && v.end > r.key.start; })
      .map((s): StoredAnswer => ({ kind: s.kind, key: s.key, value: s.value, day: day?.key ?? null }));
    queue.push({ day: day?.key ?? null, seq, rule: r.rule, question: r.question, key: r.key, evidence, ...offersOf(r, carrier, input), undo });
  };
  items.forEach((it, seq) => { for (const r of it.reviews) add(r, seq, evidenceOf(it)); });
  // VEH-04 b (design 0032): no per-trip answer exists yet, so the item says how to resolve it.
  const vehicleHint = [{ rule: 'VEH-04', note: 'Add or extend an in-use period on the Vehicles and settings screen.' }];
  for (const r of input.others) add(r, null, r.rule === 'LOC-01' ? [...input.homeEvidence] : r.rule.startsWith('VEH-') ? vehicleHint : []);
  queue.sort((a, b) => a.key.start - b.key.start || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));

  const answers = input.stored.filter((s) => WRITTEN.includes(s.kind)).map((s): StoredAnswer => {
    const start = (s.value as { start?: unknown }).start;
    return { kind: s.kind, key: s.key, value: s.value, day: typeof start === 'number' ? (dayOfTime(start)?.key ?? null) : null };
  });
  const open = new Map<string, number>();
  for (const q of queue) if (q.day !== null) open.set(q.day, (open.get(q.day) ?? 0) + 1);
  const weeks = input.weeks.map((w) => ({ week: w.week, monday: w.monday, open: w.keys.reduce((n, k) => n + (open.get(k) ?? 0), 0) }));
  return { computedAt: input.computedAt, timeZone: input.timeZone, items: queue, answers, weeks };
}

/** The queue of the working DB and the vault; empty when the working DB was never written. */
export function readQueue(vault: Database, work: Database): QueueIndex {
  const items = readItems(work);
  const index = readWorkDays(vault, work, items);
  if (index.computedAt === 0) return { computedAt: 0, timeZone: index.timeZone, items: [], answers: [], weeks: [] };
  const homes = outputOf<HomeResult>(work, 'home')?.homes ?? [];
  return buildQueue({
    computedAt: index.computedAt, timeZone: index.timeZone, items, others: otherReviews(work),
    homeEvidence: homes.filter((h) => h.source === 'night_visits').flatMap((h) => h.evidence),
    days: index.days, weeks: index.weeks, stored: readAnswers(vault, WRITTEN), sources: readSourceNames(vault),
  });
}

export const MSG_CHANGED = 'The results changed; the list was reloaded.';
const MAX_CHANGES = 5000;
/** A request larger than this is refused, so the vault and its export stay within the STO-06 import limit. */
const MAX_REQUEST_CHARS = 1_000_000;
const MAX_NAME_CHARS = 200;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * REV-05, REV-06, STO-02, STO-03: refuse a stale `computedAt` or a wrong shape and write nothing; otherwise delete
 * each `remove` and the category answers a new one overlaps, store each `put` in one vault transaction, then run the full recompute. `newId` makes a label's id.
 */
export async function applyAnswer(
  vault: Database, work: Database, now: number, newId: () => string,
  req: { computedAt: unknown; put: unknown; remove: unknown },
): Promise<StorageStatus> {
  if (!Number.isSafeInteger(req.computedAt) || computedAt(work) !== req.computedAt) throw new Error(MSG_CHANGED);
  if (!Array.isArray(req.put) || !Array.isArray(req.remove) || req.put.length + req.remove.length > MAX_CHANGES
    || JSON.stringify([req.put, req.remove]).length > MAX_REQUEST_CHARS) throw new Error('Not a list of answers.');
  const written = (k: unknown): k is AnswerKind => typeof k === 'string' && (WRITTEN as readonly string[]).includes(k);
  const put = req.put.map((p: unknown): { kind: AnswerKind; value: Record<string, unknown> } => {
    if (!isObject(p) || !written(p.kind) || !isObject(p.value)) throw new Error('This answer is not one this screen can store.');
    const value = p.kind === 'labels' ? { ...p.value, id: newId() } : p.value; // LOC-01: the label's id is made here, outside core
    if (p.kind === 'labels' && String(value.name).length > MAX_NAME_CHARS) throw new Error('This answer has the wrong shape.');
    if (!SHAPES[p.kind](value)) throw new Error('This answer has the wrong shape.');
    return { kind: p.kind, value };
  });
  const remove = req.remove.map((r: unknown): { kind: AnswerKind; key: string } => {
    if (!isObject(r) || !written(r.kind) || typeof r.key !== 'string' || r.key.length > 1024) throw new Error('This answer is not one this screen can remove.');
    return { kind: r.kind, key: r.key };
  });
  vault.transaction(() => {
    for (const r of remove) deleteAnswer(vault, r.kind, r.key);
    // CLS-13 (D-52, design 0027 Q3): a new category answer replaces the stored one of its own trip and every lost one it overlaps,
    // never an answer that still matches another trip; all deletes run before any put.
    const cats = put.filter((p) => p.kind === 'categories').map((p) => p.value as unknown as { start: number; end: number });
    if (cats.length > 0) {
      const stored = readAnswers(vault, ['categories']);
      const lost = new Set(lostAnswers(stored, readItems(work)).map((s) => s.key));
      for (const s of stored) {
        const v = s.value as { start: number; end: number };
        if (cats.some((p) => v.start < p.end && v.end > p.start && (answerMatches(p, v) || lost.has(s.key)))) deleteAnswer(vault, 'categories', s.key);
      }
    }
    for (const p of put) putAnswer(vault, p.kind, p.value as unknown as AnswerTypes[typeof p.kind]);
  });
  try {
    return await recompute(vault, work, now);
  } catch (e) {
    throw new Error(`Your answer was saved, but recomputing failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

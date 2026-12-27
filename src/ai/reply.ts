// Reads the assistant's reply and checks it against the current questions (design 0064, 4.2 and 5.2; AI-03). Pure.
// The reply is untrusted: it can only name an answer the user could press anyway, and its words are plain text (CLAUDE.md rule 7).
import { cleanLine, isObject } from '../services/text';
import type { Offer, QueueItem } from '../worker/protocol';
import { LIMITS, type AskedQuestion } from './pack';

const MAX_PASTE = 100_000, MAX_STARTS = 20, MAX_SCAN = 20_000, MAX_TEXT = 4000, MAX_REASON = 300;
const START = /\{\s*"format"\s*:\s*"tripsheet-answers"/g;

export interface ReplySuggestion { question: string; answer: string; reason: string }
export type ReadReply = { ok: true; text: string; suggestions: ReplySuggestion[] } | { ok: false; message: string };

const NOT_FOUND = 'No Tripsheet answer found in this text.';
const WRONG_FORM = 'This Tripsheet answer does not have the expected form. Ask for it again.';

/** The balanced object that starts at `from`, braces inside strings not counted; null when it does not end within the limit. */
function balanced(s: string, from: number): string | null {
  let depth = 0, inString = false;
  const end = Math.min(s.length, from + MAX_SCAN);
  for (let i = from; i < end; i++) {
    const c = s[i];
    if (inString) { if (c === '\\') i++; else if (c === '"') inString = false; continue; }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return s.slice(from, i + 1);
  }
  return null;
}
/** The last object of the paste that says it is ours and parses. */
function findReply(paste: string): Record<string, unknown> | null {
  const starts = [...paste.matchAll(START)].map((m) => m.index).slice(-MAX_STARTS).reverse();
  for (const at of starts) {
    const text = balanced(paste, at);
    if (text === null) continue;
    try { const v: unknown = JSON.parse(text); if (isObject(v)) return v; } catch { /* not JSON: try the start before it */ }
  }
  return null;
}
const hasExactly = (v: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
/** Without control and invisible characters; line breaks stay. */
const cleanText = (s: string, max: number): string => [...s.split(/\r?\n/).map((l) => cleanLine(l, max) ?? '').join('\n').trim()].slice(0, max).join('');

/** AI-03: finds the reply in a paste and checks its form. Nothing in it is looked up yet. */
export function readReply(paste: string): ReadReply {
  if (paste.length > MAX_PASTE) return { ok: false, message: 'This text is too long. Paste only the last answer.' };
  const v = findReply(paste);
  if (v === null) return { ok: false, message: NOT_FOUND };
  if (v.version !== 1) return { ok: false, message: 'This Tripsheet answer has a version the app does not know.' };
  if (!hasExactly(v, ['format', 'version', 'text', 'suggestions']) || v.format !== 'tripsheet-answers' || typeof v.text !== 'string' || !Array.isArray(v.suggestions)) return { ok: false, message: WRONG_FORM };
  if (v.suggestions.length > LIMITS.questions) return { ok: false, message: 'This Tripsheet answer has too many suggestions.' };
  const suggestions: ReplySuggestion[] = [];
  for (const s of v.suggestions as unknown[]) {
    if (!isObject(s) || !hasExactly(s, ['question', 'answer', 'reason']) || typeof s.question !== 'string' || typeof s.answer !== 'string' || typeof s.reason !== 'string') return { ok: false, message: WRONG_FORM };
    suggestions.push({ question: s.question, answer: s.answer, reason: cleanLine(s.reason, MAX_REASON) ?? '' });
  }
  return { ok: true, text: cleanText(v.text, MAX_TEXT), suggestions };
}

/** What the screen shows for one suggestion: only `suggestion` can be accepted, and it holds the current offer, never the reply's words. */
export type Matched =
  | { kind: 'suggestion'; id: string; item: QueueItem; offer: Offer; reason: string }
  | { kind: 'unsure'; id: string; item: QueueItem; reason: string }
  /** `item`: the question, when it is open or answered now. */
  | { kind: 'refused'; message: string; id?: string; item?: QueueItem };
export const MSG_ANSWERED = 'You already answered this.';
export const MSG_GONE = 'This question changed or is gone. Make a new question text.';
export const MSG_NO_OFFER = 'The assistant named an answer the app does not offer.';
export const MSG_TWICE = 'The assistant gave more than one answer to the same question.';

/** AI-03: each suggestion against the questions as they are now (`askedQuestions` of the lists just read); run again each time they reload.
 * `answered`: the questions seen answered before; one that is gone since then was answered, not changed. */
export function matchReply(suggestions: readonly ReplySuggestion[], current: readonly AskedQuestion[], answered: ReadonlySet<string> = new Set()): Matched[] {
  const out: Matched[] = [];
  suggestions.forEach((s, i) => {
    if (suggestions.some((x, k) => k !== i && x.question === s.question)) {
      if (suggestions.findIndex((x) => x.question === s.question) === i) out.push({ kind: 'refused', message: MSG_TWICE }); // both are dropped, said once
      return;
    }
    const q = current.find((x) => x.id === s.question);
    const offer = q?.answers.find((a) => a.key === s.answer)?.offer;
    out.push(q === undefined ? { kind: 'refused', message: answered.has(s.question) ? MSG_ANSWERED : MSG_GONE }
      : q.item.answered !== null ? { kind: 'refused', message: MSG_ANSWERED, id: q.id, item: q.item }
        : s.answer === 'unsure' ? { kind: 'unsure', id: q.id, item: q.item, reason: s.reason }
          : offer === undefined ? { kind: 'refused', message: MSG_NO_OFFER, id: q.id, item: q.item }
            : { kind: 'suggestion', id: q.id, item: q.item, offer, reason: s.reason });
  });
  return out;
}

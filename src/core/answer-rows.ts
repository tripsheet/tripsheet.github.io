// REV-05 (design 0066): the row each saved SEG-12 and SRC-07 answer is shown on, read from the final timeline. It changes no item.
import type { DriveAnswer, Item } from './segment';
import { driveAnswer } from './segment-google';
import type { Activity, ConflictStretch, TimeRange } from './timeline';

/** `start` and `end` are the answer's own range, its vault key (STO-02); `seq` is the item it is shown on. */
export interface AnswerRow extends TimeRange { kind: 'drives' | 'stretches'; seq: number }

const SAY_MS = 2 * 60_000; // SEG-17 (2)
const sharedMs = (a: TimeRange, b: TimeRange): number => Math.min(a.end, b.end) - Math.max(a.start, b.start);
/** SEG-17 (2): over 2 min, or over half of the shorter range. */
const hasSay = (a: TimeRange, b: TimeRange): boolean => sharedMs(a, b) > Math.min(SAY_MS, (Math.min(a.end - a.start, b.end - b.start)) / 2);

/** The index of the item that shares the most time with `at` among those `test` accepts, the first on a tie; -1 for none. */
function most(items: readonly Item[], at: TimeRange, test: (it: Item) => boolean): number {
  let best = -1, ms = 0;
  items.forEach((it, i) => { const m = sharedMs(it, at); if (m > ms && test(it)) { best = i; ms = m; } });
  return best;
}

/**
 * SEG-12: the first item with an open question about the answer (SEG-17 (7), REV-07); else the trip of the answered kind that shares the
 * most time with the drive; else the item that does (the stop that stayed, a recorded drive the answer does not decide). An answer about no
 * Google drive of now is placed only on a trip that says it was answered, and an own-car one not where the answer about a drive of now says it.
 */
function driveRow(items: readonly Item[], d: DriveAnswer, driveOf: ReadonlyMap<DriveAnswer, Activity>): number {
  const asked = items.findIndex((it) => it.reviews.some((r) => r.about?.kind === 'drives' && r.about.value.start === d.start && r.about.value.end === d.end));
  if (asked >= 0) return asked;
  const at = driveOf.get(d);
  const explained = (it: Item): boolean => d.answer === 'own_car' && [...driveOf].some(([x, a]) => x.answer === 'own_car' && hasSay(it, a));
  const mode = d.answer === 'own_car' ? 'drive' : d.answer;
  const made = most(items, at ?? d, (it) => it.kind === 'trip' && it.mode === mode && hasSay(it, at ?? d)
    && (at !== undefined || it.evidence.some((e) => e.rule === 'SEG-12' && e.note.startsWith('the user answered')) && !explained(it)));
  return made >= 0 || at === undefined ? made : most(items, at, () => true);
}

/** REV-05: at most one row per answer. SRC-07: the first drive of a stretch the answer decided, else its first item, where the open item was. */
export function answerRows(items: readonly Item[], activities: readonly Activity[], answers: readonly DriveAnswer[], stretches: readonly ConflictStretch[]): AnswerRow[] {
  const rows: AnswerRow[] = [];
  const driveOf = new Map<DriveAnswer, Activity>(); // each answer's Google drive, the first when several match; found once, for thousands of drives
  if (answers.length > 0) for (const a of activities) {
    const d = a.mode === 'IN_PASSENGER_VEHICLE' ? driveAnswer(answers, a) : undefined;
    if (d !== undefined && !driveOf.has(d)) driveOf.set(d, a);
  }
  for (const d of answers) {
    const seq = driveRow(items, d, driveOf);
    if (seq >= 0) rows.push({ kind: 'drives', start: d.start, end: d.end, seq });
  }
  for (const s of [...stretches].sort((a, b) => a.start - b.start)) {
    const key = s.answer;
    if (key === undefined || rows.some((r) => r.kind === 'stretches' && r.start === key.start && r.end === key.end)) continue;
    const parts = stretches.filter((x) => x.answer !== undefined && x.answer.start === key.start && x.answer.end === key.end); // SRC-07: one answer can decide several
    const over = (it: Item): boolean => parts.some((x) => sharedMs(it, x) > 0);
    const drive = items.findIndex((it) => it.kind === 'trip' && it.mode === 'drive' && over(it));
    const seq = drive >= 0 ? drive : items.findIndex(over);
    if (seq >= 0) rows.push({ kind: 'stretches', start: key.start, end: key.end, seq });
  }
  return rows;
}

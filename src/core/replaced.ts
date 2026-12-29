// Which stored answers a new one replaces, so the save (src/worker/queue.ts) and the assistant's panel, which names them first, agree. Pure.
import { answerMatches, answerTargets } from './classify';
import type { Item, Stop } from './segment';
import { holds } from './vehicles';

/** A stored answer of one kind; `value` holds its range. */
interface Row { key: string; value: unknown }
type Range = { start: number; end: number };

/** CLS-13: the stored category answers that match no drive trip (the "lost" set). */
export function lostAnswers<T extends Row>(stored: readonly T[], items: readonly Item[]): T[] {
  const drives = items.filter((it) => it.kind === 'trip' && it.mode === 'drive');
  const targets = answerTargets(stored.map((s) => s.value as Range), drives);
  return stored.filter((_, k) => targets[k]! < 0);
}

/**
 * CAN-07 (d), issue #487: where "Personal stop" let an offer point cut a drive, the times of the whole drive one of its parts (item `i`)
 * belongs to (`Stop.cancels` of the stop it leads to); else null. Once an answer is stored for these times, it is the parts' one answer until the next run.
 */
export function wholeDrive(items: readonly Item[], i: number): Range | null {
  let j = i + 1;
  while (items[j]?.kind === 'stop' && (items[j] as Stop).offerPoint) j += 2;
  const part = items[i], to = items[j];
  const whole = to?.kind === 'stop' ? to.cancels : undefined;
  return whole !== undefined && part !== undefined && whole.start <= part.start && part.end <= whole.end ? whole : null;
}

/**
 * CLS-13 (D-52, issue #447): the stored category answers the new ones replace: that of the new one's own trip, and each lost one it
 * overlaps, but not while the lost one still overlaps a drive to which no later answer applies: that drive's question is about it. An
 * answer that still matches another trip stays. An answer about a whole drive that is in parts now (`Stop.cancels`, issue #458) replaces
 * those of its parts, so none comes back with the split.
 */
export function replacedCategories<T extends Row>(stored: readonly T[], items: readonly Item[], puts: readonly Range[]): T[] {
  const drives = items.filter((it) => it.kind === 'trip' && it.mode === 'drive');
  const lost = new Set(lostAnswers(stored, items).map((s) => s.key));
  const range = (s: T): Range => s.value as Range;
  const over = (a: Range, b: Range): boolean => a.start < b.end && a.end > b.start;
  const wholes = puts.filter((p) => items.some((it) => it.kind === 'stop' && it.cancels?.start === p.start && it.cancels.end === p.end));
  const ofPart = (s: T): boolean => {
    const d = wholes.length === 0 ? undefined : drives[answerTargets([range(s)], drives)[0]!];
    return d !== undefined && wholes.some((p) => p.start <= d.start && d.end <= p.end);
  };
  const own = stored.filter((s) => puts.some((p) => over(range(s), p) && answerMatches(p, range(s))) || ofPart(s));
  const left = stored.filter((s) => !own.includes(s)).reverse(); // save order; the new ones come after them
  const latest = new Map<number, number>(); // by drive: the place of the latest answer that applies to it, as in the run
  answerTargets([...left.map(range), ...puts], drives).forEach((d, k) => { if (d >= 0) latest.set(d, k); });
  return [...own, ...left.filter((s, k) => lost.has(s.key) && puts.some((p) => over(range(s), p)) && !drives.some((d, i) => over(range(s), d) && (latest.get(i) ?? -1) < k))];
}

/**
 * VEH-03 (a): a new answer for one drive replaces the stored ones on it that hold no other trip, so an older one cannot come back when a
 * later run moves or splits the drive (issue #434). One that also covers another trip stays for it, even while that trip is no drive.
 * `moves`: every trip but walks. The answer of the same range is not listed: the save itself replaces it.
 */
export function supersededVehicles<T extends Row>(stored: readonly T[], moves: readonly Range[], a: Range): T[] {
  const same = (r: Range): boolean => r.start === a.start && r.end === a.end;
  if (!moves.some(same)) return [];
  return stored.filter((s) => {
    const v = s.value as Range;
    return !same(v) && v.start < a.end && v.end > a.start && !moves.some((t) => !same(t) && holds(v, t));
  });
}

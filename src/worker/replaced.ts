// STO-02: which stored answers of other keys and kinds a new one replaces. Shared by the save (queue.ts) and the assistant's panel, which names
// them before Accept (AI-04), so the two agree. Pure; the category and vehicle answers are in src/core/replaced.ts.
import { answerTargets, gasAnswerAt, stopKey } from '../core/classify';
import { haversineMeters, type LatLng } from '../core/geo';
import { HOME_RADIUS_METERS, type PlaceLabel } from '../core/places';
import type { Item, Stop } from '../core/segment';
import { keptKeyMatches } from '../core/segment-google';
import { answerKey, ofKind, typed, type Answer, type AnswerKind, type AnswerTypes, type StoredRow } from '../storage/vault';

/** CAN-07 (d), (g): the rules that ask "What was this stop?". */
export const STOP_RULES: ReadonlySet<string> = new Set(['CAN-07', 'CAN-01', 'CAN-02', 'CAN-05']);

/** CAN-07 (design 0050): the stop of a stored answer: a `kept` CAN-07 or gas answer on the stop, or a cancelled-order answer on the trip into it. */
export const isStopAnswer = (a: Answer): boolean =>
  (a.kind === 'kept' && a.value.rule === 'CAN-07') || a.kind === 'gas' || (a.kind === 'categories' && a.value.category === 'cancelled_order');

/** Issue #487: every part of a cut drive carries the offers inside the whole one, so an answer about the first part is told from one about the whole. */
const offersOn = (into: Item | undefined): number[] | undefined => (into?.kind === 'trip' ? into.offerTimes : undefined);

/**
 * CAN-07 (d), STO-02 (design 0050): a finder of the unexplained stop (one holding CAN-07 evidence) an answer is about (index, or -1). A `kept` CAN-07
 * answer and a gas station answer match the stop as REV-08 and LOC-04 d do; a cancelled-order answer matches the drive into the stop as CLS-13 does,
 * or the whole drive it is about there (`Stop.cancels`), so an answer that waits for the next run is found too.
 */
export function stopFinder(items: readonly Item[]): (a: Answer) => number {
  const drives = items.flatMap((it, i) => (it.kind === 'trip' && it.mode === 'drive' ? [{ start: it.start, end: it.end, offerTimes: it.offerTimes, stop: i + 1 }] // built once per call
    : it.kind === 'stop' && it.cancels !== undefined ? [{ ...it.cancels, offerTimes: offersOn(items[i - 1]), stop: i }] : [])).sort((a, b) => a.start - b.start);
  const candidate = (i: number): boolean => items[i]?.kind === 'stop' && items[i]!.evidence.some((e) => e.rule === 'CAN-07');
  return (a) => {
    if (a.kind === 'categories') {
      const hit = answerTargets([a.value], drives)[0]!;
      return hit >= 0 && candidate(drives[hit]!.stop) ? drives[hit]!.stop : -1;
    }
    if (a.kind === 'gas') return items.findIndex((it, i) => candidate(i) && gasAnswerAt([a.value], it as Stop) !== null);
    return a.kind === 'kept' ? items.findIndex((it, i) => candidate(i) && keptKeyMatches(a.value, stopKey(it as Stop))) : -1;
  };
}

/** CAN-07 (d), issue #458: "Cancelled order" on the last part of a drive only "Personal stop" cut is about the whole drive, whichever button gave it. Changes those of `put`. */
export function widenCancelled(items: readonly Item[], put: readonly Answer[]): void {
  const stopOf = stopFinder(items);
  for (const p of put) {
    if (p.kind !== 'categories' || p.value.category !== 'cancelled_order') continue;
    const s = items[stopOf(p)];
    if (s?.kind === 'stop' && s.cancels !== undefined) p.value = { ...p.value, ...s.cancels };
  }
}

/**
 * CAN-07 (d), STO-02: saving one of a stop's four answers deletes the others, so the stop has one. Returns the stored answers to delete:
 * those of the other kinds (and of its own kind under another key, a stop that moved a little) that belong to the same stop as a saved answer. "Personal stop" and "Waiting for the next order" share one key and replace each other.
 * An old "Leave as computed" of CAN-01, CAN-02 or CAN-05 at the stop goes too (CAN-07 g).
 */
export function stopExclusions(items: readonly Item[], stored: readonly StoredRow[], put: readonly Answer[]): { kind: AnswerKind; key: string }[] {
  const stopOf = stopFinder(items);
  const out = new Map<string, { kind: AnswerKind; key: string }>();
  // Each stored answer's stop is found once: a bulk approve can hold hundreds of answers (LOC-04).
  const own = put.some(isStopAnswer) ? stored.flatMap((s) => {
    const a = typed(s);
    return isStopAnswer(a) || (a.kind === 'kept' && STOP_RULES.has(a.value.rule)) ? [{ s, stop: stopOf(a) }] : [];
  }) : [];
  for (const p of put) {
    if (!isStopAnswer(p)) continue;
    const at = stopOf(p);
    if (at < 0) continue;
    for (const { s, stop } of own) {
      if ((s.kind === p.kind && s.key === answerKey(p.kind, p.value)) || stop !== at) continue; // the same key is replaced by the save itself
      out.set(`${s.kind}/${s.key}`, { kind: s.kind, key: s.key });
    }
  }
  return [...out.values()];
}

/** LOC-04 (d), (e): "gas station" and "not a gas station" (or a CAN-01 or CAN-02 item left as computed) of one stop replace each other; the stored answers to delete. */
export function gasExclusions(stored: readonly StoredRow[], put: readonly Answer[]): { kind: AnswerKind; key: string }[] {
  const sided = (a: Answer): a is Answer<'gas' | 'kept'> => a.kind === 'gas' || (a.kind === 'kept' && ['LOC-04', 'LOC-07', 'CAN-01', 'CAN-02'].includes(a.value.rule));
  const puts = put.filter(sided);
  if (puts.length === 0) return [];
  return stored.map(typed).filter(sided).filter((s) => puts.some((p) => (p.kind === 'gas') !== (s.kind === 'gas') && keptKeyMatches(p.value, s.value)))
    .map((s) => ({ kind: s.kind, key: answerKey(s.kind, s.value) }));
}

/** LOC-01 (issue #291): the stored home labels within 150 m of a home label, newest first: the same home, which an answer replaces. Homes farther away are other homes (D-38). */
export function sameHome<T extends StoredRow>(stored: readonly T[], home: PlaceLabel): T[] {
  return stored.filter((s) => {
    const a = typed(s);
    return a.kind === 'labels' && a.value.kind === 'home' && haversineMeters(a.value.center, home.center) <= HOME_RADIUS_METERS;
  });
}

/**
 * STO-02 (issue #297): the two answers of a LOC-01 or FLX-02 question are of different kinds, so saving one does not replace the
 * other by its key; the stored answers to delete, so the latest one wins. LOC-01: a home label and "not my home" within 150 m.
 * FLX-02: a mark and "No, not a Flex block" of the same range.
 */
export function opposites<T extends StoredRow>(stored: readonly T[], put: readonly Answer[]): T[] {
  const homes = ofKind(put, 'labels').filter((p) => p.value.kind === 'home').map((p) => p.value.center);
  const notHomes = ofKind(put, 'notHome').map((p) => p.value);
  const near = (places: readonly LatLng[], at: LatLng): boolean => places.some((p) => haversineMeters(p, at) <= HOME_RADIUS_METERS);
  const range = (v: AnswerTypes['flexMarks']): string => answerKey('flexMarks', v);
  const marks = new Set(ofKind(put, 'flexMarks').map((p) => range(p.value)));
  const noFlex = new Set(ofKind(put, 'kept').filter((p) => p.value.rule === 'FLX-02').map((p) => range(p.value)));
  return stored.filter((s) => {
    const a = typed(s);
    if (a.kind === 'notHome') return near(homes, a.value);
    if (a.kind === 'labels') return a.value.kind === 'home' && near(notHomes, a.value.center);
    if (a.kind === 'flexMarks') return noFlex.has(range(a.value));
    return a.kind === 'kept' && a.value.rule === 'FLX-02' && marks.has(range(a.value));
  });
}

/** DIST-04 (D-110, design 0073): as with a road answer, a new kept distance replaces the older ones over the same time. */
export function replacedLows<T extends StoredRow>(stored: readonly T[], put: readonly Answer[]): T[] {
  const lows = ofKind(put, 'kept').map((p) => p.value).filter((v) => v.rule === 'DIST-04');
  return stored.filter((s) => {
    const a = typed(s);
    return a.kind === 'kept' && a.value.rule === 'DIST-04' && lows.some((l) => l.start < a.value.end && l.end > a.value.start);
  });
}

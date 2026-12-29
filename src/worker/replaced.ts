// STO-02: which stored answers of other keys and kinds a new one replaces. Shared by the save (queue.ts) and the assistant's panel, which names
// them before Accept (AI-04), so the two agree. Pure; the category and vehicle answers are in src/core/replaced.ts.
import { answerTargets, gasAnswerAt, stopKey } from '../core/classify';
import { haversineMeters, type LatLng } from '../core/geo';
import type { KeptAnswer } from '../core/pipeline';
import { HOME_RADIUS_METERS, type PlaceLabel } from '../core/places';
import type { Item, Stop } from '../core/segment';
import { keptKeyMatches } from '../core/segment-google';
import { answerKey, type AnswerKind, type AnswerTypes, type StoredRow } from '../storage/vault';

export interface Put { kind: AnswerKind; value: Record<string, unknown> }
/** CAN-07 (d), (g): the rules that ask "What was this stop?". */
export const STOP_RULES: ReadonlySet<string> = new Set(['CAN-07', 'CAN-01', 'CAN-02', 'CAN-05']);

/** CAN-07 (design 0050): the stop of a stored answer: a `kept` CAN-07 or gas answer on the stop, or a cancelled-order answer on the trip into it. */
export const isStopAnswer = (kind: string, value: Record<string, unknown>): boolean =>
  (kind === 'kept' && value.rule === 'CAN-07') || kind === 'gas' || (kind === 'categories' && value.category === 'cancelled_order');

/** Issue #487: every part of a cut drive carries the offers inside the whole one, so an answer about the first part is told from one about the whole. */
const offersOn = (into: Item | undefined): number[] | undefined => (into?.kind === 'trip' ? into.offerTimes : undefined);

/**
 * CAN-07 (d), STO-02 (design 0050): a finder of the unexplained stop (one holding CAN-07 evidence) an answer is about (index, or -1). A `kept` CAN-07
 * answer and a gas station answer match the stop as REV-08 and LOC-04 d do; a cancelled-order answer matches the drive into the stop as CLS-13 does,
 * or the whole drive it is about there (`Stop.cancels`), so an answer that waits for the next run is found too.
 */
export function stopFinder(items: readonly Item[]): (kind: string, value: Record<string, unknown>) => number {
  const drives = items.flatMap((it, i) => (it.kind === 'trip' && it.mode === 'drive' ? [{ start: it.start, end: it.end, offerTimes: it.offerTimes, stop: i + 1 }] // built once per call
    : it.kind === 'stop' && it.cancels !== undefined ? [{ ...it.cancels, offerTimes: offersOn(items[i - 1]), stop: i }] : [])).sort((a, b) => a.start - b.start);
  const candidate = (i: number): boolean => items[i]?.kind === 'stop' && items[i]!.evidence.some((e) => e.rule === 'CAN-07');
  return (kind, value) => {
    const range = value as unknown as { start: number; end: number; position?: { lat: number; lng: number } };
    if (kind === 'categories') {
      const hit = answerTargets([range], drives)[0]!;
      return hit >= 0 && candidate(drives[hit]!.stop) ? drives[hit]!.stop : -1;
    }
    return items.findIndex((it, i) => candidate(i) && (kind === 'gas' ? gasAnswerAt([value as unknown as Parameters<typeof gasAnswerAt>[0][number]], it as Stop) !== null : keptKeyMatches(range, stopKey(it as Stop))));
  };
}

/** CAN-07 (d), issue #458: "Cancelled order" on the last part of a drive only "Personal stop" cut is about the whole drive, whichever button gave it. Changes those of `put`. */
export function widenCancelled(items: readonly Item[], put: readonly Put[]): void {
  const stopOf = stopFinder(items);
  for (const p of put) {
    if (p.kind !== 'categories' || p.value.category !== 'cancelled_order') continue;
    const s = items[stopOf(p.kind, p.value)];
    if (s?.kind === 'stop' && s.cancels !== undefined) p.value = { ...p.value, ...s.cancels };
  }
}

/**
 * CAN-07 (d), STO-02: saving one of a stop's four answers deletes the others, so the stop has one. Returns the stored answers to delete:
 * those of the other kinds (and of its own kind under another key, a stop that moved a little) that belong to the same stop as a saved answer. "Personal stop" and "Waiting for the next order" share one key and replace each other.
 * An old "Leave as computed" of CAN-01, CAN-02 or CAN-05 at the stop goes too (CAN-07 g).
 */
export function stopExclusions(items: readonly Item[], stored: readonly StoredRow[], put: readonly Put[]): { kind: AnswerKind; key: string }[] {
  const stopOf = stopFinder(items);
  const out = new Map<string, { kind: AnswerKind; key: string }>();
  // Each stored answer's stop is found once: a bulk approve can hold hundreds of answers (LOC-04).
  const own = put.some((p) => isStopAnswer(p.kind, p.value)) ? stored.filter((s) => isStopAnswer(s.kind, s.value as Record<string, unknown>) || (s.kind === 'kept' && STOP_RULES.has((s.value as KeptAnswer).rule))).map((s) => ({ s, stop: stopOf(s.kind, s.value as Record<string, unknown>) })) : [];
  for (const p of put) {
    if (!isStopAnswer(p.kind, p.value)) continue;
    const at = stopOf(p.kind, p.value);
    if (at < 0) continue;
    for (const { s, stop } of own) {
      if ((s.kind === p.kind && s.key === answerKey(p.kind, p.value as unknown as AnswerTypes[typeof p.kind])) || stop !== at) continue; // the same key is replaced by the save itself
      out.set(`${s.kind}/${s.key}`, { kind: s.kind, key: s.key });
    }
  }
  return [...out.values()];
}

/** LOC-04 (d), (e): "gas station" and "not a gas station" (or a CAN-01 or CAN-02 item left as computed) of one stop replace each other; the stored answers to delete. */
export function gasExclusions(stored: readonly StoredRow[], put: readonly Put[]): { kind: AnswerKind; key: string }[] {
  const against = (k: AnswerKind, v: unknown): boolean => k === 'kept' && ['LOC-04', 'LOC-07', 'CAN-01', 'CAN-02'].includes((v as KeptAnswer).rule);
  const sided = (p: { kind: AnswerKind; value: unknown }): boolean => p.kind === 'gas' || against(p.kind, p.value);
  const puts = put.filter(sided);
  if (puts.length === 0) return [];
  return stored.filter((s) => sided(s) && puts.some((p) => (p.kind === 'gas') !== (s.kind === 'gas') && keptKeyMatches(p.value as unknown as KeptAnswer, s.value as KeptAnswer)))
    .map((s) => ({ kind: s.kind, key: answerKey(s.kind, s.value as AnswerTypes[typeof s.kind]) }));
}

/** LOC-01 (issue #291): the stored home labels within 150 m of a home label, newest first: the same home, which an answer replaces. Homes farther away are other homes (D-38). */
export function sameHome<T extends StoredRow>(stored: readonly T[], home: PlaceLabel): T[] {
  return stored.filter((s) => {
    const l = s.value as PlaceLabel;
    return s.kind === 'labels' && l.kind === 'home' && haversineMeters(l.center, home.center) <= HOME_RADIUS_METERS;
  });
}

/**
 * STO-02 (issue #297): the two answers of a LOC-01 or FLX-02 question are of different kinds, so saving one does not replace the
 * other by its key; the stored answers to delete, so the latest one wins. LOC-01: a home label and "not my home" within 150 m.
 * FLX-02: a mark and "No, not a Flex block" of the same range.
 */
export function opposites<T extends StoredRow>(stored: readonly T[], put: readonly Put[]): T[] {
  const homes = put.filter((p) => p.kind === 'labels' && p.value.kind === 'home').map((p) => (p.value as unknown as PlaceLabel).center);
  const notHomes = put.filter((p) => p.kind === 'notHome').map((p) => p.value as unknown as LatLng);
  const near = (places: readonly LatLng[], at: LatLng): boolean => places.some((p) => haversineMeters(p, at) <= HOME_RADIUS_METERS);
  const isNoFlex = (kind: AnswerKind, v: unknown): boolean => kind === 'kept' && (v as KeptAnswer).rule === 'FLX-02';
  const range = (v: unknown): string => answerKey('flexMarks', v as AnswerTypes['flexMarks']);
  const marks = new Set(put.filter((p) => p.kind === 'flexMarks').map((p) => range(p.value)));
  const noFlex = new Set(put.filter((p) => isNoFlex(p.kind, p.value)).map((p) => range(p.value)));
  return stored.filter((s) => {
    if (s.kind === 'notHome') return near(homes, s.value as LatLng);
    if (s.kind === 'labels') return (s.value as PlaceLabel).kind === 'home' && near(notHomes, (s.value as PlaceLabel).center);
    if (s.kind === 'flexMarks') return noFlex.has(range(s.value));
    return isNoFlex(s.kind, s.value) && marks.has(range(s.value));
  });
}

/** DIST-04 (D-110, design 0073): as with a road answer, a new kept distance replaces the older ones over the same time. */
export function replacedLows<T extends StoredRow>(stored: readonly T[], put: readonly Put[]): T[] {
  const lows = put.filter((p) => p.kind === 'kept' && p.value.rule === 'DIST-04').map((p) => p.value as unknown as KeptAnswer);
  return stored.filter((s) => { const v = s.value as KeptAnswer; return s.kind === 'kept' && v.rule === 'DIST-04' && lows.some((l) => l.start < v.end && l.end > v.start); });
}

// "Was there a drive?": the user's answers to SEG-03, SEG-06 and SEG-09 (design 0071, D-107 (6)). Pure.
import { NOT_MY_CAR, STAYED, YES_MY_CAR } from './answer-words';
import { distanceText } from './geo';
import type { Evidence, Item, Review, Silence, Trip } from './segment';
import { keptKeyMatches, SEG12_ANSWERED, type GoogleCtx, type KeptKey } from './segment-google';
import { listed, rangeIn, timeIn } from './time';

/** The rules that ask whether the user drove. */
export const DROVE_RULES = ['SEG-03', 'SEG-06', 'SEG-09'] as const;
export type DroveRule = (typeof DROVE_RULES)[number];
export const isDroveRule = (rule: string): rule is DroveRule => (DROVE_RULES as readonly string[]).includes(rule);
/** `car`: the user's own car; `other`: a taxi, another vehicle or on foot; `none`: the user went nowhere (never on SEG-09). */
export type Drove = 'car' | 'other' | 'none';
/** REV-08: a `kept` answer with `drove`; it always has a position, where the movement starts. */
export interface DroveAnswer extends KeptKey { rule: DroveRule; drove: Drove }

export const DROVE_BUTTONS: Readonly<Record<Drove, string>> = { car: YES_MY_CAR, other: NOT_MY_CAR, none: STAYED };
const note = (d: Drove): string => `your answer: ${DROVE_BUTTONS[d]}`;
const LOST_SHARE_MS = 2 * 60_000;

/** The answer to the item of `rule` with this key: of several within REV-08's tolerance the closest in time, then the latest saved. */
export function droveAnswer(drove: readonly DroveAnswer[], rule: DroveRule, key: KeptKey): DroveAnswer | undefined {
  const off = (d: DroveAnswer): number => Math.abs(d.start - key.start) + Math.abs(d.end - key.end);
  let best: DroveAnswer | undefined;
  for (const d of drove) if (d.rule === rule && keptKeyMatches(d, key) && (!best || off(d) <= off(best))) best = d;
  return best;
}

/** SEG-12, VEH-04: the user said that this drive was their own car's, so it is never silently a taxi. */
export const saidOwnCar = (t: Pick<Trip, 'evidence'>): boolean =>
  t.evidence.some((e) => (e.rule === 'SEG-12' && e.note === SEG12_ANSWERED) || (isDroveRule(e.rule) && e.note === note('car')));

/** A raw point as a position carries its time and source, which are no part of an answer's key. */
const plainKey = ({ start, end, position: { lat, lng } }: Required<KeptKey>): Required<KeptKey> => ({ start, end, position: { lat, lng } });
/** The item whether there was a drive at `key`, over a gap (SEG-03) or lost movement (SEG-06); `meters` is the straight line of the movement. */
export function gapReview(ctx: GoogleCtx, rule: 'SEG-03' | 'SEG-06', at: Required<KeptKey>, meters: number, insideStop = false): Review {
  const key = plainKey(at);
  const zone = ctx.timeZone, range = rangeIn(key, zone, key.start), here = key.start === key.end;
  const s = ctx.movedAt?.(key);
  if (s !== undefined) {
    return { rule, key, moved: true, question: `Your car moved ${distanceText(s.meters ?? 0)} between ${timeIn(s.start, zone, key.start)} and ${timeIn(s.end, zone, key.start)} while the camera was off, and Google shows no drive ${here ? `at ${timeIn(key.start, zone, key.start)}` : range}. Did you drive then?` };
  }
  return { rule, key, question: here ? `Your timeline jumps ${distanceText(meters)} from one place to another at ${timeIn(key.start, zone, key.start)}. Did you drive?`
    : insideStop ? `Your timeline shows you at a stop ${range}, but its points then are ${distanceText(meters)} apart. Did you drive?`
    : `Your timeline has no record ${range}, but you moved ${distanceText(meters)}. Did you drive?` };
}
/** SEG-09. */
export const untypedReview = (key: Required<KeptKey>, meters: number, timeZone: string): Review =>
  ({ rule: 'SEG-09', key: plainKey(key), question: `Google shows a movement ${rangeIn(key, timeZone, key.start)} (${distanceText(meters)}) but not how you moved. Did you drive?` });

/** The answer that applies to item `r` now. The camera saw the car move over the time of a `none`: it does not apply, and the item says so. */
export function applies(drove: readonly DroveAnswer[], r: Review): DroveAnswer | undefined {
  const a = isDroveRule(r.rule) ? droveAnswer(drove, r.rule, r.key) : undefined;
  if (a?.drove !== 'none' || r.moved !== true) return a;
  r.question += ' You said that you did not go anywhere.';
  r.about = { kind: 'kept', value: a };
  return undefined;
}

/** Closes item `r` of trip `t` by answer `a`. After "Yes" the distance is still in doubt where the route is a guess: `asks` leaves DIST-06's item in its place (`measureInto` words it). */
export function settle(t: Pick<Trip, 'reviews' | 'evidence' | 'closed'>, r: Review, a: DroveAnswer, asks: boolean): void {
  t.reviews = t.reviews.flatMap((x) => (x !== r ? [x] : a.drove === 'car' && asks ? [{ rule: 'DIST-06', question: UNWORDED, key: { start: r.key.start, end: r.key.end } }] : []));
  t.evidence.push({ rule: a.rule, note: note(a.drove) } satisfies Evidence);
  t.closed = [...(t.closed ?? []), { rule: r.rule, key: r.key }];
}
/** DIST-06: the item of a confirmed drive before its distance is measured. */
export const UNWORDED = 'The route of this drive is unknown, so its distance is an estimate. Is it right?';

/** The first silence the car moved across that touches `r`, its ends included (SEG-13 a). */
export const touching = (moved: readonly Silence[], r: { start: number; end: number }): Silence | undefined => moved.find((s) => s.start <= r.end && s.end >= r.start);

/**
 * A denial that closes no item now, while the results show the user's car driving then (new files): each of those drives asks, and none
 * enters the IRS log until the user says (as CLS-13's lost answers). Drives that wait, that still ask whether they happened, or that
 * the user confirmed are left out. Returns the items; it changes none in place.
 */
export function lostDenials(items: readonly Item[], drove: readonly DroveAnswer[], timeZone: string): Item[] {
  const out = [...items];
  for (const d of drove) {
    if (d.drove === 'car') continue;
    const found = (r: { rule: string; key: KeptKey }): boolean => r.rule === d.rule && keptKeyMatches(d, r.key);
    if (items.some((it) => it.closed?.some(found) === true || it.reviews.some(found))) continue;
    const says = (it: Item): boolean => {
      const shared = Math.min(it.end, d.end) - Math.max(it.start, d.start);
      return d.end === d.start ? it.start < d.start && it.end > d.end : shared > Math.min(LOST_SHARE_MS, Math.min(it.end - it.start, d.end - d.start) / 2);
    };
    const at = items.flatMap((it, i) => (it.kind === 'trip' && it.mode === 'drive' && it.awaiting === null && says(it) && !saidOwnCar(it)
      && !it.reviews.some((r) => isDroveRule(r.rule)) && !(it.vehicle?.evidence.some((e) => e.rule === 'VEH-03' && e.note.startsWith('your answer: ')) ?? false) ? [i] : []));
    if (at.length === 0) continue;
    const key = { start: items[at[0]!]!.start, end: items[at.at(-1)!]!.end };
    const denied = d.start === d.end ? `at ${timeIn(d.start, timeZone, key.start)}` : rangeIn(d, timeZone, key.start);
    const review: Review = { rule: d.rule, ask: 'lost', about: { kind: 'kept', value: d }, key,
      question: `You said that you ${d.drove === 'none' ? 'did not go anywhere' : 'did not drive your car'} ${denied}, but the app now shows your car driving ${listed(at.map((i) => rangeIn(items[i]!, timeZone, key.start)))}. Was it your car?` };
    for (const i of at) {
      const t = out[i]!;
      out[i] = { ...t, confidence: Math.min(t.confidence, 0.5), reviews: [...t.reviews, review], evidence: [...t.evidence, { rule: d.rule, note: `${note(d.drove)}, but newer data shows a drive` }] };
    }
  }
  return out;
}

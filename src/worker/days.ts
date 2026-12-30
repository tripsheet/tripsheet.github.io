// Work days, weekly summary and map tracks for the day view (design 0026; OUT-11, OUT-08, STO-03).
// Pure: items in, summaries out. Runs in the worker and in Node tests.
import type { AnswerRow } from '../core/answer-rows';
import type { Database } from '@sqlite.org/sqlite-wasm';
import { answerTargets, gasAnswerAt, stopKey } from '../core/classify';
import { itemOf, type DroveAnswer } from '../core/drove';
import { keptKeyMatches } from '../core/segment-google';
import { CATEGORIES, type Category } from '../core/golden';
import { CANCELLED_NAME, CANCELLED_ORDER, categoryButton, DECIDES_AGAIN, ENDS_WAIT, NO_CHANGE, PERSONAL_NAME, REFUELING, REFUELING_MAYBE, UNDOES_SPLIT, WAITING, WAITING_NAME } from '../core/answer-words';
import { carAt, distanceText, haversineMeters, type LatLng } from '../core/geo';
import { clearDrive, type ReportInput, type YearSettings } from '../core/report';
import { wayPoints } from '../core/roadMap';
import { carPoints } from '../core/track';
import { matchRoutes, roadPlan, type RoadAnswer, type RoadPlan } from '../core/road';
import { storeOf, type OrderEvent } from '../core/doordash';
import { isoWeek } from '../core/time';
import { registryCandidates } from '../core/candidates';
import type { Registry } from '../core/venues';
import type { GasStop } from '../core/gas';
import type { PreservedFacts } from '../core/history';
import { keptMatches, type KeptAnswer, type PipelineResult } from '../core/pipeline';
import type { HomeResult, PlaceLabel } from '../core/places';
import type { Item, Review, Stop } from '../core/segment';
import { answerFor, isVehicleTrip, onlyCar, validAnswers, vehiclesOf, type IntervalAnswer, type OdometerReading, type TripVehicleAnswer, type Vehicle, type VehiclePeriod } from '../core/vehicles';
import type { DoorDashText, Offer as PairedOffer, OfferMarker } from '../core/sms';
import { cutoffMs, getServiceCache, readAnswers, readSourceNames, readVaultInputs, readYearSettings } from '../storage/vault';
import { roadSeqs, type TrackPiece } from '../storage/work';
import { fuelQuestions, gasCarrier, readGas } from './gas';
import type { FuelPayment } from '../core/fuel';
import { wholeDrive } from '../core/replaced';
import { isStopAnswer, stopFinder } from './replaced';
import { isUnapplied, markDay, readAppliedSet, type AppliedSet } from './pending';
import type { DayText, Offer, StopAnswers, StopPlaces, StoredAnswer, TripAnswers, WorkDayDetail, WorkDayIndex, WorkDaySummary, Opened, Totals, WeekSummary } from './protocol';

const HOUR_MS = 3_600_000;
const HOME_STAY_MS = 4 * HOUR_MS; // OUT-11: a home stop of this length or more opens a work day, when it ends on a later date
const MAX_STRETCH_MS = 36 * HOUR_MS; // OUT-11: a stretch longer than this is cut at its longest stop
const TRACK_STEP_METERS = 20;
const round5 = (x: number): number => Math.round(x * 1e5) / 1e5;

/** Local calendar date `YYYY-MM-DD` of an instant in a time zone (DST handled by Intl). */
export function localDate(ms: number, timeZone: string): string {
  return dateFormat(timeZone)(ms);
}
function dateFormat(timeZone: string): (ms: number) => string {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (ms) => {
    const part = (t: string): string => f.formatToParts(ms).find((x) => x.type === t)!.value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  };
}

// ---- OUT-11: work days ----
const emptyTotals = (): Totals => ({ byCategory: {}, inReview: { trips: 0, meters: 0 }, notCounted: 0 });

/**
 * OUT-08, OUT-01, OUT-05: per-category meters of clear drive trips; trips awaiting an answer or with a review item
 * are "in review" and in no category; every other mode is "not counted".
 */
export function totals(items: readonly Item[]): Totals {
  const t = emptyTotals();
  for (const it of items) {
    if (it.kind !== 'trip') continue;
    if (it.mode !== 'drive') { t.notCounted++; continue; }
    if (clearDrive(it)) { // OUT-05: a clear trip counts; D-27: an open item or an awaiting answer keeps a trip out
      t.byCategory[it.category.value] = (t.byCategory[it.category.value] ?? 0) + it.distance.value;
    } else if (it.awaiting !== null || it.reviews.length > 0) {
      t.inReview.trips++;
      t.inReview.meters += it.distance?.value ?? 0;
    }
  }
  return t;
}

function addTotals(into: Totals, t: Totals): void {
  for (const [c, m] of Object.entries(t.byCategory) as [Category, number][]) into.byCategory[c] = (into.byCategory[c] ?? 0) + m;
  into.inReview.trips += t.inReview.trips;
  into.inReview.meters += t.inReview.meters;
  into.notCounted += t.notCounted;
}

/**
 * OUT-11: the opening stops, by index into `items`. SEG-01: items alternate, first and last are stops.
 * `otherReviewStarts`: the start times of home and venue reviews, counted into each day's `reviews`.
 */
export function workDays(items: readonly Item[], homeKnown: boolean, timeZone: string, otherReviewStarts: readonly number[] = []): WorkDaySummary[] {
  if (items.length === 0) return [];
  const opened = new Map<number, Opened>([[0, 'start']]);
  const date = dateFormat(timeZone);
  let prevStop = 0;
  for (let i = 1; i < items.length; i++) {
    const it = items[i]!;
    if (it.kind !== 'stop') continue;
    if (homeKnown) {
      if (it.type.value === 'home' && it.end - it.start >= HOME_STAY_MS) opened.set(i, 'home'); // OUT-11, D-38
    } else if (date(it.end) > date(items[prevStop]!.end)) opened.set(i, 'calendar'); // OUT-11: no home known
    prevStop = i;
  }
  if (homeKnown) {
    // OUT-11: cut a stretch over 36 h at its longest inner stop (the earliest on a tie), and again on both halves.
    const sorted = [...opened.keys()].sort((a, b) => a - b);
    const todo: [number, number][] = sorted.slice(1).map((b, k) => [sorted[k]!, b]);
    // OUT-11 (reading): the stretch after the last opening stop runs to the start of the last stop of the data.
    const tail = items.length - 1;
    if (sorted[sorted.length - 1]! < tail) todo.push([sorted[sorted.length - 1]!, tail]);
    while (todo.length > 0) {
      const [a, b] = todo.pop()!;
      if (items[b]!.start - items[a]!.end <= MAX_STRETCH_MS) continue;
      let best = -1;
      for (let i = a + 1; i < b; i++) {
        const it = items[i]!;
        if (it.kind === 'stop' && (best < 0 || it.end - it.start > items[best]!.end - items[best]!.start)) best = i;
      }
      if (best < 0) continue;
      opened.set(best, 'longest');
      todo.push([a, best], [best, b]);
    }
  }
  // OUT-11, D-121: one work day per local date. An opening stop that ends on the date of the work day before it opens nothing.
  const starts: number[] = [];
  let lastDate = '';
  for (const i of [...opened.keys()].sort((a, b) => a - b)) {
    const d = date(items[i]!.end);
    if (d > lastDate) { starts.push(i); lastDate = d; }
  }
  return starts.map((first, k) => {
    const next = starts[k + 1];
    const last = (next ?? items.length) - 1;
    const slice = items.slice(first, last + 1);
    const d = date(items[first]!.end);
    const start = items[first]!.start, end = items[last]!.end;
    const others = otherReviewStarts.filter((s) => s >= start && (s < end || (next === undefined && s === end))).length;
    return {
      key: d, date: d, opened: opened.get(first)!,
      first, last, start, end,
      stops: slice.filter((x) => x.kind === 'stop').length, trips: slice.filter((x) => x.kind === 'trip').length,
      reviews: slice.reduce((s, x) => s + x.reviews.length, 0) + others,
      totals: totals(slice),
    };
  });
}

/** OUT-08: a week holds the work days whose date falls in it; totals are the sums of the days'. */
export function weeks(days: readonly WorkDaySummary[]): WeekSummary[] {
  const by = new Map<string, WeekSummary>();
  for (const d of days) {
    const w = isoWeek(d.date);
    let s = by.get(w.week);
    if (!s) { s = { week: w.week, monday: w.monday, keys: [], reviews: 0, totals: emptyTotals() }; by.set(w.week, s); }
    s.keys.push(d.key);
    s.reviews += d.reviews;
    addTotals(s.totals, d.totals);
  }
  return [...by.values()].sort((a, b) => (a.monday < b.monday ? -1 : a.monday > b.monday ? 1 : 0));
}

// ---- STO-03: tracks ----
/** Design 0003: keep a point 20 m or more from the last kept one, and the last point; 5 decimals. */
export function downsample(points: readonly LatLng[], meters: number): [number, number][] {
  const out: [number, number][] = [];
  let kept: LatLng | null = null;
  points.forEach((p, i) => {
    if (kept === null || haversineMeters(kept, p) >= meters || i === points.length - 1) { out.push([round5(p.lat), round5(p.lng)]); kept = p; }
  });
  return out;
}

const pair = (p: LatLng): [number, number] => [round5(p.lat), round5(p.lng)];

/** DIST-07 h (issue #518): a map-measured drive as it is drawn without the road map, with every recorded point: the track's, and the path points it leaves out (DIST-11), which DIST-12 reads. */
function googlePiece(result: PipelineResult, it: Extract<Item, { kind: 'trip' }>, seq: number): TrackPiece {
  if (it.way) return { source: 'google', points: [pair(it.way.from), pair(it.way.to)], dots: [] }; // SEG-18: the points are the walk's, not the car's
  const track = carPoints(it, result.facts.track), known = new Set<LatLng>(track);
  const ends = (i: number): LatLng[] => { const s = result.items[i]; return s?.kind === 'stop' ? [carAt(s)] : []; };
  return { source: 'google', points: [...ends(seq - 1), ...track, ...ends(seq + 1)].map(pair), dots: [...track, ...carPoints(it, result.facts.points).filter((p) => !known.has(p))].map(pair) };
}

/** STO-03, D-19: one list of pieces per trip item, keyed by its seq; a trip with no usable piece gets a straight line. */
export function buildTracks(result: PipelineResult): Map<number, TrackPiece[]> {
  const out = new Map<number, TrackPiece[]>();
  const times = result.facts.track; // DIST-07 h, DIST-11: the map draws the track the trip was measured through
  result.items.forEach((it, seq) => {
    if (it.kind !== 'trip') return;
    // DIST-07 h, DIST-12: a drive with the road map's distance is drawn along the way it was measured (for SEG-18 the one of the two ways that counts).
    // Not one whose other distance the user accepted or kept: that one was not measured there.
    const way = it.distance?.source === 'map' ? it.distance.map?.way : undefined;
    if (way) { out.set(seq, [{ source: 'map', points: wayPoints(way).map(pair) }, googlePiece(result, it, seq)]); return; }
    const pieces: TrackPiece[] = [];
    const fixesOf = (part: Extract<Item & { kind: 'trip' }, { kind: 'trip' }>['parts'][number]): readonly LatLng[] =>
      part.source === 'dashcam' ? (result.dashcam.periods[part.period]?.fixes.slice(part.first, part.last + 1) ?? []) : [];
    // SEG-05 (issue #417): a drive runs from and to the car's place, a walk from and to the stop.
    const endAt = (s: Extract<Item, { kind: 'stop' }>): LatLng => (it.mode === 'drive' ? carAt(s) : s.position.value);
    const stopPos = (i: number): LatLng[] => { const s = result.items[i]; return s?.kind === 'stop' ? [endAt(s)] : []; };
    // DIST-07 c (D-123): the car's recorded moves inside the stop before belong to this drive.
    const lead = (it.lead ?? []).map((m): readonly LatLng[] => result.dashcam.periods[m.period]!.fixes.slice(m.first, m.last + 1));
    for (const points of lead) pieces.push({ source: 'dashcam', points: downsample(points, TRACK_STEP_METERS) });
    it.parts.forEach((part, k) => {
      if (part.source === 'dashcam') {
        pieces.push({ source: 'dashcam', points: downsample(fixesOf(part), TRACK_STEP_METERS) });
        return;
      }
      // D-35 (4): a Timeline piece runs from where the previous part ended to where the next begins (the dashcam's
      // last or first fix, or the stop), so a gap with no Google point is still drawn, dashed.
      const prev = it.parts[k - 1], next = it.parts[k + 1];
      const before = prev?.source === 'dashcam' ? fixesOf(prev).slice(-1) : prev === undefined ? lead.at(-1)?.slice(-1) ?? stopPos(seq - 1) : [];
      const after = next?.source === 'dashcam' ? fixesOf(next).slice(0, 1) : next === undefined ? stopPos(seq + 1) : [];
      pieces.push({ source: 'timeline', points: downsample([...before, ...carPoints({ ...part, ...(it.foot ? { foot: it.foot } : {}) }, times), ...after], TRACK_STEP_METERS) });
    });
    const usable = it.way ? [] : pieces.filter((p) => p.points.length >= 2); // SEG-18: the points are the walk's, not the car's
    if (usable.length === 0) { // DIST-06 look: a straight line between the two stops, or over the missing way (SEG-18)
      const a = result.items[seq - 1], b = result.items[seq + 1];
      if (a?.kind === 'stop' && b?.kind === 'stop') {
        const { from, to } = it.way ?? { from: endAt(a), to: endAt(b) };
        usable.push({ source: 'line', points: [[round5(from.lat), round5(from.lng)], [round5(to.lat), round5(to.lng)]] });
      }
    }
    out.set(seq, usable);
  });
  return out;
}

/** DIST-09 (design 0004): the road request plan of each eligible drive trip, keyed by its seq. */
export function buildRoadPlans(result: PipelineResult): Map<number, RoadPlan> {
  const out = new Map<number, RoadPlan>();
  result.items.forEach((it, seq) => {
    const plan = roadPlan(it, result.items[seq - 1], result.items[seq + 1], result.facts, result.dashcam.periods);
    if (plan !== null) out.set(seq, plan);
  });
  return out;
}

// ---- Requests ----
export const outputOf = <T>(work: Database, name: string): T | undefined => {
  const j = work.selectValue('SELECT json FROM output WHERE name = ?', [name]) as string | undefined;
  return j === undefined ? undefined : (JSON.parse(j) as T);
};
export const computedAt = (work: Database): number | null => {
  if (work.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'meta'") !== 1) return null;
  const v = work.selectValue("SELECT value FROM meta WHERE key = 'computed_at'") as string | undefined;
  return v === undefined ? null : Number(v);
};
export const otherReviews = (work: Database): Review[] => [
  ...(outputOf<HomeResult>(work, 'home')?.reviews ?? []),
  ...(outputOf<Review[]>(work, 'vehicleReviews') ?? []), // VEH-04 b
  ...(outputOf<Review[]>(work, 'clockReviews') ?? []), // SRC-06 e
  ...(outputOf<Review[]>(work, 'roadReviews') ?? []), // DIST-09: stale answers over no drive trip
];

/**
 * FLX-02 (design 0036): the two answers of a suggested Flex block, "Yes" first; the queue and the day view show these.
 * D-106: with `marked` blocks of other ranges in the suggested range, three answers that say what happens to them.
 */
export function flexOffers(r: Review, marked: readonly { key: string }[]): Offer[] {
  const range = { start: r.key.start, end: r.key.end };
  const value: KeptAnswer = { rule: 'FLX-02', ...range, ...(r.key.position ? { position: r.key.position } : {}) };
  if (marked.length > 0) {
    const remove = marked.map((m) => ({ kind: 'flexMarks' as const, key: m.key }));
    const one = marked.length === 1;
    return [
      { label: 'Yes, redefine it', kind: 'flexMarks', value: range, remove },
      { label: one ? 'No, leave it as it is' : 'No, leave them as they are', kind: 'kept', value },
      { label: `There is no Flex here at all, remove the existing ${one ? 'one' : 'ones'}`, kind: 'kept', value, remove },
    ];
  }
  return [{ label: 'Yes, mark this block (its drives count as business)', kind: 'flexMarks', value: range }, { label: 'No, not a Flex block', kind: 'kept', value }];
}

/** FLX-02 (D-106): the question when blocks of other ranges are already marked in the suggested range; it names every range. */
export function flexQuestion(r: Review, marked: readonly Range[], timeZone: string): string {
  const day = localDate(r.key.start, timeZone);
  const at = (ms: number): string => {
    const time = new Date(ms).toLocaleTimeString('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return localDate(ms, timeZone) === day ? time : `${localDate(ms, timeZone)} ${time}`;
  };
  const text = (x: Range): string => `${at(x.start)} - ${at(x.end)}`;
  return `It looks like the Flex block should be ${text(r.key)}, not ${marked.map(text).join(' and ')} as you marked it. Redefine it? Undo does not bring back a block that was replaced or removed.`;
}

type Range = { start: number; end: number };
/** D-52: `unknown` is never offered; `cancelled_order` is, but never approved in bulk (OUT-02, REV-06). */
export const NOT_OFFERED: readonly Category[] = ['unknown'];
/** CLS-13 (D-52, design 0045): the category answers of a drive over `r`, every category but `unknown`; the queue and the day view show these. */
export const categoryOffers = (r: Range): Offer[] =>
  CATEGORIES.filter((c) => !NOT_OFFERED.includes(c)).map((c): Offer => ({ label: categoryButton(c), kind: 'categories', value: { start: r.start, end: r.end, category: c } }));
/** VEH-03 (a) (designs 0033, 0038): the answers naming a vehicle, no car and other; the queue and the day view show these. */
export const vehicleOffer = (r: Range, v: Vehicle): Offer => ({ label: v.name, kind: 'tripVehicles', value: { start: r.start, end: r.end, vehicle: v.id } });
export const noCarOffer = (r: Range): Offer => ({ label: 'No car (taxi or ride-share)', kind: 'tripVehicles', value: { start: r.start, end: r.end, vehicle: 'taxi' } });
export const otherOffer = (r: Range): Offer => ({ label: 'Another vehicle, or on foot', kind: 'tripVehicles', value: { start: r.start, end: r.end, vehicle: 'other' } });

/**
 * VEH-03 (a) (design 0038): for each drive trip as VEH-03 reads it (not awaiting SEG-12), keyed by seq: the per-trip answers
 * (the vehicles unless VEH-01's one car applies, then no car and other) and the stored answer the trip follows, if any.
 */
function vehicleRows(vault: Database, items: readonly Item[], first: number, timeZone: string): Record<number, TripAnswers> {
  const rows = readAnswers(vault, ['vehicles', 'vehiclePeriods', 'tripVehicles']).reverse(); // one read, save order, latest last
  const vehicles = vehiclesOf(rows.filter((r) => r.kind === 'vehicles').map((r) => r.value as Vehicle));
  const periods = rows.filter((r) => r.kind === 'vehiclePeriods').map((r) => r.value as VehiclePeriod);
  // VEH-01: under the one car a vehicle answer changes nothing; one vehicle with periods can still be named (VEH-04 applies).
  const pickable = onlyCar(vehicles, periods) === null ? vehicles : [];
  const named = new Map(vehicles.map((v) => [v.id, v.name]));
  const stored = rows.filter((r) => r.kind === 'tripVehicles');
  const valid = validAnswers(stored.map((s) => ({ ...(s.value as TripVehicleAnswer), row: s })), vehicles);
  const out: Record<number, TripAnswers> = {};
  items.forEach((it, i) => {
    if (it.kind !== 'trip' || it.awaiting !== null || !isVehicleTrip(it)) return;
    const a = answerFor(valid, it);
    const text = a === undefined ? '' : a.vehicle === 'taxi' ? 'no car' : a.vehicle === 'other' ? 'another vehicle' : named.get(a.vehicle)!;
    out[first + i] = {
      offers: [...pickable.map((v) => vehicleOffer(it, v)), noCarOffer(it), otherOffer(it)],
      answer: a === undefined ? null : { stored: { kind: a.row.kind, key: a.row.key, value: a.row.value, day: localDate(a.start, timeZone) }, text },
    };
  });
  return out;
}

/**
 * CLS-13 (design 0045): for each drive trip not awaiting SEG-12 or SRC-07, keyed by seq: the category answers and the stored answer
 * it follows: the latest that matches the trip and no other drive of the day more closely (as the pass in core/classify.ts), or the one
 * about the whole drive it is a part of (issue #487). `after`: the items after the day up to the stop its last drive leads to.
 */
function categoryRows(vault: Database, items: readonly Item[], after: readonly Item[], first: number, timeZone: string): Record<number, TripAnswers> {
  const stored = readAnswers(vault, ['categories']).reverse(); // save order, latest last
  const drives = items.flatMap((it, i) => (it.kind === 'trip' && it.mode === 'drive' ? [{ it, seq: first + i }] : []));
  const follower = new Map<number, (typeof stored)[number]>(); // the latest answer whose nearest drive is the key
  answerTargets(stored.map((s) => s.value as { start: number; end: number }), drives.map((d) => d.it)).forEach((x, k) => { if (x >= 0) follower.set(drives[x]!.seq, stored[k]!); });
  const out: Record<number, TripAnswers> = {};
  for (const { it, seq } of drives) {
    if (it.kind !== 'trip' || it.awaiting !== null) continue;
    const whole = wholeDrive([...items, ...after], seq - first);
    const ofWhole = whole === null ? undefined : stored.find((s) => { const r = s.value as { start: number; end: number }; return r.start === whole.start && r.end === whole.end; });
    const a = ofWhole ?? follower.get(seq);
    const v = a?.value as { category: Category } | undefined;
    out[seq] = {
      offers: categoryOffers(ofWhole === undefined ? it : whole!),
      answer: a === undefined ? null : { stored: { kind: a.kind, key: a.key, value: a.value, day: localDate((a.value as { start: number }).start, timeZone) }, text: categoryButton(v!.category) },
    };
  }
  return out;
}

export type SourceNames = ReadonlyMap<string, { fileName: string; importedAt: number }>;
/** SRC-07: a Timeline file in the words of its button. */
export const fileText = (id: string, sources: SourceNames, timeZone: string): string => {
  const s = sources.get(id);
  return s ? `${s.fileName}, imported ${localDate(s.importedAt, timeZone)}` : `File ${id.slice(0, 8)}`;
};
/** REV-05: a file choice names its file as the button did; every other answer as it is. */
export const withFile = (a: StoredAnswer, sources: SourceNames, timeZone: string): StoredAnswer =>
  (a.kind === 'stretches' ? { ...a, file: fileText((a.value as { fileId: string }).fileId, sources, timeZone) } : a);

/**
 * REV-05 (designs 0048, 0052): the stored answers no other row control shows, each on the row it acts on, keyed by seq, in save order:
 * "No stop here" on the drive trip with SEG-07's evidence line holding the middle of its stay; "Leave as computed", SEG-08's "No" and "did you drive?" (design 0071) on the first item
 * whose `closed` has an entry REV-08 matches; a gas station answer on the first stop LOC-04 d matches, unless `stopAnswerRows` shows it
 * (a CAN-07 stop); a SEG-12 or SRC-07 answer on the item the run placed it on (`placed`, design 0066). An answer that matches no row goes
 * to none (the Review page lists it).
 */
export function undoRows(stored: readonly Pick<StoredAnswer, 'kind' | 'key' | 'value'>[], items: readonly Item[], first: number, timeZone: string, placed: readonly AnswerRow[] = [], sources: SourceNames = new Map()): Record<number, StoredAnswer[]> {
  const out: Record<number, StoredAnswer[]> = {};
  const stopOf = stopFinder(items);
  for (const s of stored) {
    const v = s.value as { start: number; end: number; rule?: string; noStop?: boolean };
    let i = -1;
    if (s.kind === 'kept' && v.noStop === true && v.rule !== 'SEG-08') { // SEG-08's is in `closed` (design 0071)
      const mid = (v.start + v.end) / 2;
      i = items.findIndex((it) => it.kind === 'trip' && it.mode === 'drive' && it.start <= mid && mid <= it.end
        && it.evidence.some((e) => e.rule === 'SEG-07' && e.note.endsWith('(No stop here)')));
    } else if (s.kind === 'kept') {
      if (v.rule === 'CAN-07') continue; // stopAnswerRows shows it
      if (v.rule === 'LOC-07') i = items.findIndex((it) => it.kind === 'trip' && it.mode === 'drive' && it.start <= v.start && v.start <= it.end); // "No" to a gas station stop
      else if (v.rule === 'LOC-04') i = items.findIndex((it) => it.kind === 'stop' && !it.offerPoint && keptKeyMatches(v as KeptAnswer, stopKey(it))); // "Not a gas station"
      else if ((v as KeptAnswer).drove !== undefined) { const own = itemOf(v as unknown as DroveAnswer, items.flatMap((it) => it.closed ?? [])); i = own ? items.findIndex((it) => it.closed?.includes(own) === true) : -1; }
      else {
        // Its own item first: short drives in a row can lie within REV-08's 2 min of one answer (design 0073).
        i = items.findIndex((it) => it.closed?.some((c) => c.key.start === v.start && c.key.end === v.end && keptMatches(v as KeptAnswer, c)) === true);
        if (i < 0) i = items.findIndex((it) => it.closed?.some((c) => keptMatches(v as KeptAnswer, c)) === true);
      }
    } else if (s.kind === 'gas') {
      if (stopOf('gas', s.value as Record<string, unknown>) >= 0) continue; // stopAnswerRows shows it
      i = items.findIndex((it) => it.kind === 'stop' && !it.offerPoint && gasAnswerAt([s.value as unknown as Parameters<typeof gasAnswerAt>[0][number]], it) !== null);
    } else {
      const seq = placed.find((p) => p.kind === s.kind && p.start === v.start && p.end === v.end)?.seq;
      if (seq !== undefined && seq >= first && seq < first + items.length) i = seq - first;
    }
    if (i >= 0) (out[first + i] ??= []).push(withFile({ kind: s.kind, key: s.key, value: s.value, day: localDate(v.start, timeZone) }, sources, timeZone));
  }
  return out;
}

/** CAN-07 (d), REV-09: what "Personal stop" does to the drives around it, as the run worked it out. */
function personalEffect({ ifPersonal: p }: Stop): string {
  if (p === undefined) return '';
  if (p.drives === 0) return p.business ? ' (the drives stay business)' : NO_CHANGE;
  return ` (${p.drives} ${p.drives === 1 ? 'drive' : 'drives'}${p.meters === null ? '' : `, ${distanceText(p.meters)}`}, ${p.drives === 1 ? 'becomes' : 'become'} personal)`;
}

/**
 * CAN-07 (d), REV-05 (design 0050, Q2 b, Q4 a): the four one-tap answers of an unexplained stop, in this order: "Cancelled order" (CLS-13 on the
 * trip into the stop), "Refueling" (LOC-04 d; no Google place id is known here), "Waiting for the next order" and "Personal stop" (REV-08 `kept`
 * answers with rule CAN-07; `waiting` marks the first, as `noStop` marks design 0048's answer, so the two share a key and replace each other).
 * On a stop outside CAN-07 (a) (`asks`, design 0070) the words say what each answer does there; with no drive in, "Cancelled order" is a `kept` answer.
 */
export function stopOffers(stop: Stop, into: Item | undefined): Offer[] {
  const key = { start: stop.start, end: stop.end };
  const position = stop.position.value;
  const drive = into?.kind === 'trip' && into.mode === 'drive' ? into : null, outside = stop.asks !== undefined;
  // REV-09 (c): an applied answer that changed drives is undone by another one.
  const same = stop.undoes === 'split' ? UNDOES_SPLIT : stop.undoes === 'drive' ? DECIDES_AGAIN : stop.undoes === 'wait' ? ENDS_WAIT : NO_CHANGE;
  return [
    drive !== null ? { label: CANCELLED_ORDER, kind: 'categories', value: { ...(stop.cancels ?? { start: drive.start, end: drive.end }), category: 'cancelled_order' } }
      : { label: `${CANCELLED_NAME}${same}`, kind: 'kept', value: { rule: 'CAN-07', ...key, position, cancelled: true } },
    { label: !outside ? REFUELING : drive !== null ? REFUELING_MAYBE : `Refueling${same}`, kind: 'gas', value: { ...key, position, placeId: null } },
    { label: outside ? `${WAITING_NAME}${same}` : WAITING, kind: 'kept', value: { rule: 'CAN-07', ...key, position, waiting: true } },
    { label: `${PERSONAL_NAME}${(stop.undoes === 'drive' || stop.undoes === 'wait') && stop.ifPersonal?.drives === 0 && !stop.ifPersonal.business ? same : personalEffect(stop)}`, kind: 'kept', value: { rule: 'CAN-07', ...key, position, ...(stop.ifPersonal === undefined ? {} : { split: stop.ifPersonal.splits }) } }, // CAN-07 (h): what the button said it does
  ];
}

type PlaceRegistry = Pick<Registry, 'venues' | 'pins'>;
const NO_STORES: PlaceRegistry = { venues: [], pins: [] };
/** The run's venue registry (VEN-01); empty when the working DB holds none. */
export const registryOf = (work: Database): PlaceRegistry => outputOf<{ registry?: Registry }>(work, 'timeline')?.registry ?? NO_STORES;
/** VEN-06 (a), (b): what an unexplained stop's place list starts from. */
export const stopPlaces = (stop: Stop, registry: PlaceRegistry): StopPlaces => ({ at: stop.position.value, stores: registryCandidates(registry, stop.position.value) });

/**
 * CAN-07, REV-05 (design 0050): the stored answers of each unexplained stop (a `kept` CAN-07, a gas station or a cancelled-order answer),
 * each on the row of the stop it matches, keyed by seq, with Undo. An answer that matches no such stop goes to no row (the Review page lists it).
 */
export function stopAnswerRows(stored: readonly Pick<StoredAnswer, 'kind' | 'key' | 'value'>[], items: readonly Item[], first: number, timeZone: string, registry: PlaceRegistry = NO_STORES): Record<number, StopAnswers> {
  const stopOf = stopFinder(items);
  const out: Record<number, StopAnswers> = {};
  // Q1 (b): a short window has no question, and its row still offers the answers.
  items.forEach((it, i) => {
    const into = items[i - 1];
    // LOC-07: a stop the user added is answered already, and another answer would take its `tap` answer away: it offers none.
    if (it.kind === 'stop' && (into?.kind === 'trip' || it.asks !== undefined) && it.position.source !== 'fuel_tap' && it.evidence.some((e) => e.rule === 'CAN-07')) out[first + i] = { offers: stopOffers(it, into), answers: [], places: stopPlaces(it, registry) };
  });
  for (const s of stored) {
    const v = s.value as Record<string, unknown>;
    if (!isStopAnswer(s.kind, v)) continue;
    const i = stopOf(s.kind, v);
    if (i >= 0) (out[first + i] ??= { offers: [], answers: [], places: null }).answers.push({ kind: s.kind, key: s.key, value: s.value, day: localDate((v as { start: number }).start, timeZone) });
  }
  return out;
}

/**
 * DIST-09 (design 0004): each drive trip that offers the road check (a plan is stored) or follows an answer, keyed by seq.
 * A trip with a road or a kept distance (design 0072) follows the stored answer that overlaps it with the nearest start (the one the pipeline applied).
 * A trip with a plan shows an answer under its own times only while it waits (STO-16): an applied one there is stale, and its item shows it.
 */
export function roadRows(stored: readonly Pick<StoredAnswer, 'kind' | 'key' | 'value'>[], items: readonly Item[], first: number, plans: readonly number[], timeZone: string, applied: AppliedSet): Record<number, { plan: boolean; answer: StoredAnswer | null }> {
  const out: Record<number, { plan: boolean; answer: StoredAnswer | null }> = {};
  const roads = stored.filter((s) => s.kind === 'roads').map((s) => ({ s, v: s.value as RoadAnswer }));
  const answerOf = ({ s, v }: (typeof roads)[number]): StoredAnswer => ({ kind: s.kind, key: s.key, value: s.value, day: localDate(v.start, timeZone) });
  for (const seq of plans) {
    const it = items[seq - first];
    const waiting = roads.find(({ s, v }) => v.start === it?.start && v.end === it.end && isUnapplied(applied, s));
    out[seq] = { plan: true, answer: waiting ? answerOf(waiting) : null };
  }
  items.forEach((it, i) => {
    if (it.kind !== 'trip' || (it.distance?.source !== 'road' && !it.distance?.kept)) return;
    const best = roads.filter(({ v }) => v.start < it.end && v.end > it.start).sort((a, b) => Math.abs(a.v.start - it.start) - Math.abs(b.v.start - it.start))[0];
    if (best) out[first + i] = { plan: false, answer: answerOf(best) };
  });
  return out;
}

/** The longest name the worker accepts in an answer or offers to place by hand (a longer one is refused on save). */
export const MAX_NAME_CHARS = 200;

/**
 * VEN-07, EVT-02 (design 0055): the store a stop can be placed for: its position is interpolated and its pickups name exactly one
 * non-empty store of at most MAX_NAME_CHARS. Two stores, a delivery-only stop, an EVT-07 split (event_fix) or an empty name give null.
 */
export function placeStore(it: Item): string | null {
  if (it.kind !== 'stop' || it.position.source !== 'interpolated') return null;
  // VEN-03: an unnamed pickup is no store, so it does not make a second one.
  const stores = new Set(it.events.filter((e) => e.kind === 'pickup').map((e) => storeOf(e.order)).filter((n) => n !== ''));
  const [one] = stores;
  return stores.size === 1 && one !== undefined && one.length <= MAX_NAME_CHARS ? one : null;
}

/** VEN-07 (design 0055): seq of each placeable stop to its store and the stored `venues` row of that store (Move and Undo). */
export function placeRows(stored: readonly Pick<StoredAnswer, 'kind' | 'key' | 'value'>[], items: readonly Item[], first: number): Record<number, { store: string; placed: StoredAnswer | null }> {
  const out: Record<number, { store: string; placed: StoredAnswer | null }> = {};
  items.forEach((it, i) => {
    const store = placeStore(it);
    if (store === null) return;
    const row = stored.find((s) => s.kind === 'venues' && (s.value as { store: string }).store === store);
    out[first + i] = { store, placed: row ? { kind: row.kind, key: row.key, value: row.value, day: null } : null };
  });
  return out;
}

/**
 * EVT-08 d, CAN-06 (design 0037): the texts whose time `inDay` holds, from the stored offers, information texts and markers.
 * A marker belongs to the text with the same time, store and kind; `items` start at `first`.
 */
export function dayTexts(work: Database, items: readonly Item[], first: number, inDay: (t: number) => boolean): DayText[] {
  const markers = outputOf<OfferMarker[]>(work, 'markers') ?? [];
  // As the core's markers (offerMarkers): a paired offer's own stop, else a stop holding t (its end included), else the trip.
  const holder = (t: DoorDashText, kind: DayText['kind']): number => {
    const own = kind === 'offered' ? items.findIndex((it) => it.kind === 'stop' && it.offer !== null && it.offer.text.time === t.time && it.offer.text.store === t.store) : -1;
    const stop = items.findIndex((it) => it.kind === 'stop' && t.time >= it.start && t.time <= it.end);
    const any = items.findIndex((it) => t.time >= it.start && t.time < it.end);
    return first + Math.max(0, own >= 0 ? own : stop >= 0 ? stop : any);
  };
  const one = (t: DoorDashText, kind: DayText['kind']): DayText => {
    const m = markers.find((x) => x.time === t.time && x.store === t.store && (x.kind === 'offered') === (kind === 'offered'));
    return { time: t.time, kind, store: t.store, others: t.others, position: m?.position ?? null, seq: holder(t, kind) };
  };
  const paired = (outputOf<PairedOffer[]>(work, 'offers') ?? []).map((o) => one(o.text, 'offered'));
  const info = (outputOf<DoorDashText[]>(work, 'info') ?? []).map((t) => one(t, t.kind));
  return [...paired, ...info].filter((t) => inDay(t.time)).sort((a, b) => a.time - b.time);
}

/** Every stored item in order. */
export const readItems = (work: Database): Item[] => work.selectValues('SELECT json FROM item ORDER BY seq').map((j) => JSON.parse(j as string) as Item);

/** OUT-11, OUT-08: the index of work days and weeks; empty when the working DB was never written. */
export function readWorkDays(vault: Database, work: Database, stored?: readonly Item[], hideOld = true, now = Date.now()): WorkDayIndex {
  const at = computedAt(work);
  const inputs = readVaultInputs(vault);
  const { timeZone } = inputs;
  if (at === null) return { computedAt: 0, timeZone, days: [], weeks: [] };
  const items = stored ?? readItems(work);
  const homeKnown = (outputOf<HomeResult>(work, 'home')?.homes.length ?? 0) > 0;
  // LOC-04 (b): a suggestion that is its own item counts on its day; the readers of the whole index do not use the counts.
  const gas = hideOld ? [...readGas(vault, work, items, outputOf<GasStop[]>(work, 'gasStops') ?? [], now).found.values()].filter((g) => gasCarrier(items[g.stop.seq]) === null) : [];
  const asked = hideOld ? fuelQuestions(vault, work, outputOf<FuelPayment[]>(work, 'fuelPayments') ?? []) : []; // LOC-07: counted like a suggestion
  const all = workDays(items, homeKnown, timeZone, [...otherReviews(work).map((r) => r.key.start), ...gas.map((g) => g.stop.start), ...asked.map((p) => p.time)]);
  // STO-13 (i): out of history: a work day that ends before the cutoff is not listed, nor is a week left with no day. The report and the queue
  // read the whole index (`hideOld` false) and filter by their own rules.
  const from = hideOld ? cutoffMs(inputs) : null;
  const days = from === null ? all : all.filter((d) => items[d.last]!.end >= from);
  return { computedAt: at, timeZone, days, weeks: weeks(days) };
}

/** One work day with what the screen needs next to it; null only when a recompute ran since the index was read; an empty range throws. */
export function readWorkDay(vault: Database, work: Database, req: { computedAt: number; first: number; last: number }): WorkDayDetail | null {
  if (computedAt(work) !== req.computedAt) return null;
  const rows = work.selectValues('SELECT json FROM item WHERE seq BETWEEN ? AND ? ORDER BY seq', [req.first, req.last + 1]).map((j) => JSON.parse(j as string) as Item);
  const items = rows.slice(0, req.last - req.first + 1);
  if (items.length === 0) throw new Error('No such work day.');
  const after = rows[items.length];
  const led = work.selectValue('SELECT json FROM item WHERE seq = ?', [req.first - 1]);
  const before = led === undefined ? null : JSON.parse(led as string) as Item;
  const next: Stop | null = after?.kind === 'stop' ? after : null;
  const earlier: Item[] = before === null ? [] : [before], whole = items[0]!.kind === 'stop' ? items[0]!.cancels : undefined;
  while (whole !== undefined && earlier.length > 0 && earlier[0]!.start > whole.start) {
    const json = work.selectValue('SELECT json FROM item WHERE seq = ?', [req.first - 1 - earlier.length]);
    if (json === undefined) break;
    earlier.unshift(JSON.parse(json as string) as Item);
  }
  // Issue #487: an offer point can open the next day; the drive it cut goes on to the first stop that is none.
  const ahead: Item[] = next === null ? [] : [next];
  for (let last = ahead.at(-1); last !== undefined && (last.kind === 'trip' || last.offerPoint); last = ahead.at(-1)) {
    const json = work.selectValue('SELECT json FROM item WHERE seq = ?', [req.last + 1 + ahead.length]);
    if (json === undefined) break;
    ahead.push(JSON.parse(json as string) as Item);
  }
  const tracks: Record<number, TrackPiece[]> = {};
  for (const r of work.selectObjects('SELECT seq, json FROM track WHERE seq BETWEEN ? AND ?', [req.first, req.last])) {
    tracks[r.seq as number] = JSON.parse(r.json as string) as TrackPiece[];
  }
  // Names of the places the day's stops stand at: a home's name, or the user's label.
  const inputs = readVaultInputs(vault);
  const timeZone = inputs.timeZone;
  const labels = new Map<string, string>(inputs.labels.map((l: PlaceLabel) => [l.id, l.name]));
  const homes = outputOf<HomeResult>(work, 'home')?.homes ?? [];
  const names: Record<string, string> = {};
  const stores: Record<string, string> = {};
  for (const it of [...items, ...(next ? [next] : [])]) {
    if (it.kind !== 'stop') continue;
    const id = it.type.place;
    if (id !== null) {
      const name = homes.find((h) => h.id === id)?.name ?? labels.get(id);
      if (name !== undefined) names[id] = name;
    }
    for (const e of it.events) stores[e.order] = storeOf(e.order); // SRC-04
  }
  const start = items[0]!.start, end = items[items.length - 1]!.end;
  const inDay = (t: number): boolean => t >= start && (t < end || (next === null && t === end));
  const unattached = (outputOf<{ unattached: OrderEvent[] }>(work, 'timeline')?.unattached ?? []).filter((e) => inDay(e.time));
  for (const e of unattached) stores[e.order] = storeOf(e.order);
  // FLX-01 (design 0036): the stored marks that overlap the day's span.
  const marks = readAnswers(vault, ['flexMarks']).map((s) => ({ s, v: s.value as { start: number; end: number } }))
    .filter(({ v }) => v.start < end && v.end > start).sort((a, b) => a.v.start - b.v.start)
    .map(({ s, v }): StoredAnswer => ({ kind: s.kind, key: s.key, value: s.value, day: localDate(v.start, timeZone) }));
  // REV-05 (design 0045): the day's review items and their answers come from the queue, not from here.
  // STO-16 (e): the answers the working DB's run did not read are marked.
  return markDay({ items, earlier, next, tracks, names, stores, unattached, marks, texts: dayTexts(work, items, req.first, inDay),
    vehicleRows: vehicleRows(vault, items, req.first, timeZone), categoryRows: categoryRows(vault, items, ahead, req.first, timeZone),
    undoRows: undoRows(readAnswers(vault, ['kept', 'gas', 'drives', 'stretches']).reverse(), items, req.first, timeZone, outputOf<AnswerRow[]>(work, 'answerRows') ?? [], readSourceNames(vault)), placeRows: placeRows(readAnswers(vault, ['venues']), items, req.first),
    // With the drive that leads into the day's first stop: "Cancelled order" is an answer about it.
    stopAnswerRows: stopAnswerRows(readAnswers(vault, ['kept', 'gas', 'categories']), before === null ? items : [before, ...items], before === null ? req.first : req.first - 1, timeZone, registryOf(work)),
    // LOC-07: the day's fuel marks, pickup stops included.
    fuel: (outputOf<FuelPayment[]>(work, 'fuelPayments') ?? []).filter((p) => p.seq !== null && p.seq >= req.first && p.seq <= req.last),
    ...roadParts(vault, items, req.first, roadSeqs(work, req.first, req.last), timeZone, readAppliedSet(work)) }, readAppliedSet(work));
}

/** DIST-09: the day's road rows, and the matched route of each accepted answer whose service answer is still saved (issue #266). */
function roadParts(vault: Database, items: readonly Item[], first: number, plans: readonly number[], timeZone: string, applied: AppliedSet): Pick<WorkDayDetail, 'roadRows' | 'roadRoutes'> {
  const rows = roadRows(readAnswers(vault, ['roads']), items, first, plans, timeZone, applied);
  const roadRoutes: Record<number, [number, number][][]> = {};
  for (const [seq, r] of Object.entries(rows)) {
    const v = r.answer?.value as RoadAnswer | undefined;
    if (v === undefined || r.plan || v.keep) continue;
    const entry = getServiceCache(vault, v.cacheKey);
    const routes = entry === null ? [] : matchRoutes(entry.answer, v.sent);
    if (routes.length > 0) roadRoutes[Number(seq)] = routes;
  }
  return { roadRows: rows, roadRoutes };
}

const HOME_RADIUS_METERS = 150; // OUT-12, LOC-01

/** The report's input from the vault and the working DB (design 0034, 5.7). */
export function reportInput(vault: Database, work: Database, items: readonly Item[]): ReportInput {
  return reportInputOf(vault, items, outputOf<HomeResult>(work, 'home')?.homes ?? []);
}

/** STO-13: the same from a run's own items and homes (the safety check builds it for both runs); `preserved` defaults to the vault's. */
export function reportInputOf(
  vault: Database, items: readonly Item[], homes: HomeResult['homes'], preserved?: PreservedFacts | null,
  /** STO-15 (f): the readings and interval answers a cleanup would leave, in place of the vault's. */
  odometer?: { readings: readonly OdometerReading[]; explained: readonly IntervalAnswer[] },
): ReportInput {
  const inputs = readVaultInputs(vault);
  const facts = preserved === undefined ? inputs.preserved : preserved;
  const office = readYearSettings(vault, 'homeOffice'), accepted = readYearSettings(vault, 'acceptedOrders');
  const settings = new Map<number, YearSettings>();
  for (const y of new Set([...office.keys(), ...accepted.keys()])) {
    const o = office.get(y);
    // OUT-12: the office home is the home nearest the stored position within 150 m; none means the year counts as no.
    const near = o?.on === true
      ? homes.map((h) => ({ id: h.id, m: haversineMeters(h.value, o.office) })).filter((h) => h.m <= HOME_RADIUS_METERS).sort((a, b) => a.m - b.m)[0]
      : undefined;
    settings.set(y, { officeHome: near?.id ?? null, officeLost: o?.on === true && near === undefined, acceptedOrders: accepted.get(y)?.on === true });
  }
  return {
    items, timeZone: inputs.timeZone, vehicles: vehiclesOf(inputs.vehicles.vehicles), periods: inputs.vehicles.periods,
    readings: odometer?.readings ?? readAnswers(vault, ['odometer']).map((r) => r.value as OdometerReading),
    explained: odometer?.explained ?? readAnswers(vault, ['odometerIntervals']).map((r) => r.value as IntervalAnswer), // VEH-09, design 0040
    settings,
    homeUnconfirmed: homes.some((h) => h.source === 'night_visits'), // D-38 (2)
    preserved: facts === null ? null : { at: facts.at, trips: facts.trips }, // STO-13
  };
}

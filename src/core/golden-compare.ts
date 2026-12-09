// Golden comparison (design 0016, built on 0002 section 5): reads a checked period, pairs its trips with
// a side's trips (v2 or v1), labels every difference and says whether the gate passes.
// Pure: no DOM, storage, network or clock. All times are epoch ms; the script does the file I/O.
import { CATEGORIES, DEDUCTIBLE, type Category, type TripKind } from './golden';
import type { Field, Golden, GoldenStop, GoldenTrip, Note, RowRef } from './golden-read';
import type { Item, StopKind } from './segment';
import type { TimeRange } from './timeline';

export * from './golden-read';

// Tool constants (design 0002, section 3): tolerances of the comparison, not processing rules.
const TIME_TOL_MS = 5 * 60_000;
const TRIP_MILES_ABS = 0.2;
const TRIP_MILES_REL = 0.03;
const DAY_MILES_REL = 0.02;
const MILE_M = 1609.344;

export interface ActualTrip {
  start: number; end: number; kind: TripKind; category: Category | null;
  inReview: boolean; miles: number | null; endKind: StopKind | null;
  /** Review and evidence rule IDs, for triage. */
  rules: string[];
}
export interface Actual {
  side: 'v2' | 'v1'; covers: TimeRange;
  trips: ActualTrip[];
}

export type DiffType = 'missed_trip' | 'extra_trip' | 'time' | 'kind' | 'stop_kind' | 'category' | 'trip_miles' | 'day_miles';
export interface Difference {
  side: 'v2' | 'v1';
  type: DiffType;
  rows: RowRef[]; golden: string | null; actual: string | null;
  /** Times for the local detail output: the golden's and the actual's start and end. */
  times: { golden: [number, number] | null; actual: [number, number] | null };
  rules: string[];
  /** Category only: wrong with no review item. */
  confident: boolean;
  label: 'fix' | 'agreed' | 'bug' | 'unexplained' | 'report_only'; note: string | null;
  at: number;
}
export interface Counts {
  compared: number; matched: number; sentToReview: number; confidentWrong: number;
  missed: number; extra: number; time: number; kind: number; stopKind: number; tripMiles: number; dayMiles: number;
  unsure: number; outsideCoverage: number; carNotCompared: number;
  fix: number; agreed: number; bug: number; unexplained: number;
}
export interface SideReport {
  side: 'v2' | 'v1'; counts: Counts; differences: Difference[]; gate: boolean;
  /** Row and field pairs this side compared and found equal; the other side's `fix` label reads them. */
  matchedKeys: ReadonlySet<string>;
}
export interface PeriodReport { period: string; timeZone: string; stems: string[]; sides: SideReport[]; noteErrors: number }

// ---------- the sides ----------
export interface V1Leg {
  start_time: string; end_time: string; movement_type: string; classification: string | null;
  needs_review: number | boolean | null; distance_meters: number | null; to_stop_id: number | string | null;
}
export interface V1Stop { id: number | string; arrival_time: string; departure_time: string; type: string }

const uniq = (xs: string[]): string[] => [...new Set(xs)];

/** v2's trips. A trip holding any review item is in review (D-27: out of the IRS log until answered). */
export function fromV2(items: readonly Item[]): Actual {
  const trips: ActualTrip[] = [];
  items.forEach((it, i) => {
    if (it.kind === 'stop') return;
    const next = items[i + 1];
    trips.push({
      start: it.start, end: it.end, kind: it.mode, category: it.category?.value ?? null,
      inReview: it.reviews.length > 0, miles: it.distance ? it.distance.value / MILE_M : null,
      endKind: next && next.kind === 'stop' ? next.type.value : null,
      rules: uniq([...it.reviews.map((r) => r.rule), ...(it.category?.evidence ?? []).map((e) => e.rule)]),
    });
  });
  const covers = items.length === 0 ? { start: 0, end: 0 } : { start: items[0]!.start, end: items[items.length - 1]!.end };
  return { side: 'v2', covers, trips };
}

const V1_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/;
/** v1 times are UTC ISO text, with an optional fraction of up to microseconds; the fraction is cut to ms. */
export function v1Time(text: string): number {
  const m = V1_TIME.exec(text.trim());
  if (!m) throw new Error('a v1 time is not an ISO time');
  const ms = (m[3] ?? '').slice(0, 3).padEnd(3, '0');
  const t = Date.parse(`${m[1]}T${m[2]}.${ms}${m[4] ?? 'Z'}`);
  if (Number.isNaN(t)) throw new Error('a v1 time is not an ISO time');
  return t;
}
const v1StopKind = (t: string): StopKind => (t === 'restaurant' ? 'venue' : t === 'customer' ? 'customer' : t === 'home' ? 'home' : t === 'work' || t === 'other' ? 'place' : 'stop');
const v1TripKind = (m: string): TripKind => {
  const s = m.toLowerCase();
  return s.startsWith('driv') ? 'drive' : s.startsWith('walk') ? 'walk' : s.startsWith('cycl') || s.startsWith('bik') ? 'cycle' : s === 'taxi' ? 'taxi' : 'other';
};

/** v1's results as an actual side. `covers` is its first arrival to its last departure. */
export function fromV1(legs: readonly V1Leg[], stops: readonly V1Stop[]): Actual {
  const outStops = stops.map((s) => ({ id: String(s.id), start: v1Time(s.arrival_time), end: v1Time(s.departure_time), kind: v1StopKind(s.type) }));
  const kindOf = new Map(outStops.map((s) => [s.id, s.kind]));
  const trips = legs.map((l): ActualTrip => {
    const kind = v1TripKind(l.movement_type);
    const cat = kind === 'drive' && l.classification !== null && (CATEGORIES as readonly string[]).includes(l.classification) ? (l.classification as Category) : null;
    return {
      start: v1Time(l.start_time), end: v1Time(l.end_time), kind, category: cat, inReview: Boolean(l.needs_review),
      miles: l.distance_meters === null ? null : l.distance_meters / MILE_M,
      endKind: l.to_stop_id === null ? null : (kindOf.get(String(l.to_stop_id)) ?? null), rules: [],
    };
  });
  const lo = outStops.reduce((m, s) => Math.min(m, s.start), Infinity), hi = outStops.reduce((m, s) => Math.max(m, s.end), -Infinity);
  return {
    side: 'v1', covers: outStops.length === 0 ? { start: 0, end: 0 } : { start: lo, end: hi },
    trips: trips.sort((a, b) => a.start - b.start),
  };
}

// ---------- compare ----------
const overlap = (a: TimeRange, b: TimeRange): number => Math.min(a.end, b.end) - Math.max(a.start, b.start);
/** At least half of the trip's time lies in the span (a zero-length trip: its instant). */
const halfIn = (t: TimeRange, span: TimeRange): boolean => (t.end === t.start ? overlap(t, span) >= 0 : overlap(t, span) * 2 >= t.end - t.start);
const key = (r: RowRef): string => `${r.day}.${r.id}`;
const fieldOf: Record<DiffType, Field[]> = {
  missed_trip: ['structure'], extra_trip: ['structure'], time: ['structure'], kind: ['kind'],
  stop_kind: ['kind', 'structure'], category: ['category'], trip_miles: ['miles'], day_miles: ['miles'],
};
const fixKind: Partial<Record<DiffType, string>> = { missed_trip: 'pair', time: 'time', kind: 'kind', stop_kind: 'stop_kind', category: 'category' };

const emptyCounts = (): Counts => ({
  compared: 0, matched: 0, sentToReview: 0, confidentWrong: 0, missed: 0, extra: 0, time: 0, kind: 0, stopKind: 0,
  tripMiles: 0, dayMiles: 0, unsure: 0, outsideCoverage: 0, carNotCompared: 0, fix: 0, agreed: 0, bug: 0, unexplained: 0,
});

/** Pairs by largest overlap, at least half of the shorter trip, one to one (0002 section 5; linear sweep plus a sort of the candidates). */
function pair(g: readonly GoldenTrip[], a: readonly ActualTrip[]): Map<number, number> {
  const cand: { gi: number; ai: number; ov: number }[] = [];
  let j = 0;
  g.forEach((gt, gi) => {
    while (j < a.length && a[j]!.end < gt.start) j++;
    for (let k = j; k < a.length && a[k]!.start <= gt.end; k++) {
      const ov = overlap(gt, a[k]!);
      const shorter = Math.min(gt.end - gt.start, a[k]!.end - a[k]!.start);
      if (ov >= 0 && ov * 2 >= shorter) cand.push({ gi, ai: k, ov });
    }
  });
  cand.sort((x, y) => y.ov - x.ov || g[x.gi]!.start - g[y.gi]!.start || a[x.ai]!.start - a[y.ai]!.start);
  const byG = new Map<number, number>(), usedA = new Set<number>();
  for (const c of cand) if (!byG.has(c.gi) && !usedA.has(c.ai)) { byG.set(c.gi, c.ai); usedA.add(c.ai); }
  return byG;
}

/**
 * Golden `place` is Google's work/other visit type; v2 types `place` only from a user label (SEG-10),
 * and golden periods give none, so an unlabeled known place is `stop` on the actual side (design 0016).
 */
export const sameStopKind = (golden: string, actual: string): boolean =>
  golden === actual || (golden === 'place' && actual === 'stop');

/**
 * Compares one side with the golden. `reference` is the other side's report: a difference of this side
 * where the reference matches the golden on the same row and field is a `fix` (v1 differences only).
 */
export function compare(golden: Golden, actual: Actual, notes: readonly Note[], reference?: SideReport): SideReport {
  const side = actual.side;
  const counts = emptyCounts();
  const diffs: Difference[] = [];
  const matchedKeys = new Set<string>();
  const stemOf = (r: RowRef) => golden.days[r.day]!.stem;
  const allTrips = golden.days.flatMap((d) => d.trips);
  const allStops = golden.days.flatMap((d) => d.stops);

  // Scope: golden trips this side covers; actual trips inside the golden span.
  // v2 runs on all inputs, so it covers the whole golden span: a golden trip it lacks is a missed trip.
  // v1 covers only its own results; golden trips past them are outside coverage.
  const covers = side === 'v2' ? golden.span : actual.covers;
  const g = allTrips.filter((t) => halfIn(t, covers));
  counts.outsideCoverage = allTrips.length - g.length;
  counts.compared = g.length;
  const a = actual.trips.filter((t) => halfIn(t, golden.span)).sort((x, y) => x.start - y.start);
  const paired = pair(g, a);
  const pairedA = new Set(paired.values());

  const add = (d: Omit<Difference, 'side' | 'label' | 'note' | 'confident' | 'rules'> & Partial<Pick<Difference, 'confident' | 'rules'>>) =>
    diffs.push({ side, confident: false, rules: [], label: 'unexplained', note: null, ...d });

  g.forEach((gt, gi) => {
    const ai = paired.get(gi);
    const ok = gt.status === 'ok';
    if (!ok) counts.unsure++;
    if (gt.kind === 'drive') counts.carNotCompared++; // VEH-01 to VEH-04 are not in core: Car is compared on neither side.
    if (ai === undefined) {
      add({ type: 'missed_trip', rows: gt.rows, golden: gt.kind, actual: null, times: { golden: [gt.start, gt.end], actual: null }, at: gt.start });
      return;
    }
    const at = a[ai]!;
    matchedKeys.add(`${key(gt.ref)}|pair`);
    const times = { golden: [gt.start, gt.end] as [number, number], actual: [at.start, at.end] as [number, number] };
    const before = diffs.length;
    let sent = false;
    if (ok) {
      if (gt.checked.has('structure')) {
        if (Math.abs(gt.start - at.start) > TIME_TOL_MS || Math.abs(gt.end - at.end) > TIME_TOL_MS) {
          add({ type: 'time', rows: [gt.ref], golden: null, actual: null, times, rules: at.rules, at: gt.start });
        } else matchedKeys.add(`${key(gt.ref)}|time`);
      }
      const kindsDiffer = gt.checked.has('kind') && gt.kind !== null && gt.kind !== at.kind;
      if (gt.checked.has('kind') && gt.kind !== null) {
        if (kindsDiffer) add({ type: 'kind', rows: [gt.ref], golden: gt.kind, actual: at.kind, times, rules: at.rules, at: gt.start });
        else matchedKeys.add(`${key(gt.ref)}|kind`);
      }
      // Category: golden drives with a category, when the kinds agree (`kind` covers the other case).
      if (gt.checked.has('category') && gt.kind === 'drive' && gt.category !== null && !kindsDiffer) {
        if (at.category === gt.category) matchedKeys.add(`${key(gt.ref)}|category`);
        else if (at.inReview) { counts.sentToReview++; sent = true; }
        else {
          add({ type: 'category', rows: [gt.ref], golden: gt.category, actual: at.category, times, rules: at.rules, confident: true, at: gt.start });
        }
      }
    }
    const es = gt.endStop;
    if (es && es.status === 'ok' && gt.checked.has('kind') && es.kind !== null && at.endKind !== null) {
      if (!sameStopKind(es.kind, at.endKind)) add({ type: 'stop_kind', rows: [es.ref], golden: es.kind, actual: at.endKind, times, rules: at.rules, at: gt.start });
      else matchedKeys.add(`${key(es.ref)}|stop_kind`);
    }
    if (diffs.length === before && !sent && ok) counts.matched++;
    // Miles: report only (design 0002: reference values, the odometer is the check).
    if (gt.miles !== null && at.miles !== null && Math.abs(gt.miles - at.miles) > Math.max(TRIP_MILES_ABS, TRIP_MILES_REL * gt.miles)) {
      add({ type: 'trip_miles', rows: [gt.ref], golden: gt.miles.toFixed(1), actual: at.miles.toFixed(1), times, rules: at.rules, at: gt.start });
    }
  });

  // Extra trips: actual trips no golden trip took; the golden rows they overlap lead to notes.
  a.forEach((at, ai) => {
    if (pairedA.has(ai)) return;
    let near = allTrips.filter((t) => { const ov = overlap(t, at); return ov > 0 || (ov === 0 && (t.end === t.start || at.end === at.start)); }).flatMap((t) => t.rows);
    // An extra trip that overlaps no golden trip lies inside a golden stop (v2 found a drive where the golden
    // has one stop): it takes that stop's row, so a note on the stop with field `trips` explains it (#108).
    if (near.length === 0) {
      const inside = (s: GoldenStop) => overlap(s, at) > 0 || (at.end === at.start && at.start >= s.start && at.start <= s.end);
      near = allStops.filter(inside).map((s) => s.ref);
    }
    add({ type: 'extra_trip', rows: near, golden: null, actual: at.kind, times: { golden: null, actual: [at.start, at.end] }, rules: at.rules, at: at.start });
  });

  // Day miles: deductible miles of actual drives that start in the day, against the golden's (report only).
  golden.days.forEach((day, d) => {
    if (day.trips.length === 0 || !day.trips.every((t) => halfIn(t, covers))) return;
    const gm = day.trips.reduce((s, t) => s + (t.category && DEDUCTIBLE.includes(t.category) ? (t.miles ?? 0) : 0), 0);
    const am = a.reduce((s, t) => s + (t.start >= day.span.start && t.start < day.span.end && t.kind === 'drive' && !t.inReview && t.category && DEDUCTIBLE.includes(t.category) ? (t.miles ?? 0) : 0), 0);
    if (Math.abs(am - gm) > DAY_MILES_REL * gm) {
      add({ type: 'day_miles', rows: [{ day: d, id: day.trips[0]?.ref.id ?? 's1' }], golden: gm.toFixed(1), actual: am.toFixed(1), times: { golden: [day.span.start, day.span.end], actual: null }, at: day.span.start });
    }
  });

  // Labels, first match wins: report_only, fix, a note, unexplained.
  for (const d of diffs) {
    if (d.type === 'trip_miles' || d.type === 'day_miles') { d.label = 'report_only'; continue; }
    const fk = fixKind[d.type];
    if (side === 'v1' && reference && fk && d.rows[0] && reference.matchedKeys.has(`${key(d.rows[0])}|${fk}`)) { d.label = 'fix'; continue; }
    // A note applies to a side: agreed to both, v2 bug to v2, v1 bug to v1; open to none.
    const n = notes.find((x) => (x.status === 'agreed' || x.status === `${side} bug`) && x.rows.some((r) => d.rows.some((w) => stemOf(w) === r.stem && w.id === r.id)) && x.fields.some((f) => fieldOf[d.type].includes(f)));
    if (!n) continue;
    d.note = n.id;
    d.label = n.status === 'agreed' ? 'agreed' : side === 'v2' ? 'bug' : 'fix';
  }

  // Confident wrong categories first, then in golden time order.
  diffs.sort((x, y) => Number(y.confident) - Number(x.confident) || x.at - y.at);
  for (const d of diffs) {
    if (d.confident) counts.confidentWrong++;
    if (d.type === 'missed_trip') counts.missed++;
    else if (d.type === 'extra_trip') counts.extra++;
    else if (d.type === 'time') counts.time++;
    else if (d.type === 'kind') counts.kind++;
    else if (d.type === 'stop_kind') counts.stopKind++;
    else if (d.type === 'trip_miles') counts.tripMiles++;
    else if (d.type === 'day_miles') counts.dayMiles++;
    if (d.label === 'fix') counts.fix++; else if (d.label === 'agreed') counts.agreed++;
    else if (d.label === 'bug') counts.bug++; else if (d.label === 'unexplained') counts.unexplained++;
  }
  // Gate: something was compared, no unexplained difference and no bug.
  return { side, counts, differences: diffs, gate: counts.compared > 0 && counts.unexplained === 0 && counts.bug === 0, matchedKeys };
}

// ---------- report ----------
const LABELS: [string, keyof Counts][] = [
  ['golden trips', 'compared'], ['matched', 'matched'], ['sent to review', 'sentToReview'], ['confident wrong categories', 'confidentWrong'],
  ['missed', 'missed'], ['extra', 'extra'], ['time', 'time'], ['kind', 'kind'], ['stop kind', 'stopKind'],
  ['trip miles', 'tripMiles'], ['day miles', 'dayMiles'], ['unsure', 'unsure'], ['outside coverage', 'outsideCoverage'],
  ['car not compared', 'carNotCompared'], ['fix', 'fix'], ['agreed', 'agreed'], ['bug', 'bug'], ['unexplained', 'unexplained'],
];

function localTime(ms: number, timeZone: string): string {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(ms);
  const g = (t: string) => p.find((x) => x.type === t)!.value;
  return `${g('month')}-${g('day')} ${g('hour')}:${g('minute')}`;
}

/**
 * `aggregates`: counts per period id and side, nothing else (safe for public CI). `detail`: one line per
 * difference with day stem, row id and local times; local use only, never pasted into GitHub.
 */
export function formatReport(r: PeriodReport, mode: 'aggregates' | 'detail'): string {
  const lines: string[] = [];
  for (const s of r.sides) {
    lines.push(`${r.period} ${s.side}: ${LABELS.map(([n, k]) => `${n} ${s.counts[k]}`).join(', ')}, gate ${s.gate ? 'pass' : 'fail'}`);
  }
  if (r.noteErrors > 0) lines.push(`${r.period}: note format errors ${r.noteErrors}`);
  if (mode === 'detail') {
    for (const s of r.sides) {
      for (const d of s.differences) {
        const rows = d.rows.map((w) => `${r.stems[w.day]} ${w.id}`).join(' + ') || 'no golden row';
        const t = (x: [number, number] | null) => (x ? `${localTime(x[0], r.timeZone)}..${localTime(x[1], r.timeZone)}` : '-');
        const vals = d.type === 'trip_miles' || d.type === 'day_miles' ? `golden ${d.golden} actual ${d.actual}` : `golden ${d.golden ?? '-'} [${t(d.times.golden)}] actual ${d.actual ?? '-'} [${t(d.times.actual)}]`;
        lines.push(`${r.period} ${s.side} ${d.confident ? 'CONFIDENT ' : ''}${d.type} ${rows}: ${vals}; rules ${d.rules.join(',') || '-'}; ${d.label}${d.note ? ` ${d.note}` : ''}`);
      }
    }
  }
  return lines.join('\n');
}

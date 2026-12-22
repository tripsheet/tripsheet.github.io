// STO-13 (design 0041): what stands in for removed history. Pure: no DOM, network, storage, clock or randomness.
import { cutCard } from './card';
import type { CutRange } from './cleanup';
import { tooManyGlitches, type DashcamFacts, type DashcamFile, type DayOffset, type FixKey } from './dashcam';
import { cutDoorDash } from './doordash';
import type { LatLng } from './geo';
import { cutGpay } from './gpay';
import type { PipelineResult } from './pipeline';
import { startsAtNight } from './places';
import { cutCopy, localYearStart } from './timelineCompact';
import type { PickupObservation } from './venues';

export { localYearStart };
/** SRC-06 (c): a vote looks this far (ms) on each side of a fix, so a Timeline cut keeps this much before the seam. */
export const VOTE_WINDOW_MS = 12 * 3_600_000;

export type HistorySourceKind = 'timeline' | 'doordash' | 'dashcam' | 'sms' | 'card' | 'gpay';

/** STO-13: the file a removal cut or removed, kept for evidence and origins. */
export interface PreservedFile { fileId: string; kind: HistorySourceKind; fileName: string }
/** LOC-01 reads only these fields of a visit. */
export interface PreservedVisit { start: number; end: number; position: LatLng; semanticType: string | null }
/**
 * SRC-06 (STO-13): the clock period that crossed the seam, as the full run found it. `key` is its first fix (what an answer is
 * keyed to); `lastKey` its last fix, which a cut never removes, so the period is found again after the cut.
 */
export interface PreservedClock {
  key: FixKey; lastKey: FixKey; winningBinMs: number;
  /** The anchors of the days whose first vote is before the seam, as computed (`firstEpoch` included). */
  anchors: DayOffset[];
  /** The UTC day number (`epoch` / 86 400) of the last kept anchor's day: a later computed day must come after it. */
  lastDay: number;
}
/** VEH-07, VEH-09, OUT-09 (STO-13): one counted drive trip before the seam. */
export interface PreservedTrip { vehicle: string; start: number; miles: number; dashcam: boolean; business: boolean }

/** STO-13: what stands for the removed data, all before `at` (the seam T). */
export interface PreservedFacts {
  at: number;
  files: PreservedFile[];
  pickups: PickupObservation[];
  visits: PreservedVisit[];
  clocks: PreservedClock[];
  trips: PreservedTrip[];
}

/** STO-13: one `history_fact` row; `json` is the fact as JSON text. */
export interface HistoryFactRow { kind: 'file' | 'pickup' | 'visit' | 'clock' | 'trip'; json: string }

/**
 * STO-13: the facts as vault rows. The seam travels with the facts: each `file` row holds the seam of the removal that
 * wrote it, and the facts' seam is the latest (design 0041, Q1 option b: a reset of the cutoff keeps the facts and their seam).
 */
export function factRows(f: PreservedFacts): HistoryFactRow[] {
  return [
    ...f.files.map((x): HistoryFactRow => ({ kind: 'file', json: JSON.stringify({ ...x, at: f.at }) })),
    ...f.pickups.map((x): HistoryFactRow => ({ kind: 'pickup', json: JSON.stringify(x) })),
    ...f.visits.map((x): HistoryFactRow => ({ kind: 'visit', json: JSON.stringify(x) })),
    ...f.clocks.map((x): HistoryFactRow => ({ kind: 'clock', json: JSON.stringify(x) })),
    ...f.trips.map((x): HistoryFactRow => ({ kind: 'trip', json: JSON.stringify(x) })),
  ];
}

/** STO-13: the facts of the vault's rows, or null when there are none. */
export function factsOf(rows: readonly HistoryFactRow[]): PreservedFacts | null {
  const f: PreservedFacts = { at: 0, files: [], pickups: [], visits: [], clocks: [], trips: [] };
  for (const r of rows) {
    const v = JSON.parse(r.json) as Record<string, unknown>;
    switch (r.kind) {
      case 'file': { const { at, ...file } = v as unknown as { at: number } & PreservedFile; f.at = Math.max(f.at, at); f.files.push(file); break; }
      case 'pickup': f.pickups.push(v as unknown as PickupObservation); break;
      case 'visit': f.visits.push(v as unknown as PreservedVisit); break;
      case 'clock': f.clocks.push(v as unknown as PreservedClock); break;
      case 'trip': f.trips.push(v as unknown as PreservedTrip); break;
    }
  }
  return f.files.length === 0 ? null : f;
}

// ---- 5.3: the cut of each kind ----
/**
 * What a cut did to one file: `whole` (nothing to cut, or it cannot be cut safely; `held`: STO-15 (e) left it because a clock period in
 * review or with an answer is in it), `remove` (no fact left) or the cut text.
 */
export type CutOutcome = { kind: 'whole'; held?: true } | { kind: 'remove' } | { kind: 'cut'; text: string };
const outcome = (r: { text: string; left: number; changed: boolean } | null): CutOutcome =>
  r === null || !r.changed ? { kind: 'whole' } : r.left === 0 ? { kind: 'remove' } : { kind: 'cut', text: r.text };

/** STO-13, STO-15: DoorDash, a row read as an order delivered inside `range` becomes an empty line. */
export const cutDoorDashText = (text: string, range: CutRange): CutOutcome => outcome(cutDoorDash(text, range));
/** STO-13: Timeline, a prefix is cut at the seam minus the vote window (SRC-06 c) by SRC-11's rule. STO-15 (e): a range is cut as it is. */
export const cutTimelineText = (text: string, range: CutRange): CutOutcome =>
  outcome(cutCopy(text, range.from === -Infinity ? { from: -Infinity, to: range.to - VOTE_WINDOW_MS } : range));

/**
 * STO-13, STO-15: texts, a message inside `range` becomes `{"adress": <its sender>, "body": "", "time": <its time>, "type": 2}`, a sent message,
 * which SRC-09 never reads, so indexes and the sender test stay. The caller checks the cut text with SRC-09's reader.
 */
export function cutSmsText(text: string, range: CutRange): CutOutcome {
  let json: { listSms?: unknown };
  try { json = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as { listSms?: unknown }; } catch { return { kind: 'whole' }; }
  if (typeof json !== 'object' || json === null || !Array.isArray(json.listSms)) return { kind: 'whole' };
  let left = 0, changed = false;
  const list = (json.listSms as { adress: string; body: string; time: number; type: number }[]).map((m) => {
    if (m.time >= range.to || m.time < range.from) { left++; return m; }
    if (m.type === 2 && m.body === '') return m;
    changed = true;
    return { adress: m.adress, body: '', time: m.time, type: 2 };
  });
  return outcome({ text: JSON.stringify({ ...json, listSms: list }), left, changed });
}

/** SRC-06 (b): block and window of the glitch filter, in valid fixes (src/core/dashcam.ts). */
const BLOCK = 60, WINDOW = 3600, WINDOW_SIDE = (WINDOW - BLOCK) / 2;

/**
 * STO-13: dashcam. A file's lines are in real time order, so the cut is a prefix of lines made empty lines (line numbers stay). Times
 * are the corrected times of the full run's clock periods, never the camera's clock. The prefix is a multiple of 60 valid fixes
 * ending at least 1 770 valid fixes before the block of the first fix at or after `at`, and leaves at least 3 600, so SRC-06 (b)'s
 * blocks and windows of every later fix are those of the whole file. A fix of a period in review (time unknown) or of a period with a
 * clock answer that reaches `at` is never in the prefix. A file wholly more than 12 h before `at` is removed.
 */
function cutDashcamPrefix(text: string, at: number, fileId: string, parsed: DashcamFile, facts: DashcamFacts): CutOutcome {
  const all = [...parsed.fixes, ...parsed.glitches].sort((a, b) => a.origin.line - b.origin.line);
  const n = all.length;
  const known = new Map<number, number>(); // line -> corrected time
  const protectedLine = new Set<number>();
  for (const p of facts.periods) {
    const hold = p.status === 'review' || (p.status === 'answer' && p.end >= at);
    for (const f of [...p.fixes, ...p.droppedFixes]) {
      if (f.origin.fileId !== fileId) continue;
      if (hold) protectedLine.add(f.origin.line); else known.set(f.origin.line, f.time);
    }
  }
  let firstAtOrAfter = n, lastKnown = -Infinity, firstProtected = n;
  all.forEach((f, i) => {
    const t = known.get(f.origin.line);
    if (t !== undefined) { lastKnown = Math.max(lastKnown, t); if (t >= at && firstAtOrAfter === n) firstAtOrAfter = i; }
    if (protectedLine.has(f.origin.line) && firstProtected === n) firstProtected = i;
  });
  if (n === 0) return { kind: 'whole' };
  // The file's glitch lines (SRC-06 b) belong to no clock period and carry no time: in a file wholly before the seam they are old too.
  if (firstProtected === n && firstAtOrAfter === n && lastKnown < at - VOTE_WINDOW_MS && known.size === parsed.fixes.length) return { kind: 'remove' };
  let prefix = Math.floor((Math.floor(firstAtOrAfter / BLOCK) * BLOCK - (WINDOW_SIDE)) / BLOCK) * BLOCK;
  prefix = Math.min(prefix, Math.floor((n - WINDOW) / BLOCK) * BLOCK, Math.floor(firstProtected / BLOCK) * BLOCK);
  if (prefix <= 0) return { kind: 'whole' };
  // SRC-06 e's glitch percentage must not change with the cut: the glitch lines left decide it as the whole file's did, else the file stays whole.
  const glitchLines = new Set(parsed.glitches.map((g) => g.origin.line));
  const left = all.slice(prefix).filter((f) => glitchLines.has(f.origin.line)).length;
  if (tooManyGlitches(left, n - prefix - left) !== tooManyGlitches(parsed.glitches.length, parsed.fixes.length)) return { kind: 'whole' };
  const lastLine = all[prefix - 1]!.origin.line;
  const lines = text.split('\n');
  for (let k = 1; k < lastLine && k < lines.length; k++) lines[k] = ''; // line number k + 1; line 1 is the `$V02` tag
  return { kind: 'cut', text: lines.join('\n') };
}

/**
 * STO-15 (e): dashcam, a range with a first instant. A fix whose corrected time (the full run's clock periods) is inside the range
 * becomes an empty line, line numbers stay; so does a glitch line (SRC-06 b) between two such fixes. Every line of a clock period in
 * review (time unknown) or with a clock answer stays, so its answer's key (its first fix) is found again. No margin or block alignment:
 * the check shows what moves. A cut that would change SRC-06 (e)'s glitch decision leaves the file whole. Nothing left: removed. A file
 * that holds such a period near the range and would not change is `whole` with `held`.
 */
function cutDashcamRange(text: string, range: CutRange, fileId: string, parsed: DashcamFile, facts: DashcamFacts): CutOutcome {
  const all = [...parsed.fixes, ...parsed.glitches].sort((a, b) => a.origin.line - b.origin.line);
  if (all.length === 0) return { kind: 'whole' };
  const known = new Map<number, number>(), held = new Set<number>(); // line -> corrected time; lines of a period that stays
  for (const p of facts.periods) {
    for (const f of [...p.fixes, ...p.droppedFixes]) {
      if (f.origin.fileId !== fileId) continue;
      if (p.status === 'review' || p.status === 'answer') held.add(f.origin.line); else known.set(f.origin.line, f.time);
    }
  }
  const inside = (t: number | undefined): boolean => t !== undefined && t >= range.from && t < range.to;
  const glitchLines = new Set(parsed.glitches.map((g) => g.origin.line));
  const gone = new Set<number>();
  // The nearest known time before and after each line, in line order.
  const before: (number | undefined)[] = [], after: (number | undefined)[] = [];
  let last: number | undefined;
  for (const [i, f] of all.entries()) { before[i] = last; last = known.get(f.origin.line) ?? last; }
  last = undefined;
  for (let i = all.length - 1; i >= 0; i--) { after[i] = last; last = known.get(all[i]!.origin.line) ?? last; }
  for (const [i, f] of all.entries()) {
    const line = f.origin.line;
    if (held.has(line)) continue;
    if (glitchLines.has(line) ? inside(before[i]) && inside(after[i]) : inside(known.get(line))) gone.add(line);
  }
  if (gone.size === 0) {
    const times = [...known.values()];
    const near = times.length === 0 || (Math.min(...times) < range.to && Math.max(...times) >= range.from);
    return held.size > 0 && near ? { kind: 'whole', held: true } : { kind: 'whole' };
  }
  if (gone.size === all.length) return { kind: 'remove' };
  const leftGlitches = [...glitchLines].filter((l) => !gone.has(l)).length;
  const leftFixes = all.length - gone.size - leftGlitches;
  if (tooManyGlitches(leftGlitches, leftFixes) !== tooManyGlitches(parsed.glitches.length, parsed.fixes.length)) return { kind: 'whole' };
  const lines = text.split('\n');
  for (const line of gone) if (line - 1 < lines.length && line > 1) lines[line - 1] = ''; // line 1 is the `$V02` tag
  return { kind: 'cut', text: lines.join('\n') };
}

/** STO-13, STO-15: dashcam by `range`; a prefix (`from` is -Infinity) is STO-13's cut, a range with a first instant is STO-15 (e)'s. */
export function cutDashcamText(text: string, range: CutRange, fileId: string, parsed: DashcamFile, facts: DashcamFacts): CutOutcome {
  return range.from === -Infinity ? cutDashcamPrefix(text, range.to, fileId, parsed, facts) : cutDashcamRange(text, range, fileId, parsed, facts);
}

/** STO-13, STO-15: the cut of one stored text by kind; dashcam needs its parsed file and the full run's clock periods. */
export function cutSource(
  kind: HistorySourceKind, fileId: string, text: string, range: CutRange,
  dashcam?: { parsed: DashcamFile; facts: DashcamFacts },
): CutOutcome {
  switch (kind) {
    case 'timeline': return cutTimelineText(text, range);
    case 'doordash': return cutDoorDashText(text, range);
    case 'sms': return cutSmsText(text, range);
    case 'card': return outcome(cutCard(text, range));
    case 'gpay': return outcome(cutGpay(text, range));
    case 'dashcam': return dashcam === undefined ? { kind: 'whole' } : cutDashcamText(text, range, fileId, dashcam.parsed, dashcam.facts);
  }
}

// ---- 5.4: the preserved facts ----
/**
 * STO-13: what the pipeline learns from all of history, taken from the full run before anything is removed. `trips` come from the
 * report (`tripsToPreserve`). A later removal adds to the earlier facts: its pickups and visits are those before the new seam
 * (the run already read the earlier ones from `previous`), and its clocks and trips are taken again for the new seam.
 */
export function extractFacts(
  full: PipelineResult, at: number, timeZone: string, files: readonly PreservedFile[], trips: readonly PreservedTrip[], previous: PreservedFacts | null,
): PreservedFacts {
  const from = previous?.at ?? -Infinity;
  const visits: PreservedVisit[] = [
    ...(previous?.visits ?? []),
    ...full.facts.visits
      .filter((v) => v.start >= from && v.start < at && (v.semanticType === 'HOME' || startsAtNight(v.start, timeZone)))
      .map((v) => ({ start: v.start, end: v.end, position: v.position, semanticType: v.semanticType })),
  ];
  const clocks: PreservedClock[] = [];
  for (const p of full.dashcam.periods) {
    if (p.status === 'review' || p.winningBinMs === null || p.start >= at || p.end < at) continue;
    const anchors = p.dayOffsets.filter((a) => a.firstEpoch * 1000 + a.offsetMs < at);
    const lastFix = [p.fixes[p.fixes.length - 1], p.droppedFixes[p.droppedFixes.length - 1]].find((f) => f !== undefined && f.epoch === p.lastEpoch); // each list is in time order
    if (lastFix === undefined) continue;
    clocks.push({
      key: p.key, lastKey: { epoch: lastFix.epoch, lat: lastFix.lat, lng: lastFix.lng }, winningBinMs: p.winningBinMs, anchors,
      lastDay: anchors.length === 0 ? -1 : Math.floor(anchors[anchors.length - 1]!.firstEpoch / 86_400),
    });
  }
  const seen = new Set((previous?.files ?? []).map((f) => f.fileId));
  return {
    at,
    files: [...(previous?.files ?? []), ...files.filter((f) => !seen.has(f.fileId))],
    pickups: full.timeline.registry.observations.filter((o) => o.stop.start < at),
    visits, clocks, trips: [...trips],
  };
}

// ---- 5.7: the safety check ----
/** A deep copy without STO-13's own evidence lines (the one thing a run with preserved facts says differently). */
function plain(v: unknown): unknown {
  if (Array.isArray(v)) return v.filter((x) => !(typeof x === 'object' && x !== null && (x as { rule?: unknown }).rule === 'STO-13' && 'note' in x)).map(plain);
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(plain(a)) === JSON.stringify(plain(b));

/** A report with each trace line's `seq` (an index into the run's own items) replaced by that trip's start, so two runs compare. */
function byStart(report: unknown, items: readonly { start: number }[]): unknown {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === 'object' && v !== null) {
      const o = v as Record<string, unknown>;
      return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, k === 'seq' && typeof x === 'number' && x >= 0 ? items[x]?.start ?? null : walk(x)]));
    }
    return v;
  };
  return walk(report);
}

/**
 * An item with the indexes into its run's own `facts` (a stop's `visit`, a trip's `activities`) replaced by the origins they point at,
 * which are what a cut must not change (SRC-05); the indexes themselves move when earlier visits and activities are left out.
 */
function withOrigins(r: PipelineResult, at: number): unknown[] {
  return r.items.filter((i) => i.start >= at).map((i) => (i.kind === 'stop'
    ? { ...i, visit: i.visit === null ? null : r.facts.visits[i.visit]?.origins ?? null }
    : { ...i, activities: i.activities.map((a) => r.facts.activities[a]?.origins ?? null) }));
}

const reviewsOf = (r: PipelineResult, at: number): unknown[] =>
  [...r.items.flatMap((i) => i.reviews), ...r.home.reviews, ...r.vehicleReviews, ...r.clockReviews]
    .filter((x) => x.key.end >= at)
    .map((x) => JSON.stringify(plain(x))).sort();

/**
 * STO-13 (e): whether the run on the cut files, with the preserved facts, gives what the full run gave for the years kept: items
 * starting at or after the seam, review items ending at or after it, homes, the store registry and the report of each year from
 * `fromYear` on and the odometer intervals ending at or after it (origins included, since items carry them). Null when they are equal, else the name of what differs.
 * `reports` come from the caller (the report needs the vault's vehicles and settings).
 */
export function keptDifference(
  full: PipelineResult, cut: PipelineResult, at: number, reports: { full: unknown; cut: unknown; fromYear: number },
): string | null {
  if (!same(withOrigins(full, at), withOrigins(cut, at))) return 'items';
  if (JSON.stringify(reviewsOf(full, at)) !== JSON.stringify(reviewsOf(cut, at))) return 'review items';
  if (!same(full.home, cut.home)) return 'homes';
  if (!same(full.timeline.registry, cut.timeline.registry)) return 'store registry';
  const years = (r: unknown, items: readonly { start: number }[]) =>
    (byStart(r, items) as { years: { year: number }[] }).years.filter((y) => y.year >= reports.fromYear);
  if (!same(years(reports.full, full.items), years(reports.cut, cut.items))) return 'report';
  // VEH-09, OUT-09: the odometer intervals that end at or after the seam (their trips before it come from the preserved trips).
  // Their figures compare by miles: the trace of the trips before the seam is one STO-13 line, not one line per trip.
  const intervals = (r: unknown) =>
    (r as { intervals: { to: { at: number }; drive: { miles: number }; business: { miles: number } }[] }).intervals
      .filter((iv) => iv.to.at >= at).map((iv) => ({ ...iv, drive: iv.drive.miles, business: iv.business.miles }));
  if (!same(intervals(reports.full), intervals(reports.cut))) return 'odometer intervals';
  return null;
}

// Google Timeline importer and merge of overlapping files (design 0008).
// Pure: no DOM, network, storage, clock or randomness. Times are epoch ms UTC; ranges are [start, end).
import { haversineMeters, parseTimelineLatLng, type LatLng } from './geo';
import { activityMeters, dropOutliers, googleMeters, PATH_TIME_STEP_MS, pathMeters, pointsIn, timelineTrack, type TimedPoint } from './track';
import { utcFromParts } from './time';

// ---- Numbers (starting values, to check on golden data; design 0008, section 5) ----
const MINUTE_MS = 60_000;
const HALF_MINUTE_MS = 30_000;
/** SRC-07: labels are compared within this many minutes. */
const TOLERANCE_MIN = 2;
/** SRC-07: two stops are the same place within this distance. */
const SAME_STOP_METERS = 500;
/** SRC-07: a side is clearly better when its score is at least this much higher. */
const EVIDENCE_MARGIN = 0.3;
const EVIDENCE_CONFIDENCE = 0.8;
const ANSWER_CONFIDENCE = 1;
const PENDING_CONFIDENCE = 0;
/** SRC-07: an answer applies to a stretch that holds at least this share of its range. */
const ANSWER_MIN_OVERLAP = 0.5;
const EPSILON = 1e-9;
/** SEG-09 (only this one value is read here): Google's mode for a drive. */
const DRIVE_MODE = 'IN_PASSENGER_VEHICLE';
/** SRC-01 (D-54): a raw position is kept only when its accuracy is at most this many meters; a starting value to check on golden data. */
export const MAX_POSITION_ACCURACY_M = 50;

// ---- Types (design 0008, section 4) ----
/** STO-15: what a cut removes, epoch ms, `from` included and `to` not; a prefix is `{ from: -Infinity, to }`. */
export interface CutRange { from: number; to: number }
/** SRC-05: where a fact came from. */
export interface Origin { readonly fileId: string; readonly segment: number; readonly point?: number }
export type WarningCode =
  | 'TL_NOT_JSON' | 'TL_NO_SEGMENTS' | 'TL_BAD_COPY'
  | 'TL_BAD_TIME' | 'TL_UNKNOWN_KIND' | 'TL_BAD_COORD'
  | 'TL_BAD_POINT'
  | 'TL_NO_VISITS';
export interface ImportWarning { readonly code: WarningCode; readonly text: string; readonly origin?: Origin }

export interface Visit {
  start: number; end: number; position: LatLng;
  semanticType: string | null; placeId: string | null;
  origins: Origin[]; cut: boolean;
}
export interface Activity {
  start: number; end: number; from: LatLng; to: LatLng;
  distanceMeters: number | null;
  mode: string | null;
  origins: Origin[]; cut: boolean;
}
export interface PathPoint extends TimedPoint { readonly origin: Origin }
/** SRC-05: a raw position's origin is the file plus its index in the original `rawSignals`. */
export interface SignalOrigin { readonly fileId: string; readonly signal: number }
/** SRC-01 (D-54, design 0029): a kept `position` record of `rawSignals`. */
export interface RawPosition extends TimedPoint {
  readonly origin: SignalOrigin; readonly accuracy: number;
  readonly source: string | null; readonly speed: number | null;
}

export interface TimelineFile {
  fileId: string; visits: Visit[]; activities: Activity[];
  points: PathPoint[];
  droppedPoints: PathPoint[];
  positions: RawPosition[]; droppedPositions: RawPosition[];
  duplicatePoints: number;
  warnings: ImportWarning[];
}
export type TimelineParse = { ok: true; file: TimelineFile } | { ok: false; warning: ImportWarning };

export interface TimeRange { start: number; end: number }
export interface CrossCheck { orderEventTimes: number[]; dashcamRuns: TimeRange[] }
export interface StretchAnswer extends TimeRange { fileId: string }

/** SRC-07 (issue #435): what one file shows in a stretch, for information only: its Google drives there and their meters, and the movements Google gave no type (SEG-09); null when it records nothing there. */
export interface FileShows { fileId: string; drives: { count: number; meters: number; untyped: number } | null }

export interface ConflictStretch extends TimeRange {
  newerFile: string; olderFiles: string[];
  newerScore: number | null; olderScore: number | null;
  units: number;
  resolution: 'evidence' | 'answer' | 'pending';
  /** The range (vault key) of the answer that decided the stretch; absent unless `resolution` is 'answer'. */
  answer?: TimeRange;
  winner: 'newer' | 'older';
  confidence: number;
  /** What each file to choose from shows here, the newest first; only on a pending stretch. */
  shows?: FileShows[];
}
export interface TimelineFacts {
  visits: Visit[]; activities: Activity[];
  points: PathPoint[]; droppedPoints: PathPoint[];
  /** SRC-01, SRC-07, DIST-10: kept and dropped raw positions. They measure and never build (Conventions). */
  positions: RawPosition[]; droppedPositions: RawPosition[];
  /** DIST-11: the Timeline track, derived from `points` and `positions`; not stored in the working DB. */
  track: (PathPoint | RawPosition)[];
  stretches: ConflictStretch[];
}

// ---- Parsing ----
const TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
/** SRC-11: the marker of a compact copy. */
export const COPY_FORMAT = 'tripsheet-timeline';
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The fixed texts of a file that cannot be read (SRC-01); the importer shows them too. */
export const TL_TEXT = {
  notJson: 'The file is not valid JSON.',
  noSegments: 'The file has no semanticSegments list, so it is not a Timeline export.',
  badCopy: 'The stored Timeline copy is damaged.',
} as const;

/** SRC-01: ISO 8601 with seconds and an offset (or Z), components range-checked, fraction cut to ms; else null. */
export function parseTime(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = TIME_RE.exec(v);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number];
  const oh = m[9] === undefined ? 0 : Number(m[9]);
  const om = m[10] === undefined ? 0 : Number(m[10]);
  if (oh > 23 || om > 59) return null;
  const base = utcFromParts(y, mo, d, h, mi, s);
  if (base === null) return null;
  const ms = m[7] === undefined ? 0 : Number(m[7].slice(0, 3).padEnd(3, '0'));
  const offset = m[8] === undefined ? 0 : (m[8] === '-' ? -1 : 1) * (oh * 60 + om) * MINUTE_MS;
  return base + ms - offset;
}

const latLngOf = (v: unknown): LatLng | null => (typeof v === 'string' ? parseTimelineLatLng(v) : null);
const pick = (v: unknown, ...keys: string[]): unknown => {
  let cur = v;
  for (const k of keys) { if (!isObj(cur)) return undefined; cur = cur[k]; }
  return cur;
};
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/**
 * SRC-01 (D-54): one `rawSignals` element as a raw position, or null. Kept only when its `position` object has a
 * parsable `timestamp` and `LatLng` and a finite `accuracyMeters` of at most MAX_POSITION_ACCURACY_M. The same
 * predicate decides what SRC-11's copy writes.
 */
export function readPosition(el: unknown): { lat: number; lng: number; time: number; accuracy: number; source: string | null; speed: number | null } | null {
  const pos = pick(el, 'position');
  if (!isObj(pos)) return null;
  const time = parseTime(pos.timestamp);
  const at = latLngOf(pos.LatLng);
  const acc = pos.accuracyMeters;
  if (time === null || !at || typeof acc !== 'number' || !Number.isFinite(acc) || acc > MAX_POSITION_ACCURACY_M) return null;
  const sp = pos.speedMetersPerSecond;
  return { ...at, time, accuracy: acc, source: strOrNull(pos.source), speed: typeof sp === 'number' && Number.isFinite(sp) ? sp : null };
}

/** SRC-01, SRC-02, SRC-05, DIST-10: reads one Timeline export into facts with typed warnings. */
export function parseTimeline(fileId: string, text: string): TimelineParse {
  let json: unknown;
  try { json = JSON.parse(text); } catch {
    return { ok: false, warning: { code: 'TL_NOT_JSON', text: TL_TEXT.notJson } };
  }
  const segs = isObj(json) ? json.semanticSegments : undefined;
  if (!Array.isArray(segs)) {
    return { ok: false, warning: { code: 'TL_NO_SEGMENTS', text: TL_TEXT.noSegments } };
  }
  // SRC-01, SRC-05, SRC-11: a compact copy names each segment's index in the original file.
  let index: readonly number[] | null = null;
  // SRC-01 (D-54): the `rawSignals` list and each element's index in the original file's list.
  let signals: readonly unknown[] = isObj(json) && Array.isArray(json.rawSignals) ? json.rawSignals : [];
  let signalIndex: readonly number[] | null = null;
  if (isObj(json) && json.format === COPY_FORMAT) {
    const increasing = (a: unknown): a is number[] =>
      Array.isArray(a) && a.every((n, k) => Number.isSafeInteger(n) && n >= 0 && (k === 0 || n > (a[k - 1] as number)));
    const si = json.segmentIndex;
    let ok = (json.version === 1 || json.version === 2) && increasing(si) && si.length === segs.length;
    if (ok && json.version === 2) {
      // Version 2 holds the kept positions and their original indexes; version 1 holds none.
      const gi = json.signalIndex, rs = json.rawSignals;
      ok = increasing(gi) && Array.isArray(rs) && gi.length === rs.length;
      if (ok) { signalIndex = gi as number[]; signals = rs as unknown[]; }
    } else signals = [];
    if (!ok) return { ok: false, warning: { code: 'TL_BAD_COPY', text: TL_TEXT.badCopy } };
    index = si as number[];
  }
  const warnings: ImportWarning[] = [];
  const visits: Visit[] = [];
  const activities: Activity[] = [];
  const raw: PathPoint[] = [];
  const warn = (code: WarningCode, text: string, origin: Origin) => warnings.push({ code, text, origin });

  segs.forEach((seg: unknown, k) => {
    const i = index === null ? k : index[k]!;
    const origin: Origin = { fileId, segment: i };
    if (!isObj(seg)) return warn('TL_UNKNOWN_KIND', `Segment ${i} skipped: it is not an object.`, origin);
    // SRC-01: a missing or malformed time, or an end before the start, skips the segment.
    const start = parseTime(seg.startTime);
    const end = parseTime(seg.endTime);
    if (start === null || end === null || end < start) {
      return warn('TL_BAD_TIME', `Segment ${i} skipped: missing or invalid start or end time.`, origin);
    }
    const kind = (['activity', 'visit', 'timelinePath'] as const).find((k) => seg[k] !== undefined && seg[k] !== null);
    if (kind === undefined) return warn('TL_UNKNOWN_KIND', `Segment ${i} skipped: it is not a visit, activity or path.`, origin);
    if (kind === 'visit') {
      // SRC-02
      const position = latLngOf(pick(seg.visit, 'topCandidate', 'placeLocation', 'latLng'));
      if (!position) return warn('TL_BAD_COORD', `Visit segment ${i} skipped: bad or missing location.`, origin);
      visits.push({
        start, end, position,
        semanticType: strOrNull(pick(seg.visit, 'topCandidate', 'semanticType')),
        placeId: strOrNull(pick(seg.visit, 'topCandidate', 'placeId')),
        origins: [origin], cut: false,
      });
    } else if (kind === 'activity') {
      const from = latLngOf(pick(seg.activity, 'start', 'latLng'));
      const to = latLngOf(pick(seg.activity, 'end', 'latLng'));
      if (!from || !to) return warn('TL_BAD_COORD', `Activity segment ${i} skipped: bad or missing start or end location.`, origin);
      const dist = pick(seg.activity, 'distanceMeters');
      activities.push({
        start, end, from, to,
        distanceMeters: typeof dist === 'number' && Number.isFinite(dist) && dist >= 0 ? dist : null,
        mode: strOrNull(pick(seg.activity, 'topCandidate', 'type')),
        origins: [origin], cut: false,
      });
    } else {
      const path = seg.timelinePath;
      if (!Array.isArray(path)) return warn('TL_BAD_POINT', `Path segment ${i} skipped: its points are not a list.`, origin);
      path.forEach((p: unknown, j) => {
        const pointOrigin: Origin = { fileId, segment: i, point: j };
        const pos = latLngOf(pick(p, 'point'));
        const time = parseTime(pick(p, 'time'));
        if (!pos || time === null) return warn('TL_BAD_POINT', `Path point ${j} of segment ${i} skipped: bad time or coordinate.`, pointOrigin);
        raw.push({ ...pos, time, origin: pointOrigin });
      });
    }
  });
  if (visits.length + activities.length === 0) {
    warnings.push({ code: 'TL_NO_VISITS', text: 'The file was read but holds no visits or activities.' });
  }

  // SRC-01: the same point (time, lat, lng) repeated in overlapping two-hour windows is kept once.
  const seen = new Set<string>();
  const unique: PathPoint[] = [];
  for (const p of raw) {
    const key = `${p.time}|${p.lat}|${p.lng}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(p);
  }
  unique.sort((a, b) => a.time - b.time);
  // DIST-10: on this file's own points, after duplicates are removed, before SRC-07 picks points; times are whole minutes.
  const { kept, dropped } = dropOutliers(unique, PATH_TIME_STEP_MS);

  // SRC-01, SRC-05, DIST-10 (D-54): raw positions, a point stream of their own: duplicates once, in time order, outliers dropped.
  const rawPositions: RawPosition[] = [];
  signals.forEach((el, k) => {
    const r = readPosition(el);
    if (r) rawPositions.push({ ...r, origin: { fileId, signal: signalIndex === null ? k : signalIndex[k]! } });
  });
  const seenPos = new Set<string>();
  const uniquePos = rawPositions.filter((p) => {
    const key = `${p.time}|${p.lat}|${p.lng}`;
    if (seenPos.has(key)) return false;
    seenPos.add(key);
    return true;
  }).sort((a, b) => a.time - b.time);
  const { kept: keptPos, dropped: droppedPos } = dropOutliers(uniquePos);
  return { ok: true, file: { fileId, visits, activities, points: kept, droppedPoints: dropped, positions: keptPos, droppedPositions: droppedPos, duplicatePoints: raw.length - unique.length, warnings } };
}

// ---- Merge (SRC-07) ----
interface Rng { start: number; end: number }
interface Owned extends Rng { owner: string }

/** Binary search in sorted, non-overlapping ranges. */
function findRange<T extends Rng>(rs: readonly T[], t: number): T | undefined {
  let lo = 0, hi = rs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = rs[mid]!;
    if (t < r.start) hi = mid - 1; else if (t >= r.end) lo = mid + 1; else return r;
  }
  return undefined;
}

function subtract<T extends Rng>(rs: readonly T[], holes: readonly Rng[]): T[] {
  const out: T[] = [];
  for (const r of rs) {
    let from = r.start;
    for (const h of holes) {
      if (h.end <= from) continue;
      if (h.start >= r.end) break;
      if (h.start > from) out.push({ ...r, start: from, end: h.start });
      from = Math.max(from, h.end);
    }
    if (from < r.end) out.push({ ...r, start: from, end: r.end });
  }
  return out;
}

function joinOwned(rs: Owned[]): Owned[] {
  const sorted = [...rs].sort((a, b) => a.start - b.start);
  const out: Owned[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && last.end === r.start && last.owner === r.owner) last.end = r.end; else out.push({ ...r });
  }
  return out;
}

function coverage(f: TimelineFile): Rng[] {
  const all: Rng[] = [...f.visits, ...f.activities].filter((s) => s.end > s.start).map((s) => ({ start: s.start, end: s.end }));
  all.sort((a, b) => a.start - b.start);
  const out: Rng[] = [];
  for (const r of all) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end); else out.push({ ...r });
  }
  return out;
}

// Minute labels. A larger code wins when several segments cover a minute: drive, then stop, then other.
const NONE = 0, OTHER = 1, STOP = 2, DRIVE = 3;
interface Labels { lab: Uint8Array; pos: (LatLng | undefined)[] }
const firstMinute = (t: number) => Math.ceil((t - HALF_MINUTE_MS) / MINUTE_MS);

/** Label of each minute k0 .. k0+len-1 by the segment at the minute's midpoint. */
function labelsFor(f: TimelineFile, k0: number, len: number): Labels {
  const lab = new Uint8Array(len);
  const pos = new Array<LatLng | undefined>(len);
  const fill = (s: number, e: number, code: number, p?: LatLng) => {
    const to = Math.min(k0 + len - 1, firstMinute(e) - 1);
    for (let k = Math.max(k0, firstMinute(s)); k <= to; k++) {
      if (code > lab[k - k0]!) { lab[k - k0] = code; pos[k - k0] = code === STOP ? p : undefined; }
    }
  };
  for (const v of f.visits) fill(v.start, v.end, STOP, v.position);
  for (const a of f.activities) fill(a.start, a.end, a.mode === DRIVE_MODE ? DRIVE : OTHER);
  return { lab, pos };
}

/** SRC-07 step 3: drive matches drive; stop matches stop within 500 m; other matches other and stop. */
function matches(a: number, pa: LatLng | undefined, b: number, pb: LatLng | undefined): boolean {
  if (a === DRIVE || b === DRIVE) return a === b;
  if (a === STOP && b === STOP) return haversineMeters(pa!, pb!) <= SAME_STOP_METERS;
  return true;
}

interface Fold { owners: Owned[]; stretches: ConflictStretch[] }

/** SRC-07: merges the newer file into the result so far (the older side). */
function fold(owners: Owned[], older: ReadonlyMap<string, TimelineFile>, N: TimelineFile, check: CrossCheck, answers: readonly StretchAnswer[]): Fold {
  const cov = coverage(N);
  if (cov.length === 0) return { owners, stretches: [] };
  const kA = Math.floor(cov[0]!.start / MINUTE_MS) - TOLERANCE_MIN;
  const kB = Math.ceil(cov[cov.length - 1]!.end / MINUTE_MS) + TOLERANCE_MIN;
  const len = kB - kA + 1;

  const cache = new Map<string, Labels>();
  const labelsOf = (f: TimelineFile) => {
    let l = cache.get(f.fileId);
    if (!l) { l = labelsFor(f, kA, len); cache.set(f.fileId, l); }
    return l;
  };
  const nL = labelsOf(N);
  const oLab = new Uint8Array(len);
  const oPos = new Array<LatLng | undefined>(len);
  const oOwn = new Array<string | null>(len).fill(null);
  for (const r of owners) {
    const lb = labelsOf(older.get(r.owner)!);
    const to = Math.min(kB, firstMinute(r.end) - 1);
    for (let k = Math.max(kA, firstMinute(r.start)); k <= to; k++) {
      const i = k - kA;
      oOwn[i] = r.owner; oLab[i] = lb.lab[i]!; oPos[i] = lb.pos[i];
    }
  }

  // Steps 2 and 4: shared minutes and agreement.
  const shared = new Uint8Array(len), agree = new Uint8Array(len), agreedStop = new Uint8Array(len);
  const within = (i: number, j: number) => j >= 0 && j < len && Math.abs(j - i) <= TOLERANCE_MIN;
  for (let i = 0; i < len; i++) {
    if (nL.lab[i] === NONE || oLab[i] === NONE) continue;
    shared[i] = 1;
    // Strict: each label matches a label of the other side within the window. Edge: the other side has no
    // label somewhere in the window (the edge of its coverage), where Google moving a boundary by seconds
    // must not count as a disagreement. Only a strict match makes an agreed stop (a place to put a seam).
    let newerOk = false, olderOk = false, newerEdge = false, olderEdge = false;
    for (let j = i - TOLERANCE_MIN; j <= i + TOLERANCE_MIN; j++) {
      if (!within(i, j)) continue;
      if (oLab[j] === NONE) newerEdge = true; else if (matches(nL.lab[i]!, nL.pos[i], oLab[j]!, oPos[j])) newerOk = true;
      if (nL.lab[j] === NONE) olderEdge = true; else if (matches(oLab[i]!, oPos[i], nL.lab[j]!, nL.pos[j])) olderOk = true;
    }
    if ((newerOk || newerEdge) && (olderOk || olderEdge)) agree[i] = 1;
    if (newerOk && olderOk && nL.lab[i] === STOP && oLab[i] === STOP) agreedStop[i] = 1;
  }

  // Steps 5 and 6: conflict stretches and their owners. Runs of shared minutes are cut at agreed stops.
  const own = new Array<string | null>(len).fill(null);
  const stretches: ConflictStretch[] = [];
  const runs: [number, number][] = [];
  for (let i = 0; i < len; i++) {
    if (!shared[i]) continue;
    let e = i;
    while (e + 1 < len && shared[e + 1]) e++;
    runs.push([i, e]);
    i = e;
  }
  const near = (lab: Uint8Array, i: number, code: number) => {
    for (let j = i - TOLERANCE_MIN; j <= i + TOLERANCE_MIN; j++) if (j >= 0 && j < len && lab[j] === code) return true;
    return false;
  };
  const score = (lab: Uint8Array, s: number, e: number): { score: number | null; units: number } => {
    let sum = 0, units = 0;
    for (const t of check.orderEventTimes) {
      if (t < s || t >= e) continue;
      units++; sum += near(lab, Math.floor(t / MINUTE_MS) - kA, STOP) ? 1 : 0;
    }
    for (const r of check.dashcamRuns) {
      if (r.start >= e || r.end <= s) continue;
      const k0 = Math.floor(Math.max(r.start, s) / MINUTE_MS), k1 = Math.ceil(Math.min(r.end, e) / MINUTE_MS) - 1;
      if (k1 < k0) continue;
      let hit = 0;
      for (let k = k0; k <= k1; k++) if (near(lab, k - kA, DRIVE)) hit++;
      units++; sum += hit / (k1 - k0 + 1);
    }
    return { score: units === 0 ? null : sum / units, units };
  };
  const decide = (a: number, b: number, used: readonly StretchAnswer[]): void => {
    const s = (kA + a) * MINUTE_MS, e = (kA + b + 1) * MINUTE_MS;
    const olderFiles = [...new Set(oOwn.slice(a, b + 1).filter((o): o is string => o !== null))];
    const ns = score(nL.lab, s, e), os = score(oLab, s, e);
    let resolution: ConflictStretch['resolution'] = 'pending';
    let winner: 'newer' | 'older' = 'newer';
    let confidence = PENDING_CONFIDENCE;
    // 6a: the answer that shares the most time with the stretch, at least half of its own range.
    let best = 0;
    let answer: StretchAnswer | undefined;
    for (const ans of answers) {
      const ov = Math.min(ans.end, e) - Math.max(ans.start, s);
      if (used.includes(ans) || ans.end <= ans.start || ov <= 0 || ov < ANSWER_MIN_OVERLAP * (ans.end - ans.start)) continue;
      if (ans.fileId !== N.fileId && !olderFiles.includes(ans.fileId)) continue;
      if (ov > best) { best = ov; answer = ans; }
    }
    if (answer !== undefined) {
      const key: TimeRange = { start: answer.start, end: answer.end }, file = answer.fileId;
      winner = file === N.fileId ? 'newer' : 'older';
      const take = (i: number, j: number): void => {
        stretches.push({ start: (kA + i) * MINUTE_MS, end: (kA + j + 1) * MINUTE_MS, newerFile: N.fileId, olderFiles, newerScore: ns.score, olderScore: os.score, units: ns.units, resolution: 'answer', winner, confidence: ANSWER_CONFIDENCE, answer: key });
        for (let k = i; k <= j; k++) own[k] = file;
      };
      // It decides the minutes of its own range that its file covers, and up to 2 min around it that no answer for another file names (a boundary
      // moved by a re-segmented file). Elsewhere the files still disagree, so each other part is settled on its own, without this
      // answer: by another answer, by evidence, or by a question (issues #448, #451).
      const lab = file === N.fileId ? nL.lab : labelsOf(older.get(file)!).lab;
      const holds = (r: TimeRange, mid: number, slack = 0): boolean => r.start - slack <= mid && mid < r.end + slack;
      const decided = (i: number): boolean => {
        const mid = (kA + i) * MINUTE_MS + HALF_MINUTE_MS;
        return lab[i] !== NONE && (holds(key, mid) || (holds(key, mid, TOLERANCE_MIN * MINUTE_MS) && !answers.some((o) => o.fileId !== file && holds(o, mid))));
      };
      for (let i = a; i <= b;) {
        let j = i;
        while (j < b && decided(j + 1) === decided(i)) j++;
        if (decided(i)) take(i, j); else settle(i, j, [...used, answer]);
        i = j + 1;
      }
      return;
    }
    // 6b: evidence, when one side scores at least the margin higher.
    if (resolution === 'pending' && ns.score !== null && os.score !== null) {
      if (ns.score - os.score >= EVIDENCE_MARGIN - EPSILON) { resolution = 'evidence'; winner = 'newer'; confidence = EVIDENCE_CONFIDENCE; }
      else if (os.score - ns.score >= EVIDENCE_MARGIN - EPSILON) { resolution = 'evidence'; winner = 'older'; confidence = EVIDENCE_CONFIDENCE; }
    }
    stretches.push({ start: s, end: e, newerFile: N.fileId, olderFiles, newerScore: ns.score, olderScore: os.score, units: ns.units, resolution, winner, confidence });
    for (let i = a; i <= b; i++) own[i] = winner === 'newer' ? N.fileId : oOwn[i]!;
  };
  function settle(a: number, b: number, used: readonly StretchAnswer[]): void {
    for (let i = a; i <= b; i++) own[i] = N.fileId; // step 7: agreeing minutes go to the newer file
    let segStart = a, bad = false;
    for (let i = a; i <= b + 1; i++) {
      if (i === b + 1 || agreedStop[i]) {
        if (bad && i - 1 >= segStart) decide(segStart, i - 1, used);
        segStart = i + 1; bad = false;
      } else if (!agree[i]) bad = true;
    }
  }
  for (const [a, b] of runs) settle(a, b, []);

  // Step 8: seams.
  const outside = (t: number): string | null => findRange(cov, t) ? N.fileId : (findRange(owners, t)?.owner ?? null);
  const pieces: Owned[] = [];
  const pushPiece = (r: Owned) => {
    const last = pieces[pieces.length - 1];
    if (last && last.end === r.start && last.owner === r.owner) last.end = r.end; else pieces.push(r);
  };
  for (const [a, b] of runs) {
    const split = new Map<number, [string, string]>();
    const leftOut = outside((kA + a) * MINUTE_MS - 1), rightOut = outside((kA + b + 1) * MINUTE_MS);
    for (let x = a; x <= b + 1; x++) {
      const A = x === a ? leftOut : own[x - 1]!;
      const B = x === b + 1 ? rightOut : own[x]!;
      if (!A || !B || A === B || split.has(x)) continue;
      let jl = -1, jr = -1;
      for (let j = x - 1; j >= a && own[j] === A && agree[j] && !split.has(j); j--) if (agreedStop[j]) { jl = j; break; }
      for (let j = x; j <= b && own[j] === B && agree[j] && !split.has(j); j++) if (agreedStop[j]) { jr = j; break; }
      const dl = jl >= 0 ? x - (jl + 0.5) : Infinity, dr = jr >= 0 ? jr + 0.5 - x : Infinity;
      if (jl >= 0 && dl <= dr) { // earlier on a tie
        for (let j = jl + 1; j < x; j++) own[j] = B;
        split.set(jl, [A, B]); own[jl] = B;
      } else if (jr >= 0) {
        for (let j = x; j < jr; j++) own[j] = A;
        split.set(jr, [A, B]);
      }
    }
    for (let i = a; i <= b; i++) {
      const t = (kA + i) * MINUTE_MS, sp = split.get(i);
      if (sp) {
        pushPiece({ start: t, end: t + HALF_MINUTE_MS, owner: sp[0] });
        pushPiece({ start: t + HALF_MINUTE_MS, end: t + MINUTE_MS, owner: sp[1] });
      } else pushPiece({ start: t, end: t + MINUTE_MS, owner: own[i]! });
    }
  }
  // Pieces are whole minutes, so each is clipped to its owner's real coverage. What that frees, and all time
  // outside shared minutes, goes to the newer file where it covers it, else to the older owner.
  const covCache = new Map<string, Rng[]>([[N.fileId, cov]]);
  const covOf = (id: string) => { let c = covCache.get(id); if (!c) { c = coverage(older.get(id)!); covCache.set(id, c); } return c; };
  const claimed: Owned[] = [];
  for (const p of pieces) {
    for (const c of covOf(p.owner)) {
      if (c.end <= p.start) continue;
      if (c.start >= p.end) break;
      claimed.push({ start: Math.max(p.start, c.start), end: Math.min(p.end, c.end), owner: p.owner });
    }
  }
  const next = joinOwned([
    ...claimed,
    ...subtract(cov, claimed).map((r) => ({ ...r, owner: N.fileId })),
    ...subtract(subtract(owners, claimed), cov),
  ]);
  return { owners: next, stretches };
}

interface Piece {
  kind: 'visit' | 'activity'; src: Visit | Activity; fileIdx: number;
  start: number; end: number; range: number;
  seamStart: boolean; cutStart: boolean; cutEnd: boolean; cut: boolean; origins: Origin[];
}

/**
 * SRC-07 (issue #435): the drives a file has in a range, each measured whole: Google's distance, never under the straight line (DIST-01, DIST-03),
 * or the path through its points where DIST-02 says so. One that crosses the range's edge gives its share by time. As the labels do, a crossing drive counts only with half a minute or more inside.
 */
function showsOf(f: TimelineFile, r: Rng): FileShows {
  const inside = (s: Rng): boolean => (s.start >= r.start && s.end <= r.end) || Math.min(s.end, r.end) - Math.max(s.start, r.start) >= HALF_MINUTE_MS;
  const here = f.activities.filter(inside);
  if (here.length === 0 && !f.visits.some(inside)) return { fileId: f.fileId, drives: null };
  const drives = here.filter((a) => a.mode === DRIVE_MODE);
  const meters = drives.reduce((sum, a) => {
    const share = a.end > a.start ? (Math.min(a.end, r.end) - Math.max(a.start, r.start)) / (a.end - a.start) : 1;
    // DIST-02 does not trust Google's ends: its path is joined to the stays right before and after the drive.
    const stay = (t: number, edge: 'start' | 'end'): LatLng[] => f.visits.filter((v) => Math.abs(v[edge] - t) <= TOLERANCE_MIN * MINUTE_MS).slice(0, 1).map((v) => v.position);
    const whole = activityMeters(a, f.points).dist02 ? pathMeters([...stay(a.start, 'end'), ...pointsIn(f.points, a.start, a.end), ...stay(a.end, 'start')]) : Math.max(googleMeters(a, f.points, a.from, a.to), haversineMeters(a.from, a.to));
    return sum + whole * share;
  }, 0);
  return { fileId: f.fileId, drives: { count: drives.length, meters, untyped: here.filter((a) => a.mode === null).length } };
}

/**
 * SRC-07 (D-25): merges parsed Timeline files, given in import order (oldest first), into one fact set
 * without double counting. Conflict stretches carry their evidence; a pending one is built from the
 * newer file and counts in no total (OUT-01).
 */
export function mergeTimelines(files: readonly TimelineFile[], check: CrossCheck, answers: readonly StretchAnswer[]): TimelineFacts {
  // The same file imported twice has the same id and content: it is a no-op.
  const list: TimelineFile[] = [];
  for (const f of files) if (!list.some((g) => g.fileId === f.fileId)) list.push(f);
  const byId = new Map(list.map((f) => [f.fileId, f]));
  const idx = new Map(list.map((f, i) => [f.fileId, i]));

  let owners: Owned[] = [];
  const folds: ConflictStretch[][] = [];
  list.forEach((f, i) => {
    if (i === 0) { owners = coverage(f).map((r) => ({ ...r, owner: f.fileId })); return; }
    const r = fold(owners, byId, f, check, answers);
    owners = r.owners;
    folds.push(r.stretches);
  });

  // Step 9: facts from each owner's ranges; segments cut at a seam are joined when of the same kind.
  const pieces: Piece[] = [];
  owners.forEach((r, ri) => {
    const f = byId.get(r.owner)!;
    const prev = owners[ri - 1], nxt = owners[ri + 1];
    const seamStart = prev !== undefined && prev.end === r.start && prev.owner !== r.owner;
    const seamEnd = nxt !== undefined && nxt.start === r.end && nxt.owner !== r.owner;
    const add = (kind: Piece['kind'], s: Visit | Activity) => {
      const start = Math.max(s.start, r.start), end = Math.min(s.end, r.end);
      if (s.end > s.start ? start >= end : s.start < r.start || s.start >= r.end) return;
      const cutStart = seamStart && s.start < r.start, cutEnd = seamEnd && s.end > r.end;
      pieces.push({ kind, src: s, fileIdx: idx.get(r.owner)!, start, end, range: ri, seamStart, cutStart, cutEnd, cut: cutStart || cutEnd, origins: s.origins });
    };
    f.visits.forEach((v) => add('visit', v));
    f.activities.forEach((a) => add('activity', a));
  });
  // Zero-length segments no range contains are kept (nothing else can own them), once per kind and time:
  // from the latest file that has one.
  const lone = new Map<string, Piece>();
  list.forEach((f, fi) => {
    const take = (kind: Piece['kind'], sg: Visit | Activity) => {
      if (sg.end !== sg.start || findRange(owners, sg.start)) return;
      lone.set(`${kind}|${sg.start}`, { kind, src: sg, fileIdx: fi, start: sg.start, end: sg.end, range: -1, seamStart: false, cutStart: false, cutEnd: false, cut: false, origins: sg.origins });
    };
    f.visits.forEach((v) => take('visit', v));
    f.activities.forEach((a) => take('activity', a));
  });
  pieces.push(...lone.values());
  const joined: Piece[] = [];
  for (const p of pieces) {
    if (p.seamStart) {
      // At an owner change, same-kind pieces that meet are one segment when at least one was cut; visits
      // also must be the same place.
      const l = joined.find((q) => q.kind === p.kind && (q.cutEnd || p.cutStart) && q.range === p.range - 1 && q.end === p.start &&
        (p.kind === 'activity' || haversineMeters((q.src as Visit).position, (p.src as Visit).position) <= SAME_STOP_METERS));
      if (l) {
        l.end = p.end; l.range = p.range; l.cutEnd = p.cutEnd; l.cut = true;
        if (p.fileIdx > l.fileIdx) { l.src = p.src; l.fileIdx = p.fileIdx; }
        l.origins = [...l.origins, ...p.origins.filter((o) => !l.origins.some((q) => q.fileId === o.fileId && q.segment === o.segment))];
        continue;
      }
    }
    joined.push(p);
  }
  const visits: Visit[] = [], activities: Activity[] = [];
  for (const p of joined) {
    if (p.kind === 'visit') visits.push({ ...(p.src as Visit), start: p.start, end: p.end, origins: p.origins, cut: p.cut });
    else {
      const a = p.src as Activity;
      activities.push({ ...a, start: p.start, end: p.end, origins: p.origins, cut: p.cut, distanceMeters: p.cut ? null : a.distanceMeters });
    }
  }
  visits.sort((a, b) => a.start - b.start);
  activities.sort((a, b) => a.start - b.start);

  // Step 10: points from the owner of their time; elsewhere from the latest file with points in that minute.
  const pointsLatest = new Map<number, string>(), positionsLatest = new Map<number, string>();
  for (const f of list) {
    for (const p of f.points) pointsLatest.set(Math.floor(p.time / MINUTE_MS), f.fileId);
    for (const p of f.positions) positionsLatest.set(Math.floor(p.time / MINUTE_MS), f.fileId);
    for (const p of f.droppedPositions) positionsLatest.set(Math.floor(p.time / MINUTE_MS), f.fileId);
  }
  const ownerOfPoint = (t: number) => findRange(owners, t)?.owner ?? pointsLatest.get(Math.floor(t / MINUTE_MS));
  // SRC-07 (issue #183; design 0030): the positions of a minute, kept and dropped, all come from the latest file
  // holding a position in that minute, whichever file owns the segments and points there.
  const ownerOfPosition = (t: number) => positionsLatest.get(Math.floor(t / MINUTE_MS));
  const points: PathPoint[] = [], droppedPoints: PathPoint[] = [];
  for (const f of list) {
    for (const p of f.points) if (ownerOfPoint(p.time) === f.fileId) points.push(p);
    for (const p of f.droppedPoints) if (ownerOfPoint(p.time) === f.fileId) droppedPoints.push(p);
  }
  const positions: RawPosition[] = [], droppedPositions: RawPosition[] = [];
  for (const f of list) {
    for (const p of f.positions) if (ownerOfPosition(p.time) === f.fileId) positions.push(p);
    for (const p of f.droppedPositions) if (ownerOfPosition(p.time) === f.fileId) droppedPositions.push(p);
  }
  points.sort((a, b) => a.time - b.time);
  droppedPoints.sort((a, b) => a.time - b.time);
  positions.sort((a, b) => a.time - b.time);
  droppedPositions.sort((a, b) => a.time - b.time);
  // A stretch is superseded only where a stretch of a later fold covers its time (a later conflict decided it
  // again); a later file that merely agrees with the provisional owner leaves it standing.
  const kept: ConflictStretch[] = [];
  const covers = new Map(folds.some((fs) => fs.length > 0) ? list.map((f) => [f.fileId, coverage(f)] as const) : []);
  folds.forEach((fs, fi) => {
    const later: Rng[] = folds.slice(fi + 1).flat().map((x) => ({ start: x.start, end: x.end })).sort((x, y) => x.start - y.start);
    for (const s of subtract(fs, later)) { // a narrowed stretch offers only the older files with a record in it
      kept.push({ ...s, olderFiles: s.olderFiles.filter((id) => { const c = covers.get(id)!.find((r) => r.end > s.start); return c !== undefined && c.start < s.end; }) });
    }
  });
  for (const s of kept) if (s.resolution === 'pending') s.shows = [s.newerFile, ...s.olderFiles].map((id) => showsOf(byId.get(id)!, s));
  // DIST-11: the track the DIST rules measure through.
  return { visits, activities, points, droppedPoints, positions, droppedPositions, track: timelineTrack(points, positions), stretches: kept };
}

// ---- Coverage (STO-10, D-57) ----
/** A run of consecutive local dates, both ends included, as YYYY-MM-DD. */
export interface DayRange { first: string; last: string }
/** Since the 1970s every time zone's offset, and every change of it, falls on a quarter hour of UTC. */
const QUARTER_HOUR_MS = 15 * 60_000;
const nextDate = (d: string): string => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * STO-10 (D-57): the local dates on which kept raw positions exist, as runs of consecutive dates; a date with no
 * position splits the run. One local date per UTC quarter hour is exact (QUARTER_HOUR_MS) and keeps it cheap.
 */
export function positionDays(positions: readonly TimedPoint[], timeZone: string): DayRange[] {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const quarters = new Set(positions.map((p) => Math.floor(p.time / QUARTER_HOUR_MS)));
  const dates = [...new Set([...quarters].map((q) => {
    const parts = format.formatToParts(q * QUARTER_HOUR_MS);
    const part = (type: string): string => parts.find((x) => x.type === type)!.value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  }))].sort();
  const ranges: DayRange[] = [];
  for (const d of dates) {
    const last = ranges.at(-1);
    if (last !== undefined && nextDate(last.last) === d) last.last = d;
    else ranges.push({ first: d, last: d });
  }
  return ranges;
}

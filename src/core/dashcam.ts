// Dashcam importer and clock correction (design 0010).
// Pure: no DOM, network, storage, clock or randomness. Times are epoch ms UTC; `epoch` is the camera clock in seconds.
import { haversineMeters, type LatLng } from './geo';
import type { Review } from './items';
import type { Activity } from './timeline';
import { dropNearSilences, dropOutliers, type TimedPoint } from './track';
import { datedRangeIn, utcFromParts } from './time';

// ---- Numbers (starting values, to check on golden data; design 0010, section 5) ----
const SECOND_MS = 1000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** SRC-06 b: a block of fixes shares one median. */
const BLOCK = 60;
/** SRC-06 b: the surrounding hour is this many fixes (one per second), centered on the block. */
const WINDOW = 3600;
const WINDOW_SIDE = (WINDOW - BLOCK) / 2;
/** SRC-06 b: a fix this far (seconds) from its block's median is a glitch. */
const GLITCH_SECONDS = 600;
/** SRC-06 e: more than this share of a file's A fixes dropped in (b) sends its periods to review. */
const MAX_DROP_PERCENT = 1;
/** SRC-06 c: a moving fix is at most this many seconds after the previous one, and faster than this. */
const MOVING_MAX_STEP_S = 5;
const MOVING_MIN_MPS = 10;
/** SRC-06 c: a moving fix whose epoch is a multiple of this many seconds votes (STO-13: never a count, so removing earlier fixes changes no later vote); matched within a cell of 0.001 degrees and this time window. */
const VOTE_EVERY_S = 20;
const CELL_SCALE = 1000;
const VOTE_WINDOW_MS = 12 * 60 * MINUTE_MS;
const BIN_MS = 15 * MINUTE_MS;
/** SRC-06 c, d: votes a day needs to count. */
const MIN_DAY_VOTES = 20;
/** SRC-06 c: votes a period's top bin needs to win, and by what factor over the best non-adjacent bin. */
const MIN_WIN_VOTES = 100;
const WIN_FACTOR = 5;
const SETTLED_CONFIDENCE = 0.95;
const ANSWER_CONFIDENCE = 1;
const REVIEW_CONFIDENCE = 0;
/** SRC-08: remind when the newest fix is older than this. */
const RETENTION_MS = 30 * DAY_MS;
/** SRC-06 c: a file boundary with a longer gap than this (seconds) starts a new period unless votes can see it. */
const BOUNDARY_GAP_S = 600;
/** SEG-09 (only this one value is read here): Google's mode for a drive. */
const DRIVE_MODE = 'IN_PASSENGER_VEHICLE';

// ---- Types (design 0010, section 4) ----
/** SRC-05: where a dashcam fix came from; the `$V02` line is line 1. */
export interface DashcamOrigin { readonly fileId: string; readonly line: number }
export type DashcamWarningCode = 'DC_NOT_V02' | 'DC_BAD_LINES' | 'DC_NO_FIXES';
export interface DashcamWarning {
  readonly code: DashcamWarningCode; readonly text: string;
  readonly count?: number; readonly origin?: DashcamOrigin;
}

/** clip: the clip start from the video file name, seconds, read as if UTC (a clock value). */
export interface RawFix extends LatLng { readonly epoch: number; readonly clip: number; readonly origin: DashcamOrigin }

export interface DashcamFile {
  fileId: string;
  fixes: RawFix[];
  glitches: RawFix[];
  noFixLines: number;
  warnings: DashcamWarning[];
}
export type DashcamParse = { ok: true; file: DashcamFile } | { ok: false; warning: DashcamWarning };

/** time: corrected ms in a usable period; the clock value (epoch x 1000) otherwise. */
export interface Fix extends TimedPoint { readonly epoch: number; readonly origin: DashcamOrigin }

export interface FixKey { epoch: number; lat: number; lng: number }
export interface OffsetBin { offsetMs: number; votes: number }
/** `firstEpoch`: the camera epoch of the day's first vote (STO-13 tells which anchors a seam keeps). */
export interface DayOffset { atEpoch: number; offsetMs: number; votes: number; firstEpoch: number }
export interface ClockPeriod {
  key: FixKey;
  firstEpoch: number; lastEpoch: number;
  start: number; end: number;
  fixes: Fix[]; droppedFixes: Fix[];
  votes: number;
  top: OffsetBin | null; runnerUp: OffsetBin | null;
  winningBinMs: number | null;
  dayOffsets: DayOffset[];
  status: 'settled' | 'answer' | 'review';
  reasons: ('no-winner' | 'dropped-fixes')[];
  proposalMs: number | null;
  confidence: number;
}
export interface FileSummary {
  fileId: string; read: number; glitches: number; duplicates: number;
  first: number | null; last: number | null; // its first and last fix in usable periods
}
/**
 * offsetMs null: keep the computed offsets (drift included); ignored when the period has no winner. To confirm a
 * neighbor's proposal the UI stores it as `offsetMs`.
 */
export interface ClockAnswer extends FixKey { offsetMs: number | null }
export interface DashcamFacts { periods: ClockPeriod[]; files: FileSummary[] }
/** STO-03 (issue #267): what the working DB stores of the dashcam facts: every period without its fixes (the raw files hold them). */
export interface DashcamSummary { periods: Omit<ClockPeriod, 'fixes' | 'droppedFixes'>[]; files: FileSummary[] }
/** SRC-06 (e): the clock period a review item asks about (design 0039). */
export interface ClockQuestion {
  key: FixKey;
  firstEpoch: number; lastEpoch: number;
  reasons: ClockPeriod['reasons'];
  proposalMs: number | null;
  fixes: number; dropped: number;
  votes: number; top: OffsetBin | null; runnerUp: OffsetBin | null;
  files: { fileId: string; read: number; glitches: number }[];
}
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
export interface RetentionCheck { remind: boolean; newestFix: number | null; daysWithoutDashcam: string[] }

// ---- Parsing (SRC-06 a, b) ----
const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const CLIP_RE = /(?<!\d)(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?!\d)/;

/** SRC-06 a: the clip start in the video file name as seconds, read as UTC; null unless a valid date and time. */
function parseClip(name: string): number | null {
  const m = CLIP_RE.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const ms = utcFromParts(y, mo, d, h, mi, s);
  return ms === null ? null : ms / SECOND_MS;
}

/** SRC-06 a: reads one A line (13 fields) or returns null. */
function readFix(f: string[], origin: DashcamOrigin): RawFix | null {
  if (f.length !== 13 || f[1] !== 'A') return null;
  const e = f[0]!;
  if (!/^\d{1,16}$/.test(e)) return null;
  const epoch = Number(e);
  if (!Number.isSafeInteger(epoch)) return null;
  const latText = f[2]!, lngText = f[3]!;
  if (!DECIMAL_RE.test(latText) || !DECIMAL_RE.test(lngText)) return null;
  const lat = Number(latText), lng = Number(lngText);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const clip = parseClip(f[9]!);
  if (clip === null) return null;
  return { lat, lng, epoch, clip, origin };
}

/** Lower median of buf[0..n) by quickselect; reorders buf. */
function lowerMedianInPlace(buf: Float64Array, n: number): number {
  const k = (n - 1) >> 1;
  let lo = 0, hi = n - 1;
  while (lo < hi) {
    const pivot = buf[(lo + hi) >> 1]!;
    let i = lo, j = hi;
    while (i <= j) {
      while (buf[i]! < pivot) i++;
      while (buf[j]! > pivot) j--;
      if (i <= j) {
        const t = buf[i]!; buf[i] = buf[j]!; buf[j] = t;
        i++; j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return buf[k]!;
  }
  return buf[k]!;
}

/**
 * SRC-06 b: glitch filter. d = epoch - clip per fix; fixes in line order, blocks of 60; a block's median is the
 * lower median of d over the 3 600 fixes centered on it (all of them in a shorter file). A fix more than 600 s
 * from its block's median is a glitch.
 */
/** SRC-06 e: more than 1% of a file's `A` fixes were dropped as glitches (`glitches` of `valid + glitches` lines). */
export const tooManyGlitches = (glitches: number, valid: number): boolean => glitches * 100 > MAX_DROP_PERCENT * (valid + glitches);

function splitGlitches(all: RawFix[]): { fixes: RawFix[]; glitches: RawFix[] } {
  const n = all.length;
  const d = new Float64Array(n);
  all.forEach((f, i) => { d[i] = f.epoch - f.clip; });
  const scratch = new Float64Array(Math.min(n, WINDOW + BLOCK));
  const fixes: RawFix[] = [];
  const glitches: RawFix[] = [];
  for (let b = 0; b < n; b += BLOCK) {
    const bEnd = Math.min(n, b + BLOCK);
    const from = n < WINDOW ? 0 : Math.max(0, b - WINDOW_SIDE);
    const to = n < WINDOW ? n : Math.min(n, bEnd + WINDOW_SIDE);
    scratch.set(d.subarray(from, to));
    const median = lowerMedianInPlace(scratch, to - from);
    for (let i = b; i < bEnd; i++) {
      (Math.abs(d[i]! - median) > GLITCH_SECONDS ? glitches : fixes).push(all[i]!);
    }
  }
  return { fixes, glitches };
}

/** SRC-06 a, b: reads one dashcam file (design 0010, section 5). `fileId` is the SHA-256 of the bytes. */
export function parseDashcam(fileId: string, text: string): DashcamParse {
  const notV02 = (): DashcamParse => ({ ok: false, warning: { code: 'DC_NOT_V02', text: 'This is not a 70mai GPS file.' } });
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let end = text.indexOf('\n', pos);
  if (end < 0) end = text.length;
  if (text.slice(pos, end).replace(/\r$/, '') !== '$V02') return notV02();
  pos = end + 1;

  const read: RawFix[] = [];
  let noFixLines = 0, bad = 0, firstBad = 0, line = 1;
  while (pos < text.length) {
    line++;
    end = text.indexOf('\n', pos);
    if (end < 0) end = text.length;
    const raw = text.slice(pos, end).replace(/\r$/, '');
    pos = end + 1;
    if (raw.trim() === '') continue;
    const f = raw.split(',');
    if (f.length === 13 && f[1] === 'V') { noFixLines++; continue; }
    const fix = readFix(f, { fileId, line });
    if (fix) read.push(fix);
    else if (bad++ === 0) firstBad = line;
  }

  const warnings: DashcamWarning[] = [];
  if (bad > 0) {
    warnings.push({
      code: 'DC_BAD_LINES', count: bad, origin: { fileId, line: firstBad },
      text: `Skipped ${bad} lines that are not valid GPS fixes; the first is line ${firstBad}.`,
    });
  }
  if (read.length === 0) warnings.push({ code: 'DC_NO_FIXES', text: 'The file has no valid GPS fixes.' });
  const { fixes, glitches } = splitGlitches(read);
  return { ok: true, file: { fileId, fixes, glitches, noFixLines, warnings } };
}

// ---- Combining (SRC-06 c to f, DIST-10) ----
const keyOf = (k: FixKey): string => `${k.epoch},${k.lat},${k.lng}`;
const binOf = (diffMs: number): number => Math.round(diffMs / BIN_MS) + 0;

function lowerMedian(values: number[]): number {
  const buf = Float64Array.from(values);
  return lowerMedianInPlace(buf, buf.length);
}

/** First index in sorted `a` whose value is >= x. */
function lowerBound(a: readonly number[], x: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid]! < x) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** Best bin of a count map: most votes, the lower offset on a tie; `skip` excludes bins. */
function bestBin(counts: ReadonlyMap<number, number>, skip: (bin: number) => boolean): { bin: number; votes: number } | null {
  let best: { bin: number; votes: number } | null = null;
  for (const [bin, votes] of counts) {
    if (skip(bin)) continue;
    if (!best || votes > best.votes || (votes === best.votes && bin < best.bin)) best = { bin, votes };
  }
  return best;
}

interface Vote { readonly epoch: number; readonly day: number; readonly diff: number }
interface Pt extends TimedPoint { readonly i: number }
/** Offset in ms at a camera epoch; internal to one period. */
type OffsetFn = (epoch: number) => number;

/** SRC-06 d: linear between anchors, constant before the first and after the last. */
function interpolator(anchors: readonly DayOffset[]): OffsetFn {
  const a = [...anchors].sort((x, y) => x.atEpoch - y.atEpoch);
  return (epoch) => {
    const first = a[0]!, last = a[a.length - 1]!;
    if (epoch <= first.atEpoch) return first.offsetMs;
    if (epoch >= last.atEpoch) return last.offsetMs;
    let lo = 0, hi = a.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (a[mid]!.atEpoch <= epoch) lo = mid; else hi = mid;
    }
    const p = a[lo]!, q = a[hi]!;
    return p.offsetMs + ((q.offsetMs - p.offsetMs) * (epoch - p.atEpoch)) / (q.atEpoch - p.atEpoch);
  };
}

/**
 * SRC-06 c to f and DIST-10: combines all dashcam files with the kept Timeline points into clock periods, each with
 * its offsets, status and fixes. `answers` come from the vault (SRC-06 e).
 */
export function mergeDashcam(
  files: readonly DashcamFile[], timelinePoints: readonly TimedPoint[], answers: readonly ClockAnswer[],
  /** STO-13: clock periods a removal cut across its seam. */
  preserved: readonly PreservedClock[] = [],
): DashcamFacts {
  const keptByKey = new Map(preserved.flatMap((c) => [[keyOf(c.lastKey), c], [keyOf(c.key), c]] as const)); // either fix names the period
  // SRC-06 f: one recording stream. Files ordered by their first kept fix, longer copy first, then file id.
  const order = files.map((_, i) => i).sort((a, b) => {
    const fa = files[a]!, fb = files[b]!;
    const ea = fa.fixes[0]?.epoch ?? Infinity, eb = fb.fixes[0]?.epoch ?? Infinity;
    if (ea !== eb) return ea < eb ? -1 : 1;
    if (fa.fixes.length !== fb.fixes.length) return fb.fixes.length - fa.fixes.length;
    return fa.fileId < fb.fileId ? -1 : fa.fileId > fb.fileId ? 1 : 0;
  });
  // SRC-06 f: only files whose epoch range overlaps another file's can share a fix, so only they use the key set.
  const range = files.map((f) => {
    if (f.fixes.length === 0) return null;
    let lo = Infinity, hi = -Infinity;
    for (const x of f.fixes) { if (x.epoch < lo) lo = x.epoch; if (x.epoch > hi) hi = x.epoch; }
    return { lo, hi };
  });
  const overlaps = range.map((r, i) => r !== null && range.some((q, j) => j !== i && q !== null && r.lo <= q.hi && q.lo <= r.hi));
  const stream: RawFix[] = [];
  const fileOf: number[] = [];
  const seen = new Map<string, number>(); // key -> stream index; -1 for a glitch of an earlier-placed file
  const placed = order.map((fi) => {
    const f = files[fi]!;
    const added: [string, number][] = [];
    const refs: number[] = [];
    let duplicates = 0;
    for (const fix of f.fixes) {
      // (f) acts across files only: every line of one file is its own fix.
      const key = overlaps[fi] ? keyOf(fix) : '';
      const hit = overlaps[fi] ? seen.get(key) : undefined;
      let ref: number;
      if (hit === undefined) {
        ref = stream.length;
        stream.push(fix);
        fileOf.push(fi);
        if (overlaps[fi]) added.push([key, ref]);
      } else {
        duplicates++;
        ref = hit;
      }
      if (ref >= 0) refs.push(ref);
    }
    if (overlaps[fi]) for (const g of f.glitches) added.push([keyOf(g), -1]);
    for (const [key, idx] of added) if (!seen.has(key)) seen.set(key, idx);
    return { fi, duplicates, refs };
  });
  const n = stream.length;

  // SRC-06 c: votes. Timeline points indexed by cell, each cell's times sorted.
  const cells = new Map<string, number[]>();
  const cellKey = (p: LatLng): string => `${Math.floor(p.lat * CELL_SCALE)},${Math.floor(p.lng * CELL_SCALE)}`;
  for (const p of timelinePoints) {
    const k = cellKey(p);
    const list = cells.get(k);
    if (list) list.push(p.time); else cells.set(k, [p.time]);
  }
  for (const list of cells.values()) list.sort((a, b) => a - b);
  const votesOf = new Map<number, number[]>(); // voter stream index -> diffs (Timeline time - epoch x 1000)
  for (let i = 1; i < n; i++) {
    const prev = stream[i - 1]!, cur = stream[i]!;
    const dt = cur.epoch - prev.epoch;
    if (dt <= 0 || dt > MOVING_MAX_STEP_S || haversineMeters(prev, cur) / dt <= MOVING_MIN_MPS) continue;
    if (cur.epoch % VOTE_EVERY_S !== 0) continue;
    const times = cells.get(cellKey(cur));
    if (!times) continue;
    const t0 = cur.epoch * SECOND_MS;
    const diffs: number[] = [];
    for (let j = lowerBound(times, t0 - VOTE_WINDOW_MS); j < times.length && times[j]! <= t0 + VOTE_WINDOW_MS; j++) {
      diffs.push(times[j]! - t0);
    }
    if (diffs.length > 0) votesOf.set(i, diffs);
  }

  // SRC-06 c: days. A day is a run of consecutive fixes of one file with the same UTC date of epoch, cut also at
  // every period start found without votes.
  const utcDay = (i: number): number => Math.floor(stream[i]!.epoch / 86_400);
  const dayIds = (cuts: ReadonlySet<number>): Int32Array => {
    const ids = new Int32Array(n);
    for (let i = 1; i < n; i++) {
      const same = fileOf[i] === fileOf[i - 1] && utcDay(i) === utcDay(i - 1) && !cuts.has(i);
      ids[i] = ids[i - 1]! + (same ? 0 : 1);
    }
    return ids;
  };
  type DayRec = { bins: Map<number, number>; total: number; firstVoter: number; lastVoter: number };
  const countDays = (ids: Int32Array): Map<number, DayRec> => {
    const recs = new Map<number, DayRec>();
    for (const [i, diffs] of votesOf) {
      const day = ids[i]!;
      let rec = recs.get(day);
      if (!rec) { rec = { bins: new Map(), total: 0, firstVoter: i, lastVoter: i }; recs.set(day, rec); }
      rec.lastVoter = i;
      for (const diff of diffs) {
        const b = binOf(diff);
        rec.bins.set(b, (rec.bins.get(b) ?? 0) + 1);
        rec.total++;
      }
    }
    return recs;
  };

  // SRC-06 c: period starts without votes: a backward epoch step (copies are deduplicated, so the clock was reset),
  // and a file boundary with a gap of over 10 min unless both files have a qualifying day (then votes can see it).
  // A qualifying day has at least 20 votes and a clear top bin: at least 5 times its best non-adjacent bin. A day
  // with no Timeline of its own gets only votes from other passes, spread over many bins (issue #78).
  const dayTop = (rec: DayRec): number | null => {
    if (rec.total < MIN_DAY_VOTES) return null;
    const top = bestBin(rec.bins, () => false)!;
    const runner = bestBin(rec.bins, (b) => Math.abs(b - top.bin) <= 1);
    return top.votes >= WIN_FACTOR * (runner?.votes ?? 0) ? top.bin : null;
  };
  const fileDays = countDays(dayIds(new Set()));
  const qualifies = new Set<number>();
  for (const rec of fileDays.values()) if (dayTop(rec) !== null) qualifies.add(fileOf[rec.firstVoter]!);
  const cuts = new Set<number>();
  for (let i = 1; i < n; i++) {
    const step = stream[i]!.epoch - stream[i - 1]!.epoch;
    const boundary = fileOf[i] !== fileOf[i - 1];
    if (step < 0 || (boundary && step > BOUNDARY_GAP_S && !(qualifies.has(fileOf[i]!) && qualifies.has(fileOf[i - 1]!)))) cuts.add(i);
  }
  const pieceOf = new Int32Array(n);
  for (let i = 1; i < n; i++) pieceOf[i] = pieceOf[i - 1]! + (cuts.has(i) ? 1 : 0);

  // SRC-06 c: resets by votes inside each piece. Qualifying days, in stream order; a top bin more than one bin away
  // from the previous such day's is a reset, split at the longest forward pause between the days.
  const dayOf = dayIds(cuts);
  const dayCounts = countDays(dayOf);
  const starts = [0, ...[...cuts].sort((a, b) => a - b)];
  let before: { top: number; lastVoter: number; piece: number } | null = null;
  for (const day of [...dayCounts.keys()].sort((a, b) => a - b)) {
    const rec = dayCounts.get(day)!;
    const top = dayTop(rec);
    if (top === null) continue;
    const piece = pieceOf[rec.firstVoter]!;
    if (before && before.piece === piece && Math.abs(top - before.top) > 1) {
      let bestJ = before.lastVoter, bestStep = -Infinity;
      for (let j = before.lastVoter; j < rec.firstVoter; j++) {
        const step = stream[j + 1]!.epoch - stream[j]!.epoch;
        if (step > bestStep) { bestStep = step; bestJ = j; }
      }
      starts.push(bestJ + 1);
    }
    before = { top, lastVoter: rec.lastVoter, piece };
  }
  starts.sort((a, b) => a - b);
  if (n === 0) starts.length = 0;

  const answerKeys = new Map<string, ClockAnswer>();
  for (const a of answers) if (!answerKeys.has(keyOf(a))) answerKeys.set(keyOf(a), a);
  const answerEpochs = new Set(answers.map((a) => a.epoch));
  const keptEpochs = new Set(preserved.flatMap((c) => [c.lastKey.epoch, c.key.epoch]));
  const timeOfStream = new Float64Array(n);
  const usableAt = new Uint8Array(n);

  interface Built { period: ClockPeriod; offsetFn: OffsetFn | null; hasWinner: boolean }
  const built: Built[] = starts.map((s, pi) => {
    const e = pi + 1 < starts.length ? starts[pi + 1]! : n;
    // DIST-10 on the period's fixes in epoch order (a constant offset leaves steps and order unchanged).
    const pts: Pt[] = [];
    for (let i = s; i < e; i++) pts.push({ lat: stream[i]!.lat, lng: stream[i]!.lng, time: stream[i]!.epoch * SECOND_MS, i });
    pts.sort((a, b) => a.time - b.time);
    const single = dropOutliers(pts);
    const droppedSet = new Set<Pt>([...single.dropped, ...dropNearSilences(single.kept).dropped]);

    // Votes of the fixes DIST-10 dropped are discarded.
    const recs: Vote[] = [];
    const bins = new Map<number, number>();
    for (const p of pts) {
      const diffs = droppedSet.has(p) ? undefined : votesOf.get(p.i);
      if (!diffs) continue;
      for (const diff of diffs) {
        recs.push({ epoch: stream[p.i]!.epoch, day: dayOf[p.i]!, diff });
        const b = binOf(diff);
        bins.set(b, (bins.get(b) ?? 0) + 1);
      }
    }
    // SRC-06 c: the top bin wins with at least 100 votes and 5 times the best non-adjacent bin.
    const topB = bestBin(bins, () => false);
    const runB = topB ? bestBin(bins, (b) => Math.abs(b - topB.bin) <= 1) : null;
    const top = topB ? { offsetMs: topB.bin * BIN_MS + 0, votes: topB.votes } : null;
    const runnerUp = runB ? { offsetMs: runB.bin * BIN_MS + 0, votes: runB.votes } : null;
    const ownWinner = top !== null && top.votes >= MIN_WIN_VOTES && top.votes >= WIN_FACTOR * (runnerUp?.votes ?? 0);

    // STO-13: the clock period a removal cut across its seam is the one that CONTAINS its last fix (a cut never removes it; a longer
    // copy of the growing file has later fixes after it) or its first.
    // Issue #267: a fix's key string is built only when its epoch can match, so a history without kept clocks or answers builds none.
    let kept: PreservedClock | null = null;
    for (const p of pts) {
      if (!keptEpochs.has(stream[p.i]!.epoch)) continue;
      kept = keptByKey.get(keyOf({ epoch: stream[p.i]!.epoch, lat: p.lat, lng: p.lng })) ?? null;
      if (kept !== null) break;
    }

    // SRC-06 e: why review, and the answer if any (the one whose key comes first among the period's fixes).
    const fileIdxs = new Set<number>();
    for (let i = s; i < e; i++) fileIdxs.add(fileOf[i]!);
    const droppedTooMany = [...fileIdxs].some((fi) => tooManyGlitches(files[fi]!.glitches.length, files[fi]!.fixes.length));
    let answer: ClockAnswer | undefined;
    for (const p of pts) {
      if (!answerEpochs.has(stream[p.i]!.epoch)) continue;
      const a = answerKeys.get(keyOf({ epoch: stream[p.i]!.epoch, lat: p.lat, lng: p.lng }));
      if (a && (a.offsetMs !== null || ownWinner || kept !== null)) { answer = a; break; }
    }
    // STO-13: a kept clock applies to its period as a clock answer does, unless a clock answer applies.
    // A typed offset replaces the computed ones; "keep the computed offsets" (offsetMs null) keeps the kept anchors in use.
    const useKept = kept !== null && (answer === undefined || answer.offsetMs === null);
    const hasWinner = ownWinner || useKept;
    const winningBinMs = useKept ? kept!.winningBinMs : ownWinner ? top!.offsetMs : null;

    // SRC-06 d: fine offsets, day by day from the winning bin.
    const dayOffsets: DayOffset[] = [];
    if (winningBinMs !== null) {
      const byDay = new Map<number, Vote[]>();
      for (const r of recs) {
        const list = byDay.get(r.day);
        if (list) list.push(r); else byDay.set(r.day, [r]);
      }
      const firstOf = (votes: readonly Vote[]): number => { let m = Infinity; for (const r of votes) if (r.epoch < m) m = r.epoch; return m; };
      const anchor = (sel: Vote[], all: readonly Vote[]): DayOffset => ({
        atEpoch: lowerMedian(sel.map((r) => r.epoch)),
        offsetMs: lowerMedian(sel.map((r) => r.diff)),
        votes: sel.length,
        firstEpoch: firstOf(all),
      });
      // STO-13: the kept anchors come first; the chain goes on from the last of them, over the days after the kept ones.
      let ref = winningBinMs;
      if (useKept) {
        dayOffsets.push(...kept!.anchors);
        if (kept!.anchors.length > 0) ref = kept!.anchors[kept!.anchors.length - 1]!.offsetMs;
      }
      for (const day of [...byDay.keys()].sort((a, b) => a - b)) {
        const all = byDay.get(day)!;
        if (useKept && Math.floor(firstOf(all) / 86_400) <= kept!.lastDay) continue;
        const sel = all.filter((r) => Math.abs(r.diff - ref) <= BIN_MS);
        if (sel.length < MIN_DAY_VOTES) continue;
        const a = anchor(sel, all);
        dayOffsets.push(a);
        ref = a.offsetMs;
      }
      if (dayOffsets.length === 0) dayOffsets.push(anchor(recs.filter((r) => Math.abs(r.diff - winningBinMs) <= BIN_MS), recs));
    }

    const reasons: ClockPeriod['reasons'] = [];
    if (!hasWinner) reasons.push('no-winner');
    if (droppedTooMany) reasons.push('dropped-fixes');
    const computed = hasWinner ? interpolator(dayOffsets) : null;
    let offsetFn: OffsetFn | null;
    let status: ClockPeriod['status'];
    if (answer) {
      const typed = answer.offsetMs;
      offsetFn = typed !== null ? () => typed : computed;
      status = 'answer';
    } else if (hasWinner && !droppedTooMany) {
      offsetFn = computed;
      status = 'settled';
    } else {
      offsetFn = null;
      status = 'review';
    }

    const timeOf = (epoch: number): number =>
      offsetFn ? Math.round(epoch * SECOND_MS + offsetFn(epoch)) : epoch * SECOND_MS;
    const fixes: Fix[] = [];
    const droppedFixes: Fix[] = [];
    for (const p of pts) {
      const raw = stream[p.i]!;
      const time = timeOf(raw.epoch);
      timeOfStream[p.i] = time;
      usableAt[p.i] = status === 'review' ? 0 : 1;
      (droppedSet.has(p) ? droppedFixes : fixes).push({ lat: raw.lat, lng: raw.lng, time, epoch: raw.epoch, origin: raw.origin });
    }
    const first = pts[0]!, last = pts[pts.length - 1]!;
    const period: ClockPeriod = {
      key: { epoch: stream[first.i]!.epoch, lat: first.lat, lng: first.lng },
      firstEpoch: stream[first.i]!.epoch, lastEpoch: stream[last.i]!.epoch,
      start: timeOfStream[first.i]!, end: timeOfStream[last.i]!,
      fixes, droppedFixes,
      votes: recs.length, top, runnerUp, winningBinMs, dayOffsets,
      status, reasons,
      proposalMs: dayOffsets.length > 0 ? dayOffsets[0]!.offsetMs : null,
      confidence: status === 'settled' ? SETTLED_CONFIDENCE : status === 'answer' ? ANSWER_CONFIDENCE : REVIEW_CONFIDENCE,
    };
    return { period, offsetFn: status === 'review' ? null : offsetFn, hasWinner };
  });

  // SRC-06 e: a period without its own winner proposes the offset of the nearest usable period, at its end
  // facing this one (the earlier on a tie).
  built.forEach((b, k) => {
    if (b.hasWinner) return;
    for (let dist = 1; dist < built.length; dist++) {
      const earlier = built[k - dist], later = built[k + dist];
      if (earlier?.offsetFn) { b.period.proposalMs = earlier.offsetFn(earlier.period.lastEpoch); return; }
      if (later?.offsetFn) { b.period.proposalMs = later.offsetFn(later.period.firstEpoch); return; }
    }
  });

  // SRC-08: a file's first and last fix count only in usable periods.
  const summaries: FileSummary[] = placed.map((p) => {
    const f = files[p.fi]!;
    let first: number | null = null, last: number | null = null;
    for (const ref of p.refs) {
      if (!usableAt[ref]) continue;
      const t = timeOfStream[ref]!;
      if (first === null || t < first) first = t;
      if (last === null || t > last) last = t;
    }
    return { fileId: f.fileId, read: f.fixes.length + f.glitches.length, glitches: f.glitches.length, duplicates: p.duplicates, first, last };
  });
  return { periods: built.map((b) => b.period), files: summaries };
}

// ---- SRC-06 e: the review item of a clock period (design 0039) ----
/** REV-09: every time is in the user's time zone, the uncorrected ones too: the correction to type is then the real time minus the time shown. */
function clockQuestion(p: ClockPeriod, timeZone: string): string {
  const start = p.firstEpoch * SECOND_MS, end = p.lastEpoch * SECOND_MS;
  if (p.reasons.includes('no-winner')) return `The app does not know the real time of a dashcam recording. Without a correction it ran ${datedRangeIn({ start, end }, timeZone)}, your time. Its drives are not used until you say how far off the clock was.`;
  const offset = interpolator(p.dayOffsets);
  return `Many GPS points of a dashcam recording were unusable, so its drives are not used yet. By the app's clock correction it ran ${datedRangeIn({ start: start + offset(p.firstEpoch), end: end + offset(p.lastEpoch) }, timeZone)}. Is that right?`;
}

/** SRC-06 e: one review item for each period in review, in stream order; periods with an answer or settled get none. */
export function clockReviews(facts: DashcamFacts, timeZone: string): Review[] {
  const byId = new Map(facts.files.map((f) => [f.fileId, f]));
  const out: Review[] = [];
  for (const p of facts.periods) {
    if (p.status !== 'review') continue;
    const ids: string[] = [];
    for (const f of [...p.fixes, ...p.droppedFixes]) if (!ids.includes(f.origin.fileId)) ids.push(f.origin.fileId);
    const files = ids.map((fileId) => ({ fileId, read: byId.get(fileId)?.read ?? 0, glitches: byId.get(fileId)?.glitches ?? 0 }));
    const shift = p.proposalMs ?? 0;
    out.push({
      rule: 'SRC-06',
      question: clockQuestion(p, timeZone),
      key: { start: p.firstEpoch * SECOND_MS + shift, end: p.lastEpoch * SECOND_MS + shift },
      clock: {
        key: p.key, firstEpoch: p.firstEpoch, lastEpoch: p.lastEpoch, reasons: p.reasons, proposalMs: p.proposalMs,
        fixes: p.fixes.length, dropped: p.droppedFixes.length, votes: p.votes, top: p.top, runnerUp: p.runnerUp, files,
      },
    });
  }
  return out;
}

/** SRC-06 e: an offset as "+8 h 00 min", rounded to the minute, ASCII sign. */
export function offsetText(ms: number): string {
  const minutes = Math.round(Math.abs(ms) / MINUTE_MS);
  const sign = ms < 0 && minutes > 0 ? '-' : '+';
  return `${sign}${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

const OFFSET_RE = /^([+-]?)(\d{1,3})(?::(\d{2}))?$/;
/** SRC-06 e: the largest offset a user can type (999 h 59 min); a stored answer beyond it is refused (SHAPES.clock). */
export const MAX_OFFSET_MS = (999 * 60 + 59) * MINUTE_MS;
/** SRC-06 e: the typed offset `[+|-]H` or `[+|-]H:MM` (H 0 to 999, MM 00 to 59) as ms; null for anything else. */
export function parseOffset(text: string): number | null {
  const m = OFFSET_RE.exec(text.trim());
  if (!m) return null;
  const minutes = m[3] === undefined ? 0 : Number(m[3]);
  if (minutes > 59) return null;
  const ms = (Number(m[2]) * 60 + minutes) * MINUTE_MS;
  return m[1] === '-' && ms > 0 ? -ms : ms;
}

// ---- SRC-08: retention reminder ----
/**
 * SRC-08: remind when the newest fix is more than 30 days before `nowMs` (the UI passes the time in), and list the
 * local dates (in `timeZone`) of drives between the first and newest fix that no file covers. A file covers its
 * first to its last fix. Information only.
 */
export function checkDashcamRetention(
  facts: DashcamSummary, activities: readonly Activity[], nowMs: number, timeZone: string,
): RetentionCheck {
  const usable = facts.periods.filter((p) => p.status !== 'review');
  if (usable.length === 0) return { remind: false, newestFix: null, daysWithoutDashcam: [] };
  const firstFix = Math.min(...usable.map((p) => p.start));
  const newestFix = Math.max(...usable.map((p) => p.end));
  const covers = facts.files.filter((f) => f.first !== null && f.last !== null);
  const format = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const localDate = (ms: number): string => {
    const part = (type: string): string => format.formatToParts(ms).find((x) => x.type === type)!.value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  };
  const days = new Set<string>();
  for (const a of activities) {
    if (a.mode !== DRIVE_MODE || a.start < firstFix || a.start > newestFix) continue;
    if (covers.some((f) => a.start <= f.last! && a.end >= f.first!)) continue;
    days.add(localDate(a.start));
  }
  return { remind: nowMs - newestFix > RETENTION_MS, newestFix, daysWithoutDashcam: [...days].sort() };
}

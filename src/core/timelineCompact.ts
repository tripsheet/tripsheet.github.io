// SRC-11 (design 0028): reads a Timeline export as a stream of text chunks and builds the compact copy.
// Pure: no DOM, network, storage, clock or randomness.
import type { CutRange } from './cleanup';
import { COPY_FORMAT, parseTime, readPosition } from './timeline';

export type CompactResult =
  | { ok: true; text: string; kept: number; dropped: number; positions: number }
  | { ok: false; code: 'TL_NOT_JSON' | 'TL_NO_SEGMENTS' | 'TL_ALL_OLD' | 'TL_TOO_LARGE' };

export interface TimelineCompactor {
  /** Feeds decoded text of any size. Returns false once the read is over (an error): stop feeding. */
  push(chunk: string): boolean;
  end(): CompactResult;
}

/** SRC-11: technical limits (the engine's string limit), in characters. */
export interface CompactLimits { output: number; segment: number }
const MAX_OUTPUT = 128 * 1024 * 1024;
const MAX_SEGMENT = 16 * 1024 * 1024;

// ---- Cutoff ----
/** SRC-11: the zone's offset from UTC at instant `t`, in ms (local wall time read as UTC, minus t). */
function zoneOffset(t: number, timeZone: string): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(t)) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - Math.floor(t / 1000) * 1000;
}

/** STO-13: local midnight of January 1 of `year` in the zone, as `{date, ms}`. */
export function localYearStart(year: number, timeZone: string): { date: string; ms: number } {
  const guess = Date.UTC(year, 0, 1);
  const first = guess - zoneOffset(guess, timeZone);
  const ms = guess - zoneOffset(first, timeZone); // once more: the offset at the result decides
  return { date: `${String(year).padStart(4, '0')}-01-01`, ms };
}

/**
 * SRC-11: the cutoff. The local date of `nowMs` minus 6 months gives a year (July to December: this year; January
 * to June: the year before); the cutoff is January 1 of that year minus 2, at local midnight.
 */
export function timelineKeepFrom(nowMs: number, timeZone: string): { date: string; ms: number } {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric' });
  const parts = f.formatToParts(nowMs);
  const num = (type: string): number => Number(parts.find((x) => x.type === type)!.value);
  const y = num('year'), m = num('month');
  return localYearStart((m >= 7 ? y : y - 1) - 2, timeZone);
}

// ---- Projection (design 0028, section 4): what SRC-01 reads, nothing else ----
type Json = string | number | { [k: string]: Json } | Json[];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A leaf is kept when it is a string or a finite number; SRC-01 reads anything else as missing. */
const leaf = (v: unknown): string | number | undefined => (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) ? v : undefined);
function set(o: Record<string, Json>, k: string, v: Json | undefined): void { if (v !== undefined) o[k] = v; }
/** An inner object keeps its read children; another value there reads as missing. */
function inner(v: unknown, read: (o: Record<string, unknown>) => Record<string, Json>): Json | undefined {
  return isObj(v) ? read(v) : undefined;
}
function latLngOf(v: unknown): Json | undefined {
  return inner(v, (o) => { const r: Record<string, Json> = {}; set(r, 'latLng', leaf(o.latLng)); return r; });
}
function projectVisit(v: Record<string, unknown>): Json {
  const r: Record<string, Json> = {};
  set(r, 'topCandidate', inner(v.topCandidate, (c) => {
    const t: Record<string, Json> = {};
    set(t, 'placeLocation', latLngOf(c.placeLocation));
    set(t, 'semanticType', leaf(c.semanticType));
    set(t, 'placeId', leaf(c.placeId));
    return t;
  }));
  return r;
}
function projectActivity(v: Record<string, unknown>): Json {
  const r: Record<string, Json> = {};
  set(r, 'start', latLngOf(v.start));
  set(r, 'end', latLngOf(v.end));
  set(r, 'distanceMeters', leaf(v.distanceMeters));
  set(r, 'topCandidate', inner(v.topCandidate, (c) => { const t: Record<string, Json> = {}; set(t, 'type', leaf(c.type)); return t; }));
  return r;
}
function projectPath(v: unknown[]): Json {
  return v.map((p): Json => {
    if (!isObj(p)) return 0; // every element stays, so point indexes stay
    const r: Record<string, Json> = {};
    set(r, 'point', leaf(p.point));
    set(r, 'time', leaf(p.time));
    return r;
  });
}
/** SRC-11 (D-54): a kept raw position, the leaves SRC-01 reads; `altitudeMeters` and everything else is dropped. */
function projectPosition(el: unknown): Json {
  const p = isObj(el) && isObj(el.position) ? el.position : {};
  const r: Record<string, Json> = {};
  set(r, 'LatLng', leaf(p.LatLng));
  set(r, 'timestamp', leaf(p.timestamp));
  set(r, 'accuracyMeters', leaf(p.accuracyMeters));
  set(r, 'source', leaf(p.source));
  set(r, 'speedMetersPerSecond', leaf(p.speedMetersPerSecond));
  return { position: r };
}
/** `null` is left out; an object or array is projected; any other value becomes 0 (SRC-01 warns the same). */
function projectSegment(seg: unknown): Json {
  if (!isObj(seg)) return 0;
  const r: Record<string, Json> = {};
  set(r, 'startTime', leaf(seg.startTime));
  set(r, 'endTime', leaf(seg.endTime));
  const kind = (v: unknown, project: (o: Record<string, unknown>) => Json): Json | undefined =>
    v === null || v === undefined ? undefined : isObj(v) ? project(v) : 0;
  set(r, 'visit', kind(seg.visit, projectVisit));
  set(r, 'activity', kind(seg.activity, projectActivity));
  const path = seg.timelinePath;
  set(r, 'timelinePath', path === null || path === undefined ? undefined : Array.isArray(path) ? projectPath(path) : 0);
  return r;
}
/** JSON.stringify, except that -0 stays -0 (as JSON.parse reads it from the original). */
function stringify(v: Json): string {
  if (typeof v === 'number') return Object.is(v, -0) ? '-0' : String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stringify).join(',')}]`;
  return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}:${stringify(x)}`).join(',')}}`;
}

/**
 * SRC-11, STO-01 (D-54): the re-import of a version-1 copy. The new copy keeps the stored copy's segments exactly and takes
 * the raw positions of `fresh` (the copy of today's read of the same original file); both are texts made by this module.
 */
export function upgradeCopy(stored: string, fresh: string): string {
  const a = JSON.parse(stored) as Record<string, Json>;
  const b = JSON.parse(fresh) as Record<string, Json>;
  return stringify({ format: COPY_FORMAT, version: 2, segmentIndex: a.segmentIndex!, semanticSegments: a.semanticSegments!, signalIndex: b.signalIndex!, rawSignals: b.rawSignals! });
}

/**
 * SRC-11, STO-09 (D-55; design 0030): the stored copy cut to its raw positions, or null when it is not a version-2 copy
 * with at least one segment (nothing to cut).
 */
export function positionsOnlyCopy(stored: string): string | null {
  let a: Record<string, Json>;
  try { a = JSON.parse(stored) as Record<string, Json>; } catch { return null; }
  if (a === null || typeof a !== 'object' || a.format !== COPY_FORMAT || a.version !== 2) return null;
  if (!Array.isArray(a.segmentIndex) || a.segmentIndex.length === 0 || !Array.isArray(a.signalIndex) || !Array.isArray(a.rawSignals)) return null;
  return stringify({ format: COPY_FORMAT, version: 2, segmentIndex: [], semanticSegments: [], signalIndex: a.signalIndex, rawSignals: a.rawSignals });
}

/**
 * STO-15 (D-74 (1)): the earliest time a stored Timeline text still holds (a segment's start or a raw position's time), or null when it
 * holds none or is not readable. A re-import refills a range-cut row only when its read starts no later than this.
 */
export function earliestKept(stored: string): number | null {
  let a: Record<string, Json>;
  try { a = JSON.parse(stored) as Record<string, Json>; } catch { return null; }
  if (a === null || typeof a !== 'object' || Array.isArray(a)) return null;
  let min: number | null = null;
  const see = (t: number | null): void => { if (t !== null && (min === null || t < min)) min = t; };
  if (Array.isArray(a.semanticSegments)) for (const v of a.semanticSegments) if (isObj(v)) see(parseTime(v.startTime) ?? parseTime(v.endTime));
  if (Array.isArray(a.rawSignals)) for (const v of a.rawSignals) see(readPosition(v)?.time ?? null);
  return min;
}

/**
 * STO-13 (design 0041, 5.3), STO-15 (e): a stored Timeline text cut by `range`. A prefix (`from` is -Infinity) is SRC-11's rule at
 * `to`: segments ending before it and raw positions before it are left out. A range with a first instant leaves out the segments that
 * start at or after `from` and end before `to`, and the raw positions inside it (a segment crossing an edge stays). Every kept unit
 * keeps its original index. A copy is cut in place; a full export stored before design 0028 becomes a version-2 copy (when something is
 * cut). `left` counts the segments and positions kept; 0 means the file holds nothing outside the range. Returns null when the text
 * is not a Timeline text or is too large for the compactor.
 */
export function cutCopy(stored: string, range: CutRange): { text: string; left: number; changed: boolean } | null {
  let a: Record<string, Json>;
  try { a = JSON.parse(stored) as Record<string, Json>; } catch { return null; }
  if (a === null || typeof a !== 'object' || Array.isArray(a)) return null;
  const prefix = range.from === -Infinity;
  if (a.format !== COPY_FORMAT) {
    const c = createTimelineCompactor(prefix ? range.to : -Infinity);
    c.push(stored);
    const r = c.end();
    if (!r.ok) return r.code === 'TL_ALL_OLD' ? { text: stored, left: 0, changed: true } : null;
    if (prefix) return { text: r.text, left: r.kept + r.positions, changed: true };
    const copy = cutCopy(r.text, range); // the whole file as a copy, then the range
    return copy === null || !copy.changed ? { text: stored, left: copy?.left ?? r.kept + r.positions, changed: false } : copy;
  }
  const segs = a.semanticSegments, index = a.segmentIndex;
  if (!Array.isArray(segs) || !Array.isArray(index) || segs.length !== index.length) return null;
  const sigs = Array.isArray(a.rawSignals) ? a.rawSignals : [], sigIndex = Array.isArray(a.signalIndex) ? a.signalIndex : [];
  if (sigs.length !== sigIndex.length) return null;
  const keepSeg = segs.map((v) => {
    const end = isObj(v) ? parseTime(v.endTime) : null, start = isObj(v) ? parseTime(v.startTime) : null;
    return end === null || end >= range.to || (!prefix && (start === null || start < range.from));
  });
  const keepSig = sigs.map((v) => { const p = readPosition(v); return p !== null && (p.time >= range.to || p.time < range.from); });
  const nSeg = keepSeg.filter(Boolean).length, nSig = keepSig.filter(Boolean).length;
  const changed = nSeg < segs.length || nSig < sigs.length;
  const out: Record<string, Json> = { ...a, segmentIndex: index.filter((_, i) => keepSeg[i]), semanticSegments: segs.filter((_, i) => keepSeg[i]) };
  if (Array.isArray(a.rawSignals)) { out.signalIndex = sigIndex.filter((_, i) => keepSig[i]); out.rawSignals = sigs.filter((_, i) => keepSig[i]); }
  return { text: changed ? stringify(out) : stored, left: nSeg + nSig, changed };
}

// ---- Scanner states ----
const VALUE = 0, VALUE_OR_END = 1, KEY_OR_END = 2, KEY = 3, COLON = 4, AFTER = 5, DONE = 6;
const LEX_NONE = 0, LEX_STRING = 1, LEX_TOKEN = 2;
const TOKEN_RE = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/;
const isWs = (c: number): boolean => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;
const isHex = (c: number): boolean => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
/** No number or literal is longer; no real file nests deeper. Both bound what a hostile file can make the reader hold. */
const MAX_TOKEN = 1024;
const MAX_DEPTH = 256;
const ESCAPES = '"\\/bfnrtu';

/** SRC-11, SRC-01: fed text in chunks of any size; rejects what JSON.parse rejects, reads values with JSON.parse. */
export function createTimelineCompactor(cutoffMs: number, limits: CompactLimits = { output: MAX_OUTPUT, segment: MAX_SEGMENT }): TimelineCompactor {
  let state = VALUE;
  let lex = LEX_NONE;
  const stack: number[] = []; // 0x7b '{' or 0x5b '['
  let failed: 'TL_NOT_JSON' | 'TL_TOO_LARGE' | null = null;
  // string lexing
  let strIsKey = false, esc = false, hexLeft = 0;
  // capture of one raw text (a top-level key or one segment) across chunks
  let capturing = false, capStart = 0, capLen = 0;
  let capParts: string[] = [];
  let capKind: 'key' | 'segment' | 'signal' = 'segment';
  // token lexing (number or literal), kept only across chunks
  let tokStart = 0, tokCarried = 0;
  let tokParts: string[] = [];
  // document facts
  let topType: 'object' | 'array' | 'scalar' | null = null;
  let keyIsSegments = false, keyIsSignals = false;
  let segKind: 'none' | 'array' | 'other' = 'none';
  let inSegments = false, inSignals = false;
  let elemIndex = 0;
  let kept: string[] = [];
  let keptIndex: number[] = [];
  let keptChars = 0;
  let dropped = 0;
  // SRC-11 (D-54): the kept raw positions of the last `rawSignals` array
  let sigElem = 0, sigChars = 0;
  let sigKept: string[] = [];
  let sigIndex: number[] = [];

  const fail = (code: 'TL_NOT_JSON' | 'TL_TOO_LARGE'): false => { failed ??= code; return false; };

  /** A raw text is complete: a top-level key is decoded, a segment is projected or left out. */
  const finishCapture = (raw: string): boolean => {
    capturing = false; capParts = []; capLen = 0;
    if (raw.length > limits.segment) return fail('TL_TOO_LARGE');
    let v: unknown;
    try { v = JSON.parse(raw); } catch { return fail('TL_NOT_JSON'); }
    if (capKind === 'key') { keyIsSegments = v === 'semanticSegments'; keyIsSignals = v === 'rawSignals'; return true; }
    if (capKind === 'signal') {
      // SRC-11: kept when SRC-01 keeps it as a raw position and its time is not before the cutoff; others leave no trace.
      const si = sigElem++;
      const pos = readPosition(v);
      if (pos === null || pos.time < cutoffMs) return true;
      const text = stringify(projectPosition(v));
      sigChars += text.length + 1;
      if (keptChars + sigChars > limits.output) return fail('TL_TOO_LARGE');
      sigKept.push(text); sigIndex.push(si);
      return true;
    }
    const i = elemIndex++;
    const end = isObj(v) ? parseTime(v.endTime) : null;
    if (end !== null && end < cutoffMs) { dropped++; return true; }
    const text = stringify(projectSegment(v));
    keptChars += text.length + 1;
    if (keptChars + sigChars > limits.output) return fail('TL_TOO_LARGE');
    kept.push(text); keptIndex.push(i);
    return true;
  };

  /** A value starts at `i` in the state expecting a value: a segment capture starts, a segments array begins. */
  const beginValue = (c: number, i: number): void => {
    if (stack.length === 0) topType = c === 0x7b ? 'object' : c === 0x5b ? 'array' : 'scalar';
    if (stack.length === 1 && stack[0] === 0x7b) {
      if (keyIsSegments) { // the last repeated key wins (JSON.parse)
        segKind = c === 0x5b ? 'array' : 'other';
        kept = []; keptIndex = []; keptChars = 0; dropped = 0; elemIndex = 0;
      }
      if (keyIsSignals) {
        sigKept = []; sigIndex = []; sigChars = 0; sigElem = 0;
      }
    }
    if (stack.length === 2 && (inSegments || inSignals)) { capturing = true; capStart = i; capLen = 0; capKind = inSegments ? 'segment' : 'signal'; }
  };

  /** A value ended; `i` is the index just after it. */
  const valueEnded = (chunk: string, i: number): boolean => {
    if (capturing && capKind !== 'key' && stack.length === 2) {
      capParts.push(chunk.slice(capStart, i));
      if (!finishCapture(capParts.join(''))) return false;
    }
    state = stack.length === 0 ? DONE : AFTER;
    return true;
  };

  const endToken = (chunk: string, i: number): boolean => {
    lex = LEX_NONE;
    const text = tokParts.length === 0 ? chunk.slice(tokStart, i) : tokParts.join('') + chunk.slice(0, i);
    tokParts = []; tokCarried = 0;
    if (!TOKEN_RE.test(text)) return fail('TL_NOT_JSON');
    return valueEnded(chunk, i);
  };

  const push = (chunk: string): boolean => {
    if (failed) return false;
    let i = 0;
    const n = chunk.length;
    if (lex === LEX_TOKEN) tokStart = 0;
    if (capturing) capStart = 0;
    while (i < n) {
      const c = chunk.charCodeAt(i);
      if (lex === LEX_STRING) {
        // Inside a string: fast loop to the next character that needs a decision.
        if (hexLeft > 0) {
          if (!isHex(c)) return fail('TL_NOT_JSON');
          hexLeft--; i++; continue;
        }
        if (esc) {
          esc = false;
          if (c > 0x7f || !ESCAPES.includes(String.fromCharCode(c))) return fail('TL_NOT_JSON');
          if (c === 0x75) hexLeft = 4;
          i++; continue;
        }
        if (c === 0x22) {
          lex = LEX_NONE; i++;
          if (strIsKey) {
            state = COLON;
            if (capturing && capKind === 'key') { capParts.push(chunk.slice(capStart, i)); if (!finishCapture(capParts.join(''))) return false; }
          } else if (!valueEnded(chunk, i)) return false;
          continue;
        }
        if (c === 0x5c) { esc = true; i++; continue; }
        if (c < 0x20) return fail('TL_NOT_JSON');
        i++; continue;
      }
      if (lex === LEX_TOKEN) {
        if (isWs(c) || c === 0x2c || c === 0x5d || c === 0x7d || c === 0x3a || c === 0x22 || c === 0x5b || c === 0x7b) {
          if (!endToken(chunk, i)) return false;
          continue; // the delimiter is handled in the new state
        }
        if (tokCarried + (i - tokStart) >= MAX_TOKEN) return fail('TL_NOT_JSON');
        i++; continue;
      }
      if (isWs(c)) { i++; continue; }
      switch (state) {
        case DONE: return fail('TL_NOT_JSON');
        case VALUE: case VALUE_OR_END: {
          if (state === VALUE_OR_END && c === 0x5d) { // empty array
            stack.pop();
            if (stack.length === 1) { inSegments = false; inSignals = false; }
            i++;
            if (!valueEnded(chunk, i)) return false;
            continue;
          }
          beginValue(c, i);
          if (failed) return false;
          if (c === 0x7b || c === 0x5b) {
            if (c === 0x5b && stack.length === 1 && stack[0] === 0x7b) { if (keyIsSegments) inSegments = true; if (keyIsSignals) inSignals = true; }
            if (stack.length >= MAX_DEPTH) return fail('TL_NOT_JSON');
            stack.push(c);
            state = c === 0x7b ? KEY_OR_END : VALUE_OR_END;
            i++;
          } else if (c === 0x22) {
            lex = LEX_STRING; strIsKey = false; esc = false; hexLeft = 0; i++;
          } else if (c === 0x2d || (c >= 0x30 && c <= 0x39) || c === 0x74 || c === 0x66 || c === 0x6e) {
            lex = LEX_TOKEN; tokStart = i; tokParts = []; tokCarried = 0; i++;
          } else return fail('TL_NOT_JSON');
          break;
        }
        case KEY_OR_END: case KEY: {
          if (state === KEY_OR_END && c === 0x7d) { // empty object
            stack.pop(); i++;
            if (!valueEnded(chunk, i)) return false;
            continue;
          }
          if (c !== 0x22) return fail('TL_NOT_JSON');
          lex = LEX_STRING; strIsKey = true; esc = false; hexLeft = 0;
          if (stack.length === 1) { capturing = true; capStart = i; capLen = 0; capKind = 'key'; }
          i++;
          break;
        }
        case COLON:
          if (c !== 0x3a) return fail('TL_NOT_JSON');
          state = VALUE; i++;
          break;
        case AFTER: {
          const top = stack[stack.length - 1]!;
          if (c === 0x2c) { state = top === 0x7b ? KEY : VALUE; i++; }
          else if ((c === 0x7d && top === 0x7b) || (c === 0x5d && top === 0x5b)) {
            stack.pop(); i++;
            if (c === 0x5d && stack.length === 1) { inSegments = false; inSignals = false; }
            if (!valueEnded(chunk, i)) return false;
          } else return fail('TL_NOT_JSON');
          break;
        }
      }
    }
    // The chunk ended: what is still being read is kept for the next one.
    if (lex === LEX_TOKEN) { tokParts.push(chunk.slice(tokStart)); tokCarried += n - tokStart; }
    if (capturing) {
      capParts.push(chunk.slice(capStart));
      capLen += n - capStart;
      if (capLen > limits.segment) return fail('TL_TOO_LARGE');
    }
    return true;
  };

  return {
    push,
    end(): CompactResult {
      if (failed === null && lex === LEX_TOKEN) {
        // A top-level number or literal at the very end.
        if (stack.length === 0 && TOKEN_RE.test(tokParts.join(''))) { lex = LEX_NONE; state = DONE; topType = 'scalar'; }
      }
      if (failed) return { ok: false, code: failed };
      if (state !== DONE || lex !== LEX_NONE) return { ok: false, code: 'TL_NOT_JSON' };
      if (topType !== 'object' || segKind !== 'array') return { ok: false, code: 'TL_NO_SEGMENTS' };
      if (kept.length === 0 && dropped > 0) return { ok: false, code: 'TL_ALL_OLD' };
      const text = `{"format":"${COPY_FORMAT}","version":2,"segmentIndex":[${keptIndex.join(',')}],"semanticSegments":[${kept.join(',')}],"signalIndex":[${sigIndex.join(',')}],"rawSignals":[${sigKept.join(',')}]}`;
      return { ok: true, text, kept: kept.length, dropped, positions: sigKept.length };
    },
  };
}

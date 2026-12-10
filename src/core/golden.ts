// Golden day review (design 0003): draft file validation, answers state and export.
// Pure: no DOM, storage or clock. Dates and the draft's SHA-256 come in as arguments.

export const CATEGORIES = [
  'to_pickup', 'delivery', 'between_orders', 'commute_to_dash', 'commute_from_dash', 'personal',
  'cancelled_order', 'unknown', 'flex', 'commute_to_flex', 'commute_from_flex', 'between_gigs', 'refuel', 'commute_accepted',
] as const;
export type Category = (typeof CATEGORIES)[number];
export const STOP_KINDS = ['home', 'venue', 'customer', 'venue+customer', 'place', 'stop'] as const;
export const TRIP_KINDS = ['drive', 'walk', 'cycle', 'taxi', 'other'] as const;
export type TripKind = (typeof TRIP_KINDS)[number];
/** OUT-02 without the home office setting: the categories that count as deductible miles (D-52 adds cancelled_order). */
export const DEDUCTIBLE: readonly Category[] = ['to_pickup', 'delivery', 'between_orders', 'flex', 'between_gigs', 'refuel', 'cancelled_order'];
export type Status = 'ok' | 'unsure' | 'unchecked';

export type LatLng = [number, number];
export const MILES_SOURCES = ['dashcam', 'dashcam+timeline', 'timeline'] as const;
export type MilesSource = (typeof MILES_SOURCES)[number];
export const TRACK_SOURCES = ['dashcam', 'timeline', 'line'] as const;
/** Part of a trip's track: dashcam fixes, Timeline path points (a gap fill or a whole trip without fixes), or a straight gap fill. */
export interface TrackSegment { source: (typeof TRACK_SOURCES)[number]; points: LatLng[] }
export interface Stop {
  type: 'stop'; id: string; start: string; end: string; kind: string; label: string;
  lat: number | null; lng: number | null; note: string;
}
export interface Trip {
  type: 'trip'; id: string; start: string; end: string; kind: string; car: string | null;
  miles: number | null; miles_source: MilesSource | null; category: string | null;
  track: TrackSegment[]; note: string;
}
export type Row = Stop | Trip;
export const EVENT_TYPES = ['pickup', 'delivery'] as const;
/** A DoorDash order event: `order` numbers the day's orders (1, 2...) so a pickup and its delivery match; store on pickups only. */
export interface OrderEvent { time: string; type: (typeof EVENT_TYPES)[number]; order: number; store: string | null }
export interface Day { day: string; rows: Row[]; events: OrderEvent[] }
export interface Draft { period: string; time_zone: string; days: Day[] }

export interface RowAnswer {
  status: Status; category?: string; kind?: string; merge_next?: boolean; not_a_stop?: boolean; note?: string;
}
/** Working state: rows keyed by rowKey(), plus the days marked ok. */
export interface AnswerState { checkedBy: string; dayOk: Record<string, boolean>; rows: Record<string, RowAnswer> }
export interface AnswersFile {
  format: 'tripsheet-golden-answers'; version: 1; period: string; draft_sha256: string;
  checked_by: string; checked_on: string; source: 'day review screen';
  days: { day: string; day_ok: boolean; rows: ({ id: string; start: string; end: string } & RowAnswer)[] }[];
}

const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}[b-z]?$/;
const NOTE_MAX = 500;
const MAX_SHOWN = 5;
export const CHECKED_BY_MAX = 100;

export const rowKey = (day: string, r: { id: string; start: string; end: string }) =>
  `${day}|${r.id}|${r.start}|${r.end}`;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is string => {
  if (typeof v !== 'string' || !TIME_RE.test(v)) return false;
  const [y, mo, d, h, mi, sec, oh, om] = v.match(/\d+/g)!.map(Number) as [number, number, number, number, number, number, number, number];
  if (h > 23 || mi > 59 || sec > 59 || oh > 23 || om > 59) return false;
  // Impossible dates (Feb 30) roll over in Date.UTC; compare the components back.
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
};
const isCoord = (lat: unknown, lng: unknown) =>
  typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) &&
  Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
const expectedId = (i: number) => (i % 2 === 0 ? `s${i / 2 + 1}` : `t${(i - 1) / 2 + 1}`);

function capped(errors: string[]): string[] {
  return errors.length <= MAX_SHOWN ? errors : [...errors.slice(0, MAX_SHOWN), `and ${errors.length - MAX_SHOWN} more`];
}

/** Order events: valid, in time order, inside the day's rows (so each one lands on a row). */
function checkEvents(events: unknown, rows: unknown[], dl: string, errors: string[]) {
  if (!Array.isArray(events)) { errors.push(`${dl}: events is not a list`); return; }
  const first = rows[0], last = rows[rows.length - 1];
  const lo = isObj(first) && isTime(first.start) ? Date.parse(first.start) : null;
  const hi = isObj(last) && isTime(last.end) ? Date.parse(last.end) : null;
  let prev = -Infinity;
  events.forEach((e: unknown, k: number) => {
    const el = `${dl}, event #${k + 1}`;
    if (!isObj(e)) { errors.push(`${el}: not an object`); return; }
    if (!isTime(e.time)) errors.push(`${el}: time is not a valid time`);
    else {
      const t = Date.parse(e.time);
      if (t < prev) errors.push(`${el}: events are not in time order`);
      if (lo !== null && hi !== null && (t < lo || t > hi)) errors.push(`${el}: time is outside the day's rows`);
      prev = t;
    }
    if (!(EVENT_TYPES as readonly unknown[]).includes(e.type)) errors.push(`${el}: unknown event type`);
    if (!(typeof e.order === 'number' && Number.isInteger(e.order) && e.order >= 1)) errors.push(`${el}: order is not a positive whole number`);
    if (e.type === 'pickup' ? !(typeof e.store === 'string' && e.store !== '') : e.store !== null) {
      errors.push(`${el}: store must be set on pickups only`);
    }
  });
}

export function parseDraft(text: string): { draft: Draft } | { errors: string[] } {
  const errors: string[] = [];
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { errors: ['the file is not valid JSON'] }; }
  if (!isObj(raw)) return { errors: ['the file is not a draft object'] };
  if (raw.format !== 'tripsheet-golden-draft') errors.push('format is not tripsheet-golden-draft');
  if (raw.version !== 3) errors.push('version is not 3');
  if (typeof raw.period !== 'string' || !/^p\d+$/.test(raw.period)) errors.push('period is not p followed by digits');
  let tzOk = typeof raw.time_zone === 'string';
  if (tzOk) { try { new Intl.DateTimeFormat('en', { timeZone: raw.time_zone as string }); } catch { tzOk = false; } }
  if (!tzOk) errors.push('time_zone is not a known time zone');
  if (!Array.isArray(raw.days) || raw.days.length === 0) errors.push('days is missing or empty');
  if (errors.length > 0 || !Array.isArray(raw.days)) return { errors: capped(errors) };

  const seenDays = new Set<string>();
  let prevDay = '';
  let prevEnd: number | null = null;
  raw.days.forEach((d: unknown, di: number) => {
    const dayOk = isObj(d) && typeof d.day === 'string' && DAY_RE.test(d.day);
    const dl = `day ${dayOk ? (d as { day: string }).day : `#${di + 1}`}`;
    if (!isObj(d)) { errors.push(`${dl}: not an object`); return; }
    if (!dayOk) errors.push(`${dl}: day name does not match YYYY-MM-DD`);
    else {
      const name = d.day as string;
      if (seenDays.has(name)) errors.push(`${dl}: day appears twice`);
      else if (name <= prevDay) errors.push(`${dl}: days are not in ascending order`);
      seenDays.add(name); prevDay = name;
    }
    if (!Array.isArray(d.rows) || d.rows.length === 0) { errors.push(`${dl}: no rows`); return; }
    // SEG-01: a day ends with the trip into the next stop, so its row count is even.
    if (d.rows.length % 2 !== 0) errors.push(`${dl}: day must end with a trip`);
    d.rows.forEach((r: unknown, i: number) => {
      const idOk = isObj(r) && typeof r.id === 'string' && /^[st]\d+$/.test(r.id);
      const rl = `${dl}, row ${idOk ? (r as { id: string }).id : `#${i + 1}`}`;
      if (!isObj(r)) { errors.push(`${rl}: not an object`); return; }
      // SEG-01: a day alternates stop, trip, stop... so ids must be s1, t1, s2, t2...
      if (r.id !== expectedId(i)) errors.push(`${rl}: row id breaks the stop/trip alternation`);
      const timesOk = isTime(r.start) && isTime(r.end);
      if (!timesOk) errors.push(`${rl}: start or end is not a valid time`);
      else {
        const s = Date.parse(r.start as string), e = Date.parse(r.end as string);
        if (s > e) errors.push(`${rl}: starts after it ends`);
        if (prevEnd !== null && s !== prevEnd) errors.push(`${rl}: starts at a different time than the previous row ends`);
        prevEnd = e;
      }
      if (typeof r.note !== 'string') errors.push(`${rl}: note is not text`);
      const isStop = i % 2 === 0;
      if (r.type !== (isStop ? 'stop' : 'trip')) errors.push(`${rl}: wrong row type`);
      if (isStop) {
        if (!(STOP_KINDS as readonly string[]).includes(r.kind as string)) errors.push(`${rl}: unknown stop kind`);
        if (typeof r.label !== 'string') errors.push(`${rl}: label is not text`);
        const bothNull = r.lat === null && r.lng === null;
        if (!bothNull && !isCoord(r.lat, r.lng)) errors.push(`${rl}: position is invalid`);
      } else {
        const drive = r.kind === 'drive';
        if (!(TRIP_KINDS as readonly string[]).includes(r.kind as string)) errors.push(`${rl}: unknown trip kind`);
        if (r.category !== null && !(CATEGORIES as readonly string[]).includes(r.category as string)) errors.push(`${rl}: unknown category`);
        else if (r.category !== null && !drive) errors.push(`${rl}: category on a ${(TRIP_KINDS as readonly unknown[]).includes(r.kind) ? (r.kind as string) : 'non-drive'} trip`);
        if (drive ? typeof r.car !== 'string' : r.car !== null) errors.push(`${rl}: car must be set on drives only`);
        const milesOk = r.miles === null || (typeof r.miles === 'number' && Number.isFinite(r.miles) && r.miles >= 0);
        if (!milesOk) errors.push(`${rl}: miles is invalid`);
        else if ((r.miles === null) !== (r.miles_source === null) ||
          (r.miles_source !== null && !(MILES_SOURCES as readonly unknown[]).includes(r.miles_source))) {
          errors.push(`${rl}: miles_source does not match miles`);
        }
        const track = r.track;
        const segOk = (s: unknown) => isObj(s) && (TRACK_SOURCES as readonly unknown[]).includes(s.source) &&
          Array.isArray(s.points) && s.points.length >= 2 &&
          s.points.every((p: unknown) => Array.isArray(p) && p.length === 2 && isCoord(p[0], p[1]));
        if (!Array.isArray(track) || !track.every(segOk)) {
          errors.push(`${rl}: track is invalid`);
        }
      }
    });
    checkEvents(d.events, d.rows, dl, errors);
  });
  if (errors.length > 0) return { errors: capped(errors) };
  return { draft: raw as unknown as Draft };
}

/**
 * The order events under each row, keyed by row id: the row whose time holds the event. An event at
 * the instant a trip ends and a stop starts goes to the stop.
 */
export function eventsByRow(day: Day): Map<string, OrderEvent[]> {
  const out = new Map<string, OrderEvent[]>();
  const spans = day.rows.map((r) => [Date.parse(r.start), Date.parse(r.end)] as const);
  for (const e of day.events) {
    const t = Date.parse(e.time);
    const holds = (i: number) => spans[i]![0] <= t && t <= spans[i]![1];
    let i = day.rows.findIndex((r, j) => r.type === 'stop' && holds(j));
    if (i < 0) i = day.rows.findIndex((_, j) => holds(j));
    if (i < 0) continue; // parseDraft keeps events inside the day's rows
    const id = day.rows[i]!.id;
    const list = out.get(id);
    if (list) list.push(e); else out.set(id, [e]);
  }
  return out;
}

// ---------- answers state ----------

export const emptyAnswers = (): AnswerState => ({ checkedBy: '', dayOk: {}, rows: {} });
const find = (draft: Draft, day: string) => draft.days.find((d) => d.day === day);
const touched = (a: RowAnswer) =>
  a.status !== 'unchecked' || a.category !== undefined || a.kind !== undefined || a.merge_next === true ||
  a.not_a_stop === true || (a.note !== undefined && a.note !== '');

/** True when "merge with next stop" is allowed: the next stop is in the same day. */
export const canMergeNext = (day: Day, rowIndex: number) => day.rows[rowIndex]?.type === 'stop' && rowIndex + 2 < day.rows.length;
/** True when "not a stop" is allowed: a stop, not a day's first row. */
export const canNotAStop = (day: Day, rowIndex: number) => day.rows[rowIndex]?.type === 'stop' && rowIndex > 0;

function withRow(state: AnswerState, day: Day, row: Row, f: (a: RowAnswer) => RowAnswer): AnswerState {
  const key = rowKey(day.day, row);
  const next = f(state.rows[key] ?? { status: 'unchecked' });
  const rows = { ...state.rows };
  if (touched(next)) rows[key] = next; else delete rows[key];
  return { ...state, rows };
}

export function setStatus(state: AnswerState, day: Day, row: Row, status: Status): AnswerState {
  // Clear (unchecked) resets the row: corrections go, the note stays.
  const s = withRow(state, day, row, (a) => (status === 'unchecked' ? { status, ...(a.note ? { note: a.note } : {}) } : { ...a, status }));
  return status === 'unchecked' ? { ...s, dayOk: { ...s.dayOk, [day.day]: false } } : s;
}

export type Correction = Partial<Pick<RowAnswer, 'category' | 'kind' | 'merge_next' | 'not_a_stop' | 'note'>>;
/** Setting a correction on an unchecked row sets it ok; unsure stays. A note alone never confirms a row. */
export function setCorrection(state: AnswerState, day: Day, row: Row, c: Correction): AnswerState {
  return withRow(state, day, row, (a) => {
    const n: RowAnswer = { ...a, ...c };
    // merge_next, not_a_stop and kind exclude each other: the one just set wins.
    if (c.merge_next || c.not_a_stop || c.kind !== undefined) {
      if (!c.merge_next) delete n.merge_next;
      if (!c.not_a_stop) delete n.not_a_stop;
      if (c.merge_next || c.not_a_stop) delete n.kind;
    }
    for (const k of ['category', 'kind', 'merge_next', 'not_a_stop'] as const) if (n[k] === undefined || n[k] === false) delete n[k];
    if (n.note === '') delete n.note;
    // Only setting a correction confirms an unchecked row; a note or removing a correction does not.
    const setsCorrection = (['category', 'kind', 'merge_next', 'not_a_stop'] as const).some((k) => c[k] !== undefined && c[k] !== false);
    if (setsCorrection && n.status === 'unchecked') n.status = 'ok';
    return n;
  });
}

/** Day ok: every unchecked row becomes ok; unsure rows and corrections stay. */
export function setDayOk(state: AnswerState, day: Day): AnswerState {
  let s = state;
  for (const row of day.rows) {
    if ((s.rows[rowKey(day.day, row)]?.status ?? 'unchecked') === 'unchecked') s = withRow(s, day, row, (a) => ({ ...a, status: 'ok' }));
  }
  return { ...s, dayOk: { ...s.dayOk, [day.day]: true } };
}

export const rowAnswer = (state: AnswerState, day: Day, row: Row): RowAnswer =>
  state.rows[rowKey(day.day, row)] ?? { status: 'unchecked' };
export const uncheckedCount = (state: AnswerState, day: Day) =>
  day.rows.filter((r) => rowAnswer(state, day, r).status === 'unchecked').length;

// ---------- export and restore ----------

export function buildAnswers(draft: Draft, state: AnswerState, sha256: string, checkedOn: string): AnswersFile {
  const days: AnswersFile['days'] = [];
  for (const day of draft.days) {
    const rows = day.rows.flatMap((r) => {
      const a = state.rows[rowKey(day.day, r)];
      return a ? [{ id: r.id, start: r.start, end: r.end, ...a }] : [];
    });
    const dayOk = state.dayOk[day.day] === true;
    if (rows.length > 0 || dayOk) days.push({ day: day.day, day_ok: dayOk, rows });
  }
  return {
    format: 'tripsheet-golden-answers', version: 1, period: draft.period, draft_sha256: sha256,
    checked_by: state.checkedBy, checked_on: checkedOn, source: 'day review screen', days,
  };
}

/** Why a saved answer cannot apply to this row, or null. */
function answerProblem(a: Record<string, unknown>, day: Day, i: number): string | null {
  const row = day.rows[i];
  if (!row) return 'no such row';
  if (a.status !== 'ok' && a.status !== 'unsure' && a.status !== 'unchecked') return 'bad status';
  if (a.category !== undefined && (row.type !== 'trip' || row.kind !== 'drive' || !(CATEGORIES as readonly string[]).includes(a.category as string))) return 'bad category';
  if (a.kind !== undefined && (row.type !== 'stop' || !(STOP_KINDS as readonly string[]).includes(a.kind as string))) return 'bad kind';
  if (a.merge_next !== undefined && (a.merge_next !== true || !canMergeNext(day, i))) return 'merge not allowed here';
  if (a.not_a_stop !== undefined && (a.not_a_stop !== true || !canNotAStop(day, i))) return 'not-a-stop not allowed here';
  if (a.merge_next && a.not_a_stop) return 'conflicting corrections';
  if ((a.merge_next || a.not_a_stop) && a.kind !== undefined) return 'conflicting corrections';
  if (a.note !== undefined && (typeof a.note !== 'string' || a.note.length > NOTE_MAX)) return 'bad note';
  return null;
}

/** Restore saved answers onto a draft. Rows that do not match are listed in conflicts, not applied. */
export function applyAnswers(draft: Draft, sha256: string, saved: unknown): { answers: AnswerState; conflicts: string[]; } {
  const none = (why: string) => ({ answers: emptyAnswers(), conflicts: [why] });
  if (!isObj(saved) || saved.format !== 'tripsheet-golden-answers' || saved.version !== 1) return none('saved answers are not an answers file');
  if (saved.period !== draft.period || saved.draft_sha256 !== sha256) return none('saved answers belong to another draft');
  if (!Array.isArray(saved.days) || typeof saved.checked_by !== 'string' || saved.checked_by.length > CHECKED_BY_MAX) return none('saved answers are malformed');
  const answers = emptyAnswers();
  answers.checkedBy = saved.checked_by;
  const conflicts: string[] = [];
  for (const sd of saved.days as unknown[]) {
    const day = isObj(sd) && typeof sd.day === 'string' ? find(draft, sd.day) : undefined;
    if (!isObj(sd) || !day || !Array.isArray(sd.rows)) { conflicts.push('a saved day is not in the draft'); continue; }
    if (sd.day_ok === true) answers.dayOk[day.day] = true;
    for (const sr of sd.rows as unknown[]) {
      const i = isObj(sr) ? day.rows.findIndex((r) => r.id === sr.id && r.start === sr.start && r.end === sr.end) : -1;
      const problem = isObj(sr) ? answerProblem(sr, day, i) : 'not an object';
      if (!isObj(sr) || problem) { conflicts.push(`${day.day} ${isObj(sr) && typeof sr.id === 'string' && /^[st]\d+$/.test(sr.id) ? sr.id : 'row'}: ${problem}`); continue; }
      const a: RowAnswer = { status: sr.status as Status };
      if (sr.category !== undefined) a.category = sr.category as string;
      if (sr.kind !== undefined) a.kind = sr.kind as string;
      if (sr.merge_next === true) a.merge_next = true;
      if (sr.not_a_stop === true) a.not_a_stop = true;
      if (sr.note !== undefined) a.note = sr.note as string;
      answers.rows[rowKey(day.day, day.rows[i] as Row)] = a;
    }
  }
  return { answers, conflicts };
}

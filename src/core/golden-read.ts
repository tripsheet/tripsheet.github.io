// Golden readers (design 0016): period.json, day tables, notes.md and the draft joined into a Golden.
// Pure: no DOM, storage, network or clock. All times are epoch ms; the script does the file I/O.
import { CATEGORIES, STOP_KINDS, TRIP_KINDS, type Category, type Draft, type Status, type TripKind } from './golden';
import type { PlaceLabel } from './places';
import type { LabelKind, StopKind } from './segment';
import type { TimeRange } from './timeline';

export const FIELDS = ['structure', 'kind', 'car', 'category', 'miles'] as const;
export type Field = (typeof FIELDS)[number];
export interface RowRef { day: number; id: string }

// ---------- types ----------
export interface Period {
  id: string; from: string; to: string; timeZone: string;
  inputs: { path: string; sha256: string }[];
  labels: PlaceLabel[]; flexMarks: TimeRange[];
  v1: { path: string; sha256: string } | null;
}
export interface DayTableRow { id: string; kind: string; car: string; category: string; ok: Status; note: string }
export interface DayTable { checked: Field[]; rows: DayTableRow[] }

export interface GoldenStop { ref: RowRef; start: number; end: number; kind: StopKind | null; status: Status }
export interface GoldenTrip {
  ref: RowRef;
  /** Every row this trip is made of (more than one after `[not a stop]`), for matching notes. */
  rows: RowRef[];
  start: number; end: number; kind: TripKind | null;
  category: Category | null; miles: number | null;
  status: Status; checked: ReadonlySet<Field>;
  endStop: { ref: RowRef; kind: StopKind | null; status: Status } | null;
}
export interface Golden {
  period: string; span: TimeRange;
  days: { stem: string; span: TimeRange; trips: GoldenTrip[]; stops: GoldenStop[] }[];
}
export interface Note { id: string; rows: { stem: string; id: string }[]; fields: Field[]; status: 'v1 bug' | 'v2 bug' | 'agreed' | 'open' }

// ---------- readers ----------
const ID_RE = /^[st]\d+$/;
const FIELD_NAMES: Record<string, Field> = { stops: 'structure', trips: 'structure', kind: 'kind', car: 'car', category: 'category', miles: 'miles' };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isSha = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
const isPlaceKind = (v: unknown): v is LabelKind => v === 'home' || v === 'work' || v === 'flex_station' || v === 'other';

/** period.json: boundaries, time zone, pinned inputs, what the user would enter (design 0002 section 4). */
export function parsePeriod(text: string): Period | { errors: string[] } {
  const errors: string[] = [];
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { errors: ['period.json is not valid JSON'] }; }
  if (!isObj(raw)) return { errors: ['period.json is not an object'] };
  if (typeof raw.id !== 'string' || !/^p\d+$/.test(raw.id)) errors.push('id is not p followed by digits');
  if (typeof raw.from !== 'string' || typeof raw.to !== 'string') errors.push('from or to is missing');
  let tzOk = typeof raw.time_zone === 'string';
  if (tzOk) { try { new Intl.DateTimeFormat('en', { timeZone: raw.time_zone as string }); } catch { tzOk = false; } }
  if (!tzOk) errors.push('time_zone is not a known time zone');
  const inputs = Array.isArray(raw.inputs) ? raw.inputs : null;
  if (!inputs || !inputs.every((i) => isObj(i) && typeof i.path === 'string' && isSha(i.sha256))) errors.push('inputs is not a list of path and sha256');
  const v1 = raw.v1 === null || raw.v1 === undefined ? null : raw.v1;
  if (v1 !== null && !(isObj(v1) && typeof v1.path === 'string' && isSha(v1.sha256))) errors.push('v1 is not null or path and sha256');
  const given = isObj(raw.given) ? raw.given : {};
  const places = Array.isArray(given.places) ? given.places : [];
  const marks = Array.isArray(given.flex_marks) ? given.flex_marks : [];
  const labels: PlaceLabel[] = [];
  places.forEach((p: unknown, i) => {
    const ok = isObj(p) && typeof p.label === 'string' && typeof p.lat === 'number' && typeof p.lng === 'number' &&
      typeof p.radius_m === 'number' && isPlaceKind(p.kind);
    if (!ok) { errors.push(`given.places #${i + 1} is not label, lat, lng, radius_m and kind`); return; }
    const q = p as { label: string; lat: number; lng: number; radius_m: number; kind: LabelKind };
    labels.push({ id: `label-${i + 1}`, kind: q.kind, name: q.label, center: { lat: q.lat, lng: q.lng }, radius: q.radius_m });
  });
  const flexMarks: TimeRange[] = [];
  marks.forEach((m: unknown, i) => {
    const t = Array.isArray(m) && m.length === 2 ? m.map((x) => (typeof x === 'string' ? Date.parse(x) : NaN)) : [];
    if (t.length !== 2 || Number.isNaN(t[0]) || Number.isNaN(t[1]!)) { errors.push(`given.flex_marks #${i + 1} is not two ISO times`); return; }
    flexMarks.push({ start: t[0]!, end: t[1]! });
  });
  if (errors.length > 0) return { errors };
  return {
    id: raw.id as string, from: raw.from as string, to: raw.to as string, timeZone: raw.time_zone as string,
    inputs: (inputs as { path: string; sha256: string }[]).map((i) => ({ path: i.path, sha256: i.sha256 })),
    labels, flexMarks, v1: v1 === null ? null : { path: (v1 as { path: string }).path, sha256: (v1 as { sha256: string }).sha256 },
  };
}

/** Cells of one table line, split on `|` that is not escaped; the outer pipes give no cells. */
function cells(line: string): string[] {
  const body = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return body.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

/** A day table: front matter `checked:` and the table with the columns #, Kind, Car, Category, Ok, Note. */
export function parseDayTable(text: string): DayTable | { errors: string[] } {
  const errors: string[] = [];
  const lines = text.split(/\r?\n/);
  const checked: Field[] = [];
  if (lines[0]?.trim() === '---') {
    for (let i = 1; i < lines.length && lines[i]!.trim() !== '---'; i++) {
      const m = /^checked:\s*\[(.*)\]\s*$/.exec(lines[i]!);
      if (!m) continue;
      for (const w of m[1]!.split(',').map((x) => x.trim()).filter((x) => x !== '')) {
        const f = FIELD_NAMES[w];
        if (!f) errors.push('checked names an unknown field'); else if (!checked.includes(f)) checked.push(f);
      }
    }
  }
  const head = lines.findIndex((l) => l.trim().startsWith('|') && cells(l).includes('#') && cells(l).includes('Ok'));
  if (head < 0) return { errors: [...errors, 'no table with a # and an Ok column'] };
  const names = cells(lines[head]!);
  const col = (n: string) => names.indexOf(n);
  const [cId, cKind, cCar, cCat, cOk, cNote] = ['#', 'Kind', 'Car', 'Category', 'Ok', 'Note'].map(col) as [number, number, number, number, number, number];
  if ([cId, cKind, cCar, cCat, cOk, cNote].some((c) => c < 0)) return { errors: [...errors, 'the table lacks a required column'] };
  const rows: DayTableRow[] = [];
  for (let i = head + 2; i < lines.length && lines[i]!.trim().startsWith('|'); i++) {
    const c = cells(lines[i]!);
    const id = c[cId] ?? '', ok = c[cOk] ?? '', kind = c[cKind] ?? '', category = c[cCat] ?? '';
    if (!ID_RE.test(id)) { errors.push(`row ${i - head - 1}: id is not s or t and a number`); continue; }
    if (ok !== 'ok' && ok !== '?' && ok !== '') errors.push(`row ${id}: Ok is not ok, ? or empty`);
    if (kind !== '' && !(STOP_KINDS as readonly string[]).includes(kind) && !(TRIP_KINDS as readonly string[]).includes(kind)) errors.push(`row ${id}: unknown kind`);
    if (category !== '' && !(CATEGORIES as readonly string[]).includes(category)) errors.push(`row ${id}: unknown category`);
    rows.push({ id, kind, car: c[cCar] ?? '', category, ok: ok === 'ok' ? 'ok' : ok === '?' ? 'unsure' : 'unchecked', note: c[cNote] ?? '' });
  }
  if (errors.length > 0) return { errors };
  return { checked, rows };
}

/** notes.md: the Row(s), Field and Status lines of each `## K<n>` entry. A malformed entry is an error and explains nothing. */
export function parseNotes(text: string): { notes: Note[]; errors: string[] } {
  const notes: Note[] = [], errors: string[] = [];
  const parts = text.split(/^## (?=K\d+)/m).slice(1);
  for (const part of parts) {
    const id = /^K\d+/.exec(part)![0];
    const rowsText = /Rows?:\s*([\s\S]*?)(?=\bFields?:|\n\s*- [A-Z]|$)/.exec(part)?.[1] ?? '';
    const rows: Note['rows'] = [];
    let stem = '';
    for (const m of rowsText.matchAll(/(\d{4}-\d{2}-\d{2}[b-z]?)|\b([st]\d+)\b/g)) {
      if (m[1]) stem = m[1]; else if (stem) rows.push({ stem, id: m[2]! });
    }
    const fieldText = /Fields?:\s*([^\n]*)/.exec(part)?.[1] ?? '';
    const fields = [...new Set([...fieldText.matchAll(/\b(stops|trips|kind|car|category|miles)\b/g)].map((m) => FIELD_NAMES[m[1]!]!))];
    const st = (/Status:\s*([^\n]*)/.exec(part)?.[1] ?? '').trim().toLowerCase();
    const status = st.startsWith('v1 bug') ? 'v1 bug' : st.startsWith('v2 bug') ? 'v2 bug' : st.startsWith('agreed change') ? 'agreed' : st.startsWith('open') ? 'open' : null;
    if (rows.length === 0 || fields.length === 0 || status === null) { errors.push(`${id}: no parseable row, field or status`); continue; }
    notes.push({ id, rows, fields, status });
  }
  return { notes, errors };
}

const WEAKER: Record<Status, number> = { unchecked: 0, unsure: 1, ok: 2 };
const weaker = (a: Status, b: Status): Status => (WEAKER[a] <= WEAKER[b] ? a : b);
const same = <T>(a: T | null, b: T | null): T | null => (a === b ? a : null);

interface Unit {
  stop: boolean; ref: RowRef; rows: RowRef[]; start: number; end: number; kind: string | null;
  category: Category | null; miles: number | null; status: Status; merge: boolean; notStop: boolean;
}

/** Joins two parts of one row: a kind or category survives only when both agree; the weaker status; the sum of miles. */
function join(a: Unit, b: Unit): void {
  a.end = b.end; a.rows = [...a.rows, ...b.rows];
  a.kind = same(a.kind, b.kind); a.category = same(a.category, b.category);
  a.status = weaker(a.status, b.status);
  a.miles = a.miles === null && b.miles === null ? null : (a.miles ?? 0) + (b.miles ?? 0);
}

/** Times, miles and positions from the draft; kind, category and status from the day tables (design 0016, Reading a golden period). */
export function readGolden(draft: Draft, tables: readonly DayTable[]): Golden | { errors: string[] } {
  const errors: string[] = [];
  if (draft.days.length === 0) return { errors: ['the draft has no days'] };
  if (tables.length !== draft.days.length) return { errors: ['day tables and draft differ in the number of days'] };
  const days: Golden['days'] = [];
  draft.days.forEach((day, d) => {
    const table = tables[d]!;
    if (table.rows.length !== day.rows.length || table.rows.some((r, i) => r.id !== day.rows[i]!.id)) {
      errors.push(`d${d + 1}: day table and draft differ`); return;
    }
    const checked = new Set<Field>(table.checked);
    // A marker at a day's edge cannot apply: [merge next] needs a later stop in the day, [not a stop] an earlier trip.
    table.rows.forEach((t, i) => {
      if (t.note.includes('[merge next]') && !(i % 2 === 0 && i + 2 < day.rows.length)) errors.push(`d${d + 1}: marker cannot apply`);
      if (t.note.includes('[not a stop]') && !(i % 2 === 0 && i > 0)) errors.push(`d${d + 1}: marker cannot apply`);
    });
    // MARKERS: `[merge next]` and `[not a stop]` are applied once, here.
    const units: Unit[] = day.rows.map((r, i) => {
      const t = table.rows[i]!;
      const ref = { day: d, id: r.id };
      const kind = t.kind === '' ? null : t.kind;
      return {
        stop: r.type === 'stop', ref, rows: [ref], start: Date.parse(r.start), end: Date.parse(r.end), kind,
        category: t.category === '' ? null : (t.category as Category), miles: r.type === 'trip' ? r.miles : null,
        status: t.ok, merge: r.type === 'stop' && t.note.includes('[merge next]') && i + 2 < day.rows.length,
        notStop: r.type === 'stop' && i > 0 && t.note.includes('[not a stop]'),
      };
    });
    const out: Unit[] = [];
    let dropTrip = false, pendingMerge = false, pendingJoin = false;
    units.forEach((u) => {
      if (u.stop) {
        if (pendingMerge) { join(out[out.length - 1]!, u); pendingMerge = false; }
        else if (u.notStop) pendingJoin = true;
        else out.push(u);
        if (u.merge) { dropTrip = true; pendingMerge = true; }
      } else if (dropTrip) dropTrip = false;
      else if (pendingJoin) { join(out[out.length - 1]!, u); pendingJoin = false; }
      else out.push(u);
    });
    const stops = out.filter((u) => u.stop).map((u): GoldenStop => ({ ref: u.ref, start: u.start, end: u.end, kind: u.kind as StopKind | null, status: u.status }));
    // The last trip's end stop is the next day's opening stop; it is filled in below.
    const trips = out.flatMap((u, i): GoldenTrip[] => {
      if (u.stop) return [];
      const next = out[i + 1];
      return [{
        ref: u.ref, rows: u.rows, start: u.start, end: u.end, kind: u.kind as TripKind | null, category: u.category,
        miles: u.miles, status: u.status, checked,
        endStop: next ? { ref: next.ref, kind: next.kind as StopKind | null, status: next.status } : null,
      }];
    });
    days.push({ stem: day.day, span: { start: units[0]!.start, end: units[units.length - 1]!.end }, stops, trips });
  });
  if (errors.length > 0) return { errors };
  // The last trip of a day ends at the next day's opening stop.
  days.forEach((day, d) => {
    const last = day.trips[day.trips.length - 1];
    const nextStop = days[d + 1]?.stops[0];
    if (last && !last.endStop && nextStop) last.endStop = { ref: nextStop.ref, kind: nextStop.kind, status: nextStop.status };
  });
  return { period: draft.period, span: { start: days[0]!.span.start, end: days[days.length - 1]!.span.end }, days };
}


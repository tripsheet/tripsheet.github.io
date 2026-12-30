// Google Pay activity (Google My Activity, Takeout HTML) and union of overlapping files (design 0065; SRC-14, SRC-07). Pure: no DOM.
// Only whole-dollar taps are kept, as time, amount, place and failed flag; all text of the file is dropped before anything is stored.
import { plausibleCents } from './card';
import { parseTimelineLatLng, type LatLng } from './geo';
import { utcFromParts } from './time';
import type { CutRange } from './timeline';

export interface Tap {
  /** UTC ms. */
  time: number;
  cents: number;
  position: LatLng | null;
  failed: boolean;
  origin: { fileId: string; index: number };
}
export interface GpayFile {
  fileId: string; taps: Tap[]; warnings: string[];
  /** SRC-14: the copy that is stored, and how many entries it leaves out. */
  stored: { text: string; dropped: number };
}
export type GpayParse = { ok: true; file: GpayFile } | { ok: false; reason: string };

const FORMAT = 'tripsheet-gpay';
/** SRC-14: the zone label is a fixed offset in hours, taken literally (`EST` also in summer). */
const ZONES: Record<string, number> = { EST: -5, EDT: -4, CST: -6, CDT: -5, MST: -7, MDT: -6, PST: -8, PDT: -7, AKST: -9, AKDT: -8, HST: -10 };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const NOT_READ = 'No contactless payment was found. Export your Google Pay activity with your Google account language set to English.';
const NO_AMOUNTS = 'No payment amount could be read: only amounts written like "12,00 $" are understood.';
/** SRC-14: what starts an entry. A literal, so that a crafted file costs no more than its length. */
const ENTRY = 'class="outer-cell';

type Kept = Omit<Tap, 'origin'>;

/** The text of an entry's HTML: tags removed (line breaks kept), the entities the export uses decoded. */
function textOf(html: string): string {
  return html
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n')
    .replace(/<[^<>]*>/g, '')
    .replace(/&(nbsp|emsp|ensp|amp|#\d{1,6}|#x[0-9a-f]{1,5});/gi, (_m, e: string) => {
      if (e === 'amp') return '&';
      if (e[0] !== '#') return ' ';
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return String.fromCodePoint(Math.min(n, 0x10ffff));
    });
}

/** SRC-14: `Mon D, YYYY, h:mm:ss AM ZONE`, or null. */
function timeOf(text: string): number | null {
  const m = /\b([A-Z][a-z]{2}) (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2}):(\d{2}) ?(AM|PM) ([A-Z]{2,5})\b/.exec(text);
  if (m === null) return null;
  const offset = ZONES[m[8]!], hour = Number(m[4]);
  if (offset === undefined || hour < 1 || hour > 12) return null;
  const wall = utcFromParts(Number(m[3]), MONTHS.indexOf(m[1]!) + 1, Number(m[2]), (hour % 12) + (m[7] === 'PM' ? 12 : 0), Number(m[5]), Number(m[6]));
  return wall === null ? null : wall - offset * 3_600_000;
}

/** SRC-14: "Estimated amount", comma or dot decimal, before `$`. */
function centsOf(text: string): number | null {
  const m = /Estimated amount: ?(\d[\d.,]*) ?\$/.exec(text);
  if (m === null) return null;
  const parts = /^(\d[\d.,]*?)(?:[.,](\d{1,2}))?$/.exec(m[1]!);
  if (parts === null) return null;
  return Number(parts[1]!.replace(/[.,]/g, '')) * 100 + Number((parts[2] ?? '').padEnd(2, '0'));
}

/** SRC-14: the map link's `query=lat,lng`, checked as SRC-02. */
function positionOf(html: string): LatLng | null {
  const m = /maps\/search\/\?[^"']{0,200}?query=(-?[\d.]+)(?:,|%2C)(-?[\d.]+)/i.exec(html);
  return m === null ? null : parseTimelineLatLng(`${m[1]},${m[2]}`);
}

const storedOf = (fileId: string, taps: readonly (Kept & { index: number })[], dropped: number, warnings: string[]): GpayParse => ({
  ok: true,
  file: {
    fileId, warnings,
    taps: taps.map(({ index, ...t }) => ({ ...t, origin: { fileId, index } })),
    stored: { text: JSON.stringify({ format: FORMAT, version: 1, taps: taps.map(({ index: _i, ...t }) => t) }), dropped },
  },
});

/** The stored copy. A null record is a tap a removal cut (STO-13): indexes stay. */
function parseStored(fileId: string, text: string): GpayParse {
  const bad: GpayParse = { ok: false, reason: 'The stored copy of this file cannot be read.' };
  let json: unknown;
  try { json = JSON.parse(text); } catch { return bad; }
  const j = json as { format?: unknown; version?: unknown; taps?: unknown } | null;
  if (j?.format !== FORMAT || j.version !== 1 || !Array.isArray(j.taps)) return bad;
  const taps: (Kept & { index: number })[] = [];
  let skipped = 0;
  for (const [index, t] of (j.taps as (Partial<Kept> | null)[]).entries()) {
    if (t === null) continue;
    const p = t.position;
    if (!Number.isSafeInteger(t.time) || typeof t.failed !== 'boolean'
      || (p !== null && !(Number.isFinite(p?.lat) && Number.isFinite(p?.lng)))) return bad;
    if (!plausibleCents(t.cents!)) { skipped++; continue; }
    taps.push({ time: t.time!, cents: t.cents!, position: p === null ? null : { lat: p!.lat, lng: p!.lng }, failed: t.failed, index });
  }
  return storedOf(fileId, taps, 0, skipped > 0 ? [`${skipped} payment(s) skipped: the amount is out of range.`] : []);
}

/** SRC-14: reads the export, or the stored copy of one. */
export function parseGpay(fileId: string, text: string): GpayParse {
  if (/^\s*\{/.test(text.slice(0, 64))) return parseStored(fileId, text);
  // Each piece starts inside the entry's opening tag.
  const entries = text.split(ENTRY).slice(1).map((e) => e.slice(e.indexOf('>') + 1));
  const taps: (Kept & { index: number })[] = [];
  let read = 0, total = 0, amounts = 0;
  const skipped = { time: 0, amount: 0, range: 0 };
  for (const html of entries) {
    const lines = textOf(html);
    if (lines.split('\n').find((l) => l.trim() !== '')?.trim() !== 'Google Pay') continue; // one entry per block with this title
    total++;
    const flat = lines.replace(/\s+/g, ' '); // \s holds U+00A0 and U+202F
    const kind = /Used Google Pay to attempt contactless payment (that failed )?at a place/.exec(flat);
    if (kind === null) continue; // enriched merchants and any other entry are dropped
    read++;
    const time = timeOf(flat), cents = centsOf(flat);
    if (cents !== null) amounts++;
    if (time === null) { skipped.time++; continue; }
    if (cents === null) { skipped.amount++; continue; }
    if (!plausibleCents(cents)) { skipped.range++; continue; }
    // SRC-14, D-87 Q5 b: only whole-dollar taps are kept.
    if (cents % 100 !== 0 || cents === 0) continue;
    taps.push({ time, cents, position: positionOf(html), failed: kind[1] !== undefined, index: taps.length });
  }
  if (read === 0) return { ok: false, reason: NOT_READ };
  if (amounts === 0) return { ok: false, reason: NO_AMOUNTS };
  const warnings: string[] = [];
  if (skipped.time > 0) warnings.push(`${skipped.time} payment(s) skipped: the time cannot be read.`);
  if (skipped.amount > 0) warnings.push(`${skipped.amount} payment(s) skipped: no amount.`);
  if (skipped.range > 0) warnings.push(`${skipped.range} payment(s) skipped: the amount is out of range.`);
  if (taps.length === 0) warnings.push('The file has no whole-dollar payments.');
  return storedOf(fileId, taps, total - taps.length, warnings);
}

/** SRC-07: taps collapse by time to the second, cents, position and failed flag. */
export const tapKey = (t: Kept): string =>
  `${Math.floor(t.time / 1000)}|${t.cents}|${t.position === null ? '' : `${t.position.lat},${t.position.lng}`}|${t.failed}`;

export function mergeGpay(files: readonly GpayFile[]): Tap[] {
  const byKey = new Map<string, Tap>();
  for (const f of files) for (const t of f.taps) if (!byKey.has(tapKey(t))) byKey.set(tapKey(t), t);
  return [...byKey.values()].sort((a, b) => a.time - b.time);
}

/** STO-13, STO-15: a tap of the stored copy inside `range` becomes null, so indexes stay. */
export function cutGpay(text: string, range: CutRange): { text: string; left: number; changed: boolean } | null {
  let j: { format?: unknown; taps?: unknown };
  try { j = JSON.parse(text) as typeof j; } catch { return null; }
  if (j?.format !== FORMAT || !Array.isArray(j.taps)) return null;
  let left = 0, changed = false;
  const taps = (j.taps as ({ time: number } | null)[]).map((t) => {
    if (t === null) return t;
    if (t.time >= range.to || t.time < range.from) { left++; return t; }
    changed = true;
    return null;
  });
  return { text: JSON.stringify({ ...j, taps }), left, changed };
}

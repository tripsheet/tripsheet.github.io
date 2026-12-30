// Card statement importer and union of overlapping files (design 0065; SRC-13, SRC-07). Pure.
// Only fuel rows are read and kept; every other row and column is dropped before anything is stored.
import { parseCsv } from './doordash';
import { utcFromParts } from './time';
import type { CutRange } from './timeline';

export interface FuelRow {
  /** Local purchase date, YYYY-MM-DD. */
  date: string;
  cents: number;
  /** `Description`: untrusted text, shown as text only. */
  merchant: string;
  reference: string | null;
  origin: { fileId: string; row: number };
}
export interface CardFile {
  fileId: string; rows: FuelRow[]; warnings: string[];
  /** SRC-13: the copy that is stored, and how many rows it leaves out. */
  stored: { text: string; dropped: number };
}
export type CardParse = { ok: true; file: CardFile } | { ok: false; reason: string };

const COLUMNS = ['Date', 'Description', 'Amount', 'Reference', 'Category'] as const;
const FUEL = 'Transportation-Fuel';
const MAX_MERCHANT = 80;
const MAX_REFERENCE = 64;
/** SRC-13, SRC-14: no payment above $10,000 is read. */
export const MAX_CENTS = 1_000_000;
export const plausibleCents = (cents: number): boolean => Number.isSafeInteger(cents) && cents >= 0 && cents <= MAX_CENTS;

const field = (v: string): string => (/[",\r\n]/.test(v) || v !== v.trim() ? `"${v.replaceAll('"', '""')}"` : v);

function parseDate(v: string): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(v.trim());
  if (m === null || utcFromParts(Number(m[3]), Number(m[1]), Number(m[2])) === null) return null;
  return `${m[3]}-${m[1]}-${m[2]}`;
}

/** SRC-13: reads a statement, or the stored copy of one (the same five columns). */
export function parseCard(fileId: string, text: string): CardParse {
  const records = parseCsv(text);
  const header = records?.[0]?.map((h) => h.trim()) ?? [];
  const col = COLUMNS.map((name) => header.indexOf(name));
  if (records === null || col.includes(-1)) return { ok: false, reason: 'The file does not have the columns of a card statement.' };
  const [date, description, amount, reference, category] = col as [number, number, number, number, number];
  const rows: FuelRow[] = [];
  const warnings: string[] = [];
  const stored = [COLUMNS.join(',')];
  let dropped = 0;
  for (let r = 1; r < records.length; r++) {
    const rec = records[r]!;
    if (rec.length === 1 && rec[0]!.trim() === '') continue; // blank line
    // SRC-13: by `Category` only, never by merchant name; credits and payments are negative.
    const value = (rec[amount] ?? '').trim().replaceAll(',', '');
    if ((rec[category] ?? '').trim() !== FUEL || value.startsWith('-')) { dropped++; continue; }
    const day = parseDate(rec[date] ?? '');
    const cents = /^\d+(\.\d+)?$/.test(value) ? Math.round(Number(value) * 100) : null;
    if (day === null || cents === null || !plausibleCents(cents)) { warnings.push(`Row ${r + 1} skipped: the date or amount is unreadable.`); dropped++; continue; }
    if (cents === 0) { dropped++; continue; }
    const merchant = [...(rec[description] ?? '').trim()].slice(0, MAX_MERCHANT).join('');
    const ref = (rec[reference] ?? '').trim().slice(0, MAX_REFERENCE);
    rows.push({ date: day, cents, merchant, reference: ref === '' ? null : ref, origin: { fileId, row: r + 1 } });
    stored.push([(rec[date] ?? '').trim(), merchant, value, ref, FUEL].map(field).join(','));
  }
  if (rows.length === 0) warnings.push('The file has no fuel purchases.');
  return { ok: true, file: { fileId, rows, warnings, stored: { text: `${stored.join('\n')}\n`, dropped } } };
}

/** SRC-07: rows collapse by `Reference`, else by date, amount and description. */
export const rowKey = (r: FuelRow): string => r.reference ?? `${r.date}|${r.cents}|${r.merchant}`;

export function mergeCard(files: readonly CardFile[]): FuelRow[] {
  const byKey = new Map<string, FuelRow>();
  for (const f of files) for (const r of f.rows) if (!byKey.has(rowKey(r))) byKey.set(rowKey(r), r);
  return [...byKey.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.cents - b.cents));
}

/**
 * STO-13, STO-15: a row dated inside `range` becomes an empty line, so row numbers stay. A row has no time; it counts as noon UTC
 * of its date, which is that date anywhere in the US.
 */
export function cutCard(text: string, range: CutRange): { text: string; left: number; changed: boolean } | null {
  const spans: [number, number][] = [];
  const records = parseCsv(text, spans);
  const at = records?.[0]?.map((h) => h.trim()).indexOf('Date') ?? -1;
  if (records === null || at < 0) return null;
  let out = '', last = 0, left = 0, changed = false;
  records.forEach((rec, r) => {
    const day = r === 0 ? null : parseDate(rec[at] ?? '');
    if (day === null) return;
    const t = Date.parse(`${day}T12:00:00Z`);
    if (t >= range.to || t < range.from) { left++; return; }
    out += text.slice(last, spans[r]![0]);
    last = spans[r]![1];
    changed = true;
  });
  return { text: changed ? out + text.slice(last) : text, left, changed };
}

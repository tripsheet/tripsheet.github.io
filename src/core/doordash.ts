// DoorDash CSV importer and union of overlapping exports (design 0009).
// Pure: no DOM, network, storage, clock or randomness. Times are epoch ms UTC.
import { utcFromParts } from './time';
import type { CutRange } from './timeline';

const DAY_NS = 24 * 3_600_000 * 1_000_000;
const DELIVERED = 'Order Delivered';
const COLUMNS = ['ACTUAL_PICKUP_TIME', 'ACTUAL_DELIVERY_TIME', 'STORE_NAME', 'ORDER_STATUS'] as const;

// ---- Types (design 0009, section 4) ----
/** SRC-05: the file id (SHA-256 of the file) and the spreadsheet row, header = row 1. */
export interface DoorDashOrigin { readonly fileId: string; readonly row: number }
export type DoorDashWarningCode =
  | 'DD_NOT_CSV' | 'DD_MISSING_COLUMN'
  | 'DD_BAD_TIME' | 'DD_NOT_AFTER' | 'DD_OVER_24H'
  | 'DD_NOT_DELIVERED'
  | 'DD_EMPTY_STORE'
  | 'DD_NO_ORDERS';
export interface DoorDashWarning { readonly code: DoorDashWarningCode; readonly text: string; readonly origin?: DoorDashOrigin }

export interface Order {
  /** SRC-04 identity: pickup key | delivery key | store. */
  id: string;
  /** Trimmed STORE_NAME, never parsed (VEN-05). */
  store: string;
  pickup: number; delivery: number;
  /** SRC-03: ORDER_CREATED_TIME when parsable, else null (EVT-08 reads it). */
  created: number | null;
  origins: DoorDashOrigin[];
}
export interface DoorDashFile { fileId: string; orders: Order[]; warnings: DoorDashWarning[] }
export type DoorDashParse = { ok: true; file: DoorDashFile } | { ok: false; warning: DoorDashWarning };

// ---- CSV (RFC 4180) ----
/** Records of fields; null on an unclosed quote. A final empty line is not a record. */
export function parseCsv(text: string, spans?: [number, number][]): string[][] | null {
  const bom = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const s = text.slice(bom);
  let recStart = 0;
  const records: string[][] = [];
  let rec: string[] = [];
  let field = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === '"' && field === '') {
      // Quoted field: commas, newlines and doubled quotes inside.
      i++;
      for (;;) {
        if (i >= s.length) return null;
        if (s[i] === '"') {
          if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
          i++;
          break;
        }
        field += s[i++];
      }
      continue;
    }
    if (c === ',') { rec.push(field); field = ''; i++; continue; }
    if (c === '\n' || c === '\r') {
      rec.push(field); records.push(rec); rec = []; field = '';
      spans?.push([bom + recStart, bom + i]);
      i += c === '\r' && s[i + 1] === '\n' ? 2 : 1;
      recStart = i;
      continue;
    }
    field += c;
    i++;
  }
  if (field !== '' || rec.length > 0) { rec.push(field); records.push(rec); spans?.push([bom + recStart, bom + s.length]); }
  return records;
}

// ---- Time ----
const TIME_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?$/;
interface Stamp { ms: number; subMsNs: number; key: string }

/** SRC-03: `YYYY-MM-DD hh:mm:ss(.f{1,9})?` in UTC, range-checked; else null. */
function parseStamp(v: string): Stamp | null {
  const m = TIME_RE.exec(v.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, sec] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number];
  const base = utcFromParts(y, mo, d, h, mi, sec);
  if (base === null) return null;
  const frac = (m[7] ?? '').padEnd(9, '0');
  return {
    ms: base + Number(frac.slice(0, 3)),
    subMsNs: Number(frac.slice(3)),
    key: `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}.${frac}`,
  };
}
/** Delivery minus pickup in ns; exact up to well past 24 h, so the SRC-03 bounds compare at full precision. */
const diffNs = (a: Stamp, b: Stamp) => (b.ms - a.ms) * 1_000_000 + (b.subMsNs - a.subMsNs);

// ---- Parse one file ----
/** SRC-03, SRC-05: reads one DoorDash export into orders with typed warnings. */
export function parseDoorDash(fileId: string, text: string): DoorDashParse {
  const records = parseCsv(text);
  if (records === null || records.every((rec) => rec.every((c) => c.trim() === ''))) {
    return { ok: false, warning: { code: 'DD_NOT_CSV', text: 'The file is empty or not a CSV file (an unclosed quote).' } };
  }
  const header = records[0]!.map((h) => h.trim());
  const col: Record<string, number> = {};
  for (const name of COLUMNS) {
    const idx = header.indexOf(name);
    if (idx < 0) {
      return { ok: false, warning: { code: 'DD_MISSING_COLUMN', text: `The file has no ${name} column, so it is not a DoorDash export.` } };
    }
    col[name] = idx;
  }

  const createdCol = header.indexOf('ORDER_CREATED_TIME');
  const orders: Order[] = [];
  const warnings: DoorDashWarning[] = [];
  let notDelivered = 0;
  for (let r = 1; r < records.length; r++) {
    const rec = records[r]!;
    const origin: DoorDashOrigin = { fileId, row: r + 1 };
    if (rec.length === 1 && rec[0]!.trim() === '') continue; // blank line
    const cell = (name: (typeof COLUMNS)[number]) => rec[col[name]!] ?? '';
    // SRC-03: only `Order Delivered` rows.
    if (cell('ORDER_STATUS').trim() !== DELIVERED) { notDelivered++; continue; }
    const pickup = parseStamp(cell('ACTUAL_PICKUP_TIME'));
    const delivery = parseStamp(cell('ACTUAL_DELIVERY_TIME'));
    if (!pickup || !delivery) {
      warnings.push({ code: 'DD_BAD_TIME', text: `Row ${origin.row} skipped: the pickup or delivery time is missing or unreadable.`, origin });
      continue;
    }
    const gap = diffNs(pickup, delivery);
    if (gap <= 0) {
      warnings.push({ code: 'DD_NOT_AFTER', text: `Row ${origin.row} skipped: the delivery is not after the pickup.`, origin });
      continue;
    }
    if (gap > DAY_NS) {
      warnings.push({ code: 'DD_OVER_24H', text: `Row ${origin.row} skipped: the delivery is more than 24 hours after the pickup.`, origin });
      continue;
    }
    const store = cell('STORE_NAME').trim();
    if (store === '') {
      // SRC-03 does not list an empty store as a reason to skip: keep the order, say so (design 0009).
      warnings.push({ code: 'DD_EMPTY_STORE', text: `Row ${origin.row} has no store name; the order is kept without one.`, origin });
    }
    // SRC-03: the creation time is kept when parsable; missing or unparsable is null, with no warning.
    const created = createdCol < 0 ? null : (parseStamp(rec[createdCol] ?? '')?.ms ?? null);
    orders.push({ id: `${pickup.key}|${delivery.key}|${store}`, store, pickup: pickup.ms, delivery: delivery.ms, created, origins: [origin] });
  }
  if (notDelivered > 0) {
    warnings.push({ code: 'DD_NOT_DELIVERED', text: `${notDelivered} row(s) skipped: not Order Delivered.` });
  }
  if (orders.length === 0) {
    warnings.push({ code: 'DD_NO_ORDERS', text: 'The file has no delivered orders.' });
  }
  return { ok: true, file: { fileId, orders: collapse([orders]), warnings } };
}

/**
 * STO-13 (design 0041, 5.3), STO-15 (e): the text with every row read as an order delivered inside `range` made an empty line, so row
 * numbers (SRC-05) do not change; the rest is kept byte for byte. `left` counts the orders delivered outside it; null when the
 * text is not a DoorDash export.
 */
export function cutDoorDash(text: string, range: CutRange): { text: string; left: number; changed: boolean } | null {
  const spans: [number, number][] = [];
  const records = parseCsv(text, spans);
  if (records === null || records.length < 2) return null;
  const header = records[0]!.map((h) => h.trim());
  const status = header.indexOf('ORDER_STATUS'), del = header.indexOf('ACTUAL_DELIVERY_TIME');
  if (status < 0 || del < 0) return null;
  let out = '', last = 0, left = 0, changed = false;
  records.forEach((rec, r) => {
    if (r === 0) return;
    const t = rec[status]?.trim() === DELIVERED ? parseStamp(rec[del] ?? '') : null;
    if (t === null) return;
    if (t.ms >= range.to || t.ms < range.from) { left++; return; }
    out += text.slice(last, spans[r]![0]);
    last = spans[r]![1];
    changed = true;
  });
  return { text: changed ? out + text.slice(last) : text, left, changed };
}

// ---- Merge ----
/** SRC-04: identical orders (store, pickup, delivery at full precision) become one, keeping every origin. */
function collapse(groups: readonly (readonly Order[])[]): Order[] {
  const byId = new Map<string, Order>();
  for (const orders of groups) {
    for (const o of orders) {
      const seen = byId.get(o.id);
      if (seen) seen.origins.push(...o.origins);
      else byId.set(o.id, { ...o, origins: [...o.origins] });
    }
  }
  // The id starts with the fixed-width pickup and delivery keys, so it sorts by pickup, delivery, store.
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** SRC-07, SRC-04: the union of all files' orders by order identity; stacked orders stay separate. */
export function mergeDoorDash(files: readonly DoorDashFile[]): Order[] {
  // The same file imported twice (same SHA-256) changes nothing, not even the origins.
  const unique = [...new Map(files.map((f) => [f.fileId, f] as const)).values()];
  return collapse(unique.map((f) => f.orders));
}

/** Every pickup and delivery time, sorted: CrossCheck.orderEventTimes for SRC-07 (design 0008). */
export function orderEventTimes(orders: readonly Order[]): number[] {
  return orders.flatMap((o) => [o.pickup, o.delivery]).sort((a, b) => a - b);
}

/** One pickup or delivery moment of an order; `order` is Order.id (design 0011). */
export interface OrderEvent { time: number; kind: 'pickup' | 'delivery'; order: string }

/** Every pickup and delivery of the orders, in time order (a pickup before a delivery at equal times). */
export function orderEvents(orders: readonly Order[]): OrderEvent[] {
  const events: OrderEvent[] = orders.flatMap((o) => [
    { time: o.pickup, kind: 'pickup' as const, order: o.id },
    { time: o.delivery, kind: 'delivery' as const, order: o.id },
  ]);
  return events.sort((a, b) => a.time - b.time || (a.kind === b.kind ? 0 : a.kind === 'pickup' ? -1 : 1));
}

/** SRC-04: an order id is `pickupKey|deliveryKey|store`; the keys have no `|`, so the store is the rest. */
export function storeOf(orderId: string): string {
  const a = orderId.indexOf('|');
  const b = a < 0 ? -1 : orderId.indexOf('|', a + 1);
  return b < 0 ? '' : orderId.slice(b + 1);
}

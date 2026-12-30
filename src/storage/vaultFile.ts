// Vault export and import (design 0021; STO-05, STO-06, STO-08). Pure of the browser: takes sqlite-wasm databases.
import { MAX_VENUE_NAME } from '../core/candidates';
import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { CATEGORIES } from '../core/golden';
import { MAX_OFFSET_MS } from '../core/dashcam';
import { DROVE_RULES, KEPT_RULES, KEPT_CLOSES, ODOMETER_SOURCES } from '../core/items';
import { MAX_COORDINATES, MAX_ROAD_METERS } from '../core/road';
import { MAX_NOTE, MAX_VEHICLE_NAME, RESERVED_VEHICLE_WORDS, checkMiles, isId, isReadingInstant, isRealDate, isRefuelMiles, isSettingYear, readingsConflict } from '../core/vehicles';
import {
  ImportError, MSG_NEWER, MSG_NOT_VAULT, MSG_TOO_LARGE, damaged,
} from './importError';
import {
  ANSWER_KINDS, HISTORY_CUTOFF_KEY, MAX_INTERVAL_ANSWERS, MAX_TRIP_VEHICLE_ANSWERS, VAULT_MIGRATIONS, answerKey, markExported, migrateVault, readExportState, type AnswerKind,
} from './vault';

/** STO-05: the allowlist. A table joins it in the migration that creates it, with its three change triggers (STO-08). */
export const EXPORTED_TABLES: readonly { name: string; orderBy: string; omit: readonly string[] }[] = [
  { name: 'answer', orderBy: 'seq', omit: ['seq'] },
  { name: 'setting', orderBy: 'key', omit: [] },
  { name: 'history_fact', orderBy: 'seq', omit: ['seq'] }, // STO-13
];

/** REV-07: a trip answer keeps at most this many facts, none twice. */
export const MAX_KEPT_FACTS = 500;
/** STO-13: a seam lies in 1900 to 2100; a removal writes a few clock facts. */
const FACT_FIRST_MS = Date.UTC(1900, 0, 1), FACT_LAST_MS = Date.UTC(2100, 0, 1);
const MAX_CLOCK_FACTS = 1000;
/** STO-06: the latest time a date can hold, so the screen can always show it. */
const SAVED_LAST_MS = 8.64e15;
export const MAX_VAULT_JSON_BYTES = 16 * 1024 * 1024;
export const WEEK_MS = 7 * 24 * 3600 * 1000;
const FORMAT = 'tripsheet-vault';

const columnsOf = (db: Database, table: string): string[] =>
  db.selectObjects(`PRAGMA table_info("${table}")`).map((c) => c.name as string);

/** STO-05: the vault as one JSON string. It does not mark the vault exported: only the user's "Yes" does (STO-08, `confirmSaved`). */
export function exportVault(vault: Database, now: number): string {
  const schema = vault.selectValue('PRAGMA user_version') as number;
  const tables: Record<string, unknown[]> = {};
  for (const t of EXPORTED_TABLES) {
    const cols = columnsOf(vault, t.name).filter((c) => !t.omit.includes(c));
    tables[t.name] = vault.selectObjects(`SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM "${t.name}" ORDER BY "${t.orderBy}"`);
  }
  return JSON.stringify({ format: FORMAT, schema, exportedAt: now, tables });
}

/** STO-08: due when the vault changed and was never exported or was last exported 7 days ago or more. */
export function exportDue(changed: boolean, exportedAt: number | null, now: number): boolean {
  return changed && (exportedAt === null || now - exportedAt >= WEEK_MS);
}

// ---- STO-06: import ----
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const sameKeys = (o: Json, keys: readonly string[]): boolean => {
  const k = Object.keys(o);
  return k.length === keys.length && keys.every((x) => Object.hasOwn(o, x));
};
const hasOnly = (o: Json, required: readonly string[], optional: readonly string[] = []): boolean =>
  required.every((x) => Object.hasOwn(o, x)) && Object.keys(o).every((x) => required.includes(x) || optional.includes(x));

const int = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
// The 16 MB file limit bounds string sizes, so there is no per-string cap and every exportable vault round-trips.
const str = (v: unknown): v is string => typeof v === 'string';
const pos = (v: unknown): boolean =>
  isObject(v) && sameKeys(v, ['lat', 'lng']) && num(v.lat) && v.lat >= -90 && v.lat <= 90 && num(v.lng) && v.lng >= -180 && v.lng <= 180;
const range = (a: Json): boolean => int(a.start) && int(a.end) && (a.start as number) <= (a.end as number);
const meters = (v: unknown): boolean => num(v) && v >= 0 && v <= MAX_ROAD_METERS;
const oneOf = (v: unknown, list: readonly string[]): boolean => typeof v === 'string' && list.includes(v);

/** REV-07: kept facts are absent, or at most MAX_KEPT_FACTS distinct strings of the answer's fact kind. */
const DASHCAM_FACT = /^dashcam:[0-9a-f]{64}$/;
const keptOk = (v: unknown, fact: RegExp): boolean => v === undefined
  || (Array.isArray(v) && v.length <= MAX_KEPT_FACTS && new Set(v).size === v.length && v.every((f) => typeof f === 'string' && fact.test(f)));

/** CAN-07 (d), VEN-06 (design 0063): the picked place is absent, or a name and an OpenStreetMap id (null for a registry store), only on a CAN-07 answer. */
const venueOk = (v: unknown, allowed: boolean): boolean => v === undefined
  || (allowed && isObject(v) && sameKeys(v, ['name', 'id']) && str(v.name) && v.name.trim() !== '' && v.name.length <= MAX_VENUE_NAME
    && (v.id === null || (typeof v.id === 'string' && /^(node|way|relation)\/\d{1,16}$/.test(v.id))));

/** STO-06: the shape of each answer kind's core type (design 0021, Answer shapes), without the mark of STO-02. A new kind adds a line here. */
const KIND_SHAPES: Record<AnswerKind, (a: Json) => boolean> = {
  categories: (a) => hasOnly(a, ['start', 'end', 'category'], ['keptFacts', 'venue']) && range(a) && oneOf(a.category, CATEGORIES) && venueOk(a.venue, a.category === 'cancelled_order') && keptOk(a.keptFacts, /^order:./s),
  drives: (a) => hasOnly(a, ['start', 'end', 'answer'], ['keptFacts']) && range(a) && oneOf(a.answer, ['own_car', 'taxi', 'other']) && keptOk(a.keptFacts, DASHCAM_FACT),
  halts: (a) => sameKeys(a, ['start', 'end', 'position', 'answer']) && range(a) && pos(a.position) && oneOf(a.answer, ['traffic', 'stop']),
  stretches: (a) => sameKeys(a, ['start', 'end', 'fileId']) && range(a) && typeof a.fileId === 'string' && /^[0-9a-f]{64}$/.test(a.fileId),
  gas: (a) => hasOnly(a, ['start', 'end', 'position', 'placeId'], ['venue', 'tap']) && venueOk(a.venue, true) && (a.tap === undefined || (a.tap === true && a.start === a.end)) && range(a) && pos(a.position) && (a.placeId === null || str(a.placeId)),
  flexMarks: (a) => sameKeys(a, ['start', 'end']) && range(a),
  clock: (a) => sameKeys(a, ['epoch', 'lat', 'lng', 'offsetMs']) && num(a.epoch) && num(a.lat) && num(a.lng) && (a.offsetMs === null || (int(a.offsetMs) && Math.abs(a.offsetMs) <= MAX_OFFSET_MS)),
  notHome: (a) => pos(a),
  venues: (a) => sameKeys(a, ['store', 'position']) && str(a.store) && pos(a.position),
  labels: (a) => hasOnly(a, ['id', 'kind', 'name', 'center', 'radius'], ['until'])
    && str(a.id) && oneOf(a.kind, ['home', 'work', 'flex_station', 'other']) && str(a.name) && pos(a.center)
    && num(a.radius) && a.radius > 0 && (a.until === undefined || int(a.until)),
  kept: (a) => hasOnly(a, ['rule', 'start', 'end'], ['position', 'noStop', 'drove', 'waiting', 'cancelled', 'split', 'venue', 'meters', 'closes', 'unsure', 'missing']) && venueOk(a.venue, a.rule === 'CAN-07') && oneOf(a.rule, KEPT_RULES) && range(a) && (a.position === undefined || pos(a.position))
    && (a.noStop === undefined || (a.noStop === true && (a.rule === 'SEG-07' || a.rule === 'SEG-08') && a.position !== undefined)) // REV-08; designs 0048, 0071: "No, it was one drive" only on SEG-07 and SEG-08 with a position
    && (oneOf(a.rule, DROVE_RULES) ? a.position !== undefined && oneOf(a.drove, a.rule === 'SEG-09' ? ['car', 'other'] : ['car', 'other', 'none']) : a.drove === undefined) // design 0071: "did you drive?"
    && ((a.rule !== 'CAN-07' && a.rule !== 'LOC-04' && a.rule !== 'LOC-07') || a.position !== undefined) // designs 0050, 0062, 0065: such an answer is about a place, so it always has a position
    && (a.rule === 'LOC-08' ? a.position === undefined && (a.unsure === undefined || a.unsure === true) : a.unsure === undefined) // design 0075: about a stretch, not a place
    && (a.missing === undefined || (a.missing === true && a.rule === 'SEG-19')) && (a.rule !== 'SEG-19' || a.position !== undefined) // design 0085
    && (a.rule === 'DIST-04' ? meters(a.meters) && a.position === undefined : a.meters === undefined) // design 0073: the kept distance, only on DIST-04
    && (a.closes === undefined || (a.rule === 'DIST-04' && Array.isArray(a.closes) && a.closes.length > 0 && new Set(a.closes).size === a.closes.length && a.closes.every((r: unknown) => oneOf(r, KEPT_CLOSES)))) // design 0079: the questions a kept road map distance closes
    && (a.waiting === undefined || (a.waiting === true && a.rule === 'CAN-07' && a.position !== undefined)) // design 0050 Q2 (b): "Waiting for the next order" only on CAN-07 with a position
    && (a.cancelled === undefined || (a.cancelled === true && a.rule === 'CAN-07' && a.waiting === undefined)) // design 0070: "Cancelled order" with no drive in
    && (a.split === undefined || (typeof a.split === 'boolean' && a.rule === 'CAN-07' && a.waiting === undefined && a.cancelled === undefined)), // design 0082: what "Personal stop" did when it was given
  // Design 0032, STO-02: vehicle records keyed by their own id.
  vehicles: (a) => hasOnly(a, ['id', 'name', 'ownership', 'inService', 'line34', 'line35', 'line36'], ['refuelMiles']) && (a.refuelMiles === undefined || isRefuelMiles(a.refuelMiles))
    && isId(a.id) && !RESERVED_VEHICLE_WORDS.includes(a.id) && str(a.name) && a.name.trim().length >= 1 && a.name.length <= MAX_VEHICLE_NAME && oneOf(a.ownership, ['owned', 'rented'])
    && (a.inService === null || isRealDate(a.inService)) && [a.line34, a.line35, a.line36].every((l) => l === null || oneOf(l, ['yes', 'no'])),
  vehiclePeriods: (a) => sameKeys(a, ['id', 'vehicle', 'first', 'last']) && isId(a.id) && isId(a.vehicle) && isRealDate(a.first) && (a.last === null || isRealDate(a.last)),
  overlapDefaults: (a) => sameKeys(a, ['id', 'vehicle', 'first', 'last']) && isId(a.id) && isId(a.vehicle) && isRealDate(a.first) && (a.last === null || isRealDate(a.last)),
  // Design 0033, VEH-03 (a): `vehicle` may name a vehicle the file does not hold (the deleted-vehicle state round-trips).
  tripVehicles: (a) => hasOnly(a, ['start', 'end', 'vehicle'], ['keptFacts']) && range(a)
    && (oneOf(a.vehicle, RESERVED_VEHICLE_WORDS) || isId(a.vehicle))
    && keptOk(a.keptFacts, DASHCAM_FACT),
  // Design 0040, VEH-09: `vehicle` and the times may match no reading of the file (a stale answer round-trips).
  odometerIntervals: (a) => sameKeys(a, ['vehicle', 'from', 'to', 'answer']) && isId(a.vehicle) && isReadingInstant(a.from) && isReadingInstant(a.to)
    && (a.from as number) < (a.to as number) && oneOf(a.answer, ['explained', 'computed']),
  // Design 0004, DIST-09: bounded, so a crafted file cannot put an implausible distance into the log.
  roads: (a) => hasOnly(a, ['start', 'end', 'from', 'to', 'gaps', 'meters', 'replaced', 'cacheKey', 'fetchedAt', 'confidence', 'sent', 'ignored'], ['keep', 'counted', 'carry']) && (a.keep === undefined || a.keep === true)
    && (a.counted === undefined || (num(a.counted) && Math.abs(a.counted) <= MAX_ROAD_METERS)) // SEG-05 (issue #507)
    && (a.carry === undefined || (num(a.carry) && a.carry >= 0 && a.carry <= MAX_ROAD_METERS)) // SEG-05 (issue #487)
    && range(a) && pos(a.from) && pos(a.to) && Array.isArray(a.gaps) && a.gaps.length < MAX_COORDINATES && a.gaps.every((g: unknown) => isObject(g) && sameKeys(g, ['start', 'end']) && range(g))
    && meters(a.meters) && isObject(a.replaced) && sameKeys(a.replaced, ['meters', 'rules']) && meters(a.replaced.meters)
    && Array.isArray(a.replaced.rules) && a.replaced.rules.length <= 50 && a.replaced.rules.every((r: unknown) => typeof r === 'string' && /^[A-Z]{2,4}-\d{2}$/.test(r))
    && typeof a.cacheKey === 'string' && /^[0-9a-f]{64}$/.test(a.cacheKey) && int(a.fetchedAt) && a.fetchedAt >= 0
    && num(a.confidence) && a.confidence >= 0 && a.confidence <= 1
    && int(a.sent) && a.sent >= 2 && a.sent <= MAX_COORDINATES && int(a.ignored) && a.ignored >= 0 && a.ignored <= a.sent,
  odometer: (a) => sameKeys(a, ['id', 'vehicle', 'at', 'miles', 'source', 'note']) && isId(a.id) && isId(a.vehicle) && isReadingInstant(a.at)
    && checkMiles(a.miles) && oneOf(a.source, ODOMETER_SOURCES) && str(a.note) && a.note.length <= MAX_NOTE,
};

/** STO-02 (D-86 (4), design 0064, 4.3): the kinds a review item's offer can store, so the only ones that can follow the assistant's suggestion. */
export const SUGGESTED_KINDS: readonly AnswerKind[] = ['categories', 'drives', 'stretches', 'gas', 'flexMarks', 'clock', 'labels', 'notHome', 'kept', 'tripVehicles', 'odometerIntervals'];
/** The mark `suggested: true` is set aside and the kind's own check sees a copy without it; any other value is refused. */
const markable = (check: (a: Json) => boolean) => (a: Json): boolean => {
  if (!Object.hasOwn(a, 'suggested')) return check(a);
  const { suggested, ...rest } = a;
  return suggested === true && check(rest);
};
/** STO-06, STO-02: the check of every stored answer, for an import and for a save. */
export const SHAPES = Object.fromEntries(Object.entries(KIND_SHAPES).map(([kind, check]) =>
  [kind, SUGGESTED_KINDS.includes(kind as AnswerKind) ? markable(check) : check])) as typeof KIND_SHAPES;

const validTimeZone = (v: unknown): boolean => {
  if (typeof v !== 'string') return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: v }); return true; } catch { return false; }
};
/** OUT-12, OUT-13 (design 0032): the value check of a setting key, or null for a key this version does not know. */
function settingCheck(key: string): ((v: unknown) => boolean) | null {
  if (key === 'timeZone') return validTimeZone;
  if (key === HISTORY_CUTOFF_KEY) return historyCutoffOk;
  const yearOk = /^(?:homeOffice|acceptedOrders)\/(\d{4})$/.exec(key);
  if (yearOk !== null && !isSettingYear(Number(yearOk[1]))) return null; // OUT-12, OUT-13: the worker's year range
  if (/^homeOffice\/\d{4}$/.test(key)) {
    return (v) => isObject(v) && (sameKeys(v, ['on']) ? v.on === false : sameKeys(v, ['on', 'office']) && v.on === true && pos(v.office));
  }
  if (/^acceptedOrders\/\d{4}$/.test(key)) return (v) => isObject(v) && sameKeys(v, ['on']) && typeof v.on === 'boolean';
  return null;
}

/** STO-13: `date` a real January 1, `at` (the seam T) an integer not after that date's midnight in any zone, `removedAt` an integer. */
const historyCutoffOk = (v: unknown): boolean => {
  if (!isObject(v) || !sameKeys(v, ['date', 'at', 'removedAt']) || !str(v.date) || !int(v.at) || !int(v.removedAt)) return false;
  const m = /^(\d{4})-01-01$/.exec(v.date);
  return m !== null && isSettingYear(Number(m[1])) && isRealDate(v.date) && v.at <= Date.UTC(Number(m[1]), 0, 1) + 14 * 3_600_000 && v.at >= 0 && v.removedAt >= 0;
};

const fixKeyOk = (v: unknown): boolean => isObject(v) && sameKeys(v, ['epoch', 'lat', 'lng']) && num(v.epoch) && num(v.lat) && num(v.lng);
/** STO-13, STO-06: the shape of each `history_fact` kind (design 0041, section 4); a bad row refuses the whole file. */
const FACT_SHAPES: Record<'file' | 'pickup' | 'visit' | 'clock' | 'trip', (a: Json) => boolean> = {
  file: (a) => sameKeys(a, ['fileId', 'kind', 'fileName', 'at']) && str(a.fileId) && /^[0-9a-f]{64}$/.test(a.fileId) && oneOf(a.kind, ['timeline', 'doordash', 'dashcam', 'sms', 'card', 'gpay']) && str(a.fileName) && int(a.at),
  pickup: (a) => sameKeys(a, ['store', 'order', 'attach', 'stop', 'position', 'source', 'visitHome']) && str(a.store) && str(a.order)
    && oneOf(a.attach, ['EVT-01', 'EVT-02', 'EVT-03', 'EVT-07']) && isObject(a.stop) && sameKeys(a.stop, ['start', 'end']) && range(a.stop) && pos(a.position)
    && oneOf(a.source, ['dashcam_arrival', 'dashcam_fix', 'timeline_visit', 'timeline_activity', 'timeline_point', 'event_fix', 'interpolated', 'fuel_tap']) && typeof a.visitHome === 'boolean',
  visit: (a) => sameKeys(a, ['start', 'end', 'position', 'semanticType']) && range(a) && pos(a.position) && (a.semanticType === null || str(a.semanticType)),
  clock: (a) => sameKeys(a, ['key', 'lastKey', 'winningBinMs', 'anchors', 'lastDay']) && fixKeyOk(a.key) && fixKeyOk(a.lastKey) && num(a.winningBinMs) && int(a.lastDay)
    && Array.isArray(a.anchors) && a.anchors.length <= 100_000
    && a.anchors.every((x: unknown) => isObject(x) && sameKeys(x, ['atEpoch', 'offsetMs', 'votes', 'firstEpoch']) && num(x.atEpoch) && num(x.offsetMs) && int(x.votes) && num(x.firstEpoch)),
  trip: (a) => sameKeys(a, ['vehicle', 'start', 'miles', 'dashcam', 'business']) && isId(a.vehicle) && int(a.start) && num(a.miles) && a.miles >= 0
    && typeof a.dashcam === 'boolean' && typeof a.business === 'boolean',
};

/** STO-06 step 1: the size and UTF-8 checks, then the JSON. */
function parseVaultJson(bytes: Uint8Array): unknown {
  if (bytes.length > MAX_VAULT_JSON_BYTES) throw new ImportError(MSG_TOO_LARGE);
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new ImportError(MSG_NOT_VAULT); }
  try { return JSON.parse(text); } catch { throw new ImportError(MSG_NOT_VAULT); }
}

/**
 * STO-06 steps 1 to 5: an untrusted file into an in-memory database at the current schema, fully checked.
 * Nothing is written to the vault. The caller closes the returned database. Any refusal closes it here.
 */
export function loadVaultFile(sqlite3: Sqlite3Static, bytes: Uint8Array, now: number = Date.now()): Database {
  const file = parseVaultJson(bytes);
  if (!isObject(file) || file.format !== FORMAT) throw new ImportError(MSG_NOT_VAULT);
  if (!sameKeys(file, ['format', 'schema', 'exportedAt', 'tables'])) throw new ImportError(damaged('envelope: fields'));
  const schema = file.schema;
  if (!int(schema)) throw new ImportError(damaged('envelope: schema'));
  if (schema > VAULT_MIGRATIONS.length) throw new ImportError(MSG_NEWER);
  if (schema < 1) throw new ImportError(damaged('envelope: schema'));
  if (!int(file.exportedAt) || !isObject(file.tables)) throw new ImportError(damaged('envelope: fields'));
  const tables = file.tables;

  const temp = new sqlite3.oo1.DB(':memory:');
  try {
    migrateVault(temp, VAULT_MIGRATIONS.slice(0, schema));
    const existing = EXPORTED_TABLES.filter((t) => columnsOf(temp, t.name).length > 0);
    if (!sameKeys(tables, existing.map((t) => t.name))) throw new ImportError(damaged('tables'));
    for (const t of existing) {
      const rows = tables[t.name];
      if (!Array.isArray(rows)) throw new ImportError(damaged(`${t.name}: not a list`));
      const info = temp.selectObjects(`PRAGMA table_info("${t.name}")`).filter((c) => !t.omit.includes(c.name as string));
      const cols = info.map((c) => c.name as string);
      const textCols = new Set(info.filter((c) => c.type === 'TEXT').map((c) => c.name as string));
      rows.forEach((row: unknown, i) => {
        const at = `${t.name} ${i + 1}`;
        if (!isObject(row) || !sameKeys(row, cols)) throw new ImportError(damaged(`${at}: columns`));
        const values = cols.map((c) => row[c]);
        if (!values.every((v) => v === null || typeof v === 'string' || num(v))) throw new ImportError(damaged(`${at}: value type`));
        // A TEXT column holds a string; SQLite would otherwise store 5 as '5' and the row would pass as another kind.
        if (cols.some((c) => textCols.has(c) && typeof row[c] !== 'string')) throw new ImportError(damaged(`${at}: value type`));
        try {
          temp.exec({ sql: `INSERT INTO "${t.name}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, bind: values as (string | number | null)[] });
        } catch { throw new ImportError(damaged(`${at}: rejected by the table's constraints`)); }
      });
    }
    migrateVault(temp);
    checkRows(temp, now);
    return temp;
  } catch (e) {
    temp.close();
    throw e;
  }
}

/** STO-06 step 5: kind, shape, key; vehicle references and VEH-06; setting key and value. */
function checkRows(temp: Database, now: number): void {
  const rows = temp.selectObjects('SELECT kind, key, json, saved_at FROM answer ORDER BY seq');
  const vehicleIds = new Set<string>();
  const readings: { vehicle: string; at: number; miles: number; row: number }[] = [];
  const names = new Set<string>();
  let tripAnswers = 0, intervalAnswers = 0;
  rows.forEach((r, i) => {
    const at = `answer ${i + 1}`;
    const kind = r.kind as string;
    // An unknown kind may come from a newer app, which can add kinds without a migration (design 0020).
    if (!ANSWER_KINDS.has(kind)) throw new ImportError(MSG_NEWER);
    let value: unknown;
    try { value = JSON.parse(r.json as string); } catch { throw new ImportError(damaged(`${at}: its text is not JSON`)); }
    if (!isObject(value) || !SHAPES[kind as AnswerKind](value)) throw new ImportError(damaged(`${at}: its shape is wrong`));
    if (answerKey(kind as AnswerKind, value as never) !== r.key) throw new ImportError(damaged(`${at}: its key does not match its contents`));
    // STO-02: not checked against the clock: a file from a device whose clock runs ahead must still restore.
    if (r.saved_at !== null && !(int(r.saved_at) && r.saved_at >= 0 && r.saved_at <= SAVED_LAST_MS)) throw new ImportError(damaged(`${at}: the time it was saved is not valid`));
    if (kind === 'tripVehicles' && ++tripAnswers > MAX_TRIP_VEHICLE_ANSWERS) throw new ImportError(damaged(`${at}: more than ${MAX_TRIP_VEHICLE_ANSWERS} trip vehicle answers`));
    if (kind === 'odometerIntervals' && ++intervalAnswers > MAX_INTERVAL_ANSWERS) throw new ImportError(damaged(`${at}: more than ${MAX_INTERVAL_ANSWERS} odometer interval answers`));
    if (kind === 'vehicles') {
      vehicleIds.add(value.id as string);
      const name = (value.name as string).trim();
      if (names.has(name)) throw new ImportError(damaged(`${at}: another vehicle has the same name`)); // VEH-01
      names.add(name);
    }
  });
  // Design 0032: the references and orders of the vehicle records, in row order, after every row passed its own checks.
  rows.forEach((r, i) => {
    const kind = r.kind as string;
    if (kind !== 'vehiclePeriods' && kind !== 'overlapDefaults' && kind !== 'odometer') return;
    const at = `answer ${i + 1}`;
    const v = JSON.parse(r.json as string) as { vehicle: string; first?: string; last?: string | null; at?: number; miles?: number };
    if (!vehicleIds.has(v.vehicle)) throw new ImportError(damaged(`${at}: names no vehicle`));
    if (kind !== 'odometer' && v.last !== null && v.first! > v.last!) throw new ImportError(damaged(`${at}: its first day is after its last day`));
    if (kind === 'odometer') readings.push({ vehicle: v.vehicle, at: v.at!, miles: v.miles!, row: i + 1 });
  });
  const conflict = readingsConflict(readings); // VEH-06: one failure refuses the whole file
  if (conflict !== null) {
    const at = `answer ${readings[conflict.index]!.row}`;
    throw new ImportError(damaged(conflict.kind === 'same' ? `${at}: two readings at the same time (VEH-06)` : `${at}: odometer reading out of order (VEH-06)`));
  }
  // STO-13: each fact's shape, then the facts against each other (the seam T is stored in every `file` fact).
  const seams: number[] = [];
  let clocks = 0, others = 0;
  const starts: { at: string; start: number }[] = [];
  temp.selectObjects('SELECT kind, json FROM history_fact ORDER BY seq').forEach((r, i) => {
    const at = `history_fact ${i + 1}`;
    const shape = Object.hasOwn(FACT_SHAPES, r.kind as string) ? FACT_SHAPES[r.kind as keyof typeof FACT_SHAPES] : null;
    if (shape === null) throw new ImportError(damaged(`${at}: its kind is not known`));
    let value: unknown;
    try { value = JSON.parse(r.json as string); } catch { throw new ImportError(damaged(`${at}: its text is not JSON`)); }
    if (!isObject(value) || !shape(value)) throw new ImportError(damaged(`${at}: its shape is wrong`));
    const v = value as Record<string, unknown> & { stop?: { start: number } };
    switch (r.kind) {
      case 'file':
        if ((v.at as number) < FACT_FIRST_MS || (v.at as number) > FACT_LAST_MS) throw new ImportError(damaged(`${at}: its seam is out of range`));
        if (seams.length > 0 && (v.at as number) < seams[seams.length - 1]!) throw new ImportError(damaged(`${at}: its seam is before an earlier one`));
        seams.push(v.at as number);
        break;
      case 'clock': if (++clocks > MAX_CLOCK_FACTS) throw new ImportError(damaged(`${at}: more than ${MAX_CLOCK_FACTS} clock facts`)); others++; break;
      case 'pickup': others++; starts.push({ at, start: v.stop!.start }); break;
      case 'visit': others++; starts.push({ at, start: v.start as number }); break;
      case 'trip':
        others++; starts.push({ at, start: v.start as number });
        break;
    }
  });
  const seam = seams.length === 0 ? null : seams[seams.length - 1]!;
  if (seam === null && others > 0) throw new ImportError(damaged('history_fact: facts without a file fact'));
  for (const x of starts) if (x.start >= seam!) throw new ImportError(damaged(`${x.at}: it starts at or after the seam`));
  const cutoffRow = temp.selectValue("SELECT json FROM setting WHERE key = 'historyCutoff'") as string | undefined;
  if (cutoffRow !== undefined) {
    const c = JSON.parse(cutoffRow) as { at?: number };
    if (typeof c.at !== 'number' || seam === null) throw new ImportError(damaged('setting: a history cutoff without file facts'));
    if (c.at > now) throw new ImportError(damaged('setting: a history cutoff in the future'));
  }
  temp.selectObjects('SELECT key, json FROM setting ORDER BY key').forEach((r, i) => {
    const at = `setting ${i + 1}`;
    const check = settingCheck(r.key as string);
    if (check === null) throw new ImportError(MSG_NEWER);
    let value: unknown;
    try { value = JSON.parse(r.json as string); } catch { throw new ImportError(damaged(`${at}: its text is not JSON`)); }
    if (!check(value)) throw new ImportError(damaged(`${at}: its value is not valid`));
  });
}

/** What a vault or a file holds, for the confirmation (STO-06). */
export interface Holding { rawSources: number; answers: number; settings: number; /** STO-13: kept history facts. */ facts: number; /** STO-13: the history cutoff's date, when one is set. */ cutoff: string | null }
/** STO-06: sent instead of writing when the import would replace data and the user has not confirmed. */
export interface ImportConfirm {
  /** `true` for a backup restore, which also replaces raw sources. */
  sources: boolean;
  /** Backup only: local raw sources whose SHA-256 is not in the backup's manifest; the restore removes them. */
  missingFromBackup: number;
  file: Holding;
  here: Holding & { changedSinceExport: boolean; exportedAt: number | null };
}

const count = (db: Database, table: string): number => db.selectValue(`SELECT count(*) FROM "${table}"`) as number;
export const cutoffDate = (db: Database): string | null => {
  const j = db.selectValue("SELECT json FROM setting WHERE key = 'historyCutoff'") as string | undefined;
  return j === undefined ? null : (JSON.parse(j) as { date: string }).date;
};
const holding = (db: Database): Holding => ({ rawSources: 0, answers: count(db, 'answer'), settings: count(db, 'setting'), facts: count(db, 'history_fact'), cutoff: cutoffDate(db) });

/**
 * STO-06, STO-07: inside the write transaction, so it cannot race: null when the import may go on (nothing to
 * replace, or the user confirmed), otherwise what the file and this browser hold, and nothing is written.
 * `fileSources` is the backup's source SHA-256 list, null for a vault JSON (which leaves raw sources alone).
 */
export function needsConfirm(vault: Database, temp: Database, fileSources: string[] | null, replace: boolean): ImportConfirm | null {
  const sources = fileSources !== null;
  const here = { ...holding(vault), rawSources: count(vault, 'raw_source') };
  const holds = here.answers > 0 || here.settings > 0 || here.facts > 0 || (sources && here.rawSources > 0);
  if (replace || !holds) return null;
  const state = readExportState(vault);
  return { sources, file: { ...holding(temp), rawSources: fileSources?.length ?? 0 },
    missingFromBackup: fileSources === null ? 0 : (vault.selectValues('SELECT sha256 FROM raw_source') as string[]).filter((h) => !fileSources.includes(h)).length,
    here: { ...here, changedSinceExport: state.changed, exportedAt: state.exportedAt } };
}

/**
 * STO-06 step 6: replace the vault's answers and settings with the checked file's, in file order, written as the
 * app writes them, and mark the vault exported (it now equals a file the user holds). The caller runs this inside
 * one vault transaction, after `needsConfirm`.
 */
export function replaceVault(vault: Database, temp: Database, now: number): void {
  vault.exec('DELETE FROM answer; DELETE FROM setting; DELETE FROM history_fact');
  for (const r of temp.selectObjects('SELECT kind, key, json, saved_at FROM answer ORDER BY seq')) {
    vault.exec({ sql: 'INSERT INTO answer (kind, key, json, saved_at) VALUES (?, ?, ?, ?)', bind: [r.kind as string, r.key as string, JSON.stringify(JSON.parse(r.json as string)), r.saved_at as number | null] });
  }
  for (const r of temp.selectObjects('SELECT key, json FROM setting ORDER BY key')) {
    vault.exec({ sql: 'INSERT INTO setting (key, json) VALUES (?, ?)', bind: [r.key as string, JSON.stringify(JSON.parse(r.json as string))] });
  }
  for (const r of temp.selectObjects('SELECT kind, json FROM history_fact ORDER BY seq')) { // STO-13: the facts travel with the setting
    vault.exec({ sql: 'INSERT INTO history_fact (kind, json) VALUES (?, ?)', bind: [r.kind as string, JSON.stringify(JSON.parse(r.json as string))] });
  }
  markExported(vault, now);
}

/** The seam of the facts a vault holds (the latest in its `file` facts), or null. */
export const seamOf = (db: Database): number | null => {
  const v = db.selectValue("SELECT max(json_extract(json, '$.at')) FROM history_fact WHERE kind = 'file'");
  return typeof v === 'number' ? v : null;
};

/**
 * STO-06, STO-13 (h): a vault file cannot bring back raw sources, so it must not drop what stands in for the ones a removal cut.
 * A fixed text (the date is ours); null when the import may go on.
 */
export function historyLoss(vault: Database, temp: Database): string | null {
  const cut = vault.selectValue('SELECT count(*) FROM raw_source WHERE cut_before IS NOT NULL') as number;
  if (cut === 0) return null;
  const mine = seamOf(vault), theirs = seamOf(temp);
  if (theirs !== null && (mine === null || theirs >= mine)) return null;
  const zone = vault.selectValue("SELECT json FROM setting WHERE key = 'timeZone'") as string | undefined;
  const date = mine === null ? 'a removal' : new Intl.DateTimeFormat('en-CA', { timeZone: zone === undefined ? 'UTC' : (JSON.parse(zone) as string) }).format(mine);
  return `This vault file was made before you removed history older than ${date}. Importing it would lose what was kept from that history. Restore a full backup made after the removal, or the one offered before it.`;
}

/** STO-06: one vault transaction; the temp database is closed always. Returns the confirmation when one is needed. */
export function importVaultFile(vault: Database, temp: Database, now: number, replace: boolean): ImportConfirm | null {
  try {
    return vault.transaction(() => {
      const loss = historyLoss(vault, temp);
      if (loss !== null) throw new ImportError(loss);
      const confirm = needsConfirm(vault, temp, null, replace);
      if (confirm === null) replaceVault(vault, temp, now);
      return confirm;
    });
  } finally {
    temp.close();
  }
}

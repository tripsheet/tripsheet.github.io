// The vault and the raw sources (design 0020; STO-01, STO-02, STO-04). All vault SQL lives here.
// Pure of the browser: it takes a sqlite-wasm Database, so Node tests run it on ':memory:'.
import type { Database } from '@sqlite.org/sqlite-wasm';
import type { CategoryAnswer } from '../core/classify';
import type { ClockAnswer } from '../core/dashcam';
import type { LatLng } from '../core/geo';
import type { KeptAnswer, PipelineAnswers } from '../core/pipeline';
import type { GasYes, PlaceLabel } from '../core/places';
import type { RoadAnswer } from '../core/road';
import { localYearStart } from '../core/timelineCompact';
import { factRows, factsOf, type HistoryFactRow, type PreservedFacts } from '../core/history';
import type { DriveAnswer, HaltAnswer } from '../core/segment';
import type { StretchAnswer, TimeRange } from '../core/timeline';
import type { ManualVenue } from '../core/venues';
import type { IntervalAnswer, OdometerReading, OverlapDefault, TripVehicleAnswer, Vehicle, VehicleInput, VehiclePeriod } from '../core/vehicles';

/** STO-04: append only; never edit a step once merged. Step i takes the vault from version i to i + 1. */
export const VAULT_MIGRATIONS: readonly string[] = [
  `CREATE TABLE raw_source (
     id          INTEGER PRIMARY KEY,
     kind        TEXT    NOT NULL CHECK (kind IN ('timeline', 'doordash', 'dashcam', 'sms')),
     file_name   TEXT    NOT NULL,
     sha256      TEXT    NOT NULL UNIQUE CHECK (length(sha256) = 64),
     imported_at INTEGER NOT NULL,
     bytes       BLOB    NOT NULL
   ) STRICT;
   CREATE TABLE answer (
     seq  INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL,
     key  TEXT NOT NULL,
     json TEXT NOT NULL,
     UNIQUE (kind, key)
   ) STRICT;
   -- Settings only. API keys never go in this file: the vault is exported and backed up (D-31).
   CREATE TABLE setting (key TEXT PRIMARY KEY, json TEXT NOT NULL) STRICT;`,
  // STO-08: the change mark and the export time, kept by triggers so that no write path can miss a change.
  // Not exported (STO-05). A table that joins the export allowlist gets its three triggers in its own migration.
  `CREATE TABLE export_state (
     id          INTEGER PRIMARY KEY CHECK (id = 1),
     changed     INTEGER NOT NULL CHECK (changed IN (0, 1)),
     exported_at INTEGER
   ) STRICT;
   INSERT INTO export_state SELECT 1, EXISTS (SELECT 1 FROM answer) OR EXISTS (SELECT 1 FROM setting), NULL;
   CREATE TRIGGER answer_changed_insert AFTER INSERT ON answer BEGIN UPDATE export_state SET changed = 1; END;
   CREATE TRIGGER answer_changed_update AFTER UPDATE ON answer BEGIN UPDATE export_state SET changed = 1; END;
   CREATE TRIGGER answer_changed_delete AFTER DELETE ON answer BEGIN UPDATE export_state SET changed = 1; END;
   CREATE TRIGGER setting_changed_insert AFTER INSERT ON setting BEGIN UPDATE export_state SET changed = 1; END;
   CREATE TRIGGER setting_changed_update AFTER UPDATE ON setting BEGIN UPDATE export_state SET changed = 1; END;
   CREATE TRIGGER setting_changed_delete AFTER DELETE ON setting BEGIN UPDATE export_state SET changed = 1; END;`,
  // STO-12: how a row's bytes are stored and their uncompressed length. Existing rows are plain; the startup pass compresses them.
  `ALTER TABLE raw_source ADD COLUMN encoding TEXT NOT NULL DEFAULT 'none' CHECK (encoding IN ('none', 'gzip'));
   ALTER TABLE raw_source ADD COLUMN size INTEGER NOT NULL DEFAULT 0;
   UPDATE raw_source SET size = length(bytes);`,
  // STO-13 (design 0041): the instant a row was cut at (null: never cut), and the facts that stand for removed history. The facts
  // are vault data (the raw data they stand for is gone), exported with the vault (STO-05) and watched by STO-08's triggers.
  `ALTER TABLE raw_source ADD COLUMN cut_before INTEGER;
   CREATE TABLE history_fact (
     seq  INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL CHECK (kind IN ('file', 'pickup', 'visit', 'clock', 'trip')),
     json TEXT NOT NULL
   ) STRICT;
   CREATE TRIGGER history_fact_changed_insert AFTER INSERT ON history_fact BEGIN UPDATE export_state SET changed = 1; END;
   CREATE TRIGGER history_fact_changed_update AFTER UPDATE ON history_fact BEGIN UPDATE export_state SET changed = 1; END;
   CREATE TRIGGER history_fact_changed_delete AFTER DELETE ON history_fact BEGIN UPDATE export_state SET changed = 1; END;`,
  // STO-15 (design 0051): the ranges a cleanup cut out of a row, JSON `[[from, to], ...]` in epoch ms; null when never range-cut.
  'ALTER TABLE raw_source ADD COLUMN cut_ranges TEXT;',
  // NET-03, NET-04 (design 0055): the cache of service answers and the daily budget. Not exported (STO-05), no STO-08 triggers:
  // a cached answer is not a user change.
  `CREATE TABLE service_cache (
     key        TEXT    PRIMARY KEY CHECK (length(key) = 64),
     service    TEXT    NOT NULL,
     request    TEXT    NOT NULL,
     fetched_at INTEGER NOT NULL,
     answer     TEXT    NOT NULL
   ) STRICT;
   CREATE TABLE service_budget (
     service TEXT    NOT NULL,
     day     TEXT    NOT NULL,
     queries INTEGER NOT NULL,
     bytes   INTEGER NOT NULL,
     PRIMARY KEY (service, day)
   ) STRICT;`,
  // SRC-13, SRC-14 (design 0065): two new raw source kinds. SQLite cannot change a CHECK, so the table is made again, same columns.
  `CREATE TABLE raw_source_new (
     id          INTEGER PRIMARY KEY,
     kind        TEXT    NOT NULL CHECK (kind IN ('timeline', 'doordash', 'dashcam', 'sms', 'card', 'gpay')),
     file_name   TEXT    NOT NULL,
     sha256      TEXT    NOT NULL UNIQUE CHECK (length(sha256) = 64),
     imported_at INTEGER NOT NULL,
     bytes       BLOB    NOT NULL,
     encoding    TEXT    NOT NULL DEFAULT 'none' CHECK (encoding IN ('none', 'gzip')),
     size        INTEGER NOT NULL DEFAULT 0,
     cut_before  INTEGER,
     cut_ranges  TEXT
   ) STRICT;
   INSERT INTO raw_source_new SELECT id, kind, file_name, sha256, imported_at, bytes, encoding, size, cut_before, cut_ranges FROM raw_source;
   DROP TABLE raw_source;
   ALTER TABLE raw_source_new RENAME TO raw_source;`,
  // DIST-12 (design 0079): the road map, one row at most, and the routes found on it (null: none kept yet). Not exported (STO-05), no STO-08
  // triggers: it is a download, not a user change. A full backup holds it without the routes (STO-07).
  `CREATE TABLE road_map (
     id      INTEGER PRIMARY KEY CHECK (id = 1),
     sha256  TEXT    NOT NULL CHECK (length(sha256) = 64),
     release TEXT    NOT NULL,
     made_at INTEGER NOT NULL,
     area    TEXT    NOT NULL,
     bytes   BLOB    NOT NULL,
     routes  TEXT
   ) STRICT;`,
  // STO-02 (D-122): when the answer was last saved, epoch ms UTC; null for an answer saved before this column, whose time is unknown.
  'ALTER TABLE answer ADD COLUMN saved_at INTEGER;',
];

/** STO-04: bring the vault to the latest schema; a vault newer than this app is neither opened nor changed. */
export function migrateVault(db: Database, migrations: readonly string[] = VAULT_MIGRATIONS): void {
  const v = db.selectValue('PRAGMA user_version') as number;
  if (v > migrations.length) throw new Error('This data was saved by a newer version of Tripsheet. Reload the page to get the new version.');
  for (let i = v; i < migrations.length; i++) {
    // One transaction per step with its version, so a throw leaves the previous version.
    db.transaction(() => {
      db.exec(migrations[i]!);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    });
  }
}

// ---- NET-03, NET-04: service cache and budget (design 0055) ----
export interface ServiceCacheEntry { key: string; service: string; request: string; fetchedAt: number; answer: string }

/** NET-04: the cached answer for a key, or null. */
export function getServiceCache(db: Database, key: string): { answer: string; fetchedAt: number } | null {
  const r = db.selectObject('SELECT answer, fetched_at FROM service_cache WHERE key = ?', [key]);
  return r === undefined ? null : { answer: r.answer as string, fetchedAt: r.fetched_at as number };
}

/** NET-04: the cached answers of one service fetched after `after` (epoch ms), by the path sent. */
export const freshServiceAnswers = (db: Database, service: string, after: number): Map<string, string> =>
  new Map(db.selectObjects('SELECT request, answer FROM service_cache WHERE service = ? AND fetched_at > ?', [service, after]).map((r) => [r.request as string, r.answer as string]));

/** NET-04: store (or replace) one successful answer. */
export function putServiceCache(db: Database, e: ServiceCacheEntry): void {
  db.exec({ sql: 'INSERT OR REPLACE INTO service_cache (key, service, request, fetched_at, answer) VALUES (?, ?, ?, ?, ?)', bind: [e.key, e.service, e.request, e.fetchedAt, e.answer] });
}

/**
 * NET-03: add one query for `day` only while both counts are under the limits, and drop the service's rows of other days.
 * Returns `ok`, or which limit is used up.
 */
export function reserveServiceQuery(db: Database, service: string, day: string, maxQueries: number, maxBytes: number): 'ok' | 'queries' | 'bytes' {
  let verdict: 'ok' | 'queries' | 'bytes' = 'ok';
  db.transaction(() => {
    db.exec({ sql: 'DELETE FROM service_budget WHERE service = ? AND day <> ?', bind: [service, day] });
    db.exec({
      sql: `INSERT INTO service_budget (service, day, queries, bytes) SELECT ?1, ?2, 1, 0 WHERE ?3 > 0 AND ?4 > 0
            ON CONFLICT (service, day) DO UPDATE SET queries = queries + 1 WHERE queries < ?3 AND bytes < ?4`,
      bind: [service, day, maxQueries, maxBytes],
    });
    if (db.changes() === 1) return;
    const r = db.selectObject('SELECT queries, bytes FROM service_budget WHERE service = ? AND day = ?', [service, day]);
    verdict = r !== undefined && (r.queries as number) < maxQueries && (r.bytes as number) >= maxBytes ? 'bytes' : 'queries';
  });
  return verdict;
}

/** NET-03: add the bytes received by a reserved query. */
export function spendServiceBytes(db: Database, service: string, day: string, bytes: number): void {
  db.exec({ sql: 'UPDATE service_budget SET bytes = bytes + ? WHERE service = ? AND day = ?', bind: [bytes, service, day] });
}

// ---- DIST-12: the road map (design 0079, section 4) ----
/** `sha256` is of `bytes`, the packed map (core/roadMapPack.ts); `area` its 0.1 degree tiles; `routes` the kept routes as worker/roadMap.ts writes them. */
export interface RoadMapRow { sha256: string; release: string; madeAt: number; area: string[]; bytes: Uint8Array; routes: string | null }

/** Which map this is, for the inputs a run read (STO-16): its bytes, and what else of it a result shows. The kept routes change no result and do not count. */
export const roadMapId = (m: Pick<RoadMapRow, 'sha256' | 'release' | 'area'> | null): string | null => (m === null ? null : [m.sha256, m.release, ...m.area].join(' '));
/** The stored map without its bytes and routes, which are large. */
export function readRoadMapInfo(db: Database): Omit<RoadMapRow, 'bytes' | 'routes'> | null {
  const r = db.selectObject('SELECT sha256, release, made_at, area FROM road_map');
  return r === undefined ? null : { sha256: r.sha256 as string, release: r.release as string, madeAt: r.made_at as number, area: JSON.parse(r.area as string) as string[] };
}
export function readRoadMapId(db: Database): string | null {
  return roadMapId(readRoadMapInfo(db));
}

export function readRoadMap(db: Database): RoadMapRow | null {
  const r = db.selectObject('SELECT sha256, release, made_at, area, bytes, routes FROM road_map');
  return r === undefined ? null : { sha256: r.sha256 as string, release: r.release as string, madeAt: r.made_at as number, area: JSON.parse(r.area as string) as string[], bytes: r.bytes as Uint8Array, routes: r.routes as string | null };
}

/** Stores a checked map (storage/roadMap.ts) in place of the one before, with its routes. */
export function putRoadMap(db: Database, m: RoadMapRow): void {
  db.exec({ sql: 'INSERT OR REPLACE INTO road_map (id, sha256, release, made_at, area, bytes, routes) VALUES (1, ?, ?, ?, ?, ?, ?)', bind: [m.sha256, m.release, m.madeAt, JSON.stringify(m.area), m.bytes, m.routes] });
}

/** "Remove the road map": the next run gives every distance as without it. */
export function removeRoadMap(db: Database): void { db.exec('DELETE FROM road_map'); }

/** Keeps the routes a run used, only while the vault still holds the map it read. */
export function saveRoutes(db: Database, sha256: string, routes: string): void {
  db.exec({ sql: 'UPDATE road_map SET routes = ? WHERE sha256 = ?', bind: [routes, sha256] });
}

// ---- STO-01: raw sources ----
export type SourceKind = 'timeline' | 'doordash' | 'dashcam' | 'sms' | 'card' | 'gpay';
export type SourceEncoding = 'none' | 'gzip';
/** STO-12: `bytes` is the row as stored (gzip-compressed for `gzip`); `size` is the length of the stored bytes uncompressed. */
/** STO-13: `cutBefore` is the seam the row was cut at, or null when it never was. STO-15: `cutRanges` is the JSON text of the ranges cut out of it, or null. */
export interface RawSource { id: number; kind: SourceKind; fileName: string; sha256: string; importedAt: number; encoding: SourceEncoding; size: number; cutBefore: number | null; cutRanges: string | null; bytes: Uint8Array }
/** A raw source without its bytes: what recompute lists before reading the rows one by one (STO-11). */
export type RawSourceInfo = Omit<RawSource, 'bytes'>;

/**
 * STO-01: one row per file; a SHA-256 already stored is ignored, so its import order stays the first one's. Returns whether a row
 * was added. STO-12: `encoding` and `size` default to `none` and the bytes' length.
 */
export function addRawSource(db: Database, s: Omit<RawSource, 'id' | 'encoding' | 'size' | 'cutBefore' | 'cutRanges'> & { encoding?: SourceEncoding; size?: number; cutBefore?: number | null; cutRanges?: string | null }): boolean {
  db.exec({
    sql: 'INSERT OR IGNORE INTO raw_source (kind, file_name, sha256, imported_at, bytes, encoding, size, cut_before, cut_ranges) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    bind: [s.kind, s.fileName, s.sha256, s.importedAt, s.bytes, s.encoding ?? 'none', s.size ?? s.bytes.length, s.cutBefore ?? null, s.cutRanges ?? null],
  });
  return db.changes() === 1;
}

/** STO-01, SRC-11, STO-12: the one edit of a stored raw source: a version-1 Timeline copy gets its raw positions added in place (D-54). `gz` is the new copy compressed, `size` its length. */
export function replaceRawSourceBytes(db: Database, sha256: string, gz: Uint8Array, size: number): void {
  db.exec({ sql: "UPDATE raw_source SET bytes = ?, encoding = 'gzip', size = ? WHERE sha256 = ?", bind: [gz, size, sha256] });
}

const INFO = 'SELECT id, kind, file_name, sha256, imported_at, encoding, size, cut_before, cut_ranges FROM raw_source';
const toInfo = (r: Record<string, unknown>): RawSourceInfo => ({
  id: r.id as number, kind: r.kind as SourceKind, fileName: r.file_name as string, sha256: r.sha256 as string,
  importedAt: r.imported_at as number, encoding: r.encoding as SourceEncoding, size: r.size as number, cutBefore: (r.cut_before as number | null) ?? null,
  cutRanges: (r.cut_ranges as string | null) ?? null,
});

/** STO-01, STO-11: every raw source in import order (SRC-07) without its bytes; read each by id, so no statement stays open across an await. */
export function listRawSources(db: Database): RawSourceInfo[] {
  return db.selectObjects(`${INFO} ORDER BY imported_at, id`).map(toInfo);
}

/** STO-01, STO-12: one row's stored bytes by id, or null when it is gone. */
export function readRawSourceById(db: Database, id: number): RawSource | null {
  const r = db.selectObject(`SELECT id, kind, file_name, sha256, imported_at, encoding, size, cut_before, cut_ranges, bytes FROM raw_source WHERE id = ?`, [id]);
  return r === undefined ? null : { ...toInfo(r), bytes: r.bytes as Uint8Array };
}

/** STO-09: one raw source by file id, with its bytes, or null when none has this file id. */
export function readRawSource(db: Database, sha256: string): RawSource | null {
  const id = db.selectValue('SELECT id FROM raw_source WHERE sha256 = ?', [sha256]) as number | undefined;
  return id === undefined ? null : readRawSourceById(db, id);
}

/**
 * STO-09 (D-55), STO-12: in one vault transaction, delete the superseded files and replace the bytes of the trimmed ones (each row
 * keeps its id, name, file id, import time and order); the only code that removes or cuts a raw source besides a restore.
 */
export function supersedeRawSources(
  db: Database, removed: readonly string[], trimmed: readonly { sha256: string; bytes: Uint8Array; size: number }[],
  /** STO-13 (f): dashcam files cut or removed at the history cutoff, in the same transaction. */
  atCutoff: { removed: readonly string[]; cut: readonly { sha256: string; bytes: Uint8Array; size: number; cutBefore: number }[] } = { removed: [], cut: [] },
): void {
  db.transaction(() => {
    for (const sha256 of [...removed, ...atCutoff.removed]) db.exec({ sql: 'DELETE FROM raw_source WHERE sha256 = ?', bind: [sha256] });
    for (const t of trimmed) replaceRawSourceBytes(db, t.sha256, t.bytes, t.size);
    for (const c of atCutoff.cut) refillRawSource(db, c.sha256, c.bytes, c.size, c.cutBefore, true);
  });
}

// ---- STO-13: history cutoff and preserved facts ----
export const HISTORY_CUTOFF_KEY = 'historyCutoff';
/** STO-13: `date` is K (a January 1, local), `at` the seam T in epoch ms, `removedAt` the time of the removal. */
export interface HistoryCutoff { date: string; at: number; removedAt: number }

export function readHistoryCutoff(db: Database): HistoryCutoff | null {
  const j = db.selectValue('SELECT json FROM setting WHERE key = ?', [HISTORY_CUTOFF_KEY]) as string | undefined;
  return j === undefined ? null : (JSON.parse(j) as HistoryCutoff);
}

/** STO-13: the cutoff setting's date as local midnight in the vault's zone (the date keeps, the zone may change); null when none. */
export function cutoffMs(inputs: { cutoff: HistoryCutoff | null; timeZone: string }): number | null {
  return inputs.cutoff === null ? null : localYearStart(Number(inputs.cutoff.date.slice(0, 4)), inputs.timeZone).ms;
}

/** STO-13 (g): a reset deletes the setting only; the facts and their seam stay (design 0041, Q1 option b). */
export function resetHistoryCutoff(db: Database): void {
  db.exec({ sql: 'DELETE FROM setting WHERE key = ?', bind: [HISTORY_CUTOFF_KEY] });
}

/** STO-13: the preserved facts, or null when no removal ever wrote any. */
export function readPreservedFacts(db: Database): PreservedFacts | null {
  return factsOf(db.selectObjects('SELECT kind, json FROM history_fact ORDER BY seq').map((r) => ({ kind: r.kind as HistoryFactRow['kind'], json: r.json as string })));
}

/**
 * STO-13 (e): the one vault transaction of a removal: delete the removed rows, replace the cut rows' bytes (each keeps its id, name,
 * file id, import time and order) and set `cut_before`, write the setting, and replace the facts. Any throw changes nothing.
 */
export function commitHistoryRemoval(
  db: Database,
  c: { removed: readonly string[]; cut: readonly { sha256: string; bytes: Uint8Array; size: number; cutBefore: number }[]; cutoff: HistoryCutoff; facts: PreservedFacts },
): void {
  db.transaction(() => {
    for (const sha256 of c.removed) db.exec({ sql: 'DELETE FROM raw_source WHERE sha256 = ?', bind: [sha256] });
    for (const t of c.cut) {
      db.exec({ sql: "UPDATE raw_source SET bytes = ?, encoding = 'gzip', size = ?, cut_before = ? WHERE sha256 = ?", bind: [t.bytes, t.size, t.cutBefore, t.sha256] });
    }
    db.exec({ sql: 'INSERT OR REPLACE INTO setting (key, json) VALUES (?, ?)', bind: [HISTORY_CUTOFF_KEY, JSON.stringify(c.cutoff)] });
    db.exec('DELETE FROM history_fact');
    for (const r of factRows(c.facts)) db.exec({ sql: 'INSERT INTO history_fact (kind, json) VALUES (?, ?)', bind: [r.kind, r.json] });
  });
}

/**
 * STO-15: the one vault transaction of a cleanup. Delete the removed raw sources (file id), replace the cut rows' bytes and `cut_ranges`
 * (each keeps its id, name, file id, import time and order), delete the odometer readings (id) and the interval answers (key), and, for
 * `facts`, delete every history fact and record each `cut_before` as the cut range `[0, cut_before]` in `ranges`. Any throw changes nothing.
 */
export function commitCleanup(
  db: Database,
  c: {
    removed: readonly string[]; cut?: readonly { sha256: string; bytes: Uint8Array; size: number; ranges: string }[];
    readings?: readonly string[]; intervals?: readonly string[];
    /** The `cut_ranges` of the rows that held a `cut_before` (null: no range to record), by file id, when the facts go (STO-15 g). */
    facts?: readonly { sha256: string; ranges: string | null }[] | null;
  },
): void {
  db.transaction(() => {
    for (const sha256 of c.removed) db.exec({ sql: 'DELETE FROM raw_source WHERE sha256 = ?', bind: [sha256] });
    for (const t of c.cut ?? []) db.exec({ sql: "UPDATE raw_source SET bytes = ?, encoding = 'gzip', size = ?, cut_ranges = ? WHERE sha256 = ?", bind: [t.bytes, t.size, t.ranges, t.sha256] });
    for (const id of c.readings ?? []) deleteAnswer(db, 'odometer', id);
    for (const key of c.intervals ?? []) deleteAnswer(db, 'odometerIntervals', key);
    if (c.facts !== undefined && c.facts !== null) {
      db.exec('DELETE FROM history_fact');
      for (const f of c.facts) db.exec({ sql: 'UPDATE raw_source SET cut_ranges = ?, cut_before = NULL WHERE sha256 = ?', bind: [f.ranges, f.sha256] });
    }
  });
}

/**
 * STO-13 (f), STO-15: a cut row refilled in place from a new read (same id, name, import time and order). `cutBefore` null: no longer cut.
 * A new read holds the whole file from its start, so the row's `cut_ranges` are cleared, unless `keepRanges`: the cut is of the stored
 * text itself (STO-13 (f) after a run), which still has its holes.
 */
export function refillRawSource(db: Database, sha256: string, gz: Uint8Array, size: number, cutBefore: number | null, keepRanges = false): void {
  db.exec({ sql: `UPDATE raw_source SET bytes = ?, encoding = 'gzip', size = ?, cut_before = ?${keepRanges ? '' : ', cut_ranges = NULL'} WHERE sha256 = ?`, bind: [gz, size, cutBefore, sha256] });
}

// ---- STO-02: answers ----
/** Answer kinds and their core types (design 0020, section 4). A new kind is a new line here, no migration. */
export interface AnswerTypes {
  categories: CategoryAnswer; drives: DriveAnswer; halts: HaltAnswer; stretches: StretchAnswer; gas: GasYes;
  flexMarks: TimeRange; clock: ClockAnswer; notHome: LatLng; venues: ManualVenue; labels: PlaceLabel;
  kept: KeptAnswer;
  // Design 0032: vehicle records are answer rows keyed by their own id (STO-02).
  vehicles: Vehicle; vehiclePeriods: VehiclePeriod; overlapDefaults: OverlapDefault; odometer: OdometerReading;
  // Design 0033: VEH-03 (a), keyed by the range of the item answered.
  tripVehicles: TripVehicleAnswer;
  // Design 0040: VEH-09, keyed by the vehicle and both reading times.
  odometerIntervals: IntervalAnswer;
  // Design 0004: DIST-09, keyed by the range of the trip it was accepted for.
  roads: RoadAnswer;
}
export type AnswerKind = keyof AnswerTypes;
/** STO-02: an answer whose kind tells the type of its value. */
export type Answer<K extends AnswerKind = AnswerKind> = { [P in K]: { kind: P; value: AnswerTypes[P] } }[K];
/** STO-02: a row that passed the shape check of its kind (SHAPES, src/storage/vaultFile.ts), or an offer the app built, as a typed answer. Checks nothing itself. */
export const typed = (row: { kind: AnswerKind; value: unknown }): Answer => row as Answer;
export const ofKind = <K extends AnswerKind>(answers: readonly Answer[], kind: K): Answer<K>[] => answers.filter((a) => a.kind === kind) as Answer<K>[];
export const ANSWER_KINDS: ReadonlySet<string> = new Set<AnswerKind>([
  'categories', 'drives', 'halts', 'stretches', 'gas', 'flexMarks', 'clock', 'notHome', 'venues', 'labels', 'kept',
  'vehicles', 'vehiclePeriods', 'overlapDefaults', 'odometer', 'tripVehicles', 'odometerIntervals', 'roads',
]);

/** STO-16: the kinds the pipeline reads (every kind but the odometer readings and interval answers, which only the report reads). */
export const PIPELINE_ANSWER_KINDS: readonly AnswerKind[] = [...ANSWER_KINDS].filter((k) => k !== 'odometer' && k !== 'odometerIntervals') as AnswerKind[];

/** STO-16: every answer row of a pipeline kind in save order, as kind, key and the stored text (what STO-03's `applied` records). */
export function readPipelineRows(db: Database): [string, string, string][] {
  return db.selectObjects('SELECT kind, key, json FROM answer ORDER BY seq')
    .filter((r) => (PIPELINE_ANSWER_KINDS as readonly string[]).includes(r.kind as string))
    .map((r) => [r.kind as string, r.key as string, r.json as string]);
}

/** STO-02: the source facts of an answer joined by '/'; never a computed ID or index. */
export function answerKey<K extends AnswerKind>(kind: K, a: AnswerTypes[K]): string {
  const parts = ((): (string | number)[] => {
    switch (kind) {
      case 'categories': case 'drives': case 'halts': case 'stretches': case 'gas': case 'flexMarks': case 'tripVehicles': case 'roads': {
        const r = a as TimeRange; return [r.start, r.end];
      }
      case 'clock': { const c = a as ClockAnswer; return [c.epoch, c.lat, c.lng]; }
      case 'notHome': { const p = a as LatLng; return [p.lat, p.lng]; }
      case 'venues': { const v = a as ManualVenue; return [v.store]; } // VEN-07: one manual position per store, so a moved venue replaces the old one
      case 'labels': return [(a as PlaceLabel).id];
      case 'vehicles': case 'vehiclePeriods': case 'overlapDefaults': case 'odometer': return [(a as { id: string }).id]; // STO-02, design 0032
      case 'odometerIntervals': { const i = a as IntervalAnswer; return [i.vehicle, i.from, i.to]; } // VEH-09, design 0040: times, not reading ids
      case 'kept': { const k = a as KeptAnswer; return [k.rule, k.start, k.end, ...(k.position ? [k.position.lat, k.position.lng] : [])]; } // REV-08
    }
    throw new Error(`unknown answer kind ${String(kind)}`);
  })();
  return parts.map(String).join('/');
}

/** VEH-03 (a): at most this many trip vehicle answers; the worker and the vault import both refuse more. */
export const MAX_TRIP_VEHICLE_ANSWERS = 10_000;
/** STO-06: the most `odometerIntervals` rows an import accepts. */
export const MAX_INTERVAL_ANSWERS = 10_000;

/** STO-02: the same kind and key replaces the earlier answer and takes a new, larger seq. `now` is kept as the time it was saved. */
export function putAnswer<K extends AnswerKind>(db: Database, kind: K, answer: AnswerTypes[K], now: number = Date.now()): void {
  db.exec({
    sql: 'INSERT OR REPLACE INTO answer (kind, key, json, saved_at) VALUES (?, ?, ?, ?)',
    bind: [kind, answerKey(kind, answer), JSON.stringify(answer), now],
  });
}

/** STO-02: change the json of a stored row in place, keeping its seq (REV-07 Keep must not reorder answers); the user pressed a button, so it counts as saved now. Returns whether the row existed. */
export function updateAnswer<K extends AnswerKind>(db: Database, kind: K, answer: AnswerTypes[K], now: number = Date.now()): boolean {
  db.exec({ sql: 'UPDATE answer SET json = ?, saved_at = ? WHERE kind = ? AND key = ?', bind: [JSON.stringify(answer), now, kind, answerKey(kind, answer)] });
  return db.changes() === 1;
}

/** REV-05: undo. Removing a row that is not there is not an error. */
export function deleteAnswer(db: Database, kind: AnswerKind, key: string): void {
  db.exec({ sql: 'DELETE FROM answer WHERE kind = ? AND key = ?', bind: [kind, key] });
}

/** `savedAt`: when it was last saved, epoch ms UTC; absent when unknown (STO-02). */
export interface StoredRow { kind: AnswerKind; key: string; value: unknown; savedAt?: number }
/** REV-05: the stored answers of the given kinds, newest first (the screen's "Your answers"). */
export function readAnswers(db: Database, kinds: readonly AnswerKind[]): StoredRow[] {
  return db.selectObjects('SELECT kind, key, json, saved_at FROM answer ORDER BY seq DESC')
    .filter((r) => kinds.includes(r.kind as AnswerKind))
    .map((r) => ({ kind: r.kind as AnswerKind, key: r.key as string, value: JSON.parse(r.json as string) as unknown, ...(r.saved_at === null ? {} : { savedAt: r.saved_at as number }) }));
}

/** SRC-07: the names and import times of the stored files, by SHA-256; the bytes stay in the database. */
export function readSourceNames(db: Database): Map<string, { fileName: string; importedAt: number }> {
  return new Map(db.selectObjects('SELECT sha256, file_name, imported_at FROM raw_source').map((r) =>
    [r.sha256 as string, { fileName: r.file_name as string, importedAt: r.imported_at as number }]));
}

export const DEFAULT_TIME_ZONE = 'America/New_York';

export interface VaultInputs {
  answers: PipelineAnswers; labels: PlaceLabel[]; flexMarks: TimeRange[]; timeZone: string;
  /** VEH-01 to VEH-04: each list in save order, latest last. Odometer readings are not pipeline input. */
  vehicles: VehicleInput;
  /** STO-13: what stands for removed history, and the cutoff setting (null after a reset; the facts stay). */
  preserved: PreservedFacts | null; cutoff: HistoryCutoff | null;
}

/** STO-02: every kind in save order, latest last. */
export function readVaultInputs(db: Database): VaultInputs {
  // A Map and the known kinds only: a crafted kind such as __proto__ must not reach the pipeline.
  const by = new Map<string, unknown[]>();
  for (const r of db.selectObjects('SELECT kind, json FROM answer ORDER BY seq')) {
    const kind = r.kind as string;
    if (!ANSWER_KINDS.has(kind)) continue;
    const list = by.get(kind) ?? [];
    list.push(JSON.parse(r.json as string));
    by.set(kind, list);
  }
  const of = <K extends AnswerKind>(k: K): AnswerTypes[K][] => (by.get(k) ?? []) as AnswerTypes[K][];
  const tz = db.selectValue("SELECT json FROM setting WHERE key = 'timeZone'") as string | undefined;
  let cached: { value: PreservedFacts | null } | undefined;
  return {
    answers: {
      clock: of('clock'), stretches: of('stretches'), notHome: of('notHome'), drives: of('drives'),
      halts: of('halts'), venues: of('venues'), gas: of('gas'), categories: of('categories'), kept: of('kept'), tripVehicles: of('tripVehicles'), roads: of('roads'),
    },
    labels: of('labels'), flexMarks: of('flexMarks'),
    vehicles: { vehicles: of('vehicles'), periods: of('vehiclePeriods'), defaults: of('overlapDefaults') },
    timeZone: tz === undefined ? DEFAULT_TIME_ZONE : (JSON.parse(tz) as string),
    // STO-13: the facts can be many rows; most callers only want the zone or the answers, so they are read on first use.
    get preserved(): PreservedFacts | null { return (cached ??= { value: readPreservedFacts(db) }).value; },
    cutoff: readHistoryCutoff(db),
  };
}

/**
 * VEH-01, STO-02: delete a vehicle with its in-use periods, odometer readings and overlap defaults, in one vault
 * transaction (design 0032, 5.2). Returns how many of each were deleted.
 */
export function deleteVehicle(db: Database, id: string): { periods: number; readings: number } {
  return db.transaction(() => {
    const gone = (kind: AnswerKind): number => {
      db.exec({ sql: 'DELETE FROM answer WHERE kind = ? AND json_extract(json, \'$.vehicle\') = ?', bind: [kind, id] });
      return db.changes();
    };
    const periods = gone('vehiclePeriods');
    const readings = gone('odometer');
    gone('overlapDefaults');
    deleteAnswer(db, 'vehicles', id);
    return { periods, readings };
  });
}

// ---- OUT-12, OUT-13: per-year settings ----
/** OUT-12: "yes" carries the picked home's position. */
export type HomeOfficeSetting = { on: false } | { on: true; office: LatLng };
export interface SettingTypes { homeOffice: HomeOfficeSetting; acceptedOrders: { on: boolean } }
export const yearKey = (name: keyof SettingTypes, year: number): string => `${name}/${year}`;

/** Every stored value of one per-year setting, by year. */
export function readYearSettings<K extends keyof SettingTypes>(db: Database, name: K): Map<number, SettingTypes[K]> {
  const out = new Map<number, SettingTypes[K]>();
  for (const r of db.selectObjects('SELECT key, json FROM setting WHERE key LIKE ?', [`${name}/%`])) {
    out.set(Number((r.key as string).slice(name.length + 1)), JSON.parse(r.json as string) as SettingTypes[K]);
  }
  return out;
}

export function putYearSetting<K extends keyof SettingTypes>(db: Database, name: K, year: number, value: SettingTypes[K]): void {
  db.exec({ sql: 'INSERT OR REPLACE INTO setting (key, json) VALUES (?, ?)', bind: [yearKey(name, year), JSON.stringify(value)] });
}

// ---- STO-08: export state ----
export interface ExportState { changed: boolean; exportedAt: number | null }

/** STO-08: whether an allowlisted table changed since the last export, and when that was. */
export function readExportState(db: Database): ExportState {
  const r = db.selectObject('SELECT changed, exported_at FROM export_state WHERE id = 1');
  return { changed: r?.changed === 1, exportedAt: (r?.exported_at as number | null | undefined) ?? null };
}

/** STO-08: an import or a restore clears the mark and sets the time. */
export function markExported(db: Database, now: number): void {
  db.exec({ sql: 'UPDATE export_state SET changed = 0, exported_at = ? WHERE id = 1', bind: [now] });
}

/** STO-08: a file made at `at` was saved. The mark goes only when the vault still is what it holds (`same`); the time never goes back. */
export function markSaved(db: Database, at: number, same: boolean): void {
  db.exec({ sql: `UPDATE export_state SET ${same ? 'changed = 0, ' : ''}exported_at = max(coalesce(exported_at, ?1), ?1) WHERE id = 1`, bind: [at] });
}

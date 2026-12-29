// The working DB (design 0020; STO-03): disposable, rebuilt whole, no migrations.
import type { Database } from '@sqlite.org/sqlite-wasm';
import type { DashcamSummary } from '../core/dashcam';
import { gasStops } from '../core/gas';
import type { PipelineResult } from '../core/pipeline';
import type { RoadPlan } from '../core/road';
import type { Item } from '../core/segment';

/** STO-01: a stored file the current parser rejected, left out of the run. */
export interface RejectedSource { sha256: string; fileName: string; reason: string }

/** STO-03 (design 0026): a trip's map track, one piece per source (`map`: the way on the road map, DIST-12); points are [lat, lng].
 *  `google` stands beside a `map` piece and is drawn only when asked for (DIST-07 h): the line without the road map, and in `dots` every recorded point. */
export interface TrackPiece { source: 'dashcam' | 'timeline' | 'line' | 'map' | 'google'; points: [number, number][]; dots?: [number, number][] }

const WORK_SCHEMA = `
  CREATE TABLE meta   (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE item   (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL,
                       start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, json TEXT NOT NULL) STRICT;
  CREATE TABLE output (name TEXT PRIMARY KEY, json TEXT NOT NULL) STRICT;
  CREATE TABLE track  (seq INTEGER PRIMARY KEY, json TEXT NOT NULL) STRICT;
  CREATE TABLE road   (seq INTEGER PRIMARY KEY, json TEXT NOT NULL) STRICT;`; // seq of a trip item (STO-03); road: its DIST-09 plan

/** STO-03 (design 0060): one answer row the run read, as kind, key and the vault's stored text. */
export type AppliedRow = [kind: string, key: string, json: string];
/** STO-03, STO-16: what the run read from the vault: the SHA-256 of the JSON of its `given` and `answers`, and the answer rows of pipeline kinds. */
export interface InputsRecord { inputs: string; applied: AppliedRow[] }

/** STO-03: the rows of a run as the JSON strings a working DB holds, so a worker can build them and the storage worker only writes them (design 0060). */
export interface SerializedWork {
  items: [seq: number, kind: string, start: number, end: number, json: string][];
  tracks: [seq: number, json: string][];
  roads: [seq: number, json: string][];
  outputs: [name: string, json: string][];
  meta: [key: string, value: string][];
}

/** DIST-07 h: the way a drive took on the road map is its track; the item does not hold it a second time. */
function itemJson(it: Item): string {
  if (it.kind !== 'trip' || !it.distance?.map?.way) return JSON.stringify(it);
  const { way: _way, ...map } = it.distance.map;
  return JSON.stringify({ ...it, distance: { ...it.distance, map } });
}

/**
 * STO-03: the strings of every table of a run, exactly as writeRows stores them (the same bytes whichever worker builds them). `record`
 * is STO-16's record of the vault inputs the run read; without it the working DB counts as having no such record.
 */
export function serializeWork(result: PipelineResult, rejected: readonly RejectedSource[], version: number, now: number, sources: readonly string[], tracks: ReadonlyMap<number, TrackPiece[]>, roads: ReadonlyMap<number, RoadPlan> = new Map(), record?: InputsRecord): SerializedWork {
  // STO-03, DIST-11: `facts.track` is derived from `points` and `positions`; storing it would double the stored points.
  // `positions` and `droppedPositions` grow with every monthly export and are rebuilt from the vault; nothing reads them back.
  const { items, ...rest } = result;
  const outputs: Record<string, unknown> = { ...rest };
  if (rest.facts) { const { track: _track, positions: _positions, droppedPositions: _dropped, ...facts } = rest.facts; outputs.facts = facts; }
  // STO-03 (issue #267): every dashcam fix is in the raw files; the periods are stored without them (192 MB of JSON on a full history).
  if (rest.dashcam) outputs.dashcam = { ...rest.dashcam, periods: rest.dashcam.periods.map(({ fixes: _f, droppedFixes: _d, ...p }) => p) } satisfies DashcamSummary;
  outputs.gasStops = gasStops(items, rest.timeline?.unattached ?? [], rest.facts?.visits ?? [], rest.fuelPayments ?? []); // LOC-04 b (design 0062), LOC-07 (design 0065)
  const out: [string, string][] = Object.entries({ ...outputs, rejected }).map(([name, value]) => [name, JSON.stringify(value)]);
  const meta: [string, string][] = [['pipeline_version', String(version)], ['computed_at', String(now)], ['sources', sources.join(',')]];
  if (record !== undefined) { out.push([APPLIED, JSON.stringify(record.applied)]); meta.push([INPUTS, record.inputs]); }
  return {
    // SEG-01: rows in timeline order, seq from 0.
    items: items.map((it, seq) => [seq, it.kind, it.start, it.end, itemJson(it)]),
    tracks: [...tracks].map(([seq, pieces]) => [seq, JSON.stringify(pieces)]),
    roads: [...roads].map(([seq, plan]) => [seq, JSON.stringify(plan)]),
    outputs: out, meta,
  };
}

const INPUTS = 'inputs', APPLIED = 'applied';

/**
 * STO-03: drop every table, create the schema, write the rows, and the version and time last, all in
 * one transaction; a throw (or a killed tab) leaves the previous run.
 */
export function writeRows(work: Database, rows: SerializedWork): void {
  work.transaction(() => {
    for (const name of work.selectValues("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
      work.exec(`DROP TABLE "${String(name).replaceAll('"', '""')}"`);
    }
    work.exec(WORK_SCHEMA);
    for (const [seq, kind, start, end, json] of rows.items) work.exec({ sql: 'INSERT INTO item (seq, kind, start_ms, end_ms, json) VALUES (?, ?, ?, ?, ?)', bind: [seq, kind, start, end, json] });
    for (const [seq, json] of rows.tracks) work.exec({ sql: 'INSERT INTO track (seq, json) VALUES (?, ?)', bind: [seq, json] });
    for (const [seq, json] of rows.roads) work.exec({ sql: 'INSERT INTO road (seq, json) VALUES (?, ?)', bind: [seq, json] });
    for (const [name, json] of rows.outputs) work.exec({ sql: 'INSERT INTO output (name, json) VALUES (?, ?)', bind: [name, json] });
    for (const [key, value] of rows.meta) work.exec({ sql: 'INSERT INTO meta (key, value) VALUES (?, ?)', bind: [key, value] });
  });
}

/**
 * STO-03: serialize, then write (every writer does both, so a batched run and a full run write the same rows) with the SHA-256s of
 * the raw sources the run read (STO-03, import order).
 */
export function writeWork(work: Database, result: PipelineResult, rejected: readonly RejectedSource[], version: number, now: number, sources: readonly string[], tracks: ReadonlyMap<number, TrackPiece[]>, roads: ReadonlyMap<number, RoadPlan> = new Map(), record?: InputsRecord): void {
  writeRows(work, serializeWork(result, rejected, version, now, sources, tracks, roads, record));
}

/** STO-03, STO-16: the recorded fingerprint of the vault inputs the run read; null when never written or from before this record existed. */
export function readComputedInputs(work: Database): string | null {
  if (!hasMeta(work)) return null;
  const v = work.selectValue('SELECT value FROM meta WHERE key = ?', [INPUTS]) as string | undefined;
  return v ?? null;
}

/** STO-16: the answer rows the run read; null when the record is missing. */
export function readApplied(work: Database): AppliedRow[] | null {
  if (!hasMeta(work)) return null;
  const j = work.selectValue('SELECT json FROM output WHERE name = ?', [APPLIED]) as string | undefined;
  return j === undefined ? null : (JSON.parse(j) as AppliedRow[]);
}

/** STO-16 (c): replace the record of a written working DB (the obsolete road answers a run deleted, or the vault inputs after STO-13 and STO-15 wrote the vault). */
export function writeInputsRecord(work: Database, record: InputsRecord): void {
  work.transaction(() => {
    work.exec({ sql: 'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', bind: [INPUTS, record.inputs] });
    work.exec({ sql: 'INSERT OR REPLACE INTO output (name, json) VALUES (?, ?)', bind: [APPLIED, JSON.stringify(record.applied)] });
  });
}

export interface WorkStatus { computedVersion: number | null; computedAt: number | null; stops: number; trips: number; rejected: number }

const hasMeta = (work: Database): boolean => work.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'meta'") === 1;

/** Only the stored pipeline version, so a working DB of any older shape can be judged stale; null when never written. */
export function readComputedVersion(work: Database): number | null {
  if (!hasMeta(work)) return null;
  const v = work.selectValue("SELECT value FROM meta WHERE key = 'pipeline_version'") as string | undefined;
  return v === undefined ? null : Number(v);
}

/** The stored version and time and the counts; null on a working DB that was never written. */
export function readWorkStatus(work: Database): WorkStatus {
  if (!hasMeta(work)) return { computedVersion: null, computedAt: null, stops: 0, trips: 0, rejected: 0 };
  const meta = (k: string): number | null => {
    const v = work.selectValue('SELECT value FROM meta WHERE key = ?', [k]) as string | undefined;
    return v === undefined ? null : Number(v);
  };
  const count = (kind: string): number => work.selectValue('SELECT count(*) FROM item WHERE kind = ?', [kind]) as number;
  const rejected = work.selectValue("SELECT json FROM output WHERE name = 'rejected'") as string | undefined;
  return {
    computedVersion: meta('pipeline_version'), computedAt: meta('computed_at'),
    stops: count('stop'), trips: count('trip'), rejected: rejected === undefined ? 0 : (JSON.parse(rejected) as unknown[]).length,
  };
}

/** DIST-09: the stored plan of a trip item, or null (not eligible, or a working DB from before plans). */
export function readRoadPlan(work: Database, seq: number): RoadPlan | null {
  if (work.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'road'") !== 1) return null;
  const j = work.selectValue('SELECT json FROM road WHERE seq = ?', [seq]) as string | undefined;
  return j === undefined ? null : (JSON.parse(j) as RoadPlan);
}

/** DIST-09: the seqs in [first, last] that have a plan. */
export function roadSeqs(work: Database, first: number, last: number): number[] {
  if (work.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'road'") !== 1) return [];
  return work.selectValues('SELECT seq FROM road WHERE seq BETWEEN ? AND ? ORDER BY seq', [first, last]) as number[];
}

/** STO-03: forget the recorded raw sources, so the working DB counts as stale and the next start recomputes it (a vault commit failed after the working DB was written). */
export function invalidateComputed(work: Database): void {
  if (hasMeta(work)) work.exec("DELETE FROM meta WHERE key = 'sources'");
}

/** STO-03: the recorded raw sources, joined by ','; null when never written or from before this record existed. */
export function readComputedSources(work: Database): string | null {
  if (!hasMeta(work)) return null;
  const v = work.selectValue("SELECT value FROM meta WHERE key = 'sources'") as string | undefined;
  return v ?? null;
}

/**
 * STO-11 (D-56; issue #166): a run in progress, committed before the run starts, so a tab killed during the run (out of
 * memory) leaves it. writeRows drops it with every other table; endRun drops it after a run that threw. STO-16: `batch` tells a batched run's
 * mark from the others'. An older mark has no such column, so the table is made again.
 */
export function startRun(work: Database, now: number, batch = false): void {
  work.transaction(() => {
    work.exec('DROP TABLE IF EXISTS run_started');
    work.exec('CREATE TABLE run_started (at INTEGER NOT NULL, batch INTEGER NOT NULL DEFAULT 0) STRICT');
    work.exec({ sql: 'INSERT INTO run_started (at, batch) VALUES (?, ?)', bind: [now, batch ? 1 : 0] });
  });
}

export function endRun(work: Database): void { work.exec('DROP TABLE IF EXISTS run_started'); }

/** STO-11: whether a run started and never ended. */
export const runCutOff = (work: Database): boolean => work.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'run_started'") === 1;

/** STO-16: whether the mark found is a batched run's (a mark from before design 0060 has no `batch` column and counts as not batched). */
export function batchMark(work: Database): boolean {
  if (!runCutOff(work)) return false;
  if ((work.selectValue("SELECT count(*) FROM pragma_table_info('run_started') WHERE name = 'batch'") as number) === 0) return false;
  return (work.selectValue('SELECT max(batch) FROM run_started') as number | null) === 1;
}

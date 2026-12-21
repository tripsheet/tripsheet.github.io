// The working DB (design 0020; STO-03): disposable, rebuilt whole, no migrations.
import type { Database } from '@sqlite.org/sqlite-wasm';
import type { DashcamSummary } from '../core/dashcam';
import type { PipelineResult } from '../core/pipeline';
import type { RoadPlan } from '../core/road';

/** STO-01: a stored file the current parser rejected, left out of the run. */
export interface RejectedSource { sha256: string; fileName: string; reason: string }

/** STO-03 (design 0026): a trip's map track, one piece per source; points are [lat, lng]. */
export interface TrackPiece { source: 'dashcam' | 'timeline' | 'line'; points: [number, number][] }

const WORK_SCHEMA = `
  CREATE TABLE meta   (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE item   (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL,
                       start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, json TEXT NOT NULL) STRICT;
  CREATE TABLE output (name TEXT PRIMARY KEY, json TEXT NOT NULL) STRICT;
  CREATE TABLE track  (seq INTEGER PRIMARY KEY, json TEXT NOT NULL) STRICT;
  CREATE TABLE road   (seq INTEGER PRIMARY KEY, json TEXT NOT NULL) STRICT;`; // seq of a trip item (STO-03); road: its DIST-09 plan

/**
 * STO-03: drop every table, create the schema, write the result, and the version and time last, all in
 * one transaction, with the SHA-256s of the raw sources the run read (STO-03, import order); a throw (or a killed tab) leaves the previous run.
 */
export function writeWork(work: Database, result: PipelineResult, rejected: readonly RejectedSource[], version: number, now: number, sources: readonly string[], tracks: ReadonlyMap<number, TrackPiece[]>, roads: ReadonlyMap<number, RoadPlan> = new Map()): void {
  // STO-03, DIST-11: `facts.track` is derived from `points` and `positions`; storing it would double the stored points.
  // `positions` and `droppedPositions` grow with every monthly export and are rebuilt from the vault; nothing reads them back.
  const { items, ...rest } = result;
  const outputs: Record<string, unknown> = { ...rest };
  if (rest.facts) { const { track: _track, positions: _positions, droppedPositions: _dropped, ...facts } = rest.facts; outputs.facts = facts; }
  // STO-03 (issue #267): every dashcam fix is in the raw files; the periods are stored without them (192 MB of JSON on a full history).
  if (rest.dashcam) outputs.dashcam = { ...rest.dashcam, periods: rest.dashcam.periods.map(({ fixes: _f, droppedFixes: _d, ...p }) => p) } satisfies DashcamSummary;
  work.transaction(() => {
    for (const name of work.selectValues("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
      work.exec(`DROP TABLE "${String(name).replaceAll('"', '""')}"`);
    }
    work.exec(WORK_SCHEMA);
    // SEG-01: rows in timeline order, seq from 0.
    items.forEach((it, seq) => {
      work.exec({ sql: 'INSERT INTO item (seq, kind, start_ms, end_ms, json) VALUES (?, ?, ?, ?, ?)', bind: [seq, it.kind, it.start, it.end, JSON.stringify(it)] });
    });
    for (const [seq, pieces] of tracks) {
      work.exec({ sql: 'INSERT INTO track (seq, json) VALUES (?, ?)', bind: [seq, JSON.stringify(pieces)] });
    }
    for (const [seq, plan] of roads) {
      work.exec({ sql: 'INSERT INTO road (seq, json) VALUES (?, ?)', bind: [seq, JSON.stringify(plan)] });
    }
    for (const [name, value] of Object.entries({ ...outputs, rejected })) {
      work.exec({ sql: 'INSERT INTO output (name, json) VALUES (?, ?)', bind: [name, JSON.stringify(value)] });
    }
    work.exec({ sql: "INSERT INTO meta (key, value) VALUES ('pipeline_version', ?), ('computed_at', ?), ('sources', ?)", bind: [String(version), String(now), sources.join(',')] });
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
 * memory) leaves it. writeWork drops it with every other table; endRun drops it after a run that threw.
 */
export function startRun(work: Database, now: number): void {
  work.transaction(() => {
    work.exec('CREATE TABLE IF NOT EXISTS run_started (at INTEGER NOT NULL) STRICT');
    work.exec('DELETE FROM run_started');
    work.exec({ sql: 'INSERT INTO run_started (at) VALUES (?)', bind: [now] });
  });
}

export function endRun(work: Database): void { work.exec('DROP TABLE IF EXISTS run_started'); }

/** STO-11: whether a run started and never ended. */
export const runCutOff = (work: Database): boolean => work.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'run_started'") === 1;

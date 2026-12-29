import type { Database } from '@sqlite.org/sqlite-wasm';
import { parseDashcam, type DashcamFile } from '../core/dashcam';
import { before } from '../core/cleanup';
import { cutDashcamText } from '../core/history';
import { PIPELINE_VERSION, runPipeline, type PipelineAnswers, type PipelineInput, type PipelineResult } from '../core/pipeline';
import { sameOutcome, supersededCandidates, type SourceFiles } from '../core/supersede';
import { parseTimeline, type TimelineFile } from '../core/timeline';
import { positionsOnlyCopy } from '../core/timelineCompact';
import { pack, unpackText } from '../storage/gzip';
import { Sha256 } from '../storage/sha256';
import { answerKey, cutoffMs, deleteAnswer, listRawSources, migrateVault, readExportState, readPipelineRows, readRawSource, readRawSourceById, readRoadMap, readRoadMapId, readRoadMapInfo, refillRawSource, roadMapId, saveRoutes, supersedeRawSources, readVaultInputs, type RoadMapRow, type SourceKind } from '../storage/vault';
import { batchMark, endRun, readComputedInputs, readComputedSources, readComputedVersion, readWorkStatus, runCutOff, startRun, writeInputsRecord, writeRows, writeWork, type InputsRecord, type RejectedSource } from '../storage/work';
import { createComputer, MSG_DAMAGED, parseAll, parseSource, type Computer, type ParsedFile, type RunJob, type SourceParse, type StoredSource } from './compute';
import { buildRoadPlans, buildTracks } from './days';
import { MSG_BATCH_CUT, type StorageStatus } from './protocol';
import { openRoadMap } from './roadMap';

export { MSG_BATCH_CUT };

// The parse path moved to compute.ts with the parse cache (design 0060); the importers keep reading it from here.
export { MSG_DAMAGED, parseSource };
export type { ParsedFile, SourceParse, StoredSource };

/** STO-16: what a run of this session says about itself; the status carries it. One object per vault connection and working DB. */
interface RunState { applying: boolean; applyError: string | null; inflight: Promise<void> | null }
const states = new WeakMap<Database, RunState>();
/** Registers the pair (the storage worker does it once; every reader finds the same state through either database). */
export function runState(vault: Database, work: Database): RunState {
  let st = states.get(vault) ?? states.get(work);
  if (st === undefined) st = { applying: false, applyError: null, inflight: null };
  states.set(vault, st);
  states.set(work, st);
  return st;
}
/** STO-11, STO-16: wait until no batched run is in flight (storage-side runs and loads call it first). Takes either database. */
export async function waitForBatch(db: Database): Promise<void> {
  for (let p = states.get(db)?.inflight; p !== null && p !== undefined; p = states.get(db)?.inflight) await p;
}

const computers = new WeakMap<Database, Computer>();
/** STO-16: the pipeline worker's client for this vault connection (the storage worker installs it; without one the run is in-process). */
export function setComputer(vault: Database, c: Computer): void { computers.set(vault, c); }
export function computerOf(vault: Database): Computer {
  let c = computers.get(vault);
  if (c === undefined) { c = createComputer(async (id) => readRawSourceById(vault, id)); computers.set(vault, c); }
  return c;
}

/** STO-16: what the vault gives the pipeline, as `load` builds it; the one function behind the run, the snapshot and the pending check. */
export interface VaultRun { given: PipelineInput['given']; answers: PipelineAnswers; /** DIST-12: the road map (`roadMapId`); null: none. */ mapId: string | null }
export function vaultRun(vault: Database): VaultRun {
  const { answers, labels, flexMarks, timeZone, vehicles, preserved } = readVaultInputs(vault);
  return { given: { timeZone, labels, flexMarks, vehicles, preserved }, answers, mapId: readRoadMapId(vault) };
}
/** STO-03, STO-16: the SHA-256 (hex) of the JSON of a run's vault inputs. */
export function hashRun(run: VaultRun): string {
  const h = new Sha256();
  h.update(new TextEncoder().encode(JSON.stringify({ given: run.given, answers: run.answers, ...(run.mapId === null ? {} : { map: run.mapId }) })));
  return h.hex();
}
const recordOf = (run: VaultRun, vault: Database): InputsRecord => ({ inputs: hashRun(run), applied: readPipelineRows(vault) });

/** STO-16: TEMP triggers add 1 to a counter at every write of an answer, a setting, a history fact or the road map, so the fingerprint is hashed once per write, not once per request. */
const INPUT_TABLES = ['answer', 'setting', 'history_fact', 'road_map'] as const;
const memo = new WeakMap<Database, { generation: number; fingerprint: string }>();
export function vaultFingerprint(vault: Database): string {
  const have = vault.selectValue("SELECT count(*) FROM sqlite_temp_master WHERE name GLOB 'inputs_gen*'") as number;
  if (have !== 1 + INPUT_TABLES.length * 3) {
    vault.exec('CREATE TEMP TABLE IF NOT EXISTS inputs_gen (n INTEGER NOT NULL) STRICT');
    if (vault.selectValue('SELECT count(*) FROM temp.inputs_gen') === 0) vault.exec('INSERT INTO temp.inputs_gen (n) VALUES (0)');
    for (const t of INPUT_TABLES) {
      for (const on of ['INSERT', 'UPDATE', 'DELETE']) vault.exec(`CREATE TEMP TRIGGER IF NOT EXISTS inputs_gen_${t}_${on.toLowerCase()} AFTER ${on} ON main.${t} BEGIN UPDATE temp.inputs_gen SET n = n + 1; END`);
    }
    vault.exec('UPDATE temp.inputs_gen SET n = n + 1');
  }
  const generation = vault.selectValue('SELECT n FROM temp.inputs_gen') as number;
  const m = memo.get(vault);
  if (m !== undefined && m.generation === generation) return m.fingerprint;
  const fingerprint = hashRun(vaultRun(vault));
  memo.set(vault, { generation, fingerprint });
  return fingerprint;
}

/** STO-16 (a): answers are pending while the vault inputs the pipeline reads differ from those the working DB recorded (a missing record counts as different). */
export const isPending = (vault: Database, work: Database): boolean => readComputedInputs(work) !== vaultFingerprint(vault);

export function readStatus(vault: Database, work: Database): StorageStatus {
  const exp = readExportState(vault);
  const st = runState(vault, work);
  return {
    exportedAt: exp.exportedAt, changedSinceExport: exp.changed,
    vaultSchema: vault.selectValue('PRAGMA user_version') as number,
    pipelineVersion: PIPELINE_VERSION,
    rawSources: vault.selectValue('SELECT count(*) FROM raw_source') as number,
    // STO-16: a batched run's mark is not STO-11's memory notice; it shows as `applyError` at startup.
    runCutOff: runCutOff(work) && !batchMark(work),
    pending: isPending(vault, work), applying: st.applying, applyError: isPending(vault, work) ? st.applyError : null, // no dead "Try again" when nothing is pending
    roadMap: readRoadMapInfo(vault)?.release ?? null,
    ...readWorkStatus(work),
  };
}

export interface Loaded {
  files: SourceFiles; rejected: RejectedSource[]; stored: Map<string, StoredSource>; sources: string[];
  given: PipelineInput['given']; answers: PipelineAnswers;
  /** DIST-12: the stored road map with its kept routes; null: none. */
  map: RoadMapRow | null;
  /** STO-03, STO-16: the vault inputs this load read, for the working DB that is written from the run. */
  record: InputsRecord;
}

/** STO-03, STO-12: a raw source as the working DB records it, `sha256:size` (uncompressed), so SRC-11's position upgrade (same id, more bytes) counts as a change and compressing a row does not. */
export const sourceRecord = (s: { sha256: string; size: number }): string => `${s.sha256}:${s.size}`;

/** STO-11: TEMP triggers add 1 to a counter at every insert, update and delete of a raw source row, by any path (the way STO-08's triggers catch every answer write). */
const COUNTER_TRIGGERS = ['insert', 'update', 'delete'] as const;
function writeCounter(vault: Database): { generation: number; fresh: boolean } {
  const have = vault.selectValue("SELECT count(*) FROM sqlite_temp_master WHERE name IN ('parse_gen', 'parse_gen_insert', 'parse_gen_update', 'parse_gen_delete')") as number;
  let fresh = false;
  if (have !== 4) { // the counter or a trigger is missing: no kept result can be trusted
    fresh = true;
    vault.exec('CREATE TEMP TABLE IF NOT EXISTS parse_gen (n INTEGER NOT NULL) STRICT');
    if (vault.selectValue('SELECT count(*) FROM temp.parse_gen') === 0) vault.exec('INSERT INTO temp.parse_gen (n) VALUES (0)');
    for (const op of COUNTER_TRIGGERS) {
      const on = op === 'delete' ? 'DELETE' : op === 'insert' ? 'INSERT' : 'UPDATE';
      vault.exec(`CREATE TEMP TRIGGER IF NOT EXISTS parse_gen_${op} AFTER ${on} ON main.raw_source BEGIN UPDATE temp.parse_gen SET n = n + 1; END`);
    }
    vault.exec('UPDATE temp.parse_gen SET n = n + 1');
  }
  return { generation: vault.selectValue('SELECT n FROM temp.parse_gen') as number, fresh };
}
/** STO-11, STO-16 (c): the raw-source write counter now; it differs from a snapshot's when any raw source row was written since. */
export const rawWrites = (vault: Database): number => writeCounter(vault).generation;

/**
 * STO-01, STO-02, STO-11, STO-12: read every raw source (import order, one at a time) and the vault. The rows are listed
 * without bytes and read by id, so no SQLite statement is open across an await; a row's bytes and text are dropped once parsed.
 * STO-11 (design 0060): waits for a batched run in flight, empties the pipeline worker's kept results and keeps nothing itself, so parsed files are never held twice.
 */
export async function load(vault: Database): Promise<Loaded> {
  await waitForBatch(vault);
  computerOf(vault).drop();
  const listed = listRawSources(vault);
  const stored = new Map<string, StoredSource>();
  for (const src of listed) stored.set(src.sha256, src);
  // STO-01: import order; the file id is the SHA-256 (SRC-05); a rejected file is left out and listed.
  const { files, rejected } = await parseAll(listed, async (id) => readRawSourceById(vault, id), null);
  // STO-02: answers in save order. Read in one step with their record, so the record names exactly what the run got.
  const run = vaultRun(vault);
  return { files, rejected, stored, sources: [...stored.values()].map(sourceRecord), given: run.given, answers: run.answers, map: readRoadMap(vault), record: recordOf(run, vault) };
}

/** STO-03, STO-12: the vault's raw sources in import order, as the working DB records them (`size` is uncompressed). */
const vaultSources = (vault: Database): string => vault.selectValues("SELECT sha256 || ':' || size FROM raw_source ORDER BY imported_at, id").join(',');

/** STO-03, STO-10: the working DB was computed from other raw sources than the vault holds now (a missing record counts). */
export const isStale = (vault: Database, work: Database): boolean => readComputedSources(work) !== vaultSources(vault);

/**
 * STO-03: the vault's raw sources and inputs, a pipeline run by the pipeline worker (STO-16), then the working DB replaced in one transaction.
 * It holds the request queue, as every run but a batched one does.
 */
export function recompute(vault: Database, work: Database, now: number): Promise<StorageStatus> {
  return guarded(work, now, () => runRecompute(vault, work, now));
}

/** STO-16 (c): the snapshot of the raw sources and the vault a run is computed from; synchronous, so nothing changes under it. */
export function snapshot(vault: Database, now: number): RunJob {
  const sources = listRawSources(vault);
  const run = vaultRun(vault);
  return { counter: rawWrites(vault), sources, given: run.given, answers: run.answers, map: readRoadMap(vault), record: recordOf(run, vault), now, version: PIPELINE_VERSION, records: sources.map(sourceRecord) };
}

/** STO-11: every run is marked before it starts and unmarked when it ends, by writeRows or by a throw. A storage-side run first waits for a batched one (STO-16). */
export async function guarded<T>(work: Database, now: number, run: () => Promise<T>): Promise<T> {
  await waitForBatch(work);
  startRun(work, now);
  try { return await run(); } finally {
    try { endRun(work); } catch { /* the mark stays: the next start will not repeat the run */ }
  }
}

async function runRecompute(vault: Database, work: Database, now: number): Promise<StorageStatus> {
  const job = snapshot(vault, now);
  const done = await computerOf(vault).run(job);
  writeRows(work, done.rows);
  settleObsoleteRoads(vault, work, job, done.obsoleteRoads);
  keepRoutes(vault, job.map, done.routes);
  return readStatus(vault, work);
}

/**
 * DIST-09, D-47 (4): delete the road answers whose every overlapping drive trip the dashcam now covers. They already change
 * nothing; a failed delete is retried by the next run. STO-16 (c): the working DB's record leaves them out, so the deletion leaves nothing pending.
 */
export function settleObsoleteRoads(vault: Database, work: Database, job: Pick<RunJob, 'given' | 'answers' | 'record' | 'map'>, keys: readonly string[]): void {
  if (keys.length === 0) return;
  // STO-16 (c): only while the vault still holds what the run read; otherwise the next run settles them.
  if (vaultFingerprint(vault) !== job.record.inputs) return;
  try { vault.transaction(() => { for (const k of keys) deleteAnswer(vault, 'roads', k); }); } catch { return; }
  const gone = new Set(keys);
  const answers = { ...job.answers, roads: job.answers.roads.filter((a) => !gone.has(answerKey('roads', a))) };
  try {
    writeInputsRecord(work, { inputs: hashRun({ given: job.given, answers, mapId: roadMapId(job.map) }), applied: job.record.applied.filter(([kind, key]) => !(kind === 'roads' && gone.has(key))) });
  } catch { /* the record stays: the answers read as pending until the next run */ }
}

/** DIST-12: keep the routes of a run whose working DB was written, so the next run finds only new ones. They change no result: a failed write costs only time. */
export function keepRoutes(vault: Database, map: RoadMapRow | null, routes: string | null): void {
  if (map === null || routes === null) return;
  try { saveRoutes(vault, map.sha256, routes); } catch { /* the next run finds them again */ }
}

export interface ReplacedSource { kind: SourceKind; fileName: string; importedAt: number }

/**
 * STO-03, STO-09: the recompute after an import action added its files. Older files that the proof shows add nothing
 * are removed, and Timeline files that add only raw positions are cut to them (D-55; design 0030). The working DB is
 * written first (origins then point only at stored files), then the vault.
 */
export interface AfterImport { status: StorageStatus; replaced: ReplacedSource[]; trimmed: ReplacedSource[]; cutAtCutoff: { cut: ReplacedSource[]; removed: ReplacedSource[] } }
export function recomputeAfterImport(vault: Database, work: Database, now: number): Promise<AfterImport> {
  return guarded(work, now, () => runAfterImport(vault, work, now));
}

async function runAfterImport(vault: Database, work: Database, now: number): Promise<AfterImport> {
  const l = await load(vault);
  const roads = openRoadMap(l.map); // DIST-12: each run below notes its own routes; those of the run that is written are kept
  let map = roads.run();
  let input: PipelineInput = { ...l.files, given: l.given, answers: l.answers, ...map.input };
  let full = runPipeline(input);
  // STO-13 (f): with a history cutoff, a dashcam file new in this import (its corrected time is known only now) is cut at it, and the run
  // repeats once before STO-09 picks its candidates. The vault rows change only together with STO-09's writes, after the runs succeeded.
  const cutAtCutoff: AfterImport['cutAtCutoff'] = { cut: [], removed: [] };
  const cutoffCuts = new Map<string, { gz: Uint8Array; size: number; file: DashcamFile }>();
  const cutoffGone = new Set<string>();
  const k = cutoffMs(readVaultInputs(vault));
  const computed = readComputedSources(work);
  if (k !== null && computed !== null) { // without the list of the last run no file can be told from a new one: none is cut
    const known = new Set(computed.split(',').map((r) => r.split(':')[0]!));
    const noted: Record<string, ReplacedSource> = {};
    for (const src of l.stored.values()) {
      if (src.kind !== 'dashcam' || known.has(src.sha256)) continue;
      try {
        const row = readRawSourceById(vault, src.id);
        if (row === null) continue;
        const text = await unpackText(row);
        const parsed = parseDashcam(src.sha256, text);
        if (!parsed.ok) continue;
        const out = cutDashcamText(text, before(k), src.sha256, parsed.file, full.dashcam);
        noted[src.sha256] = { kind: src.kind, fileName: src.fileName, importedAt: src.importedAt };
        if (out.kind === 'remove') { cutoffGone.add(src.sha256); cutAtCutoff.removed.push(noted[src.sha256]!); }
        else if (out.kind === 'cut') {
          const again = parseDashcam(src.sha256, out.text);
          if (!again.ok) continue;
          const bytes = new TextEncoder().encode(out.text);
          cutoffCuts.set(src.sha256, { gz: await pack(bytes), size: bytes.length, file: again.file });
          cutAtCutoff.cut.push(noted[src.sha256]!);
        }
      } catch { /* STO-13: a file that cannot be cut stays whole */ }
    }
    if (cutoffCuts.size + cutoffGone.size > 0) {
      l.files.dashcam = l.files.dashcam.filter((f) => !cutoffGone.has(f.fileId)).map((f) => cutoffCuts.get(f.fileId)?.file ?? f);
      map = roads.run();
      input = { ...l.files, given: l.given, answers: l.answers, ...map.input };
      full = runPipeline(input);
    }
  }
  /** The working DB's source records after the cutoff's cuts and STO-09's removals and trims. */
  const recordsOf = (removed: ReadonlySet<string>, trimmed: ReadonlyMap<string, { size: number }>): string[] =>
    [...l.stored.values()].filter((s) => !removed.has(s.sha256) && !cutoffGone.has(s.sha256))
      .map((s) => sourceRecord(trimmed.has(s.sha256) ? { sha256: s.sha256, size: trimmed.get(s.sha256)!.size } : cutoffCuts.has(s.sha256) ? { sha256: s.sha256, size: cutoffCuts.get(s.sha256)!.size } : s));
  const atCutoff = { removed: [...cutoffGone], cut: [...cutoffCuts].map(([sha256, c]) => ({ sha256, bytes: c.gz, size: c.size, cutBefore: k! })) };
  const { remove, trim } = supersededCandidates(l.files, full);
  // STO-09: each trim candidate's positions-only copy; one that is not cut or does not parse leaves its file whole.
  // STO-12: the stored copy is read through unpackText and the cut copy is packed before the vault transaction.
  const cut = new Map<string, { gz: Uint8Array; size: number; file: TimelineFile }>();
  for (const id of trim) {
    try {
      const row = readRawSource(vault, id);
      if (row === null) continue;
      const text = positionsOnlyCopy(await unpackText(row));
      if (text === null) continue;
      const r = parseTimeline(id, text);
      if (!r.ok) continue;
      const bytes = new TextEncoder().encode(text);
      cut.set(id, { gz: await pack(bytes), size: bytes.length, file: r.file });
    } catch { /* STO-09: a file that cannot be read or packed stays whole */ }
  }
  let proof: PipelineResult | null = null;
  const proofMap = roads.run();
  if (remove.size > 0 || cut.size > 0) {
    try {
      const keep = <T extends { fileId: string }>(fs: readonly T[]): T[] => fs.filter((f) => !remove.has(f.fileId));
      const { timeline, doordash, dashcam, sms, card = [], gpay = [] } = l.files;
      const r = runPipeline({ ...input, ...proofMap.input, timeline: keep(timeline).map((f) => cut.get(f.fileId)?.file ?? f), doordash: keep(doordash), dashcam: keep(dashcam), sms: keep(sms), card: keep(card), gpay: keep(gpay) });
      if (sameOutcome(full, r)) proof = r;
    } catch { /* STO-09: a failed proof run keeps every file */ }
  }
  if (proof === null) {
    writeWork(work, full, l.rejected, PIPELINE_VERSION, now, recordsOf(new Set(), new Map()), buildTracks(full), buildRoadPlans(full), l.record);
    keepRoutes(vault, l.map, map.routes());
    try { supersedeRawSources(vault, [], [], atCutoff); } catch { return { status: readStatus(vault, work), replaced: [], trimmed: [], cutAtCutoff: { cut: [], removed: [] } }; }
    return { status: readStatus(vault, work), replaced: [], trimmed: [], cutAtCutoff };
  }
  // STO-03: without the removed files and with the trimmed files' new byte lengths.
  const records = recordsOf(remove, cut);
  writeWork(work, proof, l.rejected, PIPELINE_VERSION, now, records, buildTracks(proof), buildRoadPlans(proof), l.record);
  keepRoutes(vault, l.map, proofMap.routes());
  const byTime = (ids: Iterable<string>): StoredSource[] => [...ids].map((id) => l.stored.get(id)!).sort((a, b) => a.importedAt - b.importedAt || a.id - b.id);
  const summary = (r: StoredSource): ReplacedSource => ({ kind: r.kind, fileName: r.fileName, importedAt: r.importedAt });
  const replaced = byTime(remove), trimmed = byTime(cut.keys());
  // STO-09: the working DB already holds the same outcome; a failed transaction leaves the files for the next import.
  try { supersedeRawSources(vault, replaced.map((r) => r.sha256), trimmed.map((r) => ({ sha256: r.sha256, bytes: cut.get(r.sha256)!.gz, size: cut.get(r.sha256)!.size })), atCutoff); } catch { return { status: readStatus(vault, work), replaced: [], trimmed: [], cutAtCutoff: { cut: [], removed: [] } }; }
  return { status: readStatus(vault, work), replaced: replaced.map(summary), trimmed: trimmed.map(summary), cutAtCutoff };
}

/** STO-12: free pages at least half of the vault file and at least this many bytes: the vault is vacuumed. */
const VACUUM_MIN_FREE_BYTES = 32 * 1024 * 1024;

/**
 * STO-12 (D-58 (1)): compress every `none` row, in import order, each in its own transaction (one autocommit UPDATE), so a
 * killed tab leaves every row whole, either `none` or `gzip`. A row whose pack fails stays `none`. `onProgress(done, total)`
 * is called before the first row and after each. Runs under STO-11's run mark, set by the caller. Returns how many rows it compressed.
 */
async function compressStored(vault: Database, onProgress: ((done: number, total: number) => void) | undefined): Promise<number> {
  const ids = vault.selectValues("SELECT id FROM raw_source WHERE encoding = 'none' ORDER BY imported_at, id") as number[];
  onProgress?.(0, ids.length);
  let compressed = 0;
  for (const [i, id] of ids.entries()) {
    const row = readRawSourceById(vault, id);
    if (row !== null && row.encoding === 'none') {
      try {
        const gz = await pack(row.bytes);
        vault.exec({ sql: "UPDATE raw_source SET bytes = ?, encoding = 'gzip' WHERE id = ? AND encoding = 'none'", bind: [gz, id] });
        compressed++;
      } catch { /* STO-12: the row stays plain, readable as before; the next start tries again */ }
    }
    onProgress?.(i + 1, ids.length);
  }
  return compressed;
}

/** STO-12: whether the free pages are at least half of the vault file and at least 32 MiB. */
export function needsVacuum(vault: Database, minFreeBytes = VACUUM_MIN_FREE_BYTES): boolean {
  const free = vault.selectValue('PRAGMA freelist_count') as number;
  const pages = vault.selectValue('PRAGMA page_count') as number;
  const pageSize = vault.selectValue('PRAGMA page_size') as number;
  return free * 2 >= pages && free * pageSize >= minFreeBytes;
}

/**
 * Startup: migrate the vault (STO-04); if the previous run was cut off (a tab killed during a recompute, the pass or the vacuum), open
 * without recomputing, compressing or vacuuming (STO-11, `runCutOff` in the status; "Recompute from scratch" clears it); else compress the stored files and vacuum (STO-12, under STO-11's mark), then recompute when the stored pipeline
 * version is missing or differs, or the sources differ (STO-03). Compressing changes no `size`, so it never makes the working DB stale.
 */
export async function startStorage(
  vault: Database, work: Database, now: number, onMigrating?: (done: number, total: number) => void, vacuumMinBytes = VACUUM_MIN_FREE_BYTES,
): Promise<StorageStatus> {
  migrateVault(vault);
  const st = runState(vault, work);
  if (runCutOff(work)) { // STO-11: any mark stops every run on its own; only the notice depends on the kind (STO-16 d)
    if (batchMark(work)) st.applyError = MSG_BATCH_CUT;
    return readStatus(vault, work);
  }
  let compressed = 0;
  if (vault.selectValue("SELECT count(*) FROM raw_source WHERE encoding = 'none'") as number > 0) compressed = await guarded(work, now, () => compressStored(vault, onMigrating));
  // STO-12: best effort, and only in a start whose pass compressed a row: a vacuum that kills the tab leaves STO-11's mark, so it is not retried
  // at every start, and one that throws never blocks the STO-03 check below.
  if (compressed > 0 && needsVacuum(vault, vacuumMinBytes)) {
    try { await guarded(work, now, async () => { vault.exec('VACUUM'); }); } catch { /* the vault keeps its size; nothing else is affected */ }
  }
  const stored = readComputedVersion(work);
  // STO-03: also when the recorded raw sources differ from the vault's (an import cut off between two files).
  if (stored === null || stored !== PIPELINE_VERSION || isStale(vault, work)) return recompute(vault, work, now);
  return readStatus(vault, work);
}

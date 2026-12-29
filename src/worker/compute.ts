// The pure-of-browser part of a run (design 0060; STO-03, STO-11, STO-16): parse the raw sources (through the pipeline worker's kept
// results), run the pipeline and serialize the rows. It runs in the pipeline worker, or in the storage worker where no worker can
// start one (and in Node tests). It never touches the vault or the working DB: raw rows come through `pull`.
import { parseCard, type CardFile } from '../core/card';
import { parseDashcam, type DashcamFile } from '../core/dashcam';
import { parseDoorDash, type DoorDashFile } from '../core/doordash';
import { parseGpay, type GpayFile } from '../core/gpay';
import { runPipeline, type PipelineAnswers, type PipelineInput } from '../core/pipeline';
import { readSmsFile, type SmsFile } from '../core/sms';
import type { SourceFiles } from '../core/supersede';
import { parseTimeline, type TimelineFile } from '../core/timeline';
import { unpackText, type Packed } from '../storage/gzip';
import { answerKey, type RawSourceInfo, type RoadMapRow, type SourceKind } from '../storage/vault';
import { serializeWork, type InputsRecord, type RejectedSource, type SerializedWork } from '../storage/work';
import { buildRoadPlans, buildTracks } from './days';
import { openRoadMap } from './roadMap';

/** One parsed raw source, tagged by kind. */
export type ParsedFile =
  | { kind: 'timeline'; file: TimelineFile } | { kind: 'doordash'; file: DoorDashFile }
  | { kind: 'dashcam'; file: DashcamFile } | { kind: 'sms'; file: SmsFile }
  | { kind: 'card'; file: CardFile } | { kind: 'gpay'; file: GpayFile };
export type SourceParse =
  | { ok: true; parsed: ParsedFile; warnings: string[]; dropped: number; storedText: string | null }
  | { ok: false; reason: string };

/**
 * SRC-10, STO-01: the one parse path of recompute and import, so a file accepted at import is accepted at
 * recompute. `warnings` are the parser's fixed texts; `storedText` is SRC-09's copy when messages were left out, and the filtered copy of SRC-13 and SRC-14, always.
 */
export function parseSource(kind: SourceKind, sha256: string, text: string): SourceParse {
  switch (kind) {
    case 'timeline': { const r = parseTimeline(sha256, text); return r.ok ? { ok: true, parsed: { kind, file: r.file }, warnings: r.file.warnings.map((w) => w.text), dropped: 0, storedText: null } : { ok: false, reason: r.warning.text }; }
    case 'doordash': { const r = parseDoorDash(sha256, text); return r.ok ? { ok: true, parsed: { kind, file: r.file }, warnings: r.file.warnings.map((w) => w.text), dropped: 0, storedText: null } : { ok: false, reason: r.warning.text }; }
    case 'dashcam': { const r = parseDashcam(sha256, text); return r.ok ? { ok: true, parsed: { kind, file: r.file }, warnings: r.file.warnings.map((w) => w.text), dropped: 0, storedText: null } : { ok: false, reason: r.warning.text }; }
    case 'sms': { const r = readSmsFile(text, sha256); return r.ok ? { ok: true, parsed: { kind, file: r.file }, warnings: [], dropped: r.file.stored.dropped, storedText: r.file.stored.dropped > 0 ? r.file.stored.text : null } : { ok: false, reason: r.error }; }
    // SRC-13, SRC-14: the original is never stored, only the filtered copy.
    case 'card': { const r = parseCard(sha256, text); return r.ok ? { ok: true, parsed: { kind, file: r.file }, warnings: r.file.warnings, dropped: r.file.stored.dropped, storedText: r.file.stored.text } : r; }
    case 'gpay': { const r = parseGpay(sha256, text); return r.ok ? { ok: true, parsed: { kind, file: r.file }, warnings: r.file.warnings, dropped: r.file.stored.dropped, storedText: r.file.stored.text } : r; }
  }
}

/** A raw source without its bytes: a run keeps only this, so a file's bytes are dropped once parsed (issue #166). */
export type StoredSource = RawSourceInfo;

/** STO-12: the fixed text for a compressed row that does not decompress to UTF-8 text. */
export const MSG_DAMAGED = 'The stored copy of this file is damaged and cannot be read.';
const reasonGone = (src: StoredSource): string => (src.encoding === 'gzip' ? MSG_DAMAGED : 'The file is not valid UTF-8 text.');

/** What one raw source gave: its parsed file, or the fixed reason it was left out (STO-01). */
type Outcome = { ok: true; parsed: ParsedFile } | { ok: false; reason: string };

/** The stored bytes of one raw row by id (`null`: the row is gone). The pipeline worker asks the storage worker for it, one row at a time (STO-11). */
export type Pull = (id: number) => Promise<Packed | null>;

/**
 * STO-11 (design 0059, 0060): the parse results kept between runs. `counter` is the vault's raw-source write counter the results were made under;
 * a run whose counter differs empties the cache first.
 */
export interface ParseCache { counter: number | null; byId: Map<number, Outcome> }
export const newCache = (): ParseCache => ({ counter: null, byId: new Map() });

/**
 * STO-01, STO-11, STO-12: parse every raw source in import order, one at a time. With a cache, a row's outcome is kept for the next run;
 * the file arrays are built fresh in every call, so a caller that replaces or filters them never touches the cache. A row that is gone
 * counts as unreadable and is never cached.
 */
export async function parseAll(sources: readonly StoredSource[], pull: Pull, cache: ParseCache | null): Promise<{ files: SourceFiles; rejected: RejectedSource[] }> {
  const timeline: TimelineFile[] = [], doordash: DoorDashFile[] = [], dashcam: DashcamFile[] = [], sms: SmsFile[] = [];
  const card: CardFile[] = [], gpay: GpayFile[] = [];
  const rejected: RejectedSource[] = [];
  for (const src of sources) {
    let outcome: Outcome | null | undefined = cache?.byId.get(src.id);
    if (outcome === undefined) {
      outcome = await readOutcome(src, pull);
      if (outcome !== null && cache !== null) cache.byId.set(src.id, outcome);
    }
    if (outcome === null) { rejected.push({ sha256: src.sha256, fileName: src.fileName, reason: reasonGone(src) }); continue; }
    if (!outcome.ok) { rejected.push({ sha256: src.sha256, fileName: src.fileName, reason: outcome.reason }); continue; }
    switch (outcome.parsed.kind) {
      case 'timeline': timeline.push(outcome.parsed.file); break;
      case 'doordash': doordash.push(outcome.parsed.file); break;
      case 'dashcam': dashcam.push(outcome.parsed.file); break;
      case 'sms': sms.push(outcome.parsed.file); break;
      case 'card': card.push(outcome.parsed.file); break;
      case 'gpay': gpay.push(outcome.parsed.file); break;
    }
  }
  return { files: { timeline, doordash, dashcam, sms, card, gpay }, rejected };
}

async function readOutcome(src: StoredSource, pull: Pull): Promise<Outcome | null> {
  const row = await pull(src.id);
  if (row === null) return null;
  let text: string;
  try { text = await unpackText(row); } catch { return { ok: false, reason: reasonGone(src) }; }
  const r = parseSource(src.kind, src.sha256, text);
  return r.ok ? { ok: true, parsed: r.parsed } : { ok: false, reason: r.reason };
}

/**
 * STO-16 (c): the snapshot a run is computed from, taken on the storage worker's request queue: the raw sources (listed without bytes),
 * what the vault gives the pipeline and its record, and what the working DB's meta will say. Plain data, so it can be posted to a worker.
 */
export interface RunJob {
  /** STO-11: the raw-source write counter at the snapshot. */
  counter: number;
  sources: StoredSource[];
  given: PipelineInput['given']; answers: PipelineAnswers;
  /** DIST-12: the stored road map with its kept routes; null: none. */
  map: RoadMapRow | null;
  record: InputsRecord;
  /** STO-03: the working DB's `computed_at`, `pipeline_version` and `sources` record. */
  now: number; version: number; records: string[];
}
/** What a run gives back: the rows to write, the keys of the DIST-09 road answers that became obsolete, and DIST-12's routes to keep (null: nothing new). */
export interface Computed { rows: SerializedWork; obsoleteRoads: string[]; routes: string | null }

/** STO-16 (c): runs a job. `drop` empties the kept parse results. */
export interface Computer { run(job: RunJob): Promise<Computed>; drop(): void; /** Rows kept (tests). */ kept(): number }

/** STO-03, STO-11: parse (through `cache`, which is emptied first when the counter changed), run the pipeline, build the tracks and plans, serialize. */
export async function computeRun(job: RunJob, pull: Pull, cache: ParseCache | null): Promise<Computed> {
  if (cache !== null && cache.counter !== job.counter) { cache.byId.clear(); cache.counter = job.counter; } // before any new parse, so memory never holds old and new results together
  const { files, rejected } = await parseAll(job.sources, pull, cache);
  const map = openRoadMap(job.map).run();
  const result = runPipeline({ ...files, given: job.given, answers: job.answers, ...map.input });
  const rows = serializeWork(result, rejected, job.version, job.now, job.records, buildTracks(result), buildRoadPlans(result), job.record);
  return { rows, obsoleteRoads: result.obsoleteRoads.map((a) => answerKey('roads', a)), routes: map.routes() };
}

/** The in-process computer: used where a worker cannot start a worker, and by Node tests. */
export function createComputer(pull: Pull): Computer {
  const cache = newCache();
  return {
    run: (job) => computeRun(job, pull, cache),
    drop: () => { cache.byId.clear(); cache.counter = null; },
    kept: () => cache.byId.size,
  };
}

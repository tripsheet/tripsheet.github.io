// Removing old history and the history cutoff (design 0041; STO-13). Takes sqlite-wasm databases, so Node tests run it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { before, cleanupChanges, type CleanupChanges } from '../core/cleanup';
import { parseDashcam, type DashcamFacts, type DashcamFile } from '../core/dashcam';
import { cutSource, extractFacts, keptDifference, localYearStart, type CutOutcome, type PreservedFacts, type PreservedFile } from '../core/history';
import type { Item } from '../core/items';
import type { HomeResult } from '../core/places';
import { PIPELINE_VERSION, dashcamOf, runPipeline, type PipelineInput, type PipelineResult } from '../core/pipeline';
import { buildReport, tripsToPreserve } from '../core/report';
import type { CutRange } from '../core/timeline';
import { timelineKeepFrom } from '../core/timelineCompact';
import { pack, unpackText } from '../storage/gzip';
import { commitHistoryRemoval, cutoffMs, readRawSourceById, readVaultInputs, resetHistoryCutoff, roadMapId, type SourceKind } from '../storage/vault';
import { batchMark, readComputedSources, readComputedVersion, runCutOff, writeWork } from '../storage/work';
import { buildRoadPlans, buildTracks, computedAt, outputOf, readItems, reportInputOf, workDays } from './days';
import type { HistoryChoice, HistoryPlan, HistoryResult, StorageStatus } from './protocol';
import { guarded, hashRun, keepRoutes, runState, isStale, load, needsVacuum, parseSource, readStatus, recompute, sourceRecord, waitForBatch, type ParsedFile } from './recompute';
import { openRoadMap } from './roadMap';

export const MSG_NEEDS_RECOMPUTE = 'Recompute from scratch first.';
export const MSG_WOULD_CHANGE = 'Removing this history would change results in the years you keep, so nothing was removed. Please report this.';
/** STO-15 (c): what a commit says when its changes are not those the check showed. */
export const MSG_CHANGED_SINCE_CHECK = 'Your data changed since the check, so nothing was removed. Check again.';
const MSG_NOT_OFFERED = 'This year cannot be removed now.';

/** STO-13 (a): the working DB is current: written by this version, from the raw sources the vault holds, and no run was cut off. */
export const isCurrent = (vault: Database, work: Database): boolean =>
  computedAt(work) !== null && !(runCutOff(work) && !(batchMark(work) && runState(vault, work).applying)) && readComputedVersion(work) === PIPELINE_VERSION && readComputedSources(work) !== null && !isStale(vault, work);

/** STO-13 (b): T is the start of the work day (D-29) that contains K, or K when none does. */
export function seamOf(items: readonly Item[], homeKnown: boolean, timeZone: string, k: number): number {
  const day = workDays(items, homeKnown, timeZone).find((d) => items[d.first]!.start <= k && k < items[d.last]!.end);
  return day === undefined ? k : items[day.first]!.start;
}

const yearOf = (ms: number, timeZone: string): number => Number(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(ms));

/** The years a removal may be chosen for: after the cutoff already set, up to the first year of SRC-11's window. */
function candidateYears(items: readonly Item[], now: number, timeZone: string, cutoff: number | null, anyYear = false): number[] {
  if (items.length === 0) return [];
  const first = yearOf(items[0]!.start, timeZone);
  const last = anyYear ? yearOf(now, timeZone) : Number(timelineKeepFrom(now, timeZone).date.slice(0, 4)); // C; STO-15 (h): the current year
  const out: number[] = [];
  for (let y = first + 1; y <= last; y++) if (cutoff === null || localYearStart(y, timeZone).ms > cutoff) out.push(y);
  return out;
}

export interface Cut { sha256: string; info: { id: number; kind: SourceKind; fileName: string }; stored: number; length: number; outcome: CutOutcome }

/** The cut of every stored file by `range`, one file in memory at a time. `visit` sees each cut text and the stored length. */
export async function cutAll(
  vault: Database, range: CutRange, facts: DashcamFacts, ids: readonly { id: number; sha256: string; kind: SourceKind; fileName: string }[],
  each: (c: Cut, text: string | null) => Promise<void>,
): Promise<void> {
  for (const src of ids) {
    const row = readRawSourceById(vault, src.id);
    if (row === null) continue;
    let text: string;
    try { text = await unpackText(row); } catch { continue; } // a damaged row stays as it is
    let dashcam: { parsed: DashcamFile; facts: DashcamFacts } | undefined;
    if (src.kind === 'dashcam') {
      const r = parseDashcam(src.sha256, text);
      if (!r.ok) continue;
      dashcam = { parsed: r.file, facts };
    }
    let outcome = cutSource(src.kind, src.sha256, text, range, dashcam);
    // STO-13 (c): a cut copy its parser rejects leaves the file whole.
    if (outcome.kind === 'cut') {
      let ok = false;
      try { ok = parseSource(src.kind, src.sha256, outcome.text).ok; } catch { /* stays whole */ }
      if (!ok) outcome = { kind: 'whole' };
    }
    await each({ sha256: src.sha256, info: src, stored: row.bytes.length, length: text.length, outcome }, outcome.kind === 'cut' ? outcome.text : null);
  }
}

/** STO-13 (a): what each year's removal would free, "about": per file, the stored bytes of the units before T. Read-only; it runs only the pipeline's dashcam step (design 0059). */
export async function planHistory(vault: Database, work: Database, now: number): Promise<HistoryPlan> {
  await waitForBatch(work); // STO-16: reads the working DB, so a batched run in flight lands first
  const inputs = readVaultInputs(vault);
  const cutoff = cutoffMs(inputs);
  if (!isCurrent(vault, work)) return { ok: false, cutoff: inputs.cutoff, timeZone: inputs.timeZone, reason: MSG_NEEDS_RECOMPUTE };
  const items = readItems(work);
  const homeKnown = (outputOf<HomeResult>(work, 'home')?.homes.length ?? 0) > 0;
  // STO-03 (issue #267): the working DB stores the clock periods without their fixes, so the periods are rebuilt from the loaded files
  // (warm after any recompute of this session) by the same step of the pipeline.
  const l = await load(vault);
  const dash = dashcamOf({ timeline: l.files.timeline, dashcam: l.files.dashcam, clock: l.answers.clock, preserved: l.given.preserved ?? null });
  const sources = vault.selectObjects('SELECT id, sha256, kind, file_name FROM raw_source ORDER BY imported_at, id')
    .map((r) => ({ id: r.id as number, sha256: r.sha256 as string, kind: r.kind as SourceKind, fileName: r.file_name as string }));
  const choices: HistoryChoice[] = [];
  for (const year of candidateYears(items, now, inputs.timeZone, cutoff)) {
    const k = localYearStart(year, inputs.timeZone);
    const at = seamOf(items, homeKnown, inputs.timeZone, k.ms);
    const choice: HistoryChoice = { year, date: k.date, frees: 0, cut: 0, removed: 0 };
    await cutAll(vault, before(at), dash, sources, async (c, text) => {
      if (c.outcome.kind === 'remove') { choice.removed++; choice.frees += c.stored; }
      else if (c.outcome.kind === 'cut') { choice.cut++; choice.frees += Math.round(c.stored * (1 - (text?.length ?? 0) / Math.max(1, c.length))); }
    });
    if (choice.cut + choice.removed > 0) choices.push(choice);
  }
  return { ok: true, cutoff: inputs.cutoff, timeZone: inputs.timeZone, choices };
}

/** Test hooks: the one place a run on the cut files can be changed, standing for "the results differ". */
export interface HistoryHooks { afterCutRun?: (r: PipelineResult) => PipelineResult }

/** The parsed file of each kind, with the cut ones in the place of their originals and the removed ones gone. */
export function withCuts(files: PipelineInput, cuts: ReadonlyMap<string, ParsedFile | null>): Pick<PipelineInput, 'timeline' | 'doordash' | 'dashcam' | 'sms' | 'card' | 'gpay'> {
  const pick = <T extends { fileId: string }>(list: readonly T[], kind: ParsedFile['kind']): T[] => list.flatMap((f) => {
    if (!cuts.has(f.fileId)) return [f];
    const c = cuts.get(f.fileId);
    return c === null || c === undefined || c.kind !== kind ? [] : [c.file as unknown as T];
  });
  return { timeline: pick(files.timeline, 'timeline'), doordash: pick(files.doordash, 'doordash'), dashcam: pick(files.dashcam, 'dashcam'), sms: pick(files.sms, 'sms'), card: pick(files.card ?? [], 'card'), gpay: pick(files.gpay ?? [], 'gpay') };
}

/** STO-15 (h): `anyYear` lifts STO-13's window limit (any year up to the current one); `check` stops before anything is written; `expect` is what the check showed. */
export interface RemoveOptions { anyYear?: boolean; check?: boolean; expect?: { removed: string[]; cut: string[]; changes: CleanupChanges } }

/**
 * STO-13 (e), design 0041, 5.7: the full run, the cut files, the preserved facts, a run on the cut files that must equal the full one for
 * the years kept; then the working DB, then one vault transaction. Both runs are under STO-11's mark; STO-09 is not run.
 */
export async function removeHistory(vault: Database, work: Database, now: number, year: number, hooks: HistoryHooks = {}, opts: RemoveOptions = {}): Promise<HistoryResult> {
  await waitForBatch(work); // STO-16: a batched run in flight lands first
  // The check comes before STO-11's mark, which this run sets itself.
  if (!Number.isInteger(year)) return refused(vault, work, MSG_NOT_OFFERED);
  if (!isCurrent(vault, work)) return refused(vault, work, MSG_NEEDS_RECOMPUTE);
  const r = await guarded<HistoryResult>(work, now, async () => {
    const inputs = readVaultInputs(vault);
    const stored = readItems(work);
    if (!candidateYears(stored, now, inputs.timeZone, cutoffMs(inputs), opts.anyYear === true).includes(year)) return refused(vault, work, MSG_NOT_OFFERED);
    const k = localYearStart(year, inputs.timeZone);

    // 1. The full run, as recompute does.
    const l = await load(vault);
    const roads = openRoadMap(l.map), cutMap = roads.run(); // DIST-12: only the cut run's routes are kept, so none of a removed drive stays
    const input: PipelineInput = { ...l.files, given: l.given, answers: l.answers, ...roads.run().input };
    const full = runPipeline(input);
    const previous = inputs.preserved;
    const at = Math.max(seamOf(full.items, full.home.homes.length > 0, inputs.timeZone, k.ms), 0);

    // 2. The cut copies, each parsed.
    const cuts = new Map<string, ParsedFile | null>();
    const rows: { sha256: string; bytes: Uint8Array; size: number }[] = [];
    const touched: PreservedFile[] = [];
    const removed: string[] = [];
    let freed = 0;
    const names = { cut: [] as string[], removed: [] as string[] };
    const ids = [...l.stored.values()].map((s) => ({ id: s.id, sha256: s.sha256, kind: s.kind, fileName: s.fileName }));
    await cutAll(vault, before(at), full.dashcam, ids, async (c, text) => {
      if (c.outcome.kind === 'whole') return;
      const fileFact: PreservedFile = { fileId: c.sha256, kind: c.info.kind, fileName: c.info.fileName };
      if (c.outcome.kind === 'remove') { touched.push(fileFact); cuts.set(c.sha256, null); removed.push(c.sha256); names.removed.push(c.info.fileName); freed += c.stored; return; }
      const bytes = new TextEncoder().encode(text!);
      const gz = await pack(bytes); // STO-12: packed and verified before it is written
      const parsed = parseSource(c.info.kind, c.sha256, text!);
      if (!parsed.ok) return;
      touched.push(fileFact); // only a file that really is cut is a fact
      cuts.set(c.sha256, parsed.parsed);
      rows.push({ sha256: c.sha256, bytes: gz, size: bytes.length });
      names.cut.push(c.info.fileName);
      freed += Math.max(0, c.stored - gz.length);
    });
    if (touched.length === 0) return refused(vault, work, MSG_NOT_OFFERED);

    // 3. The preserved facts, from the full run.
    const fullReport = reportInputOf(vault, full.items, full.home.homes, previous);
    const trips = tripsToPreserve(fullReport, at);
    const taken = extractFacts(full, at, inputs.timeZone, touched, trips, previous);
    // A removal at a seam below the one a reset left behind adds files only: the older facts keep standing for what is before them.
    const facts: PreservedFacts = previous !== null && at <= previous.at ? { ...previous, files: taken.files } : taken;

    // 4. A run on the cut files with the facts, and 5. the safety check.
    let cut = runPipeline({ ...input, ...cutMap.input, ...withCuts(l.files as unknown as PipelineInput, cuts), given: { ...l.given, preserved: facts } });
    if (hooks.afterCutRun !== undefined) cut = hooks.afterCutRun(cut);
    const reports = { full: buildReport(fullReport), cut: buildReport(reportInputOf(vault, cut.items, cut.home.homes, facts)), fromYear: year };
    const why = keptDifference(full, cut, facts.at, reports);
    if (why !== null) return refused(vault, work, MSG_WOULD_CHANGE);
    // STO-15 (h): what the removal changes, per tax year, as every cleanup check shows it; a commit that finds other changes than the check showed writes nothing.
    const changes = cleanupChanges(reports.full, reports.cut, full, cut, inputs.timeZone, before(at));
    if (opts.expect !== undefined && JSON.stringify({ removed: names.removed, cut: names.cut, changes }) !== JSON.stringify(opts.expect)) return refused(vault, work, MSG_CHANGED_SINCE_CHECK);
    if (opts.check === true) return { ok: true, status: readStatus(vault, work), freed: Math.max(0, freed), cut: names.cut, removed: names.removed, date: k.date, changes };

    // 6. The working DB first, then one vault transaction (a failed one leaves the vault as it was; the next start recomputes, STO-03).
    const sizes = new Map(rows.map((r) => [r.sha256, r.size]));
    const records = [...l.stored.values()].filter((s) => !removed.includes(s.sha256)).map((s) => sourceRecord(sizes.has(s.sha256) ? { sha256: s.sha256, size: sizes.get(s.sha256)! } : s));
    writeWork(work, cut, l.rejected, PIPELINE_VERSION, now, records, buildTracks(cut), buildRoadPlans(cut), { inputs: hashRun({ given: { ...l.given, preserved: facts }, answers: l.answers, mapId: roadMapId(l.map) }), applied: l.record.applied }); // STO-16: the cut run's own inputs, with the new preserved facts
    keepRoutes(vault, l.map, cutMap.routes());
    commitHistoryRemoval(vault, { removed, cut: rows.map((r) => ({ ...r, cutBefore: at })), cutoff: { date: k.date, at, removedAt: now }, facts });
    return { ok: true, status: readStatus(vault, work), freed: Math.max(0, freed), cut: names.cut, removed: names.removed, date: k.date, changes };
  });
  // 7. STO-12: a best-effort vacuum under STO-11's mark, when enough pages are free.
  if (r.ok && opts.check !== true && needsVacuum(vault)) { try { await guarded(work, now, async () => { vault.exec('VACUUM'); }); } catch { /* the vault keeps its size */ } }
  return r.ok ? { ...r, status: readStatus(vault, work) } : r;
}

function refused(vault: Database, work: Database, message: string): HistoryResult {
  return { ok: false, status: readStatus(vault, work), message };
}

/** STO-13 (g): a reset deletes the setting only (one vault transaction), then recomputes; the facts and their seam stay. */
export async function resetHistory(vault: Database, work: Database, now: number): Promise<StorageStatus> {
  vault.transaction(() => { resetHistoryCutoff(vault); });
  return recompute(vault, work, now);
}

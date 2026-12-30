// STO-15 (design 0051; D-74): the check and the commit of an advanced cleanup: a file, a date range (of one kind or all, with or without
// the odometer readings in it, or from the start of the data to a December 31), or the kept facts.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { addCutRange, checkDates, cleanupChanges, localMidnight, nextDate, type CleanupChanges } from '../core/cleanup';
import type { DashcamFacts } from '../core/dashcam';
import type { IntervalAnswer, OdometerReading } from '../core/items';
import { PIPELINE_VERSION, runPipeline, type PipelineInput } from '../core/pipeline';
import { buildReport } from '../core/report';
import type { CutRange } from '../core/timeline';
import { dateOf } from '../core/vehicles';
import { pack } from '../storage/gzip';
import { commitCleanup, cutoffMs, listRawSources, readAnswers, readRawSourceById, readVaultInputs, roadMapId, type HistoryCutoff, type SourceKind } from '../storage/vault';
import { invalidateComputed, writeWork, type InputsRecord } from '../storage/work';
import { buildRoadPlans, buildTracks, readItems, reportInputOf } from './days';
import { cutAll, isCurrent, MSG_CHANGED_SINCE_CHECK, MSG_NEEDS_RECOMPUTE, removeHistory, seamOf, withCuts } from './history';
import type { StorageStatus } from './protocol';
import { guarded, hashRun, keepRoutes, load, needsVacuum, waitForBatch, parseSource, readStatus, sourceRecord, type ParsedFile } from './recompute';
import { openRoadMap } from './roadMap';

/**
 * STO-15 (d) to (h). A range is picked as local dates, first and last, both included; `kinds` is one kind or `all`; `readings` adds the
 * odometer readings whose time is in those dates (Q3). `facts` removes the kept facts of STO-13 (Q4).
 */
export type CleanupAction =
  | { file: string }
  | { range: { from: string; to: string }; kinds: 'all' | SourceKind; readings: boolean }
  | { facts: true };

export const MSG_CHANGED = MSG_CHANGED_SINCE_CHECK;
const MSG_NO_FILE = 'This file is no longer stored.';
export const MSG_RESET_CUTOFF_FIRST = 'Reset the history cutoff first.';
const MSG_NO_FACTS = 'No kept history facts are stored.';
const MSG_NOTHING = 'Nothing is stored in these dates.';
const MSG_BAD = 'This cleanup is not valid.';
const KINDS: readonly string[] = ['timeline', 'doordash', 'dashcam', 'sms', 'card', 'gpay'];

/** A file by kind and name; `kind` is null where only the name is known (a removal from the start, STO-13's lists). Names are untrusted text. */
export interface Named { kind: SourceKind | null; fileName: string }
/** An interval answer a removed reading takes with it (Q2), with the vehicle's name. */
export interface LostAnswer { vehicle: string; from: number; to: number; answer: IntervalAnswer['answer'] }

/** STO-15 (b): what the check shows; `frees` is about: the stored bytes of the removed rows and what the cut rows lose. */
export interface CleanupSummary {
  /** `oldest`: the range went from the start to a December 31 and works as STO-13's removal (h). */
  mode: 'file' | 'range' | 'oldest' | 'facts';
  removed: Named[]; cut: Named[];
  /** (e): files kept whole because a clock period in review or with an answer is in them. */
  held: Named[];
  readings: number; answers: LostAnswer[];
  /** (g): the history facts removed. */
  facts: number;
  frees: number; timeZone: string;
  /** (h): the cutoff date the removal sets. */
  date: string | null;
  changes: CleanupChanges;
}
export type CleanupCheck = ({ ok: true; status: StorageStatus } & CleanupSummary) | { ok: false; status: StorageStatus; message: string };
export type CleanupResult = CleanupCheck;
/** STO-15 (c): what a commit must find again, as the check showed it: everything of the summary but the status. */
export type CheckedCleanup = Pick<CleanupSummary, 'removed' | 'cut' | 'held' | 'readings' | 'answers' | 'facts' | 'changes'>;
const checkedOf = (s: CheckedCleanup): string => JSON.stringify({ removed: s.removed, cut: s.cut, held: s.held, readings: s.readings, answers: s.answers, facts: s.facts, changes: s.changes });
const fileNames = (list: readonly Named[]): string[] => list.map((n) => n.fileName);

/** STO-15: what the menu lists: the stored files, the cutoff and kept facts, and the dates the data covers. `current`: the working DB is current, so a check can run. */
export interface CleanupMenu {
  current: boolean; timeZone: string; cutoff: HistoryCutoff | null; facts: number; first: string | null; last: string | null;
  files: { sha256: string; kind: SourceKind; fileName: string; importedAt: number; size: number; cut: boolean }[];
}
export function readCleanupMenu(vault: Database, work: Database): CleanupMenu {
  const inputs = readVaultInputs(vault);
  const current = isCurrent(vault, work);
  const items = current ? readItems(work) : [];
  const date = dateOf(inputs.timeZone);
  return {
    current, timeZone: inputs.timeZone, cutoff: inputs.cutoff, facts: vault.selectValue('SELECT count(*) FROM history_fact') as number,
    first: items.length === 0 ? null : date(items[0]!.start), last: items.length === 0 ? null : date(items[items.length - 1]!.end),
    files: listRawSources(vault).map((s) => ({ sha256: s.sha256, kind: s.kind, fileName: s.fileName, importedAt: s.importedAt, size: s.size, cut: s.cutBefore !== null || s.cutRanges !== null })),
  };
}

/** STO-15: the action of a request from the page, checked; null when it is not one of the three shapes. */
export function readAction(v: unknown): CleanupAction | null {
  if (typeof v !== 'object' || v === null) return null;
  const a = v as Record<string, unknown>;
  if (typeof a.file === 'string') return a.file.length > 0 && a.file.length <= 128 ? { file: a.file } : null;
  if (a.facts === true) return { facts: true };
  const r = a.range as Record<string, unknown> | null | undefined;
  if (typeof r !== 'object' || r === null || typeof r.from !== 'string' || typeof r.to !== 'string' || typeof a.readings !== 'boolean') return null;
  if (a.kinds !== 'all' && !(typeof a.kinds === 'string' && KINDS.includes(a.kinds))) return null;
  return { range: { from: r.from, to: r.to }, kinds: a.kinds as 'all' | SourceKind, readings: a.readings };
}

/** Test hook: the one place the run on the change set can be changed, standing for "the data changed since the check". */
export interface CleanupHooks { afterCleanupRun?: (r: ReturnType<typeof runPipeline>) => ReturnType<typeof runPipeline> }

type Run = ReturnType<typeof runPipeline>;
interface CutRow { sha256: string; gz: Uint8Array; size: number; ranges: string }
interface Evaluated {
  summary: CleanupSummary; after: Run; /** DIST-12: the routes of `after`, to keep. */ routes: string | null; record: InputsRecord; loaded: Awaited<ReturnType<typeof load>>;
  gone: string[]; cuts: CutRow[]; readingIds: string[]; intervalKeys: string[];
  /** (g) The rows whose `cut_before` becomes a cut range, with their new `cut_ranges`; null when the facts stay. */
  factRanges: { sha256: string; ranges: string | null }[] | null;
}
type Refusal = { refused: string };

/** STO-15 (e): the range's seams: each edge moves to the start of the work day (D-29) that contains it. */
function rangeSeams(full: Run, timeZone: string, from: string, to: string): CutRange {
  const known = full.home.homes.length > 0;
  return {
    from: seamOf(full.items, known, timeZone, localMidnight(from, timeZone)),
    to: seamOf(full.items, known, timeZone, localMidnight(nextDate(to), timeZone)),
  };
}

/** STO-15 (5.1) steps 2 to 4: the full run, a run on the change set, both reports and what differs. Writes nothing to either database. */
async function evaluate(vault: Database, action: CleanupAction, hooks: CleanupHooks, now: number): Promise<Evaluated | Refusal> {
  const l = await load(vault);
  const inputs = readVaultInputs(vault);
  const timeZone = l.given.timeZone;
  const roads = openRoadMap(l.map);
  let map = roads.run(); // DIST-12: the routes of the run that is written, so none of a removed drive stays
  const input: PipelineInput = { ...l.files, given: l.given, answers: l.answers, ...map.input };
  const full = runPipeline(input);
  const preserved = inputs.preserved;
  const sources = [...l.stored.values()].map((s) => ({ id: s.id, sha256: s.sha256, kind: s.kind, fileName: s.fileName }));

  const cuts = new Map<string, ParsedFile | null>();
  const rows: CutRow[] = [];
  const removed: Named[] = [], cut: Named[] = [], held: Named[] = [];
  const gone: string[] = [];
  let frees = 0, mode: CleanupSummary['mode'], daysRange: CutRange | null = null;
  let readingsGone: OdometerReading[] = [], answersGone: { key: string; value: IntervalAnswer }[] = [];
  let facts = 0;
  let factRanges: Evaluated['factRanges'] = null;
  let withoutFacts = false;

  if ('file' in action) {
    mode = 'file';
    const src = l.stored.get(action.file);
    if (src === undefined) return { refused: MSG_NO_FILE };
    cuts.set(src.sha256, null); gone.push(src.sha256);
    removed.push({ kind: src.kind, fileName: src.fileName });
    frees += readRawSourceById(vault, src.id)?.bytes.length ?? 0;
  } else if ('facts' in action) {
    mode = 'facts';
    if (inputs.cutoff !== null) return { refused: MSG_RESET_CUTOFF_FIRST };
    facts = vault.selectValue('SELECT count(*) FROM history_fact') as number;
    if (facts === 0 || preserved === null) return { refused: MSG_NO_FACTS };
    withoutFacts = true;
    // A row cut by a history removal records its seam as a cut range, so a backup of it still restores (STO-07).
    // A seam of 0 or less (no range to record) still clears `cut_before`, as its facts go: `ranges` then stays what the row had.
    factRanges = vault.selectObjects('SELECT sha256, cut_ranges, cut_before FROM raw_source WHERE cut_before IS NOT NULL ORDER BY id')
      .map((r) => ({ sha256: r.sha256 as string, ranges: addCutRange(r.cut_ranges as string | null, { from: 0, to: r.cut_before as number }, now) ?? (r.cut_ranges as string | null) }));
  } else {
    mode = 'range';
    const { from, to } = action.range;
    const bad = checkDates(from, to);
    if (bad !== null) return { refused: bad };
    if (action.kinds !== 'all' && !KINDS.includes(action.kinds)) return { refused: MSG_BAD };
    const seams = rangeSeams(full, timeZone, from, to);
    // (b): the check names every other date whose items differ, so it leaves out the picked dates, not the seams: a dash that crosses
    // midnight into the first date takes items of the evening before with it (issue #545).
    const picked: CutRange = { from: localMidnight(from, timeZone), to: localMidnight(nextDate(to), timeZone) };
    daysRange = picked;
    const rangesOf = new Map(listRawSources(vault).map((s) => [s.id, s.cutRanges]));
    const chosen = sources.filter((s) => action.kinds === 'all' || s.kind === action.kinds);
    await cutAll(vault, seams, full.dashcam as DashcamFacts, chosen, async (c, text) => {
      if (c.outcome.kind === 'whole') { if (c.outcome.held === true) held.push({ kind: c.info.kind, fileName: c.info.fileName }); return; }
      if (c.outcome.kind === 'remove') {
        cuts.set(c.sha256, null); gone.push(c.sha256); removed.push({ kind: c.info.kind, fileName: c.info.fileName }); frees += c.stored;
        return;
      }
      const bytes = new TextEncoder().encode(text!);
      const gz = await pack(bytes); // STO-12: packed and verified before it is written
      const parsed = parseSource(c.info.kind, c.sha256, text!);
      if (!parsed.ok) return;
      const ranges = addCutRange(rangesOf.get(c.info.id) ?? null, seams, now);
      if (ranges === null) return; // nothing of the range lies before now: nothing was stored there
      cuts.set(c.sha256, parsed.parsed);
      rows.push({ sha256: c.sha256, gz, size: bytes.length, ranges });
      cut.push({ kind: c.info.kind, fileName: c.info.fileName });
      frees += Math.max(0, c.stored - gz.length);
    });
    if (action.readings) {
      // (f): the readings whose time is inside the picked local dates, with the interval answers keyed to them (Q2).
      readingsGone = readAnswers(vault, ['odometer']).map((r) => r.value as OdometerReading).filter((r) => r.at >= picked.from && r.at < picked.to);
      answersGone = readAnswers(vault, ['odometerIntervals'])
        .map((r) => ({ key: r.key, value: r.value as IntervalAnswer }))
        .filter((a) => readingsGone.some((r) => r.vehicle === a.value.vehicle && (a.value.from === r.at || a.value.to === r.at)));
    }
    if (cuts.size === 0 && readingsGone.length === 0) return { refused: held.length > 0 ? `${MSG_NOTHING} Files with a clock period in review or with your answer are kept whole.` : MSG_NOTHING };
  }

  let after: Run = full;
  if (cuts.size > 0 || withoutFacts) {
    map = roads.run();
    after = runPipeline({ ...input, ...map.input, ...withCuts(l.files as unknown as PipelineInput, cuts), given: { ...l.given, preserved: withoutFacts ? null : l.given.preserved } });
  }
  if (hooks.afterCleanupRun !== undefined) after = hooks.afterCleanupRun(after);
  const goneIds = new Set(readingsGone.map((r) => r.id)), goneKeys = new Set(answersGone.map((a) => a.key));
  const odometer = readingsGone.length === 0 ? undefined : {
    readings: readAnswers(vault, ['odometer']).map((r) => r.value as OdometerReading).filter((r) => !goneIds.has(r.id)),
    explained: readAnswers(vault, ['odometerIntervals']).filter((r) => !goneKeys.has(r.key)).map((r) => r.value as IntervalAnswer),
  };
  const changes = cleanupChanges(
    buildReport(reportInputOf(vault, full.items, full.home.homes, preserved)),
    buildReport(reportInputOf(vault, after.items, after.home.homes, withoutFacts ? null : preserved, odometer)),
    full, after, timeZone, daysRange,
  );
  const names = new Map(inputs.vehicles.vehicles.map((v) => [v.id, v.name]));
  return {
    summary: {
      mode, removed, cut, held, readings: readingsGone.length, facts, frees, timeZone, date: null, changes,
      answers: answersGone.map(({ value: a }) => ({ vehicle: names.get(a.vehicle) ?? a.vehicle, from: a.from, to: a.to, answer: a.answer })),
    },
    after, routes: map.routes(), record: { inputs: hashRun({ given: { ...l.given, preserved: withoutFacts ? null : l.given.preserved }, answers: l.answers, mapId: roadMapId(l.map) }), applied: l.record.applied }, loaded: l, gone, cuts: rows, readingIds: [...goneIds], intervalKeys: [...goneKeys], factRanges,
  };
}

const refused = (vault: Database, work: Database, message: string): { ok: false; status: StorageStatus; message: string } => ({ ok: false, status: readStatus(vault, work), message });
const isRefusal = (e: Evaluated | Refusal): e is Refusal => 'refused' in e;

/**
 * STO-15 (h): a range of all kinds from the start of the data (the first date or before) to a December 31 of a year before the current
 * one works as STO-13's removal of everything before the next January 1. Returns that January 1's year, or null for any other range.
 */
function oldestYear(vault: Database, work: Database, action: CleanupAction, now: number): number | null {
  if (!('range' in action) || action.kinds !== 'all' || action.readings || checkDates(action.range.from, action.range.to) !== null) return null;
  if (!action.range.to.endsWith('-12-31')) return null;
  const items = readItems(work);
  if (items.length === 0) return null;
  const inputs = readVaultInputs(vault);
  if (action.range.from > dateOf(inputs.timeZone)(items[0]!.start)) return null;
  const year = Number(action.range.to.slice(0, 4)) + 1;
  const first = Number(dateOf(inputs.timeZone)(items[0]!.start).slice(0, 4)), current = Number(dateOf(inputs.timeZone)(now).slice(0, 4));
  const cutoff = cutoffMs(inputs);
  const january = localMidnight(`${year}-01-01`, inputs.timeZone);
  // Only the years STO-13 could remove, up to the current one; anything else is an ordinary range. A December 31 after all the data
  // (no item ends at or after that January 1) is an ordinary range too, with its own correct check.
  if (!items.some((it) => it.end >= january)) return null;
  return year > first && year <= current && (cutoff === null || january > cutoff) ? year : null;
}

/** STO-15 (b): read-only, under STO-11's mark; the working DB and the vault are not written. */
export async function checkCleanup(vault: Database, work: Database, now: number, action: CleanupAction): Promise<CleanupCheck> {
  await waitForBatch(work); // STO-16: a batched run in flight lands first
  if (!isCurrent(vault, work)) return refused(vault, work, MSG_NEEDS_RECOMPUTE);
  const year = oldestYear(vault, work, action, now);
  if (year !== null) {
    const r = await removeHistory(vault, work, now, year, {}, { anyYear: true, check: true });
    if (!r.ok) return refused(vault, work, r.message);
    const timeZone = readVaultInputs(vault).timeZone;
    const named = (names: string[]): Named[] => names.map((fileName) => ({ kind: null, fileName }));
    return { ok: true, status: r.status, mode: 'oldest', removed: named(r.removed), cut: named(r.cut), held: [], readings: 0, answers: [], facts: 0, frees: r.freed, timeZone, date: r.date, changes: r.changes };
  }
  const e = await guarded(work, now, () => evaluate(vault, action, {}, now));
  if (isRefusal(e)) return refused(vault, work, e.refused);
  return { ok: true, status: readStatus(vault, work), ...e.summary };
}

/**
 * STO-15 (c): the check's runs again; when what differs is not equal to `checked`, nothing is written. Else the working DB from the
 * second run (STO-03), then one vault transaction, then a best-effort vacuum (STO-13 e).
 */
export async function runCleanup(vault: Database, work: Database, now: number, action: CleanupAction, checked: CheckedCleanup, hooks: CleanupHooks = {}): Promise<CleanupResult> {
  await waitForBatch(work); // STO-16
  if (!isCurrent(vault, work)) return refused(vault, work, MSG_NEEDS_RECOMPUTE);
  const c = checked as Partial<CheckedCleanup> | null;
  if (typeof c !== 'object' || c === null || !Array.isArray(c.removed) || !Array.isArray(c.cut) || !Array.isArray(c.held) || !Array.isArray(c.answers)) return refused(vault, work, MSG_CHANGED);
  const year = oldestYear(vault, work, action, now);
  if (year !== null) {
    // The oldest-years path has no held files, readings, answers or facts; a check that showed any is not what this finds.
    if (checked.held.length > 0 || checked.readings !== 0 || checked.answers.length > 0 || checked.facts !== 0) return refused(vault, work, MSG_CHANGED);
    const r = await removeHistory(vault, work, now, year, {}, { anyYear: true, expect: { removed: fileNames(checked.removed), cut: fileNames(checked.cut), changes: checked.changes } });
    if (!r.ok) return refused(vault, work, r.message);
    const timeZone = readVaultInputs(vault).timeZone;
    const named = (names: string[]): Named[] => names.map((fileName) => ({ kind: null, fileName }));
    return { ok: true, status: r.status, mode: 'oldest', removed: named(r.removed), cut: named(r.cut), held: [], readings: 0, answers: [], facts: 0, frees: r.freed, timeZone, date: r.date, changes: r.changes };
  }
  const r = await guarded<CleanupResult>(work, now, async () => {
    const e = await evaluate(vault, action, hooks, now);
    if (isRefusal(e)) return refused(vault, work, e.refused);
    if (checkedOf(e.summary) !== checkedOf(checked)) return refused(vault, work, MSG_CHANGED);
    const gone = new Set(e.gone), sizes = new Map(e.cuts.map((c) => [c.sha256, c.size]));
    const records = [...e.loaded.stored.values()].filter((s) => !gone.has(s.sha256)).map((s) => sourceRecord(sizes.has(s.sha256) ? { sha256: s.sha256, size: sizes.get(s.sha256)! } : s));
    writeWork(work, e.after, e.loaded.rejected, PIPELINE_VERSION, now, records, buildTracks(e.after), buildRoadPlans(e.after), e.record);
    keepRoutes(vault, e.loaded.map, e.routes);
    try {
      commitCleanup(vault, {
        removed: e.gone, cut: e.cuts.map((c) => ({ sha256: c.sha256, bytes: c.gz, size: c.size, ranges: c.ranges })),
        readings: e.readingIds, intervals: e.intervalKeys, facts: e.factRanges,
      });
    } catch (err) {
      // The vault is as it was, but the working DB already shows the cleanup: STO-03's record goes, so the next start recomputes it.
      try { invalidateComputed(work); } catch { /* the mark of the run stays, and so does the stale record's check */ }
      throw err;
    }
    return { ok: true, status: readStatus(vault, work), ...e.summary };
  });
  if (r.ok && needsVacuum(vault)) { try { await guarded(work, now, async () => { vault.exec('VACUUM'); }); } catch { /* the vault keeps its size */ } }
  return r.ok ? { ...r, status: readStatus(vault, work) } : r;
}

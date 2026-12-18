// STO-15 (design 0051): the check and the commit of an advanced cleanup. Not wired to the page yet: the menu waits for Kirill's answers.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { cleanupChanges, type CleanupChanges } from '../core/cleanup';
import { PIPELINE_VERSION, runPipeline, type PipelineInput } from '../core/pipeline';
import { buildReport } from '../core/report';
import { commitCleanup, readRawSourceById, readVaultInputs, type SourceKind } from '../storage/vault';
import { writeWork } from '../storage/work';
import { buildTracks, reportInputOf } from './days';
import { isCurrent, MSG_NEEDS_RECOMPUTE, withCuts } from './history';
import type { StorageStatus } from './protocol';
import { guarded, load, needsVacuum, readStatus, sourceRecord } from './recompute';

/** STO-15 (d): the one action built so far, remove a stored file by its file id; date ranges, readings and facts wait for answers. */
export type CleanupAction = { file: string };

export const MSG_CHANGED = 'Your data changed since the check, so nothing was removed. Check again.';
const MSG_NO_FILE = 'This file is no longer stored.';

/** STO-15 (b): what the check shows; names are untrusted text. `frees` is about: the stored bytes of the removed rows. */
export type CleanupCheck =
  | { ok: true; status: StorageStatus; removed: { kind: SourceKind; fileName: string }[]; frees: number; changes: CleanupChanges }
  | { ok: false; status: StorageStatus; message: string };
export type CleanupResult =
  | { ok: true; status: StorageStatus; removed: { kind: SourceKind; fileName: string }[]; freed: number; changes: CleanupChanges }
  | { ok: false; status: StorageStatus; message: string };

/** Test hook: the one place the run on the change set can be changed, standing for "the data changed since the check". */
export interface CleanupHooks { afterCleanupRun?: (r: ReturnType<typeof runPipeline>) => ReturnType<typeof runPipeline> }

interface Evaluated { removed: { sha256: string; kind: SourceKind; fileName: string }[]; frees: number; changes: CleanupChanges; after: ReturnType<typeof runPipeline>; loaded: Awaited<ReturnType<typeof load>> }

/** STO-15 (5.1) steps 2 to 4: the full run, a run on the change set, both reports and what differs. Writes nothing. */
async function evaluate(vault: Database, action: CleanupAction, hooks: CleanupHooks): Promise<Evaluated | null> {
  const l = await load(vault);
  const src = l.stored.get(action.file);
  if (src === undefined) return null;
  const input: PipelineInput = { ...l.files, given: l.given, answers: l.answers };
  const full = runPipeline(input);
  let after = runPipeline({ ...input, ...withCuts(l.files as unknown as PipelineInput, new Map([[src.sha256, null]])) }); // STO-15 (d): the file is left out
  if (hooks.afterCleanupRun !== undefined) after = hooks.afterCleanupRun(after);
  const preserved = readVaultInputs(vault).preserved;
  const timeZone = l.given.timeZone;
  const changes = cleanupChanges(
    buildReport(reportInputOf(vault, full.items, full.home.homes, preserved)), buildReport(reportInputOf(vault, after.items, after.home.homes, preserved)), full, after, timeZone, null,
  );
  const row = readRawSourceById(vault, src.id);
  return { removed: [{ sha256: src.sha256, kind: src.kind, fileName: src.fileName }], frees: row?.bytes.length ?? 0, changes, after, loaded: l };
}

const refused = (vault: Database, work: Database, message: string): { ok: false; status: StorageStatus; message: string } => ({ ok: false, status: readStatus(vault, work), message });
const names = (e: Evaluated): { kind: SourceKind; fileName: string }[] => e.removed.map(({ kind, fileName }) => ({ kind, fileName }));

/** STO-15 (b): read-only, under STO-11's mark; the working DB and the vault are not written. */
export async function checkCleanup(vault: Database, work: Database, now: number, action: CleanupAction): Promise<CleanupCheck> {
  if (!isCurrent(vault, work)) return refused(vault, work, MSG_NEEDS_RECOMPUTE);
  const e = await guarded(work, now, () => evaluate(vault, action, {}));
  if (e === null) return refused(vault, work, MSG_NO_FILE);
  return { ok: true, status: readStatus(vault, work), removed: names(e), frees: e.frees, changes: e.changes };
}

/**
 * STO-15 (c): the check's runs again; when what differs is not equal to `checked`, nothing is written. Else the working DB from the
 * second run (STO-03), then one vault transaction, then a best-effort vacuum (STO-13 e).
 */
export async function runCleanup(vault: Database, work: Database, now: number, action: CleanupAction, checked: CleanupChanges, hooks: CleanupHooks = {}): Promise<CleanupResult> {
  if (!isCurrent(vault, work)) return refused(vault, work, MSG_NEEDS_RECOMPUTE);
  const r = await guarded<CleanupResult>(work, now, async () => {
    const e = await evaluate(vault, action, hooks);
    if (e === null) return refused(vault, work, MSG_NO_FILE);
    if (JSON.stringify(e.changes) !== JSON.stringify(checked)) return refused(vault, work, MSG_CHANGED);
    const gone = new Set(e.removed.map((x) => x.sha256));
    const records = [...e.loaded.stored.values()].filter((s) => !gone.has(s.sha256)).map(sourceRecord);
    writeWork(work, e.after, e.loaded.rejected, PIPELINE_VERSION, now, records, buildTracks(e.after));
    commitCleanup(vault, { removed: [...gone] });
    return { ok: true, status: readStatus(vault, work), removed: names(e), freed: e.frees, changes: e.changes };
  });
  if (r.ok && needsVacuum(vault)) { try { await guarded(work, now, async () => { vault.exec('VACUUM'); }); } catch { /* the vault keeps its size */ } }
  return r.ok ? { ...r, status: readStatus(vault, work) } : r;
}

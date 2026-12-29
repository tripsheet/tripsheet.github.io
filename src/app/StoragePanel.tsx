import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { requestPersistence, type Persistence } from '../storage/persist';
import { exportDue, type ImportConfirm } from '../storage/vaultFile';
import { Confirm } from './Confirm';
import { CleanupPanel } from './CleanupPanel';
import { HistoryPanel } from './HistoryPanel';
import { ImportPanel } from './ImportPanel';
import { MapWayOut } from './RemoveRoadMap';
import { downloadBackup, downloadVault, importBytes, recomputeFromScratch, watchStorage, type StorageState } from '../worker/client';
import { MSG_IMPORT_RUN_FAILED } from '../worker/protocol';

const PERSISTENCE_TEXT: Record<Persistence, string> = {
  granted: 'granted',
  denied: "not granted: the browser may delete Tripsheet's data when space runs low",
  unsupported: 'not supported by this browser',
};

// Persistence is asked once per page load, after storage is open; a blocked tab never asks.
let asked: Promise<Persistence> | null = null;

/** STO-11 (D-56): shown while the mark of a cut-off recompute is in the working DB. */
const RUN_CUT_OFF_TEXT = 'The last recompute did not finish, perhaps because the device ran out of memory, so it was not started again. Your data is safe: export the vault or make a backup, then press "Recompute from scratch" to try again.';

const when = (t: number): string => new Date(t).toLocaleString();

// STO-14 (D-66, issue #218): on iPhone and iPad an app added to the home screen keeps storage apart from Safari.
// `navigator.standalone` exists only in Safari on iOS/iPadOS and is true only in such an installed app.
const IOS_INSTALLED = typeof navigator !== 'undefined' && (navigator as { standalone?: boolean }).standalone === true;
const IOS_INSTALLED_TEXT =
  'This installed app keeps its own data, apart from Safari. To bring data over, make a full backup in Safari and restore it here.';

/** STO-06, STO-07 (Q1): plain text above the buttons that replace, back up or cancel; every number is ours, nothing comes from the file's text. */
export function confirmText(c: ImportConfirm): string {
  const part = (h: { rawSources: number; answers: number; settings: number; facts: number; cutoff: string | null }): string =>
    `${h.answers} answers, ${h.settings} settings${c.sources ? `, ${h.rawSources} files` : ''}${h.facts > 0 ? `, ${h.facts} kept history facts${h.cutoff !== null ? `, history cutoff ${h.cutoff}` : ''}` : ''}`;
  const changed = c.here.changedSinceExport
    ? c.here.exportedAt === null
      ? 'This browser has changes that were never exported.'
      : `This browser changed since its last export on ${when(c.here.exportedAt)}.`
    : 'This browser has no changes since its last export.';
  const gone = c.sources && c.missingFromBackup > 0 ? ` ${c.missingFromBackup} files here are not in the backup and will be removed.` : '';
  return `This browser already holds Tripsheet data: ${part(c.here)}. Importing replaces them with the file's: ${part(c.file)}. ${changed}${gone}`;
}

/** The storage status (design 0020): text only; every value is rendered as text (D-21). */
export function StoragePanel() {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [persistence, setPersistence] = useState<Persistence | null>(null);
  const [running, setRunning] = useState<'recompute' | 'export' | 'backup' | 'import' | 'sources' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mapMayHelp, setMapMayHelp] = useState(false); // DIST-12: the error is of a run or a backup, which read the road map, not of a refused file
  const [asking, setAsking] = useState<{ file: File; confirm: ImportConfirm } | null>(null); // STO-06: an import over data, not written yet
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => watchStorage(setState), []);
  const ready = state.kind === 'ready';
  useEffect(() => {
    if (!ready) return;
    asked ??= requestPersistence();
    void asked.then(setPersistence);
  }, [ready]);

  // Runs one worker request at a time from the page's side; errors are shown as text.
  const run = (what: 'recompute' | 'export' | 'backup' | 'import', job: () => Promise<unknown>): void => {
    setRunning(what);
    setError(null);
    job().catch((e: unknown) => {
      const text = e instanceof Error ? e.message : String(e);
      setError(text);
      setMapMayHelp(what === 'recompute' || what === 'backup' || text.startsWith(MSG_IMPORT_RUN_FAILED));
    }).finally(() => setRunning(null));
  };
  const recompute = (): void => run('recompute', recomputeFromScratch);
  // STO-05: the vault JSON. STO-07: the full backup.
  const exportJson = (): void => run('export', downloadVault);
  const exportZip = (): void => run('backup', downloadBackup);
  // STO-06, STO-07: the file is untrusted; the worker checks it, the page never parses it. If the vault holds data
  // the worker answers with what would be replaced; only "Replace my data with the file" sends the same bytes again with `replace`.
  const pick = (e: ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    run('import', async () => {
      const first = await importBytes(file, false);
      if ('confirm' in first) setAsking({ file, confirm: first.confirm });
    });
  };
  const replace = (file: File): void => run('import', () => importBytes(file, true).finally(() => setAsking(null))); // also after a failure: it can come after the data was replaced
  const button = { minHeight: 44, padding: '0 1rem' };
  const off = running !== null || asking !== null; // the question names what is stored now, so nothing else may change it

  return (
    <section aria-label="Storage">
      <h2>Storage</h2>
      {state.kind === 'starting' && <p>{state.compressing === undefined ? 'Opening storage…' : `Compressing stored files: ${state.compressing.done} of ${state.compressing.total}`}</p>}
      {state.kind === 'busy' && (
        <p>
          Tripsheet is already open in another tab or window. Its data can be used in one tab at a time. Close the
          other tab and this one opens by itself.
        </p>
      )}
      {state.kind === 'failed' && <p role="alert">{state.error}</p>}
      {state.kind === 'ready' && (
        <>
          {state.error !== undefined && <p role="alert">Computing at startup failed: {state.error}</p>}
          {state.status.runCutOff && <p role="alert">{RUN_CUT_OFF_TEXT}</p>}
          {(state.error !== undefined || state.status.runCutOff) && <MapWayOut state={state} />}
          {IOS_INSTALLED && <p>{IOS_INSTALLED_TEXT}</p>}
          <ul>
            <li>Persistent storage: {persistence === null ? 'asking…' : PERSISTENCE_TEXT[persistence]}</li>
            <li>Vault schema version: {state.status.vaultSchema}</li>
            <li>Pipeline version: stored {state.status.computedVersion ?? 'none'}, current {state.status.pipelineVersion}</li>
            <li>Raw source files: {state.status.rawSources}</li>
            <li>Stops: {state.status.stops}, trips: {state.status.trips}</li>
            {state.status.rejected > 0 && <li>Files that could not be read: {state.status.rejected}</li>}
            <li>
              Vault last exported: {state.status.exportedAt === null ? 'never' : new Date(state.status.exportedAt).toLocaleString()}
              {state.status.changedSinceExport ? ', changed since' : ''}
            </li>
            <li>Last computed: {state.status.computedAt === null ? 'never' : new Date(state.status.computedAt).toLocaleString()}</li>
          </ul>
          {/* STO-08: this line, and the banner on the home screen (design 0021, Q2). */}
          {exportDue(state.status.changedSinceExport, state.status.exportedAt, Date.now()) && (
            <p role="status">Your answers or settings changed since the last export. Export the vault to keep a copy.</p>
          )}
          <p>
            <button type="button" onClick={recompute} disabled={off} style={button}>
              {running === 'recompute' ? 'Recomputing…' : 'Recompute from scratch'}
            </button>{' '}
            <button type="button" onClick={exportJson} disabled={off} style={button}>
              {running === 'export' ? 'Exporting…' : 'Export vault'}
            </button>{' '}
            <button type="button" onClick={exportZip} disabled={off} style={button}>
              {running === 'backup' ? 'Exporting…' : 'Download full backup'}
            </button>{' '}
            <button type="button" onClick={() => fileInput.current?.click()} disabled={off} style={button}>
              {running === 'import' ? 'Importing…' : 'Import vault or backup'}
            </button>
            <input ref={fileInput} type="file" accept=".json,.zip" onChange={pick} hidden />
          </p>
          {asking !== null && (
            // The export state is read live: a backup made here changes it.
            <Confirm text={confirmText({ ...asking.confirm, here: { ...asking.confirm.here, changedSinceExport: state.status.changedSinceExport, exportedAt: state.status.exportedAt } })}
              action="Replace my data with the file" busy={running !== null} onConfirm={() => replace(asking.file)} onCancel={() => setAsking(null)}>
              <button type="button" onClick={exportZip} disabled={running !== null} style={button}>Download full backup</button>
            </Confirm>
          )}
          {error !== null && <p role="alert">{error}</p>}
          {error !== null && mapMayHelp && <MapWayOut state={state} />}
          <ImportPanel state={state} disabled={off} onRunning={(b) => setRunning(b ? 'sources' : null)} />
          <HistoryPanel disabled={off} onRunning={(b) => setRunning(b ? 'sources' : null)} />
          <CleanupPanel disabled={off} onRunning={(b) => setRunning(b ? 'sources' : null)} />
        </>
      )}
    </section>
  );
}

import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { requestPersistence, type Persistence } from '../storage/persist';
import { exportDue } from '../storage/vaultFile';
import { backup, exportVault, importFile, recomputeFromScratch, watchStorage, type StorageState } from '../worker/client';

const PERSISTENCE_TEXT: Record<Persistence, string> = {
  granted: 'granted',
  denied: "not granted: the browser may delete Tripsheet's data when space runs low",
  unsupported: 'not supported by this browser',
};

// Persistence is asked once per page load, after storage is open; a blocked tab never asks.
let asked: Promise<Persistence> | null = null;

/** Saves bytes through a Blob URL and a download link; the URL is revoked at once. Text only, no HTML. */
function save(parts: BlobPart[], type: string, name: string): void {
  const url = URL.createObjectURL(new Blob(parts, { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  // Not at once: iOS Safari drops the download if the URL is gone before it starts.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
const localDate = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** The storage status (design 0020): text only; every value is rendered as text (D-21). */
export function StoragePanel() {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [persistence, setPersistence] = useState<Persistence | null>(null);
  const [running, setRunning] = useState<'recompute' | 'export' | 'backup' | 'import' | null>(null);
  const [error, setError] = useState<string | null>(null);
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
    job().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))).finally(() => setRunning(null));
  };
  const recompute = (): void => run('recompute', recomputeFromScratch);
  // STO-05: the vault JSON. STO-07: the full backup. The file name carries the local date.
  const exportJson = (): void => run('export', async () => save(await exportVault(), 'application/json', `tripsheet-vault-${localDate(new Date())}.json`));
  const exportZip = (): void => run('backup', async () => save(await backup(), 'application/zip', `tripsheet-backup-${localDate(new Date())}.zip`));
  // STO-06, STO-07: the file is untrusted; the worker checks it, the page never parses it.
  const pick = (e: ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) run('import', () => importFile(file));
  };
  const button = { minHeight: 44, padding: '0 1rem' };

  return (
    <section aria-label="Storage">
      <h2>Storage</h2>
      {state.kind === 'starting' && <p>Opening storage…</p>}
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
          {/* STO-08: the reminder is this line only (design 0021, Q2 open). */}
          {exportDue(state.status.changedSinceExport, state.status.exportedAt, Date.now()) && (
            <p role="status">Your answers or settings changed since the last export. Export the vault to keep a copy.</p>
          )}
          <p>
            <button type="button" onClick={recompute} disabled={running !== null} style={button}>
              {running === 'recompute' ? 'Recomputing…' : 'Recompute from scratch'}
            </button>{' '}
            <button type="button" onClick={exportJson} disabled={running !== null} style={button}>
              {running === 'export' ? 'Exporting…' : 'Export vault'}
            </button>{' '}
            <button type="button" onClick={exportZip} disabled={running !== null} style={button}>
              {running === 'backup' ? 'Exporting…' : 'Download full backup'}
            </button>{' '}
            <button type="button" onClick={() => fileInput.current?.click()} disabled={running !== null} style={button}>
              {running === 'import' ? 'Importing…' : 'Import vault or backup'}
            </button>
            <input ref={fileInput} type="file" accept=".json,.zip" onChange={pick} hidden />
          </p>
          {error !== null && <p role="alert">{error}</p>}
        </>
      )}
    </section>
  );
}

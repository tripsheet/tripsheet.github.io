import { useEffect, useState } from 'react';
import { requestPersistence, type Persistence } from '../storage/persist';
import { recomputeFromScratch, watchStorage, type StorageState } from '../worker/client';

const PERSISTENCE_TEXT: Record<Persistence, string> = {
  granted: 'granted',
  denied: "not granted: the browser may delete Tripsheet's data when space runs low",
  unsupported: 'not supported by this browser',
};

// Persistence is asked once per page load, after storage is open; a blocked tab never asks.
let asked: Promise<Persistence> | null = null;

/** The storage status (design 0020): text only; every value is rendered as text (D-21). */
export function StoragePanel() {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [persistence, setPersistence] = useState<Persistence | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => watchStorage(setState), []);
  const ready = state.kind === 'ready';
  useEffect(() => {
    if (!ready) return;
    asked ??= requestPersistence();
    void asked.then(setPersistence);
  }, [ready]);

  const recompute = (): void => {
    setRunning(true);
    setError(null);
    recomputeFromScratch().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))).finally(() => setRunning(false));
  };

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
            <li>Last computed: {state.status.computedAt === null ? 'never' : new Date(state.status.computedAt).toLocaleString()}</li>
          </ul>
          <button type="button" onClick={recompute} disabled={running} style={{ minHeight: 44, padding: '0 1rem' }}>
            {running ? 'Recomputing…' : 'Recompute from scratch'}
          </button>
          {error !== null && <p role="alert">{error}</p>}
        </>
      )}
    </section>
  );
}

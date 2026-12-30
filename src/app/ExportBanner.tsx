import { useEffect, useState } from 'react';
import { exportDue } from '../storage/vaultFile';
import { downloadVault, watchStorage, type StorageState } from '../worker/client';

/** STO-08 (design 0021, Q2): shown at the top of the home screen while the export is due; gone once the user says the file was saved. Text only. */
export function ExportBanner() {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => watchStorage(setState), []);
  if (state.kind !== 'ready' || !exportDue(state.status.changedSinceExport, state.status.exportedAt, Date.now())) return null;
  const exportNow = (): void => {
    setRunning(true);
    setError(null);
    downloadVault().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))).finally(() => setRunning(false));
  };
  return (
    <div role="status" style={{ border: '1px solid #b80', background: '#fff8e0', padding: '0.5rem 1rem', borderRadius: 6 }}>
      <p>Your answers or settings changed since the last export. Export the vault to keep a copy.</p>
      <button type="button" onClick={exportNow} disabled={running} style={{ minHeight: 44, padding: '0 1rem' }}>
        {running ? 'Exporting…' : 'Export vault'}
      </button>
      {error !== null && <p role="alert">{error}</p>}
    </div>
  );
}

import { Component, useEffect, useState, type ReactNode } from 'react';
import { downloadBackup, watchStorage, type StorageState } from '../worker/client';
import { SavedQuestion } from './SavedQuestion';

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** STO-17: around the whole app. A screen that throws while rendering gives way to CrashScreen; going to another screen shows the app again. */
export class CrashBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  override state: { error: string | null } = { error: null };
  static getDerivedStateFromError(e: unknown): { error: string } { return { error: message(e) }; }
  retry = (): void => { if (this.state.error !== null) this.setState({ error: null }); };
  override componentDidMount(): void { window.addEventListener('hashchange', this.retry); }
  override componentWillUnmount(): void { window.removeEventListener('hashchange', this.retry); }
  override render(): ReactNode {
    return this.state.error === null ? this.props.children : <CrashScreen error={this.state.error} onRetry={this.retry} />;
  }
}

/** Text only. The storage worker is outside React, so a backup still works; watching it also starts it when the first screen crashed. */
function CrashScreen({ error, onRetry }: { error: string; onRetry: () => void }) {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => watchStorage(setState), []);
  const backup = (): void => {
    setSaving(true);
    setFailure(null);
    downloadBackup().catch((e: unknown) => setFailure(message(e))).finally(() => setSaving(false));
  };
  return (
    <>
      <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 640, margin: '3rem auto', padding: '0 1rem', lineHeight: 1.5 }}>
        <h1>This screen stopped working</h1>
        <p role="alert">Something went wrong while showing this screen. The data stored in this browser was not changed by it.</p>
        <p>Error: {error}</p>
        {state.kind === 'starting' && <p>Opening storage…</p>}
        {state.kind === 'busy' && <p>Tripsheet is already open in another tab or window. Close it to make a backup here.</p>}
        {state.kind === 'failed' && <p role="alert">{state.error}</p>}
        <p>
          <button type="button" onClick={backup} disabled={saving || state.kind !== 'ready'} style={{ minHeight: 44, padding: '0 1rem' }}>
            {saving ? 'Exporting…' : 'Download full backup'}
          </button>
        </p>
        {failure !== null && <p role="alert">{failure}</p>}
        {/* On the home screen itself the hash does not change, so the link tries it again. */}
        <p><a href="#" onClick={() => { if (window.location.hash === '') onRetry(); }} style={{ display: 'inline-block', minHeight: 44, lineHeight: '44px' }}>Home</a></p>
      </main>
      <SavedQuestion />
    </>
  );
}

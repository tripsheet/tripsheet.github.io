// Advanced cleanup (STO-15, design 0051; D-74): remove a file, a date range (with the readings in it), the kept facts, or everything
// from the start to a December 31. Every action: choose, check (what it removes, frees and changes), offer a backup, confirm.
// File names and every other text from the data are rendered as React text only (CLAUDE.md rule 7).
import { useState } from 'react';
import type { SourceKind } from '../storage/vault';
import type { CleanupAction, CleanupCheck, CleanupMenu } from '../worker/cleanup';
import { checkAdvancedCleanup, clearMapAnswers, downloadBackup, getCleanupMenu, runAdvancedCleanup } from '../worker/client';
import { bytesText, cleanupDone, cleanupParagraphs } from './cleanupText';

const button = { minHeight: 44, padding: '0 1rem' } as const;
type Kinds = 'all' | SourceKind;
const KINDS: [Kinds, string][] = [['all', 'All kinds'], ['timeline', 'Timeline'], ['doordash', 'DoorDash'], ['dashcam', 'Dashcam'], ['sms', 'Texts'], ['card', 'Card statements'], ['gpay', 'Google Pay']];
const KIND_NAME: Record<SourceKind, string> = { timeline: 'Timeline', doordash: 'DoorDash', dashcam: 'Dashcam', sms: 'Texts', card: 'Card statement', gpay: 'Google Pay' };

export function CleanupPanel({ disabled, onRunning }: { disabled: boolean; onRunning: (b: boolean) => void }) {
  const [menu, setMenu] = useState<CleanupMenu | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [kinds, setKinds] = useState<Kinds>('all');
  const [readings, setReadings] = useState(false);
  const [checked, setChecked] = useState<{ action: CleanupAction; check: Extract<CleanupCheck, { ok: true }> } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (): void => {
    getCleanupMenu().then((m) => { setMenu(m); setFrom((f) => (f === '' ? m.first ?? '' : f)); }, (e: unknown) => setMessage(e instanceof Error ? e.message : String(e)));
  };
  const job = (what: () => Promise<void>): void => {
    setBusy(true); onRunning(true); setMessage(null);
    what().catch((e: unknown) => setMessage(e instanceof Error ? e.message : String(e))).finally(() => { setBusy(false); onRunning(false); load(); });
  };
  const check = (action: CleanupAction): void => job(async () => {
    const c = await checkAdvancedCleanup(action);
    if (c.ok) setChecked({ action, check: c }); else { setChecked(null); setMessage(c.message); }
  });
  const run = (): void => {
    if (checked === null) return;
    job(async () => {
      const r = await runAdvancedCleanup(checked.action, checked.check);
      setChecked(null);
      setMessage(r.ok ? cleanupDone(r) : `Nothing was removed: ${r.message}`);
    });
  };
  const off = disabled || busy;

  return (
    <details onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open && menu === null) load(); }}>
      <summary style={{ minHeight: 44, lineHeight: '44px' }}>Advanced cleanup</summary>
      {menu !== null && !menu.current ? <p>Recompute from scratch first.</p> : null}
      {menu !== null && checked === null ? (
        <>
          <h4>Remove a stored file</h4>
          {menu.files.length === 0 ? <p>No files are stored.</p> : (
            <ul>
              {menu.files.map((f) => (
                <li key={f.sha256}>
                  {KIND_NAME[f.kind]}: {f.fileName}, imported {new Date(f.importedAt).toLocaleDateString()}, {bytesText(f.size)}{f.cut ? ', partly removed' : ''}{' '}
                  <button type="button" disabled={off || !menu.current} style={button} onClick={() => check({ file: f.sha256 })}>Remove…</button>
                </li>
              ))}
            </ul>
          )}
          <h4>Remove a date range</h4>
          <p>
            <label>First date <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} style={{ minHeight: 44 }} /></label>{' '}
            <label>Last date <input type="date" value={to} onChange={(e) => setTo(e.target.value)} style={{ minHeight: 44 }} /></label>
          </p>
          <p>
            <label>Kind <select value={kinds} onChange={(e) => setKinds(e.target.value as Kinds)} style={{ minHeight: 44 }}>
              {KINDS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
            </select></label>
          </p>
          <p><label><input type="checkbox" checked={readings} onChange={(e) => setReadings(e.target.checked)} /> Also remove odometer readings in these dates</label></p>
          <p>All kinds from the first date of your data to a December 31 work like Remove old history: later years stay the same.</p>
          <p><button type="button" disabled={off || !menu.current || from === '' || to === ''} style={button} onClick={() => check({ range: { from, to }, kinds, readings })}>Check…</button></p>
          <h4>Kept history facts</h4>
          <p>What stands in for the history you removed before. Removing it can change your results.</p>
          {menu.cutoff !== null ? <p>Reset the history cutoff first.</p> : menu.facts === 0 ? <p>No kept history facts are stored.</p> : null}
          <p><button type="button" disabled={off || !menu.current || menu.cutoff !== null || menu.facts === 0} style={button} onClick={() => check({ facts: true })}>Remove kept facts…</button></p>
          {/* D-78 (issue #19): the saved answers of map services hold positions; removing history leaves them, this clears them all. */}
          <h4>Saved map answers</h4>
          <p>Answers from map services (road distances you asked for, the city and neighborhood names in the mileage log, gas stations by map area, and the places around a stop you looked up) are saved so the same question is not sent twice. They hold positions of your trips and the map areas you stopped in. Clearing them changes no figure: a distance you accepted and a place you picked stay, and asking again sends a new request; the log looks its place names up again the next time you open it, and the Review page the gas stations.</p>
          <p><button type="button" disabled={off} style={button} onClick={() => job(async () => { const n = await clearMapAnswers(); setMessage(n === 0 ? 'No saved map answers.' : `Cleared ${n} saved map answer${n === 1 ? '' : 's'}.`); })}>Clear saved map answers</button></p>
        </>
      ) : null}
      {checked !== null ? (
        <div role="group" aria-label="Confirm cleanup">
          {cleanupParagraphs(checked.action, checked.check).map((t, i) => <p key={i}>{t}</p>)}
          <p>
            <button type="button" disabled={off} style={button} onClick={() => job(downloadBackup)}>Download full backup</button>{' '}
            <button type="button" disabled={off} style={button} onClick={run}>{busy ? 'Working…' : 'Remove'}</button>{' '}
            <button type="button" disabled={off} style={button} onClick={() => setChecked(null)}>Cancel</button>
          </p>
        </div>
      ) : null}
      {message !== null ? <p role="status">{message}</p> : null}
    </details>
  );
}

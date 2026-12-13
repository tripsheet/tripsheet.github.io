// Remove old history (STO-13, design 0041): the plan, the confirmation with the backup offer, the result.
// Every number is ours; file names in the result are untrusted text, rendered as React text only (CLAUDE.md rule 7).
import { useCallback, useState } from 'react';
import type { HistoryChoice, HistoryPlan } from '../worker/protocol';
import { downloadBackup, getHistoryPlan, removeHistoryBefore } from '../worker/client';
import { historyNotice, longDate } from './reportText';

const bytesText = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

/** The confirmation of one choice: plain text. */
export function confirmHistoryText(c: HistoryChoice): string {
  const from = longDate(c.date);
  return `Remove everything before ${from} from this browser? It frees about ${bytesText(c.frees)}. Results for ${c.year} and later years stay the same: `
    + 'store locations, homes and odometer figures learned from the removed years are kept. Answers, settings and odometer readings stay. '
    + `Imports will not store data before ${from} until you reset that in the settings. `
    + `This cannot be undone: download a full backup first if you may need these years.`;
}

export function HistoryPanel({ disabled, onRunning }: { disabled: boolean; onRunning: (b: boolean) => void }) {
  const [plan, setPlan] = useState<HistoryPlan | null>(null);
  const [picked, setPicked] = useState<HistoryChoice | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback((): void => {
    getHistoryPlan().then(setPlan, (e: unknown) => setMessage(e instanceof Error ? e.message : String(e)));
  }, []);

  const job = (what: () => Promise<void>): void => {
    setBusy(true); onRunning(true); setMessage(null);
    what().catch((e: unknown) => setMessage(e instanceof Error ? e.message : String(e))).finally(() => { setBusy(false); onRunning(false); reload(); });
  };
  const remove = (c: HistoryChoice): void => job(async () => {
    const r = await removeHistoryBefore(c.year);
    setPicked(null);
    setMessage(r.ok
      ? `Removed everything before ${longDate(r.date)}. Freed about ${bytesText(r.freed)}.${r.cut.length > 0 ? ` Cut: ${r.cut.join(', ')}.` : ''}${r.removed.length > 0 ? ` Removed: ${r.removed.join(', ')}.` : ''}`
      : `Nothing was removed: ${r.message}`);
  });
  const off = disabled || busy;

  return (
    <section aria-label="Old history">
      <h3>Old history</h3>
      {plan === null ? (
        <p>
          <button type="button" disabled={off} style={{ minHeight: 44, padding: '0 1rem' }} onClick={reload}>Remove old history…</button>
        </p>
      ) : null}
      {plan?.cutoff ? <p>{historyNotice(plan.cutoff, plan.timeZone)}</p> : null}
      {plan !== null && !plan.ok ? <p>{plan.reason}</p> : null}
      {plan?.ok && plan.choices.length === 0 ? <p>There is nothing older to remove.</p> : null}
      {plan?.ok && picked === null ? (
        <ul>
          {plan.choices.map((c) => (
            <li key={c.year}>
              <button type="button" disabled={off} style={{ minHeight: 44, padding: '0 1rem' }} onClick={() => setPicked(c)}>
                Remove everything before {longDate(c.date)}
              </button>{' '}frees about {bytesText(c.frees)}
            </li>
          ))}
        </ul>
      ) : null}
      {picked !== null ? (
        <div role="group" aria-label="Confirm removal">
          <p>{confirmHistoryText(picked)}</p>
          <p>
            <button type="button" disabled={off} style={{ minHeight: 44, padding: '0 1rem' }} onClick={() => job(downloadBackup)}>Download full backup</button>{' '}
            <button type="button" disabled={off} style={{ minHeight: 44, padding: '0 1rem' }} onClick={() => remove(picked)}>{busy ? 'Removing…' : 'Remove'}</button>{' '}
            <button type="button" disabled={off} style={{ minHeight: 44, padding: '0 1rem' }} onClick={() => setPicked(null)}>Cancel</button>
          </p>
        </div>
      ) : null}
      {message !== null ? <p role="status">{message}</p> : null}
    </section>
  );
}

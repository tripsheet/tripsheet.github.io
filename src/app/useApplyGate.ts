// STO-16 (g): the report and the IRS log show no figures while answers are pending. They ask for a run once, show "Applying your latest
// changes..." until it ends, and after a failure show the previous figures marked out of date, with the error and "Try again".
import { useEffect, useState } from 'react';
import { applyNow, type StorageState } from '../worker/client';

/** D-56: a cut-off run's mark stops runs that start on their own, so the page does not wait for one. */
const CUT_OFF = 'The last run did not finish, so your latest changes were not applied on their own.';

export interface ApplyGate {
  /** Answers are pending. */
  pending: boolean;
  /** No figures yet: a run was asked for and has not ended. */
  waiting: boolean;
  /** The reason the run did not apply the answers; the figures shown are the previous ones. */
  failed: string | null;
  retry: () => void;
}

export function useApplyGate(state: StorageState): ApplyGate {
  const status = state.kind === 'ready' ? state.status : null;
  const pending = status?.pending === true;
  const [asked, setAsked] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const ask = (explicit: boolean): void => {
    setAsked(false); setRefused(null);
    applyNow(explicit).then(() => setAsked(true), (e: unknown) => { setRefused(e instanceof Error ? e.message : String(e)); setAsked(true); });
  };
  useEffect(() => {
    if (!pending) { setAsked(false); setRefused(null); return; }
    ask(false); // once for each time answers become pending while the page is open
  }, [pending]); // eslint-disable-line react-hooks/exhaustive-deps
  // The worker clears the old error when it takes the request, so an error seen after the reply is this attempt's.
  const failed = !pending || status === null ? null : refused ?? (asked && !status.applying ? status.applyError ?? (status.runCutOff ? CUT_OFF : null) : null);
  return { pending, waiting: pending && failed === null, failed, retry: () => ask(true) };
}

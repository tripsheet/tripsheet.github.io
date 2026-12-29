// STO-16 (e): the line at the top of the day view and the Review page while answers are saved and not applied yet.
// The error text is the worker's own (a fixed message with the failure's reason); rendered as text only (CLAUDE.md rule 7).
import { applyNow, type StorageState } from '../worker/client';
import { MSG_BATCH_CUT } from '../worker/protocol';
import { MapWayOut } from './RemoveRoadMap';

const apply = (): void => { void applyNow(true).catch(() => { /* the status carries the outcome */ }); };

export function ApplyBar({ state }: { state: StorageState }) {
  if (state.kind !== 'ready') return null;
  const s = state.status;
  return (
    <>
      {s.applyError !== null && !s.applying ? (
        <>
          <p className="err" role="alert">{s.applyError}{' '}<button type="button" onClick={apply}>{s.applyError === MSG_BATCH_CUT ? 'Apply now' : 'Try again'}</button></p>
          <MapWayOut state={state} />
        </>
      ) : null}
      {s.applying ? <p role="status">Applying your latest changes...</p>
        : s.pending && s.applyError === null ? <p role="status">Totals are out of date: your latest changes are not applied yet.{' '}<button type="button" onClick={apply}>Apply now</button></p> : null}
    </>
  );
}

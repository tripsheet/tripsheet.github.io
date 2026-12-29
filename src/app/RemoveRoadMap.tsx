// "Remove the road map" (DIST-12; design 0079, section 5, The way back): on the Road map page, and beside the notice of a run that failed or was cut
// off, because a run with the map can need more memory than a phone has. It needs no run first.
import { useState } from 'react';
import { removeRoadMap, type StorageState } from '../worker/client';
import { Confirm } from './Confirm';

const CONFIRM = 'Remove the road map? Drives without the dashcam get back the distances they had without it, in earlier years too. Your answers stay. To use a road map again you download it again.';

export function RemoveRoadMap() {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = (): void => {
    setBusy(true); setError(null);
    removeRoadMap().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))).finally(() => { setBusy(false); setAsking(false); });
  };
  return (
    <>
      {asking ? <Confirm text={CONFIRM} action="Remove the road map" busy={busy} onConfirm={remove} onCancel={() => setAsking(false)} />
        : <p><button type="button" style={{ minHeight: 44, padding: '0 1rem' }} onClick={() => setAsking(true)}>Remove the road map...</button></p>}
      {error !== null ? <p role="alert">{error}</p> : null}
    </>
  );
}

/** Under the notice of a run that did not finish; nothing without a stored map. */
export function MapWayOut({ state }: { state: StorageState }) {
  if (state.kind !== 'ready' || state.status.roadMap === null) return null;
  return (
    <>
      <p>If this happens again, the road map may need more memory than this device has. You can go on without it.</p>
      <RemoveRoadMap />
    </>
  );
}

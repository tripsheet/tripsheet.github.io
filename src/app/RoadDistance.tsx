// DIST-09 (design 0004; D-22, D-32): the "Check by road" button of one drive trip, on its day-view row and in its distance review items.
// One press sends one map-matching request through the shared client (NET-01); nothing is sent automatically. The worker computes
// the accepted distance from the saved answer, so this screen never supplies a number. Rule 7: no service text is rendered as HTML.
import { useState } from 'react';
import { MSG_NOT_FOLLOWED, readMatch, ROAD_SERVICE, validMatch, type RoadPlan, type RoadResult } from '../core/road';
import { services } from '../services';
import { acceptRoad, getRoadPlan } from '../worker/client';
import { MSG_CHANGED } from '../worker/protocol';
import { roadButtons, roadLines, STAYS_OPEN } from './roadText';

type Phase = { kind: 'idle' } | { kind: 'working'; text: string } | { kind: 'failed'; text: string } | { kind: 'shown'; plan: RoadPlan; result: Extract<RoadResult, { ok: true }> };

const RELOAD = 'The data changed; reload the day.';

export function RoadDistance({ computedAt, seq, busy, onRoutes, onChanged, asked = false, waiting = false, again = false }: {
  /** Design 0072: the button sits on an item that asks about the distance, so the result offers to keep the current one. */
  asked?: boolean;
  /** An answer saved for that item waits to be applied, so a failed check does not leave the question open. */
  waiting?: boolean;
  /** Design 0004, 5.6: on a stale answer's item the button reads "Check by road again". */
  again?: boolean;
  computedAt: number; seq: number; busy: boolean;
  /** The matched route for the map (lat, lng), or null to clear it. */
  onRoutes: (seq: number, routes: [number, number][][] | null) => void;
  /** After an answer is saved: the results were computed again. A refusal's text comes as `notice`. */
  onChanged: (notice: string | null) => void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const working = phase.kind === 'working';
  const press = async (): Promise<void> => {
    setPhase({ kind: 'working', text: 'Asking the routing service...' });
    onRoutes(seq, null);
    let plan: RoadPlan | null;
    try { plan = await getRoadPlan(computedAt, seq); } catch (e) { setPhase({ kind: 'failed', text: e instanceof Error && e.message !== MSG_CHANGED ? e.message : RELOAD }); return; }
    if (plan === null) { setPhase({ kind: 'failed', text: 'The app cannot check this drive by road now.' }); return; }
    if (plan.path === null) { setPhase({ kind: 'failed', text: 'Too many gaps to route in one request. Nothing was sent.' }); return; }
    const res = await services.request({ service: ROAD_SERVICE, path: plan.path, valid: validMatch(plan), onWait: () => setPhase({ kind: 'working', text: 'Waiting for the routing service (one request per second)...' }) });
    if (!res.ok) {
      // OSRM answers NoMatch and NoSegment with HTTP 400.
      const f = res.failure;
      setPhase({ kind: 'failed', text: f.kind === 'http' && f.status === 400 ? MSG_NOT_FOLLOWED : f.kind === 'network' ? 'Routing service not available. Nothing was changed.' : `${f.message} Nothing was changed.` });
      return;
    }
    const r = readMatch(plan, res.text);
    onRoutes(seq, r.routes.length > 0 ? r.routes : null);
    setPhase(r.ok ? { kind: 'shown', plan, result: r } : { kind: 'failed', text: r.reason });
  };
  const save = (keep: boolean): void => {
    setPhase({ kind: 'working', text: 'Saving...' });
    acceptRoad(computedAt, seq, keep).then(() => { setPhase({ kind: 'idle' }); onRoutes(seq, null); onChanged(null); }, (e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      setPhase({ kind: 'failed', text: msg === MSG_CHANGED ? RELOAD : msg });
      onChanged(null);
    });
  };
  return (
    <div className="road">
      {phase.kind !== 'shown' ? (
        <p>
          <button type="button" disabled={busy || working} onClick={() => { void press(); }}>{again ? 'Check by road again' : 'Check by road'}</button>{' '}
          <small>Sends this trip's recorded points to the OSRM demo server.</small>
        </p>
      ) : null}
      {phase.kind === 'working' || phase.kind === 'failed' ? <p className={phase.kind === 'failed' ? 'err' : ''}>{phase.text}{phase.kind === 'failed' && asked && !waiting && phase.text !== RELOAD ? ` ${STAYS_OPEN}` : ''}</p> : null}
      {phase.kind === 'shown' ? (
        <>
          <ul>{roadLines(phase.plan, phase.result).map((t, k) => <li key={k}>{t}</li>)}</ul>
          <p>
            <button type="button" disabled={busy} onClick={() => save(false)}>{roadButtons(phase.plan, phase.result, asked).use}</button>{' '}
            <button type="button" disabled={busy} onClick={() => { if (asked) save(true); else { setPhase({ kind: 'idle' }); onRoutes(seq, null); } }}>{roadButtons(phase.plan, phase.result, asked).keep}</button>
          </p>
          <p><small>Route by OSRM; road data © OpenStreetMap contributors. You can undo this later.</small></p>
        </>
      ) : null}
    </div>
  );
}

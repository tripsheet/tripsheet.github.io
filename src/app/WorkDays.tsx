// The day view (design 0026; OUT-11, OUT-08): one work day at a time, stops and trips next to a map. Read-only.
import { useCallback, useEffect, useState } from 'react';
import type { Opened, Totals, WorkDayDetail, WorkDayIndex } from '../worker/protocol';
import { getWorkDay, getWorkDays, watchStorage, type StorageState } from '../worker/client';
import { dayText, miles, WorkDayList } from './WorkDayList';
import WorkDayMap from './WorkDayMap'; // small; MapView inside it loads lazily
import './golden.css';
import './days.css';

const OPENED: Record<Opened, string> = {
  home: 'Leaves home',
  longest: 'Cut at the longest stop: no 4 h home stop for 36 h',
  calendar: 'Calendar date: no home known',
  start: 'Start of your data',
};
/** `#days/<key>` or `#days/<key>/<seq>` (the review queue's "Open day" link selects that row). */
const keyFromHash = (): string | null => {
  const m = /^#days\/([^/]+)(?:\/\d+)?$/.exec(window.location.hash);
  if (!m) return null;
  try { return decodeURIComponent(m[1]!); } catch { return null; } // a malformed link falls back to the first day
};
const seqFromHash = (): number | null => {
  const m = /^#days\/[^/]+\/(\d+)$/.exec(window.location.hash);
  return m ? Number(m[1]) : null;
};

function TotalsText({ t }: { t: Totals }) {
  const cats = Object.entries(t.byCategory);
  return (
    <ul>
      {cats.map(([c, m]) => <li key={c}>{c.replaceAll('_', ' ')}: {miles(m)} mi</li>)}
      {t.inReview.trips > 0 ? <li>In review: {t.inReview.trips} trips, {miles(t.inReview.meters)} mi</li> : null}
      {t.notCounted > 0 ? <li>Not driving: {t.notCounted} trips</li> : null}
      {cats.length === 0 && t.inReview.trips === 0 && t.notCounted === 0 ? <li>No trips</li> : null}
    </ul>
  );
}
const dayMiles = (t: Totals): number => Object.values(t.byCategory).reduce((a, b) => a + b, 0);

export function WorkDays() {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [index, setIndex] = useState<WorkDayIndex | null>(null);
  // The last day that arrived stays on screen (and the map mounted) while the next one loads.
  const [detail, setDetail] = useState<{ key: string; first: number; data: WorkDayDetail } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hashKey, setHashKey] = useState(keyFromHash);
  const [selected, setSelected] = useState<number | null>(seqFromHash);

  useEffect(() => watchStorage(setState), []);
  useEffect(() => {
    const on = (): void => { setHashKey(keyFromHash()); setSelected(seqFromHash()); };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  // Reload the index whenever the working DB was computed again.
  const computedAt = state.kind === 'ready' ? state.status.computedAt : null;
  const reload = useCallback((): void => {
    getWorkDays().then((i) => { setError(null); setIndex(i); }, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => { if (state.kind === 'ready') reload(); }, [state.kind, computedAt, reload]);

  const days = index?.days ?? [];
  const at = Math.max(0, days.findIndex((d) => d.key === hashKey));
  const day = days[at];
  useEffect(() => {
    if (!index || !day) return;
    let stale = false;
    getWorkDay(index.computedAt, day.first, day.last).then((d) => {
      if (stale) return;
      if (d === null) reload(); // a recompute ran in between: the index is old
      else { setError(null); setDetail({ key: day.key, first: day.first, data: d }); }
    }, (e: unknown) => { if (!stale) setError(e instanceof Error ? e.message : String(e)); });
    return () => { stale = true; };
  }, [index, day, reload]);

  const go = (key: string): void => { window.location.hash = `#days/${encodeURIComponent(key)}`; };
  const week = index && day ? index.weeks.find((w) => w.keys.includes(day.key)) : undefined;

  return (
    <div className="golden">
      <p><a href="#">Home</a></p>
      <h1>Work days</h1>
      {state.kind === 'failed' ? <p className="err">{state.error}</p> : null}
      {state.kind === 'busy' ? <p>Another tab is using Tripsheet's storage. Close it to continue.</p> : null}
      {error !== null ? <p className="err">{error}</p> : null}
      {index && days.length === 0 ? <p>No results yet. Import files on the home page.</p> : null}
      {index && day ? (
        <>
          <div className="bar">
            <button type="button" disabled={at === 0} onClick={() => go(days[at - 1]!.key)}>Previous</button>
            <select aria-label="Work day" value={day.key} onChange={(e) => go(e.target.value)}>
              {days.map((d) => <option key={d.key} value={d.key}>{dayText(d.date)}{d.key !== d.date ? ` (${d.key.slice(10)})` : ''} · {miles(dayMiles(d.totals))} mi driven (all categories) · {d.reviews} to review</option>)}
            </select>
            <button type="button" disabled={at === days.length - 1} onClick={() => go(days[at + 1]!.key)}>Next</button>
          </div>
          {week ? (
            <details className="week">
              <summary>Week of {dayText(week.monday)} · {week.reviews} to review</summary>
              <p>Work-day view, not tax figures (tax totals use calendar dates).</p>
              <TotalsText t={week.totals} />
            </details>
          ) : null}
          <p className="dayhead">{OPENED[day.opened]} (OUT-11). {day.stops} stops, {day.trips} trips. This day: {miles(dayMiles(day.totals))} mi driven (all categories).</p>
          {detail && detail.key !== day.key ? <p>Loading the day...</p> : null}
          {detail ? (
            <div className="layout">
              <div className="listcol">
                <WorkDayList detail={detail.data} first={detail.first} timeZone={index.timeZone} selected={selected} onSelect={setSelected} onOpenNext={() => { const n = days[days.findIndex((d) => d.key === detail.key) + 1]; if (n) go(n.key); }} />
                {detail.data.otherReviews.length > 0 ? (
                  <>
                    <h2>Other review items</h2>
                    <ul>{detail.data.otherReviews.map((r, i) => <li key={i}><strong>{r.rule}</strong> {r.question}</li>)}</ul>
                  </>
                ) : null}
                {detail.data.unattached.length > 0 ? (
                  <>
                    <h2>Orders with no location data</h2>
                    <ul>{detail.data.unattached.map((e, i) => <li key={i}>{new Date(e.time).toLocaleString('en-GB', { timeZone: index.timeZone })} {e.kind} {detail.data.stores[e.order] ?? ''}</li>)}</ul>
                  </>
                ) : null}
              </div>
              <div className="map">
                <WorkDayMap detail={detail.data} first={detail.first} scope={detail.key} selected={selected} onSelect={setSelected} />
              </div>
            </div>
          ) : <p>Loading the day...</p>}
        </>
      ) : null}
    </div>
  );
}

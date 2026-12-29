// The IRS mileage log of a tax year (design 0035; OUT-05, LOC-06, D-27, D-62): view, print to PDF, CSV.
// Destinations are store names and labels (file or user text): rendered as React text only (CLAUDE.md rule 7).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { logCsv, withPlace, type Place } from '../core/log';
import { services } from '../services';
import { cellOf, reversePath } from '../services/nominatim';
import type { ServiceFailure } from '../services/client';
import type { LogPage, ReportIndex } from '../worker/protocol';
import { downloadText, getLog, getReport, watchStorage, type StorageState } from '../worker/client';
import { cellPaths, lookupPlaces } from './placeNames';
import { MapWayOut } from './RemoveRoadMap';
import { RoadMapCredit } from './OsmCredit';
import { useShowsSubject } from './subject';
import { useApplyGate } from './useApplyGate';
import { historyNotice, localYear, mi, monthDay, noticesOf, percent, plural, usd } from './reportText';
import './golden.css';
import './report.css';
import './log.css';

/** `#log/2026` → 2026; null when the hash names no year. */
export const logYearOf = (hash: string): number | null => {
  const m = /^#log\/(\d{4})$/.exec(hash);
  return m ? Number(m[1]) : null;
};

export function Log({ year }: { year: number }) {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [page, setPage] = useState<LogPage | null>(null);
  const [index, setIndex] = useState<ReportIndex | null>(null);
  const [error, setError] = useState<string | null>(null);

  useShowsSubject(`year/${year}`); // the assistant asks about the year on screen (design 0064)
  useEffect(() => watchStorage(setState), []);
  const computedAt = state.kind === 'ready' ? state.status.computedAt : null;
  const reload = useCallback((): void => {
    const load = (tries: number): void => {
      Promise.all([getLog(year), getReport()]).then(([l, r]) => {
        if (l.computedAt !== r.computedAt && tries > 0) { load(tries - 1); return; } // a recompute landed between the two answers
        setError(null); setPage(l); setIndex(r);
      }, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    };
    load(3);
  }, [year]);
  // STO-16 (g): no figures while answers are pending; after a failure the previous ones show, marked out of date, with print and CSV off.
  const gate = useApplyGate(state);
  useEffect(() => { if (state.kind === 'ready' && !gate.waiting) reload(); }, [state.kind, computedAt, gate.waiting, reload]);

  const log = page?.log ?? null;
  // LOC-06 (e), (f), design 0061: place names are looked up one cell at a time only while this view shows rows, and stop on leaving.
  const [places, setPlaces] = useState<ReadonlyMap<string, Place>>(new Map());
  const [lookup, setLookup] = useState<{ running: boolean; failure: ServiceFailure | null }>({ running: false, failure: null });
  const [attempt, setAttempt] = useState(0);
  // Keyed by content, so a reload with the same cells does not restart the loop.
  const cells = log && !gate.waiting ? cellPaths(log.rows).join('\n') : '';
  const paths = useMemo(() => (cells === '' ? [] : cells.split('\n')), [cells]);
  // Design 0061 6: after a failure (429, 403, network...) nothing is retried in this visit until "Try again".
  const halted = useRef(false);
  useEffect(() => {
    if (paths.length === 0 || halted.current) return;
    const stop = new AbortController();
    let found = new Map<string, Place>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = (): void => { timer = null; const got = found; found = new Map(); setPlaces((prev) => new Map([...prev, ...got])); };
    setLookup({ running: true, failure: null });
    void lookupPlaces(paths, places, (r) => services.request(r), (path, place) => { found.set(path, place); timer ??= setTimeout(flush, 300); }, stop.signal).then((failure) => {
      if (stop.signal.aborted) return;
      if (timer !== null) { clearTimeout(timer); flush(); }
      halted.current = failure !== null;
      setLookup({ running: false, failure });
    });
    return () => { stop.abort(); if (timer !== null) { clearTimeout(timer); flush(); } };
    // `places` is read once at the start: names found since are added through setPlaces, and a new list restarts the loop.
  }, [paths, attempt]);
  const rows = useMemo(() => (log?.rows ?? []).map((r) => ({ ...r, destination: withPlace(r, r.at ? places.get(reversePath(cellOf(r.at))) : undefined) })), [log, places]);
  const looked = rows.some((r, i) => r.destination !== log!.rows[i]!.destination || r.named === 'picked_map');
  const done = paths.filter((p) => places.has(p)).length;
  const y = index?.years.find((x) => x.year === year) ?? null;
  const tz = index?.timeZone ?? '';
  const intervals = index && y ? index.intervals.filter((iv) => localYear(iv.from.at, tz) <= year && year <= localYear(iv.to.at, tz)) : [];
  const week = (monday: string): string => `Week of ${monthDay(monday)}${monday.slice(0, 4) !== String(year) ? `, ${monday.slice(0, 4)}` : ''}`;

  return (
    <div className="golden report log">
      <p className="noprint"><a href="#report">Back to the report</a></p>
      {state.kind === 'failed' ? <p className="err">{state.error}</p> : null}
      {state.kind === 'busy' ? <p>Another tab is using Tripsheet's storage. Close it to continue.</p> : null}
      {error !== null ? <p className="err">{error}</p> : null}
      <h1>IRS mileage log, {year}</h1>
      {gate.waiting ? <p role="status">Applying your latest changes...</p> : null}
      {gate.failed !== null ? <p className="err" role="alert">{gate.failed}{' '}<button type="button" onClick={gate.retry}>Try again</button></p> : null}
      {gate.failed !== null ? <p role="note">Out of date: your latest changes are not in these figures.</p> : null}
      {gate.failed !== null ? <MapWayOut state={state} /> : null}
      {!gate.waiting && page?.history && tz !== '' ? <p className="note">{historyNotice(page.history, tz)}</p> : null}
      {!gate.waiting && page !== null && log === null ? <p>No results for {year}. {page.history !== null && year < Number(page.history.date.slice(0, 4)) ? 'This year is before the history cutoff.' : 'Import files on the home page.'}</p> : null}
      {!gate.waiting && log !== null && y !== null && index !== null ? (
        <>
          <div className="bar noprint">
            <button type="button" disabled={gate.pending} onClick={() => window.print()}>Print or save as PDF</button>
            <button type="button" disabled={gate.pending || log.rows.length === 0} onClick={() => downloadText(logCsv(rows), 'text/csv;charset=utf-8', `tripsheet-irs-log-${year}.csv`)}>Download CSV</button>
          </div>
          {y.inReview.trips > 0 ? <p className="notice noprint"><a href="#review">{plural(y.inReview.trips, 'trip')} ({mi(y.inReview.miles)} mi) still in review {y.inReview.trips === 1 ? 'is' : 'are'} not in this log. Review</a></p> : null}
          {noticesOf(y, index).map((n, i) => <p key={i} className="notice noprint"><a href={n.href}>{n.text}</a></p>)}
          {lookup.running && done < paths.length ? <p className="note noprint" role="status">Place names: {done} of {paths.length} looked up</p> : null}
          {lookup.failure !== null ? <p className="err noprint" role="alert">{lookup.failure.message}{' '}<button type="button" onClick={() => { halted.current = false; setAttempt((n) => n + 1); }}>Try again</button></p> : null}
          <p className="note">Dates are local dates in {tz}. Only trips that are clearly business are listed.</p>
          {log.rows.length === 0 ? <p>No business trips in {year}.</p> : (
            <table className="rowsTable">
              <thead><tr><th>Date</th><th>Destination</th><th>Business purpose</th><th className="num">Miles</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.seq}><td>{r.date}</td><td>{r.destination}</td><td>{r.purpose}</td><td className="num">{mi(r.miles)}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          {looked ? <p className="note">Place names © <a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer">OpenStreetMap contributors</a></p> : null}
          <RoadMapCredit release={y.mapRelease} />
          <section>
            <h2>Totals {year}</h2>
            <ul className="lines">
              <li>Business miles: <strong>{mi(log.total.miles)} mi</strong> in {plural(log.total.trips, 'trip')}
                <span className="note"> (each row is rounded on its own, so the rows can add up to a few tenths more or less)</span></li>
              <li>Drive total: {mi(y.drive.miles)} mi</li>
              <li>Business-use share: {y.share.value === null ? 'no drive miles' : percent(y.share.value)}
                <span className="note"> {y.share.gpsBased ? '(GPS-based: part of the denominator is measured, not read from the odometer)' : `(of the odometer total ${mi(y.share.denominator)} mi)`}</span></li>
            </ul>
            <h3>By purpose</h3>
            <table>
              <tbody>{log.byCategory.map((c) => <tr key={c.category}><td>{c.purpose}</td><td>{plural(c.trips, 'trip')}</td><td className="num">{mi(c.miles)}</td></tr>)}</tbody>
            </table>
            <h3>By week</h3>
            <table>
              <tbody>{log.weeks.map((w) => <tr key={w.monday}><td>{week(w.monday)}</td><td>{plural(w.trips, 'trip')}</td><td className="num">{mi(w.miles)}</td></tr>)}</tbody>
            </table>
          </section>
          <section className="alt">
            <h2>Alternative (odometer-adjusted), not part of the totals above</h2>
            <p>Business miles {mi(y.adjusted.business.miles)} mi, deduction {usd(y.adjusted.dollars)}{y.adjusted.provisional ? ' (provisional: an interval needs a check)' : ''}</p>
            {intervals.length === 0 ? <p>No two readings of one vehicle bracket this year, so there is nothing to adjust.</p> : (
              <table>
                <thead><tr><th>Vehicle</th><th>Odometer</th><th>Drive</th><th>Business</th><th>Factor</th></tr></thead>
                <tbody>
                  {intervals.map((iv) => (
                    <tr key={iv.id}>
                      <td>{index.vehicles.find((v) => v.id === iv.vehicle)?.name ?? iv.vehicle}</td>
                      <td className="num">{mi(iv.odometer)}</td><td className="num">{mi(iv.drive.miles)}</td><td className="num">{mi(iv.business.miles)}</td>
                      <td>{iv.factor === null ? 'none' : iv.factor.toFixed(3)}{iv.explained ? ' (explained)' : iv.gap ? ' (gap)' : iv.answer === 'computed' ? ' (not explained: computed factor)' : iv.inReview ? ' (needs a check)' : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}

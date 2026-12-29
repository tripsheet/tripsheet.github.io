// The yearly report (design 0034; OUT-01 to OUT-13, VEH-07 to VEH-09): the figures the user files, each opening the trips behind it.
// Vehicle names, notes and evidence are the user's or a file's text: rendered as React text only (CLAUDE.md rule 7).
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { Category } from '../core/golden';
import type { OdometerReading } from '../core/vehicles';
import type { FigureCount, ReportIndex, ReportYearIndex, TracePage, TraceRow } from '../worker/protocol';
import { getReport, getTrace, watchStorage, type StorageState } from '../worker/client';
import { caseText, dateText, historyNotice, localYear, mi, noRateText, noticesOf, percent, plural, rateLine, usd, whole, words } from './reportText';
import { MapWayOut } from './RemoveRoadMap';
import { RoadMapCredit } from './OsmCredit';
import { PART_V } from './Setup';
import { useShowsSubject } from './subject';
import { useApplyGate } from './useApplyGate';
import './golden.css';
import './report.css';

const WEEKDAY = (date: string): string => {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' }).format(Date.UTC(y, m - 1, d));
};
const yesNo = (v: 'yes' | 'no' | null): string => (v === 'yes' ? 'Yes' : v === 'no' ? 'No' : 'Not answered');

interface Ctx { index: ReportIndex; open: string | null; toggle: (id: string) => void; stale: () => void }

/** OUT-06: a trace panel for one figure, 200 rows at a time. */
function Trace({ computedAt, stale, id }: { computedAt: number; stale: () => void; id: string }) {
  const [pages, setPages] = useState<{ head: TracePage; rows: TraceRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback((offset: number): void => {
    getTrace(computedAt, id, offset).then((p) => {
      if (p === null) { stale(); return; } // a recompute ran since the report was read
      setPages((old) => ({ head: p, rows: offset === 0 || old === null ? p.rows : [...old.rows, ...p.rows] }));
    }, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [computedAt, stale, id]); // not `ctx`: it is new on every render, and a new `load` would refetch page one
  useEffect(() => { load(0); }, [load]);
  if (error !== null) return <p className="err">{error}</p>;
  if (pages === null) return <p>Loading the trips...</p>;
  const { head, rows } = pages;
  return (
    <div className="trace">
      <p>{head.total === 0 ? 'No trips.' : id.endsWith('/taxi') ? `${plural(head.total, 'trip')} (OUT-07: a count, not miles).` : `${plural(head.total, 'trip')}, ${mi(head.miles)} mi. ${head.byRule.map((r) => `${r.rule}: ${mi(r.miles)} mi`).join(' · ')}`}</p>
      <ul className="rows">
        {rows.map((r) => (
          <li key={r.seq} className="row tracerow">
            <div>
              {WEEKDAY(r.date)} {r.date} {r.time} · {r.vehicle ?? 'no vehicle'} · {r.category === null ? r.mode : words(r.category)} · {mi(r.miles)} mi · {r.rule}
              {r.factor !== null ? ` · factor ${r.factor.toFixed(3)}` : ''}
              {r.rate !== null && r.dollars !== null ? ` · ${usd(r.rate)} per mile = ${usd(r.dollars)}` : ''}
              {r.open.map((rule, i) => <span key={i} className="tag review">{rule}</span>)}
            </div>
            <details className="why">
              <summary>Why</summary>
              <ul>{r.evidence.map((e, i) => <li key={i}><strong>{e.rule}</strong> {e.note}</li>)}</ul>
            </details>
            {r.day !== null ? <a className="open" href={`#days/${encodeURIComponent(r.day)}/${r.seq}`}>Open day</a> : null}
          </li>
        ))}
      </ul>
      {rows.length < head.total ? <button type="button" onClick={() => load(rows.length)}>Show more ({head.total - rows.length} left)</button> : null}
    </div>
  );
}

/** A number the user can open: its trips appear under it. */
function Fig({ ctx, fig, text }: { ctx: Ctx; fig: FigureCount; text: ReactNode }) {
  const open = ctx.open === fig.id;
  return (
    <>
      <button type="button" className="num" aria-expanded={open} onClick={() => ctx.toggle(fig.id)}>{text}</button>
      {open ? <Trace computedAt={ctx.index.computedAt} stale={ctx.stale} id={fig.id} /> : null}
    </>
  );
}

/** VEH-07, VEH-08: the two values behind a line 33, with the readings used. */
function Odometer({ row, index }: { row: ReportYearIndex['rows'][number]; index: ReportIndex }) {
  const t = row.total;
  return (
    <ul className="note">
      <li>Start: {mi(t.start.miles)} mi, {caseText(t.start, index.readings, index.timeZone)}</li>
      <li>End: {mi(t.end.miles)} mi, {caseText(t.end, index.readings, index.timeZone)}</li>
      <li>Total: {mi(t.miles)} mi (VEH-08)</li>
    </ul>
  );
}

function PartV({ ctx, y }: { ctx: Ctx; y: ReportYearIndex }) {
  const [odo, setOdo] = useState<string | null>(null);
  return (
    <>
      {y.rows.map((r) => {
        const l30 = Math.round(r.line30.miles), l31 = Math.round(r.line31.miles), l33 = Math.round(r.total.miles);
        const a30 = Math.round(r.alternative.line30.miles), a31 = Math.round(r.alternative.line31.miles);
        const key = r.vehicle.id;
        return (
          <div key={key} className="card">
            <h3>{r.vehicle.name}</h3>
            <p className="note">{r.vehicle.ownership === 'rented' ? 'Rented' : 'Owned'} · placed in service {r.vehicle.inService ?? 'date not entered'}</p>
            <ul className="lines">
              <li>Line 30, business: <Fig ctx={ctx} fig={r.line30} text={`${whole(l30)} mi`} />
                {r.fromCommute.trips > 0 ? <span className="note"> of which <Fig ctx={ctx} fig={r.fromCommute} text={`${whole(Math.round(r.fromCommute.miles))} mi`} /> from commute categories</span> : null}
              </li>
              <li>Line 31, commuting: <Fig ctx={ctx} fig={r.line31} text={`${whole(l31)} mi`} /></li>
              <li className={r.line32 < 0 ? 'err' : undefined}>Line 32, other personal: {whole(r.line32)} mi{r.line32 < 0 ? ' (negative: check the readings and the trips)' : ''}</li>
              <li>Line 33, total: <button type="button" className="num" aria-expanded={odo === key} onClick={() => setOdo(odo === key ? null : key)}>{whole(l33)} mi</button>
                {odo === key ? <Odometer row={r} index={ctx.index} /> : null}
                {r.total.estimated.miles > 0 ? <span className="warn"> estimated <Fig ctx={ctx} fig={r.total.estimated} text={`${whole(Math.round(r.total.estimated.miles))} mi`} />{r.total.noReadings ? ' (no readings)' : ' (no reading at one end of the year)'}</span> : null}
              </li>
              <li>Business-use share: {l33 > 0 ? percent(l30 / l33) : 'no total miles'} (line 30 ÷ line 33)</li>
              {PART_V.map(([k, q], i) => <li key={k}>Line {34 + i}: {q} {yesNo(r.vehicle[k])}</li>)}
              {r.inReview.trips > 0 ? <li className="warn"><Fig ctx={ctx} fig={r.inReview} text={plural(r.inReview.trips, 'trip')} /> still in review ({mi(r.inReview.miles)} mi): their miles fall into line 32 <a href="#review">Review</a></li> : null}
            </ul>
            <p className="alt">Alternative (odometer-adjusted): line 30 <Fig ctx={ctx} fig={r.alternative.line30} text={`${whole(a30)} mi`} />, line 31 <Fig ctx={ctx} fig={r.alternative.line31} text={`${whole(a31)} mi`} />, line 32 {whole(r.alternative.line32)} mi{r.alternative.provisional ? ' (provisional)' : ''}</p>
          </div>
        );
      })}
      {y.unassigned ? (
        <div className="card">
          <h3>Unassigned</h3>
          <p className="note">Drives with no vehicle (VEH-03, VEH-04). Not part of any row above; there are no lines 32 to 36 for them.</p>
          <ul className="lines">
            <li>Drive total: <Fig ctx={ctx} fig={y.unassigned.drive} text={`${mi(y.unassigned.drive.miles)} mi`} /></li>
            <li>Business: <Fig ctx={ctx} fig={y.unassigned.line30} text={`${mi(y.unassigned.line30.miles)} mi`} /></li>
            <li>Commuting: <Fig ctx={ctx} fig={y.unassigned.line31} text={`${mi(y.unassigned.line31.miles)} mi`} /></li>
            {y.unassigned.inReview.trips > 0 ? <li className="warn"><Fig ctx={ctx} fig={y.unassigned.inReview} text={plural(y.unassigned.inReview.trips, 'trip')} /> still in review</li> : null}
          </ul>
          <p><a href="#review">Assign a vehicle in the review list</a></p>
        </div>
      ) : null}
    </>
  );
}

function Alternative({ ctx, y }: { ctx: Ctx; y: ReportYearIndex }) {
  const { index } = ctx;
  const tz = index.timeZone;
  const intervals = index.intervals.filter((iv) => localYear(iv.from.at, tz) <= y.year && y.year <= localYear(iv.to.at, tz));
  const checks = intervals.filter((iv) => iv.inReview).length;
  const name = (id: string): string => index.vehicles.find((v) => v.id === id)?.name ?? 'a deleted vehicle';
  const reading = (r: OdometerReading): string => `${dateText(r.at, tz)}: ${mi(r.miles)}`;
  return (
    <section>
      <h2>Odometer-adjusted: an alternative; you and your tax preparer choose which to file</h2>
      <p>Business miles <Fig ctx={ctx} fig={y.adjusted.business} text={`${mi(y.adjusted.business.miles)} mi`} />, deduction {y.adjusted.dollars > 0 || y.deduction.noRate.trips === 0 ? usd(y.adjusted.dollars) : 'no dollar figure'}</p>
      {y.adjusted.provisional ? <p className="warn">Provisional: {plural(checks, 'interval')} {checks === 1 ? 'needs' : 'need'} a check</p> : null}
      {intervals.length === 0 ? <p className="note">No two readings of one vehicle bracket this year, so there is nothing to adjust.</p> : (
        <div className="scroll">
          <table>
            <thead><tr><th>Vehicle</th><th>Readings</th><th>Odometer</th><th>Drive</th><th>Business</th><th>Factor</th><th /></tr></thead>
            <tbody>
              {intervals.map((iv) => (
                <tr key={iv.id}>
                  <td>{name(iv.vehicle)}</td>
                  <td>{reading(iv.from)} to {reading(iv.to)}</td>
                  <td>{mi(iv.odometer)}</td>
                  <td><Fig ctx={ctx} fig={iv.drive} text={mi(iv.drive.miles)} /></td>
                  <td><Fig ctx={ctx} fig={iv.business} text={mi(iv.business.miles)} /></td>
                  <td>{iv.factor === null ? 'none' : iv.factor.toFixed(3)}</td>
                  <td>{iv.explained ? 'explained: factor 1' : iv.gap ? 'gap: factor 1' : iv.answer === 'computed' ? 'not explained: computed factor' : iv.check ? 'needs a check' : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Year({ ctx, y }: { ctx: Ctx; y: ReportYearIndex }) {
  const { index } = ctx;
  const notices = noticesOf(y, index);
  const cats = Object.entries(y.byCategory) as [Category, FigureCount][];
  const hasNoRate = y.deduction.noRate.trips > 0;
  return (
    <>
      {notices.map((n, i) => <p key={i} className="notice"><a href={n.href}>{n.text}</a></p>)}
      <p><a className="open" href={`#log/${y.year}`}>IRS mileage log {y.year} (view, print to PDF, CSV)</a></p>
      <section>
        <h2>Totals {y.year}</h2>
        <ul className="lines">
          <li>Drive total: <Fig ctx={ctx} fig={y.drive} text={`${mi(y.drive.miles)} mi`} />
            {y.driveInReview.trips > 0 ? <span className="note"> includes {mi(y.driveInReview.miles)} mi of {plural(y.driveInReview.trips, 'trip')} in review</span> : null}
          </li>
          <li>Business miles: <Fig ctx={ctx} fig={y.business} text={`${mi(y.business.miles)} mi`} />
            {y.fromCommute.trips > 0 ? <span className="note"> of which <Fig ctx={ctx} fig={y.fromCommute} text={`${mi(y.fromCommute.miles)} mi`} /> from commute categories</span> : null}
            <ul>{cats.map(([c, f]) => <li key={c}>{words(c)}: <Fig ctx={ctx} fig={f} text={`${mi(f.miles)} mi`} /></li>)}</ul>
          </li>
          <li>Business-use share: {y.share.value === null ? 'no drive miles' : percent(y.share.value)}
            <span className="note"> {y.share.gpsBased ? '(GPS-based: part of the denominator is measured, not read from the odometer)' : `(÷ odometer total ${mi(y.share.denominator)} mi)`}</span>
            {y.share.unassignedAdded.trips > 0 ? <span className="note"> includes <Fig ctx={ctx} fig={y.share.unassignedAdded} text={`${mi(y.share.unassignedAdded.miles)} mi`} /> of unassigned drives</span> : null}
          </li>
          <li>Deduction: {y.deduction.parts.length > 0 || !hasNoRate ? usd(y.deduction.dollars) : 'no dollar figure'}
            <ul>
              {y.deduction.parts.map((p) => <li key={p.rate.first}>{rateLine(p)}</li>)}
              {hasNoRate ? <li className="warn">{noRateText(y.year)}: <Fig ctx={ctx} fig={y.deduction.noRate} text={`${mi(y.deduction.noRate.miles)} mi`} /> have no dollar figure</li> : null}
            </ul>
            <span className="note">Open the business miles to see each trip with its rate.</span>
          </li>
          <li>Commuting (line 31): <Fig ctx={ctx} fig={y.commuting} text={`${mi(y.commuting.miles)} mi`} /></li>
          <li>Taxi trips: <Fig ctx={ctx} fig={{ id: y.taxi.id, miles: 0, trips: y.taxi.count }} text={`${y.taxi.count}`} />{y.taxi.noVehicle > 0 ? `, of which ${y.taxi.noVehicle} on a date with no vehicle in use` : ''}</li>
        </ul>
      </section>
      <Alternative ctx={ctx} y={y} />
      <section>
        <h2>Form 4562 Part V</h2>
        <PartV ctx={ctx} y={y} />
      </section>
      <RoadMapCredit release={y.mapRelease} />
    </>
  );
}

export function Report() {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [index, setIndex] = useState<ReportIndex | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [year, setYear] = useState<number | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => watchStorage(setState), []);
  const computedAt = state.kind === 'ready' ? state.status.computedAt : null;
  const reload = useCallback((): void => {
    getReport().then((r) => { setError(null); setOpen(null); setIndex(r); }, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  // STO-16 (g): no figures while answers are pending: a run is asked for first; after a failure the previous figures show, marked out of date.
  const gate = useApplyGate(state);
  useEffect(() => { if (state.kind === 'ready' && !gate.waiting) reload(); }, [state.kind, computedAt, gate.waiting, reload]);

  const years = index ? [...index.years].sort((a, b) => b.year - a.year) : [];
  const y = years.find((x) => x.year === year) ?? years[0];
  useShowsSubject(y === undefined ? null : `year/${y.year}`); // the assistant asks about the year on screen (design 0064)
  const ctx: Ctx | null = index ? { index, open, toggle: (id) => setOpen((o) => (o === id ? null : id)), stale: reload } : null;

  return (
    <div className="golden report">
      <p><a href="#">Home</a></p>
      <h1>Your tax year report</h1>
      {state.kind === 'failed' ? <p className="err">{state.error}</p> : null}
      {state.kind === 'busy' ? <p>Another tab is using Tripsheet's storage. Close it to continue.</p> : null}
      {error !== null ? <p className="err">{error}</p> : null}
      {gate.waiting ? <p role="status">Applying your latest changes...</p> : null}
      {gate.failed !== null ? <p className="err" role="alert">{gate.failed}{' '}<button type="button" onClick={gate.retry}>Try again</button></p> : null}
      {gate.failed !== null ? <p role="note">Out of date: your latest changes are not in these figures.</p> : null}
      {gate.failed !== null ? <MapWayOut state={state} /> : null}
      {!gate.waiting && index?.history ? <p role="note">{historyNotice(index.history, index.timeZone)}</p> : null}
      {!gate.waiting && index && years.length === 0 ? <p>No results yet. Import files on the home page.</p> : null}
      {!gate.waiting && ctx && y ? (
        <>
          <div className="bar">
            <select aria-label="Tax year" value={y.year} onChange={(e) => { setYear(Number(e.target.value)); setOpen(null); }}>
              {years.map((x) => <option key={x.year} value={x.year}>{x.year}</option>)}
            </select>
          </div>
          {state.kind === 'ready' && state.status.roadMap === null ? <p className="note">Drives without the dashcam read about 10% short on average. <a href="#road-map">Measure them on a road map</a></p> : null}
          <Year ctx={ctx} y={y} />
        </>
      ) : null}
    </div>
  );
}

// Vehicles and settings (design 0032; VEH-01 to VEH-06, OUT-12, OUT-13). Every name, note and message is a React
// text node (CLAUDE.md rule 7). The page never decides: the worker checks every write and returns the message.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { LatLng } from '../core/geo';
import type { OdometerReading } from '../core/items';
import type { OverlapDefault, Vehicle, VehiclePeriod } from '../core/vehicles';
import type { FirstCarQuestion, OverlapRange, SetupIndex, SetupOp, SetupReading } from '../worker/protocol';
import { getSetup, resetHistoryCutoff, watchStorage, writeSetup, type StorageState } from '../worker/client';
import { historyNotice, longDate } from './reportText';
import { ASK_EACH_DRIVE, deleteDefaultText, deletePeriodText, deleteVehicleText, sharedDatesQuestion } from './setupText';
import { Confirm } from './Confirm';
import { HomeMap } from './HomeMap';
import './golden.css';
import './setup.css';

/**
 * null: saved; a string: the refusal's message; a list: the period overlaps and needs defaults (VEH-02); a question: the
 * first car's dates are needed before a second vehicle (VEH-01).
 */
type SaveResult = string | OverlapRange[] | FirstCarQuestion | null;
type Save = (op: SetupOp) => Promise<SaveResult>;
type YesNo = 'yes' | 'no' | null;
const msg = (r: SaveResult): string | null => (typeof r === 'string' ? r : null);

/** VEH-01: the Part V questions of lines 34 to 36, as the setup screen and the report word them. */
export const PART_V: [keyof Pick<Vehicle, 'line34' | 'line35' | 'line36'>, string][] = [
  ['line34', 'Was the vehicle available for personal use during off-duty hours?'],
  ['line35', 'Was the vehicle used primarily by a more than 5% owner or related person?'],
  ['line36', 'Is another vehicle available for personal use?'],
];
const yesNoText = (v: YesNo): string => (v === 'yes' ? 'Yes' : v === 'no' ? 'No' : 'Not set');
const rangeText = (r: { first: string; last: string | null }): string => `${r.first} to ${r.last ?? 'still in use'}`;
const milesText = (m: number): string => m.toLocaleString('en-US', { maximumFractionDigits: 1 });
const SOURCES: [OdometerReading['source'], string][] = [['photo', 'Photo of the odometer'], ['service_record', 'Service record'], ['manual', 'Typed by hand']];

export function Setup() {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [setup, setSetup] = useState<SetupIndex | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyText, setBusyText] = useState<string | null>(null);
  const busy = busyText !== null;
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null); // the shared-dates choice whose deletion is asked about
  const [defaultError, setDefaultError] = useState<string | null>(null);

  useEffect(() => watchStorage(setState), []);
  const reload = useCallback(() => { getSetup().then(setSetup, (e: unknown) => setLoadError(e instanceof Error ? e.message : String(e))); }, []);
  useEffect(() => { if (state.kind === 'ready') reload(); }, [state.kind, reload]);

  const save: Save = async (op) => {
    // Only vehicle, period and default writes recompute (design 0032, 5.2).
    setBusyText(['vehicle', 'deleteVehicle', 'period', 'deletePeriod', 'deleteDefault'].includes(op.op) ? 'Saving and recomputing...' : 'Saving...');
    try {
      const r = await writeSetup(op);
      if ('overlap' in r) return r.overlap;
      if ('firstCar' in r) return r.firstCar;
      setSetup(r.setup);
      return null;
    } catch (e) {
      reload(); // a refusal changes nothing, but "saved, but recomputing failed" does
      return e instanceof Error ? e.message : String(e);
    } finally { setBusyText(null); }
  };

  const byVehicle = useMemo(() => new Map((setup?.vehicles ?? []).map((v) => [v.id, v])), [setup]);
  return (
    <div className="golden setup">
      <p><a href="#">Home</a> · <a href="#days">Work days</a> · <a href="#review">Review</a></p>
      <h1>Vehicles and settings</h1>
      {state.kind === 'failed' ? <p className="err">{state.error}</p> : null}
      {state.kind === 'busy' ? <p>Another tab is using Tripsheet's storage. Close it to continue.</p> : null}
      {loadError !== null ? <p className="err">{loadError}</p> : null}
      {busyText !== null ? <p role="status">{busyText}</p> : null}
      {setup ? (
        <>
          <h2>Vehicles</h2>
          {setup.assumed ? <p>Tripsheet assumes every drive was in one car. Rename it and fill it in below; add another vehicle only if you drove more than one.</p> : null}
          {setup.vehicles.map((v) => (
            <VehicleCard key={v.id} v={v} setup={setup} busy={busy} save={save} />
          ))}
          {adding ? <VehicleForm onDone={() => setAdding(false)} save={save} busy={busy} /> : (
            <button type="button" disabled={busy} onClick={() => setAdding(true)}>Add vehicle</button>
          )}
          <h2>Vehicle on shared dates</h2>
          {setup.defaults.length === 0 ? <p>No choices. When two vehicles are in use on the same dates, the app asks which one to use.</p> : (
            <ul className="rows">
              {setup.defaults.map((d: OverlapDefault) => (
                <li key={d.id} className="row">
                  <p>{byVehicle.get(d.vehicle)?.name ?? 'A deleted vehicle'}: {rangeText(d)}</p>
                  {deleting === d.id ? (
                    <Confirm text={deleteDefaultText(d, byVehicle.get(d.vehicle)?.name ?? 'a deleted vehicle')} action="Delete" busy={busy} onCancel={() => setDeleting(null)}
                      onConfirm={() => { void save({ op: 'deleteDefault', id: d.id }).then((r) => { setDefaultError(msg(r)); setDeleting(null); }); }} />
                  ) : <div className="bar"><button type="button" disabled={busy} onClick={() => { setDefaultError(null); setDeleting(d.id); }}>Delete</button></div>}
                </li>
              ))}
            </ul>
          )}
          {defaultError !== null ? <p className="err">{defaultError}</p> : null}
          <h2>Tax-year settings</h2>
          {setup.years.length === 0 ? <p>Import your files to set the tax-year settings.</p> : null}
          {setup.years.map((y) => <YearSettings key={y} year={y} setup={setup} busy={busy} save={save} />)}
          <HistoryCutoffSetting setup={setup} busy={busy} onReset={reload} />
        </>
      ) : null}
    </div>
  );
}

// ---- Vehicles ----
function VehicleCard({ v, setup, busy, save }: { v: Vehicle; setup: SetupIndex; busy: boolean; save: Save }) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const periods = setup.periods.filter((p) => p.vehicle === v.id);
  const readings = setup.readings.filter((r) => r.vehicle === v.id);
  const [deleting, setDeleting] = useState(false);
  const remove = (): void => { void save({ op: 'deleteVehicle', id: v.id }).then((r) => { setError(msg(r)); setDeleting(false); }); };
  return (
    <section className="card">
      <h3>{v.name}</h3>
      {editing ? <VehicleForm v={v} onDone={() => setEditing(false)} save={save} busy={busy} /> : (
        <>
          <p>{v.ownership === 'owned' ? 'Owned' : 'Rented'}{v.inService !== null ? `, placed in service ${v.inService}` : ''}{v.refuelMiles !== undefined ? `, at most ${v.refuelMiles} mi between refuels` : ''}</p>
          <ul>{PART_V.map(([k, q]) => <li key={k}>{q} {yesNoText(v[k])}</li>)}</ul>
          {deleting ? <Confirm text={deleteVehicleText(v.id, readings.length, setup)} action={`Delete ${v.name}`} busy={busy} onConfirm={remove} onCancel={() => setDeleting(false)} /> : (
            <div className="bar">
              <button type="button" disabled={busy} onClick={() => setEditing(true)}>Edit</button>
              {setup.assumed ? null : <button type="button" disabled={busy} onClick={() => { setError(null); setDeleting(true); }}>Delete</button>}
            </div>
          )}
          {error !== null ? <p className="err">{error}</p> : null}
        </>
      )}
      <h4>In-use periods</h4>
      <Periods vehicle={v} periods={periods} busy={busy} save={save} setup={setup} />
      <h4>Odometer readings</h4>
      <Readings vehicle={v} readings={readings} busy={busy} save={save} />
    </section>
  );
}

function VehicleForm({ v, onDone, save, busy }: { v?: Vehicle; onDone: () => void; save: Save; busy: boolean }) {
  const [name, setName] = useState(v?.name ?? '');
  const [ownership, setOwnership] = useState<Vehicle['ownership']>(v?.ownership ?? 'owned');
  const [inService, setInService] = useState(v?.inService ?? '');
  const [lines, setLines] = useState<Record<'line34' | 'line35' | 'line36', YesNo>>({ line34: v?.line34 ?? null, line35: v?.line35 ?? null, line36: v?.line36 ?? null });
  const [refuel, setRefuel] = useState(v?.refuelMiles === undefined ? '' : String(v.refuelMiles));
  const [error, setError] = useState<string | null>(null);
  const [firstCar, setFirstCar] = useState<FirstCarQuestion | null>(null);
  const send = (firstPeriod: { first: string; last: string | null } | null): void => {
    void save({ op: 'vehicle', vehicle: { ...(v ? { id: v.id } : {}), name, ownership, inService: inService === '' ? null : inService, ...lines, ...(refuel === '' ? {} : { refuelMiles: Number(refuel) }) }, firstPeriod }).then((r) => {
      if (typeof r === 'string') setError(r);
      else if (r !== null && !Array.isArray(r)) { setFirstCar(r); setError(null); } // VEH-01: nothing was written; ask for the first car's dates
      else onDone();
    });
  };
  if (firstCar !== null) return <FirstCarForm q={firstCar} error={error} busy={busy} onSend={send} onCancel={onDone} />;
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); send(null); }}>
      <label>Name <input type="text" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} /></label>
      <label>Owned or rented
        <select value={ownership} onChange={(e) => setOwnership(e.target.value as Vehicle['ownership'])}>
          <option value="owned">Owned</option><option value="rented">Rented</option>
        </select>
      </label>
      <label>Date placed in service (optional) <input type="date" value={inService} onChange={(e) => setInService(e.target.value)} /></label>
      <label>Most miles between two refuels (optional) <input type="number" min={100} max={2000} step={1} value={refuel} onChange={(e) => setRefuel(e.target.value)} /></label>
      <p className="note">Leave it empty and the app learns it from your fuel payments. A longer drive between two refuels asks about a missed one.</p>
      {PART_V.map(([k, q]) => (
        <label key={k}>{q}
          <select value={lines[k] ?? ''} onChange={(e) => setLines({ ...lines, [k]: e.target.value === '' ? null : (e.target.value as 'yes' | 'no') })}>
            <option value="">Not set</option><option value="yes">Yes</option><option value="no">No</option>
          </select>
        </label>
      ))}
      {error !== null ? <p className="err">{error}</p> : null}
      <div className="bar">
        <button type="submit" disabled={busy}>Save vehicle</button>
        <button type="button" disabled={busy} onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}

/** VEH-01 (D-59): the only car's in-use period, asked before a second vehicle is saved. */
function FirstCarForm({ q, error, busy, onSend, onCancel }: { q: FirstCarQuestion; error: string | null; busy: boolean; onSend: (p: { first: string; last: string | null }) => void; onCancel: () => void }) {
  const [first, setFirst] = useState(q.first ?? '');
  const [open, setOpen] = useState(true);
  const [last, setLast] = useState('');
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); onSend({ first, last: open ? null : last }); }}>
      <p>Until now every drive was counted in {q.name}. When was {q.name} in use?</p>
      <label>First day <input type="date" value={first} onChange={(e) => setFirst(e.target.value)} /></label>
      <label><input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} /> Still in use</label>
      {open ? null : <label>Last day <input type="date" value={last} onChange={(e) => setLast(e.target.value)} /></label>}
      {error !== null ? <p className="err">{error}</p> : null}
      <div className="bar">
        <button type="submit" disabled={busy}>Save both vehicles</button>
        <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

// ---- In-use periods (VEH-02) ----
function Periods({ vehicle, periods, busy, save, setup }: { vehicle: Vehicle; periods: VehiclePeriod[]; busy: boolean; save: Save; setup: SetupIndex }) {
  const [editing, setEditing] = useState<VehiclePeriod | 'new' | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      {periods.length === 0 ? (
        <p>{setup.vehicles.length === 1 ? 'No period needed: while this is your only vehicle, it is in use on every date.' : 'No period yet. Trips are assigned to a vehicle only inside its periods.'}</p>
      ) : null}
      <ul className="rows">
        {periods.map((p) => (
          <li key={p.id} className="row">
            {editing !== null && editing !== 'new' && editing.id === p.id ? <PeriodForm vehicle={vehicle} period={p} onDone={() => setEditing(null)} save={save} busy={busy} setup={setup} /> : (
              <>
                <p>{rangeText(p)}</p>
                {deleting === p.id ? (
                  <Confirm text={deletePeriodText(p, setup)} action="Delete" busy={busy} onCancel={() => setDeleting(null)}
                    onConfirm={() => { void save({ op: 'deletePeriod', id: p.id }).then((r) => { setError(msg(r)); setDeleting(null); }); }} />
                ) : (
                  <div className="bar">
                    <button type="button" disabled={busy} onClick={() => setEditing(p)}>Edit</button>
                    <button type="button" disabled={busy} onClick={() => { setError(null); setDeleting(p.id); }}>Delete</button>
                  </div>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      {error !== null ? <p className="err">{error}</p> : null}
      {editing === 'new' ? <PeriodForm vehicle={vehicle} onDone={() => setEditing(null)} save={save} busy={busy} setup={setup} /> : (
        <button type="button" disabled={busy} onClick={() => setEditing('new')}>Add period</button>
      )}
    </>
  );
}

function PeriodForm({ vehicle, period, onDone, save, busy, setup }: { vehicle: Vehicle; period?: VehiclePeriod; onDone: () => void; save: Save; busy: boolean; setup: SetupIndex }) {
  const [first, setFirst] = useState(period?.first ?? '');
  const [open, setOpen] = useState(period ? period.last === null : true);
  const [last, setLast] = useState(period?.last ?? '');
  const [error, setError] = useState<string | null>(null);
  const [overlap, setOverlap] = useState<OverlapRange[] | null>(null);
  const [picks, setPicks] = useState<(string | null)[]>([]);
  const send = (defaults: { first: string; last: string | null; vehicle: string }[] | null): void => {
    void save({ op: 'period', period: { ...(period ? { id: period.id } : {}), vehicle: vehicle.id, first, last: open ? null : last }, defaults }).then((r) => {
      if (r === null) onDone();
      else if (typeof r === 'string') setError(r);
      else if (Array.isArray(r)) { setOverlap(r); setPicks(r.map((x) => x.default)); setError(null); } // VEH-02: nothing was written; ask for the defaults
    });
  };
  const names = new Map(setup.vehicles.map((x) => [x.id, x.name]));
  const nameOf = (id: string): string => names.get(id) ?? 'A deleted vehicle';
  if (overlap !== null) {
    return (
      <div className="form">
        {overlap.map((r, i) => (
          <div key={`${r.first}/${r.last ?? ''}`}>
            <p>{sharedDatesQuestion(r, r.vehicles.map(nameOf))}</p>
            {r.default === null ? null : <p>You chose {nameOf(r.default)} for these dates before. To be asked about each drive, delete your choices for these dates under Vehicle on shared dates.</p>}
            <div className="bar">
              {r.vehicles.map((id) => (
                <button key={id} type="button" aria-pressed={picks[i] === id} disabled={busy} onClick={() => setPicks(picks.map((p, k) => (k === i ? id : p)))}>
                  {nameOf(id)}
                </button>
              ))}
              {/* An earlier choice stays in force until it is deleted, so this answer is offered only where there is none. */}
              {r.default === null ? <button type="button" aria-pressed={picks[i] === null} disabled={busy} onClick={() => setPicks(picks.map((p, k) => (k === i ? null : p)))}>{ASK_EACH_DRIVE}</button> : null}
            </div>
          </div>
        ))}
        {error !== null ? <p className="err">{error}</p> : null}
        <div className="bar">
          <button type="button" disabled={busy} onClick={() => send(overlap.flatMap((r, i) => (picks[i] ? [{ first: r.first, last: r.last, vehicle: picks[i]! }] : [])))}>Save period</button>
          <button type="button" disabled={busy} onClick={onDone}>Cancel</button>
        </div>
      </div>
    );
  }
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); send(null); }}>
      <label>First day <input type="date" value={first} onChange={(e) => setFirst(e.target.value)} /></label>
      <label><input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} /> Still in use</label>
      {open ? null : <label>Last day <input type="date" value={last} onChange={(e) => setLast(e.target.value)} /></label>}
      {error !== null ? <p className="err">{error}</p> : null}
      <div className="bar">
        <button type="submit" disabled={busy}>Save period</button>
        <button type="button" disabled={busy} onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}

// ---- Odometer readings (VEH-05, VEH-06) ----
function Readings({ vehicle, readings, busy, save }: { vehicle: Vehicle; readings: SetupReading[]; busy: boolean; save: Save }) {
  const [editing, setEditing] = useState<SetupReading | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      {readings.length === 0 ? <p>No readings yet.</p> : null}
      <ul className="rows">
        {readings.map((r) => (
          <li key={r.id} className="row">
            {editing !== null && editing !== 'new' && editing.id === r.id ? <ReadingForm vehicle={vehicle} reading={r} onDone={() => setEditing(null)} save={save} busy={busy} /> : (
              <>
                <p>{r.text}: {milesText(r.miles)} mi ({SOURCES.find(([k]) => k === r.source)?.[1] ?? ''}){r.note !== '' ? `, ${r.note}` : ''}</p>
                <div className="bar">
                  <button type="button" disabled={busy} onClick={() => setEditing(r)}>Edit</button>
                  <button type="button" disabled={busy} onClick={() => { void save({ op: 'deleteReading', id: r.id }).then((r) => setError(msg(r))); }}>Delete</button>
                </div>
              </>
            )}
          </li>
        ))}
      </ul>
      {error !== null ? <p className="err">{error}</p> : null}
      {editing === 'new' ? <ReadingForm vehicle={vehicle} onDone={() => setEditing(null)} save={save} busy={busy} /> : (
        <button type="button" disabled={busy} onClick={() => setEditing('new')}>Add reading</button>
      )}
    </>
  );
}

function ReadingForm({ vehicle, reading, onDone, save, busy }: { vehicle: Vehicle; reading?: SetupReading; onDone: () => void; save: Save; busy: boolean }) {
  const [date, setDate] = useState(reading?.date ?? '');
  const [time, setTime] = useState(reading?.time ?? '');
  const [miles, setMiles] = useState(reading ? String(reading.miles) : '');
  const [source, setSource] = useState<OdometerReading['source']>(reading?.source ?? 'photo');
  const [note, setNote] = useState(reading?.note ?? '');
  const [error, setError] = useState<string | null>(null);
  const submit = (): void => {
    if (!/^\d{1,7}(\.\d)?$/.test(miles.trim())) { setError('Miles must be a number of at least 0 with at most one decimal.'); return; } // VEH-05
    void save({ op: 'reading', reading: { ...(reading ? { id: reading.id } : {}), vehicle: vehicle.id, date, time, miles: Number(miles.trim()), source, note } }).then((r) => {
      if (typeof r === 'string') setError(r); else onDone();
    });
  };
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <label>Date <input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
      <label>Time <input type="time" value={time} onChange={(e) => setTime(e.target.value)} /></label>
      <label>Miles on the odometer <input type="text" inputMode="decimal" value={miles} onChange={(e) => setMiles(e.target.value)} /></label>
      <label>Source
        <select value={source} onChange={(e) => setSource(e.target.value as OdometerReading['source'])}>
          {SOURCES.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
        </select>
      </label>
      <label>Note (optional) <input type="text" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></label>
      {error !== null ? <p className="err">{error}</p> : null}
      <div className="bar">
        <button type="submit" disabled={busy}>Save reading</button>
        <button type="button" disabled={busy} onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}

// ---- Tax-year settings (OUT-12, OUT-13) ----
function YearSettings({ year, setup, busy, save }: { year: number; setup: SetupIndex; busy: boolean; save: Save }) {
  const stored = setup.homeOffice[year];
  const accepted = setup.acceptedOrders[year] === true;
  const lost = stored?.on === true && setup.officeFound[year] === false; // OUT-12: no home near the stored office, so the year counts as no
  const [asking, setAsking] = useState(lost);
  const [pick, setPick] = useState<number | null>(() => {
    const kept = stored?.on === true ? setup.homes.findIndex((h) => sameSpot(stored.office, h.position)) : -1;
    if (kept >= 0) return kept; // a stored office is picked, so Save works without tapping it again
    const open = setup.homes.filter((h) => !h.waiting);
    return setup.homes.length === 1 && open.length === 1 ? 0 : null; // never preselect a night home waiting for its answer
  });
  const [officeError, setOfficeError] = useState<string | null>(null);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const yes = (stored?.on === true && !lost) || asking;
  return (
    <section className="card">
      <h3>{year}</h3>
      <p>Is your home your principal place of business (a qualifying home office)?</p>
      <p className="note">You and your tax preparer decide this (IRS Pub. 463, ch. 4; Rev. Rul. 99-7).</p>
      <p className="note">Yes: drives between this home and work can count as business.</p>
      {lost ? <p className="warn">Pick your home office again</p> : null}
      <div className="bar">
        <button type="button" aria-pressed={!yes} disabled={busy} onClick={() => { setAsking(false); void save({ op: 'homeOffice', year, on: false, office: null }).then((r) => setOfficeError(msg(r))); }}>No</button>
        <button type="button" aria-pressed={yes} disabled={busy} onClick={() => setAsking(true)}>Yes</button>
      </div>
      {yes ? (
        <>
          {setup.homes.length === 0 ? <p>No home was found in your data yet.</p> : (
            <>
              <p>Which home is the office?</p>
              <HomeMap homes={setup.homes} picked={pick} onPick={setPick} />
              <ul className="rows">
                {setup.homes.map((h, i) => (
                  <li key={`${h.position.lat}/${h.position.lng}`} className="row">
                    <button type="button" aria-pressed={pick === i} disabled={busy} onClick={() => setPick(i)}>
                      {i + 1}. {h.name}{h.waiting ? ' (still waiting for your answer)' : ''}
                    </button>
                  </li>
                ))}
              </ul>
              <button type="button" disabled={busy || pick === null} onClick={() => { void save({ op: 'homeOffice', year, on: true, office: setup.homes[pick!]!.position }).then((r) => { setOfficeError(msg(r)); if (r === null) setAsking(false); }); }}>
                Save home office
              </button>
            </>
          )}
        </>
      ) : null}
      {officeError !== null ? <p className="err">{officeError}</p> : null}
      <p>After you accept an order, does the drive to its pickup count as business, even if it is the first of the day?</p>
      <p className="note">IRS rules treat the drive to the first work stop as commuting (Pub. 463, ch. 4; Rev. Rul. 99-7). Decide this with your tax preparer.</p>
      <div className="bar">
        <button type="button" aria-pressed={!accepted} disabled={busy} onClick={() => { void save({ op: 'acceptedOrders', year, on: false }).then((r) => setOrdersError(msg(r))); }}>No, it is commuting</button>
        <button type="button" aria-pressed={accepted} disabled={busy} onClick={() => { void save({ op: 'acceptedOrders', year, on: true }).then((r) => setOrdersError(msg(r))); }}>Yes, count it</button>
      </div>
      {ordersError !== null ? <p className="err">{ordersError}</p> : null}
    </section>
  );
}

const sameSpot = (a: LatLng, b: LatLng): boolean => Math.abs(a.lat - b.lat) < 1e-9 && Math.abs(a.lng - b.lng) < 1e-9;

// ---- History cutoff (STO-13, design 0041, Q1 b) ----
/** Shows the cutoff, if one is set; Reset deletes the setting only. The kept facts stay and keep standing in for data before the cut. */
function HistoryCutoffSetting({ setup, busy, onReset }: { setup: SetupIndex; busy: boolean; onReset: () => void }) {
  const cutoff = setup.history;
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (cutoff === null) return null;
  const reset = (): void => {
    if (!window.confirm(`Reset the history cutoff? Tripsheet will accept files from before ${longDate(cutoff.date)} again, and then recomputes. `
      + 'What it kept from the removed history stays and keeps standing in for that data, so your totals do not change. Old files you import again are used as well.')) return;
    setWorking(true); setError(null);
    resetHistoryCutoff().then(onReset, (e: unknown) => setError(e instanceof Error ? e.message : String(e))).finally(() => setWorking(false));
  };
  return (
    <>
      <h2>History cutoff</h2>
      <p>History cutoff: {longDate(cutoff.date)} ({historyNotice(cutoff, setup.timeZone)})</p>
      <button type="button" onClick={reset} disabled={busy || working} style={{ minHeight: 44, padding: '0 1rem' }}>{working ? 'Resetting...' : 'Reset the cutoff'}</button>
      {error !== null ? <p className="err">{error}</p> : null}
    </>
  );
}

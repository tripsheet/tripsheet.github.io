// The day view (design 0026; OUT-11, OUT-08): one work day at a time, stops and trips next to a map; Flex marking (design 0036);
// "Which car was this?" on drive trips (design 0038); every review item's answers and the category answer on its row (design 0045; REV-05, CLS-13).
import { useCallback, useEffect, useRef, useState } from 'react';
import { MSG_CHANGED, type Offer, type Opened, type QueueIndex, type QueueItem, type StoredAnswer, type Totals, type WorkDayDetail, type WorkDayIndex } from '../worker/protocol';
import { applyNow, getQueue, getWorkDay, getWorkDays, sendAnswers, watchSaves, watchStorage, type StorageState } from '../worker/client';
import { ApplyBar } from './ApplyBar';
import { dayAfterChange, CHANGED_NOTICE, refreshDay } from './dayChange';
import { dayHash } from './dayHash';
import { pendingNote } from './pendingText';
import { suggestedNote } from './suggestedText';
import { offerRequest, useWaiting, withoutHeld } from './suggestions';
import { markRange } from './flexMark';
import { textLine } from './dayTexts';
import { undoRequest } from './itemText';
import { ItemAnswers, ItemQuestion } from './ItemAnswers';
import { ItemWhy } from './ItemWhy';
import { nextOpen } from './nextReview';
import { useShowsSubject } from './subject';
import { dayText, miles, timeText, WorkDayList } from './WorkDayList';
import { mapReleaseOf, RoadMapCredit } from './OsmCredit';
import WorkDayMap from './WorkDayMap'; // small; MapView inside it loads lazily
import './golden.css';
import './days.css';

const OPENED: Record<Opened, string> = {
  home: 'Leaves home',
  longest: 'Cut at the longest stop: no 4 h home stop for 36 h',
  calendar: 'Calendar date: no home known',
  start: 'Start of your data',
};
const keyFromHash = (): string | null => dayHash(window.location.hash)?.key ?? null;
const seqFromHash = (): number | null => dayHash(window.location.hash)?.seq ?? null;
const placeFromHash = (): boolean => dayHash(window.location.hash)?.place === true;
/** Pick mode (VEN-07, design 0055): the row being placed and the pin. */
/** `shown`: the pin is on the map; `moved`: the user moved it; `first`: the store has no hand-placed venue yet (VEN-07, design 0055). */
interface Placing { seq: number; store: string; at: { lat: number; lng: number }; shown: boolean; moved: boolean; first: boolean }

/** FLX-01 (design 0036): the mark's times; the full date and time when it reaches outside the shown day. */
function markText(m: StoredAnswer, items: WorkDayDetail['items'], timeZone: string): string {
  const v = m.value as { start: number; end: number };
  const inside = v.start >= items[0]!.start && v.end <= items[items.length - 1]!.end;
  const full = (t: number): string => new Date(t).toLocaleString('en-GB', { timeZone, hour12: false });
  return inside ? `${timeText(v.start, timeZone)} - ${timeText(v.end, timeZone)}` : `${full(v.start)} - ${full(v.end)}`;
}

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
  const [detail, setDetail] = useState<{ key: string; first: number; computedAt: number; data: WorkDayDetail } | null>(null);
  const [queue, setQueue] = useState<QueueIndex | null>(null); // REV-05 (design 0045): the answers of every open item
  const [error, setError] = useState<string | null>(null);
  const [hashKey, setHashKey] = useState(keyFromHash);
  const [selected, setSelected] = useState<number | null>(seqFromHash);
  // REV-05 (design 0045): where Next to review stands after landing on an item with no row (seq Infinity: after the day's rows).
  // Cleared by a row tap or a hash change of the user's own.
  const [cursor, setCursor] = useState<{ day: string; seq: number } | null>(null);
  const ownHash = useRef<string | null>(null);

  // FLX-01 (design 0036): marking mode. `old` is the key of the mark being edited.
  const [marking, setMarking] = useState<{ a: number | null; b: number | null; old: string | null } | null>(null);
  const [placing, setPlacing] = useState<Placing | null>(null);
  const [wantPlace, setWantPlace] = useState(placeFromHash); // the Review page's link: start pick mode once the day has loaded
  const [busy, setBusy] = useState(false);
  // A save's refusal stays on screen after the reload that follows it.
  const [notice, setNotice] = useState<string | null>(null);
  // DIST-09 (design 0004): the matched route of the trip whose Road distance was asked, drawn on the map.
  const [route, setRoute] = useState<{ seq: number; routes: [number, number][][] } | null>(null);
  const [google, setGoogle] = useState<number | null>(null); // DIST-07 h

  useEffect(() => watchStorage(setState), []);
  // STO-16 (f): the day on screen, for comparing it with the one a run brings; and whether answers are pending, for leaving the day.
  const shown = useRef<{ key: string; first: number; computedAt: number; data: WorkDayDetail } | null>(null);
  const pendingNow = useRef(false);
  pendingNow.current = state.kind === 'ready' && state.status.pending;
  useEffect(() => {
    const on = (): void => {
      setHashKey(keyFromHash()); setSelected(seqFromHash()); setWantPlace(placeFromHash());
      if (window.location.hash !== ownHash.current) setCursor(null);
      ownHash.current = null;
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  // Reload the index whenever the working DB was computed again.
  const computedAt = state.kind === 'ready' ? state.status.computedAt : null;
  const reload = useCallback((): void => {
    getWorkDays().then((i) => {
      setError(null); setIndex(i);
      // STO-16 (f): a run ended and the open day no longer holds its opening stop's end, the time the day is named by (its key may even be gone): the day that does opens, with the notice. Not the start: answers on the previous day move it.
      const cur = shown.current;
      if (cur !== null && cur.computedAt !== i.computedAt) {
        const to = dayAfterChange(cur.data.items[0]!.end, i.days);
        if (to !== null && to !== cur.key) { setNotice(CHANGED_NOTICE); setSelected(null); window.location.hash = `#days/${encodeURIComponent(to)}`; setHashKey(to); }
      }
    }, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    getQueue().then(setQueue, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => { if (state.kind === 'ready') reload(); }, [state.kind, computedAt, reload]);

  useEffect(() => watchSaves(reload), [reload]); // a save here, or in the assistant's panel

  const days = index?.days ?? [];
  const at = Math.max(0, days.findIndex((d) => d.key === hashKey));
  const day = days[at];
  useShowsSubject(day === undefined ? null : `day/${day.key}`); // the assistant asks about the day on screen (design 0064)
  useEffect(() => {
    if (!index || !day) return;
    let stale = false;
    getWorkDay(index.computedAt, day.first, day.last).then((d) => {
      if (stale) return;
      if (d === null) { reload(); return; } // a run landed in between: the index is old
      setError(null);
      const old = shown.current;
      const next = { key: day.key, first: day.first, computedAt: index.computedAt, data: d };
      shown.current = next;
      setDetail(next);
      if (old !== null && old.key === day.key && old.computedAt !== next.computedAt) {
        // STO-16 (f): a run ended. Unchanged stops and trips: replaced silently, the selected row, marking and placing move with the day's first item.
        const r = refreshDay({ first: old.first, items: old.data.items, next: old.data.next }, { first: day.first, items: d.items, next: d.next });
        if (r.silent) {
          if (r.shift !== 0) {
            const by = (n: number | null): number | null => (n === null ? n : n + r.shift);
            setSelected((n) => by(n));
            setGoogle((n) => by(n));
            setMarking((m) => (m === null ? m : { ...m, a: by(m.a), b: by(m.b) }));
            setPlacing((p) => (p === null ? p : { ...p, seq: p.seq + r.shift }));
            setCursor((c) => (c === null || !Number.isFinite(c.seq) ? c : { ...c, seq: c.seq + r.shift }));
            const h = dayHash(window.location.hash);
            if (h !== null && h.seq !== null) window.history.replaceState(null, '', `#days/${encodeURIComponent(h.key)}/${h.seq + r.shift}`);
          }
        } else { setMarking(null); setPlacing(null); setRoute(null); setGoogle(null); setNotice(CHANGED_NOTICE); }
      }
    }, (e: unknown) => { if (!stale) setError(e instanceof Error ? e.message : String(e)); });
    return () => { stale = true; };
  }, [index, day, reload]);

  // The marking and its rows belong to one day.
  useEffect(() => { setMarking(null); setPlacing(null); setRoute(null); setGoogle(null); }, [hashKey]); // a day change leaves both modes; a run that changes the day clears them where it is found (STO-16 f)
  const startPlace = (seq: number): void => {
    const row = detail?.data.placeRows[seq], it = detail?.data.items[seq - detail.first];
    if (!row || it?.kind !== 'stop') return;
    setCursor(null); setSelected(seq); setMarking(null);
    setPlacing({ seq, store: row.store, at: it.position.value, shown: false, moved: false, first: row.placed === null }); // for a placed store the stop already sits at the placed point
  };
  useEffect(() => { // after the clearing effect above, so the link wins
    if (!wantPlace || !detail || detail.key !== day?.key) return;
    setWantPlace(false);
    const seq = seqFromHash();
    if (seq !== null) startPlace(seq);
    window.history.replaceState(null, '', window.location.hash.replace(/\/place$/, '')); // a later reload must not restart pick mode
  }); // eslint-disable-line react-hooks/exhaustive-deps
  const pick = (seq: number): void => setMarking((m) => (m === null ? m : m.a === null || m.b !== null ? { ...m, a: seq, b: null } : { ...m, b: seq }));
  /** FLX-01, FLX-02: one answer request with the shown day's `computedAt`; a refusal reloads the day. */
  const send = (put: { kind: Offer['kind']; value: unknown }[], remove: { kind: Offer['kind']; key: string }[]): void => {
    if (!detail || busy) return;
    setBusy(true);
    setNotice(null);
    sendAnswers(detail.computedAt, put, remove)
      .then(() => { setMarking(null); setPlacing(null); })
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        setNotice(msg === MSG_CHANGED ? 'The data changed; try again' : msg);
      })
      .finally(() => setBusy(false));
  };
  /** REV-05 (design 0045): answers show only while the queue and the day come from one computation. */
  const live = detail !== null && queue !== null && queue.computedAt === detail.computedAt;
  const waiting = useWaiting();
  const dayItems: QueueItem[] | null = live ? [...withoutHeld(queue.items.filter((i) => i.day === detail.key), waiting)] : null;
  const dayKeys = days.map((d) => d.key);
  // STO-16 (e): an item with an answer waiting for a run is not open.
  const open = queue === null ? [] : queue.items.filter((i) => i.answered === null && i.day !== null && dayKeys.includes(i.day));
  const from = cursor !== null && cursor.day === day?.key ? cursor : day ? { day: day.key, seq: selected } : null;
  const nextRow = from ? nextOpen(open, dayKeys, from) : null;
  const select = (seq: number | null): void => { setCursor(null); setSelected(seq); };
  const goNext = (): void => {
    if (!nextRow) return;
    const hash = `#days/${encodeURIComponent(nextRow.day)}${nextRow.seq === null ? '' : `/${nextRow.seq}`}`;
    ownHash.current = hash;
    setCursor(nextRow.seq === null ? { day: nextRow.day, seq: Number.POSITIVE_INFINITY } : null);
    window.location.hash = hash;
    setHashKey(nextRow.day); setSelected(nextRow.seq); // the target may equal the current hash, which fires no hashchange
  };
  const sendOffer = (o: Offer): void => { if (detail) send(...offerRequest(o, detail.computedAt)); };
  const sendClock = (q: QueueItem, offsetMs: number): void => send([{ kind: 'clock', value: { ...q.clock!.key, offsetMs } }], []);
  const go = (key: string): void => { window.location.hash = `#days/${encodeURIComponent(key)}`; };
  const week = index && day ? index.weeks.find((w) => w.keys.includes(day.key)) : undefined;
  // STO-16 (b): leaving a day (for another day or another page) starts a run when answers are pending; the next day opens at once from the current results.
  const dayKey = day?.key;
  useEffect(() => () => { if (dayKey !== undefined && pendingNow.current) void applyNow().catch(() => { /* the status carries the outcome */ }); }, [dayKey]);

  return (
    <div className="golden">
      <p><a href="#">Home</a></p>
      <h1>Work days</h1>
      <ApplyBar state={state} />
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
                <div className="marks">
                  {notice !== null ? <p className="err">{notice}</p> : null}
                  {marking === null ? (
                    <button type="button" disabled={busy} onClick={() => setMarking({ a: null, b: null, old: null })}>Mark Amazon Flex block</button>
                  ) : (() => {
                    const r = markRange(detail.data.items, detail.first, marking.a, marking.b);
                    const old = marking.old === null ? undefined : detail.data.marks.find((m) => m.key === marking.old);
                    const oldRange = old?.value as { start: number; end: number } | undefined;
                    const outside = oldRange === undefined ? null : oldRange.start < detail.data.items[0]!.start ? oldRange.start : oldRange.end > detail.data.items[detail.data.items.length - 1]!.end ? oldRange.end : null;
                    return (
                      <>
                        <p>{marking.old === null ? 'Tap the first and the last row of the block' : 'Editing a block. Tap the first and the last row of the new block'}</p>
                        <button type="button" disabled={busy || r === null} onClick={() => r && send([{ kind: 'flexMarks', value: { start: r.start, end: r.end } }], marking.old === null ? [] : [{ kind: 'flexMarks', key: marking.old }])}>Save</button>
                        {r === null && marking.a !== null ? <span> The block needs at least one stop.</span> : null}
                        {outside !== null ? <p>Editing replaces the whole block, including its part on {new Intl.DateTimeFormat('en-CA', { timeZone: index.timeZone }).format(outside)}.</p> : null}
                        <button type="button" onClick={() => setMarking(null)}>Cancel</button>
                      </>
                    );
                  })()}
                  {detail.data.marks.length > 0 ? (
                    <ul>
                      {detail.data.marks.map((m) => (
                        <li key={m.key}>
                          Amazon Flex block {markText(m, detail.data.items, index.timeZone)}{pendingNote(m)}{suggestedNote(m)}{' '}
                          <button type="button" disabled={busy} onClick={() => setMarking({ a: null, b: null, old: m.key })}>Edit</button>
                          <button type="button" disabled={busy} onClick={() => send([], [{ kind: 'flexMarks', key: m.key }])}>Remove</button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
                <div className="marks">
                  <button type="button" disabled={nextRow === null} onClick={goNext}>
                    {nextRow === null ? 'Nothing to review' : `Next to review (${open.length} open)`}
                  </button>
                  {queue !== null && queue.unplaced > 0 ? <p>{queue.unplaced} more not in a work day: <a href="#review">answer them on the Review page</a></p> : null}
                </div>
                <p className="legend"><span className="c-work">Work</span> <span className="c-commute">Commute</span> <span className="c-personal">Personal</span></p>
                <WorkDayList detail={detail.data} first={detail.first} timeZone={index.timeZone} selected={selected} onSelect={select} marking={marking} onPick={pick} onOffer={sendOffer} onRemove={(a) => send(...undoRequest(a))} busy={busy} queueItems={dayItems} refuelNotes={live ? queue.refuelNotes : []} vehicles={queue?.vehicles ?? []} onClock={sendClock} onPlace={startPlace} placing={placing?.seq ?? null} google={google} onGoogle={setGoogle}
                  road={{ computedAt: detail.computedAt, onRoutes: (seq, routes) => setRoute(routes === null ? null : { seq, routes }), onChanged: (n) => { setNotice(n); reload(); } }} onOpenNext={() => { const n = days[days.findIndex((d) => d.key === detail.key) + 1]; if (n) go(n.key); }} />
                {dayItems !== null && dayItems.some((q) => q.seq === null) ? (
                  <>
                    <h2>Other review items</h2>
                    <ul>
                      {dayItems.filter((q) => q.seq === null).map((q, i) => (
                        <li key={i}>
                          <p><ItemQuestion item={q} zone={index.timeZone} computedAt={detail.computedAt} /></p>
                          <ItemWhy item={q} zone={index.timeZone} vehicles={queue?.vehicles ?? []} />
                          <ItemAnswers item={q} zone={index.timeZone} vehicles={queue?.vehicles ?? []} busy={busy} onOffer={sendOffer} onRemove={(a) => send(...undoRequest(a))} onClock={(ms) => sendClock(q, ms)} />
                        </li>
                      ))}
                    </ul>
                  </>
                ) : null}
                {detail.data.texts.length > 0 ? (
                  <>
                    <h2>DoorDash texts</h2>
                    <ul>{detail.data.texts.map((t, i) => {
                      const line = textLine(t, i + 1, timeText(t.time, index.timeZone));
                      return <li key={i}><button type="button" onClick={() => select(t.seq)}>{line}</button></li>;
                    })}</ul>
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
                <WorkDayMap detail={detail.data} first={detail.first} scope={detail.key} selected={selected} onSelect={select} routes={route?.routes ?? null} google={google}
                  {...(placing ? { pick: { at: placing.at, onMove: (at: { lat: number; lng: number }) => setPlacing((p) => (p === null ? p : { ...p, at, moved: true })), onShown: () => setPlacing((p) => (p === null ? p : { ...p, shown: true })), onFailed: () => setPlacing(null) } } : {})} />
                {placing ? (
                  <div className="marks placing">
                    <p>Placing {placing.store}. Drag the pin or tap the map where the store is. Every guessed pickup stop of {placing.store}, on any date, moves here.</p>
                    <button type="button" disabled={busy || !placing.shown || (placing.first && !placing.moved)} onClick={() => send([{ kind: 'venues', value: { store: placing.store, position: placing.at } }], [])}>Save</button>
                    <button type="button" onClick={() => setPlacing(null)}>Cancel</button>
                  </div>
                ) : null}
              </div>
            </div>
          ) : <p>Loading the day...</p>}
          {/* DIST-12: in the page's flow, not in `.map`: that box is as high as the map alone and pinned on a phone, so the text would lie over the rows. */}
          {detail ? <RoadMapCredit release={mapReleaseOf(detail.data.items)} /> : null}
        </>
      ) : null}
    </div>
  );
}

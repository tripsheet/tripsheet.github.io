// Rows of one work day: stop, trip, stop, with category, miles, confidence and the rules behind them (design 0026).
// Text from files (names, stores, notes, questions) is rendered as React text only (CLAUDE.md rule 7).
import { useEffect, useRef } from 'react';
import type { Category } from '../core/golden';
import type { Evidence, Item, Stop, Trip } from '../core/segment';
import type { Offer, StoredAnswer, VehicleRow, WorkDayDetail } from '../worker/protocol';
import { rowColor } from './rowColor';

const SOURCE_WORDS: Record<NonNullable<Trip['distance']>['source'], string> = {
  track: 'dashcam', track_gaps: 'dashcam + Timeline', activity: 'Google distance', points: 'Timeline points', line: 'straight line',
};
export const miles = (meters: number): string => (meters / 1609.344).toFixed(1);
const pct = (c: number): string => `${Math.round(c * 100)}%`;
const label = (c: Category): string => c.replaceAll('_', ' ');

export function timeText(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
}
export function dayText(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return `${new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' }).format(Date.UTC(y, m - 1, d))} ${date}`;
}

/** Every evidence line as `RULE: note`, in order. */
function evidenceOf(it: Item): Evidence[] {
  return it.kind === 'trip' ? [...it.evidence, ...(it.category?.evidence ?? []), ...(it.distance?.evidence ?? [])] : [...it.evidence, ...it.type.evidence, ...it.position.evidence];
}

interface Props {
  detail: WorkDayDetail; first: number; timeZone: string; selected: number | null;
  onSelect: (seq: number) => void; onOpenNext: () => void;
  /** FLX-01 (design 0036): the two tapped rows while marking a block, else null; a tap picks a row instead of selecting it. */
  marking: { a: number | null; b: number | null } | null;
  onPick: (seq: number) => void;
  /** FLX-02 (design 0036): a tap on a suggestion button. */
  onOffer: (o: Offer) => void; busy: boolean;
  /** VEH-03 (a) (design 0038): Undo of the vehicle answer a trip follows. */
  onRemove: (a: StoredAnswer) => void;
}

/** VEH-03 (a) (design 0038): the answer a drive trip follows, with Undo, and "Not my car?" with the per-trip answers. */
function VehicleAnswer({ row, trip, timeZone, onOffer, onRemove, busy }: { row: VehicleRow; trip: Trip; timeZone: string; onOffer: (o: Offer) => void; onRemove: (a: StoredAnswer) => void; busy: boolean }) {
  const a = row.answer;
  const range = a === null ? null : (a.stored.value as { start: number; end: number });
  const wider = range !== null && (range.start !== trip.start || range.end !== trip.end);
  return (
    <div className="vehicleanswer">
      {a !== null ? (
        <p>
          Your answer: {a.text}
          {wider ? ` (saved for ${a.stored.day ?? ''} ${timeText(range.start, timeZone)} - ${timeText(range.end, timeZone)}; Undo removes it for every drive starting in that range)` : ''}{' '}
          <button type="button" disabled={busy} onClick={() => onRemove(a.stored)}>Undo</button>
        </p>
      ) : null}
      <details>
        <summary>Not my car?</summary>
        {row.offers.map((o, m) => <button key={m} type="button" disabled={busy} onClick={() => onOffer(o)}>{o.label}</button>)}
      </details>
    </div>
  );
}

function StopRow({ it, detail, timeZone }: { it: Stop; detail: WorkDayDetail; timeZone: string }) {
  const place = it.type.place === null ? undefined : detail.names[it.type.place];
  const stores = [...new Set(it.events.filter((e) => e.kind === 'pickup').map((e) => detail.stores[e.order] ?? ''))].filter((s) => s !== '');
  const name = place ?? (stores.length > 0 ? stores.join(', ') : '');
  return (
    <>
      <strong>Stop</strong> {timeText(it.start, timeZone)} – {timeText(it.end, timeZone)} {it.type.value} {pct(it.type.confidence)}
      {name !== '' ? ` · ${name}` : ''} · position: {it.position.source.replaceAll('_', ' ')}
    </>
  );
}

function TripRow({ it }: { it: Trip }) {
  return (
    <>
      <strong>Trip</strong> {it.mode}
      {it.category ? ` · ${label(it.category.value)} ${pct(it.category.confidence)}` : ''}
      {it.mode === 'drive' ? (it.distance ? ` · ${miles(it.distance.value)} mi (${SOURCE_WORDS[it.distance.source]})` : ' · miles unknown') : ''}
      {it.awaiting !== null ? <span className="tag">awaiting answer</span> : null}
    </>
  );
}

export function WorkDayList({ detail, first, timeZone, selected, onSelect, onOpenNext, marking, onPick, onOffer, onRemove, busy }: Props) {
  const lo = marking && marking.a !== null ? Math.min(marking.a, marking.b ?? marking.a) : null;
  const hi = marking && marking.a !== null ? Math.max(marking.a, marking.b ?? marking.a) : null;
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => { list.current?.querySelector('li.selected')?.scrollIntoView({ block: 'nearest' }); }, [selected]);
  return (
    <ul className="rows" ref={list}>
      {detail.items.map((it, i) => {
        const seq = first + i;
        const isSel = seq === selected;
        const picked = lo !== null && hi !== null && seq >= lo && seq <= hi;
        const why = evidenceOf(it);
        const rules = [...new Set(why.map((e) => e.rule))];
        const color = rowColor(detail.items, i);
        return (
          <li key={seq} className={`row${color ? ` c-${color}` : ''}${isSel ? ' selected' : ''}${picked ? ' picked' : ''}`}>
            <button type="button" className="rowbtn" onClick={() => (marking ? onPick(seq) : onSelect(seq))}>
              <span className="num">{seq}</span>{' '}
              {it.kind === 'stop' ? <StopRow it={it} detail={detail} timeZone={timeZone} /> : <>{timeText(it.start, timeZone)} – {timeText(it.end, timeZone)} <TripRow it={it} /></>}
              {it.reviews.length > 0 ? <span className="tag review">To review</span> : null}
              {rules.map((r) => <span key={r} className="tag">{r}</span>)}
            </button>
            {it.kind === 'stop' && it.events.length > 0 ? (
              <ul className="events" aria-label={`Order events in item ${seq}`}>
                {it.events.map((e, k) => <li key={k}>{timeText(e.time, timeZone)} {e.kind} {detail.stores[e.order] ?? ''}</li>)}
              </ul>
            ) : null}
            {it.reviews.map((r, k) => (
              <p key={k} className="reviewitem">
                <strong>{r.rule}</strong> {r.question}
                {r.rule === 'FLX-02' ? ` Suggested block ${timeText(r.key.start, timeZone)} - ${timeText(r.key.end, timeZone)}` : ''}
                {r.rule === 'FLX-02' ? (detail.flexOffers[seq] ?? []).map((o, m) => <button key={m} type="button" disabled={busy} onClick={() => onOffer(o)}>{o.label}</button>) : null}
              </p>
            ))}
            {it.kind === 'trip' && detail.vehicleRows[seq] ? <VehicleAnswer row={detail.vehicleRows[seq]} trip={it} timeZone={timeZone} onOffer={onOffer} onRemove={onRemove} busy={busy} /> : null}
            <details className="why">
              <summary>Why</summary>
              <ul>{why.map((e, k) => <li key={k}>{e.rule}: {e.note}</li>)}</ul>
            </details>
          </li>
        );
      })}
      {detail.next ? (
        <li className="row greyed">
          <button type="button" className="rowbtn" onClick={onOpenNext}>
            <strong>Next work day starts here</strong> · <StopRow it={detail.next} detail={detail} timeZone={timeZone} />
          </button>
        </li>
      ) : null}
    </ul>
  );
}

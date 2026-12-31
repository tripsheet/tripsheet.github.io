// Rows of one work day: stop, trip, stop, with category, miles, confidence and the rules behind them (design 0026).
// Text from files (names, stores, notes, questions) is rendered as React text only (CLAUDE.md rule 7).
import { useEffect, useRef } from 'react';
import { NOTE_RULES } from '../core/answer-words';
import type { Category } from '../core/golden';
import { dateFormat } from '../core/time';
import type { Offer, QueueIndex, QueueItem, StoredAnswer, TripAnswers, WorkDayDetail } from '../worker/protocol';
import { describe, ItemAnswers, ItemQuestion, venueText } from './ItemAnswers';
import { buttonWords, controlHidden, stopAnswerText, undoHidden } from './rowAnswers';
import { rowColor } from './rowColor';
import { RoadDistance } from './RoadDistance';
import { OsmCredit, fromOsm, pickedOnMap } from './OsmCredit';
import { askedOnRow } from './itemText';
import { pendingNote } from './pendingText';
import { fuelLine } from './dayTexts';
import { StopQuestion } from './StopQuestion';
import { itemStored, suggestedWhy } from './suggestedText';
import type { Evidence, Item, Stop, Trip } from '../core/items';

const SOURCE_WORDS: Record<NonNullable<Trip['distance']>['source'], string> = {
  track: 'dashcam', track_gaps: 'dashcam + Timeline', activity: 'Google distance', points: 'Timeline points', line: 'straight line', road: 'road distance (your answer)', map: 'fastest way on the road map',
};
export const miles = (meters: number): string => (meters / 1609.344).toFixed(1);
const pct = (c: number): string => `${Math.round(c * 100)}%`;
const label = (c: Category): string => c.replaceAll('_', ' ');

export function timeText(ms: number, timeZone: string): string {
  return dateFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
}
export function dayText(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return `${dateFormat('en-US', { timeZone: 'UTC', weekday: 'short' }).format(Date.UTC(y, m - 1, d))} ${date}`;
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
  /**
   * REV-05 (design 0045): this day's review items from the queue, answered on their rows; null while the queue is not the day's
   * (then the questions show without buttons).
   */
  queueItems: QueueItem[] | null;
  /** LOC-08 (d): the rows where a refuel may be missing before them. */
  refuelNotes: QueueIndex['refuelNotes'];
  vehicles: readonly { id: string; name: string }[];
  /** SRC-06 (e): a typed clock offset. */
  onClock: (item: QueueItem, offsetMs: number) => void;
  /** VEN-07 (design 0055): Place or Move on a stop's row starts pick mode; `placing` is the row being placed, else null. */
  onPlace: (seq: number) => void; placing: number | null;
  /** DIST-09 (design 0004): the results' `computedAt` for the "Check by road" button, the route for the map, and the reload after an accept. */
  road: { computedAt: number; onRoutes: (seq: number, routes: [number, number][][] | null) => void; onChanged: (notice: string | null) => void };
  /** DIST-07 h: the drive whose Google route the map shows, and the button that shows or hides it. */
  google: number | null; onGoogle: (seq: number | null) => void;
}

/**
 * VEH-03 (a), CLS-13 (designs 0038, 0045): the answer a drive trip follows, with Undo, and a collapsed list of the per-trip answers.
 * `wider` (vehicles only): an answer saved for a wider range says so, since Undo removes it for every drive in that range.
 */
function TripAnswer({ row, trip, timeZone, onOffer, onRemove, busy, summary, yours, showAnswer = true, showOffers = true, wider = false }: {
  row: TripAnswers; trip: Trip; timeZone: string; onOffer: (o: Offer) => void; onRemove: (a: StoredAnswer) => void; busy: boolean;
  summary: string; yours: string; showAnswer?: boolean; showOffers?: boolean; wider?: boolean;
}) {
  const a = showAnswer ? row.answer : null;
  const range = a === null ? null : (a.stored.value as { start: number; end: number });
  const differs = wider && range !== null && (range.start !== trip.start || range.end !== trip.end);
  if (a === null && !showOffers) return null;
  return (
    <div className="vehicleanswer">
      {a !== null ? (
        <p>
          {yours}: {buttonWords(row.offers, a.stored) ?? a.text}{pendingNote(a.stored)}
          {differs ? ` (saved for ${a.stored.day ?? ''} ${timeText(range!.start, timeZone)} - ${timeText(range!.end, timeZone)}; Undo removes it for every drive that follows it)` : ''}{' '}
          <button type="button" disabled={busy} onClick={() => onRemove(a.stored)}>Undo</button>
        </p>
      ) : null}
      {showOffers ? (
        <details>
          <summary>{summary}</summary>
          {row.offers.map((o, m) => <button key={m} type="button" disabled={busy} onClick={() => onOffer(o)}>{o.label}</button>)}
        </details>
      ) : null}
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

/** The queue item is the review: the same rule and key range. */
const same = (q: QueueItem, r: { rule: string; key: { start: number; end: number } }): boolean => q.rule === r.rule && q.key.start === r.key.start && q.key.end === r.key.end;

export function WorkDayList({ detail, first, timeZone, selected, onSelect, onOpenNext, marking, onPick, onOffer, onRemove, busy, queueItems, refuelNotes, vehicles, onClock, onPlace, placing, road, google, onGoogle }: Props) {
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
        // LOC-07: the row's fuel marks, numbered through the day; their evidence is part of "Why".
        const fuel = detail.fuel.map((p, k) => ({ p, n: k + 1 })).filter((f) => f.p.seq === seq);
        const why = [...evidenceOf(it), ...fuel.flatMap((f) => f.p.evidence)];
        const rules = [...new Set(why.map((e) => e.rule))];
        const color = rowColor(detail.items, i);
        const rowItems = (queueItems ?? []).filter((q) => q.seq === seq);
        // LOC-04 (d): an answer waiting on an item of the row is shown there, not a second time by the row's controls.
        const onItem = (a: { kind: string; key: string }): boolean => rowItems.some((q) => q.answered?.kind === a.kind && q.answered.key === a.key);
        // REV-07 (design 0045): evidence of the row's items that "Why" lacks, such as the camera file names.
        const known = new Set(why.map((e) => `${e.rule}: ${e.note}`));
        const extra = [...new Set(rowItems.flatMap((q) => q.evidence.map((e) => `${e.rule}: ${e.note}`)).filter((t) => !known.has(t)))];
        // REV-05: the rule behind each question shown on the row, those answered on another row included.
        const asks = [...rowItems, ...it.reviews.filter((r) => !rowItems.some((q) => same(q, r)))].map(askedOnRow);
        // D-86 (4): the saved answers the row shows, by its items or its own controls.
        const followed = suggestedWhy([...rowItems.flatMap(itemStored), ...[detail.vehicleRows[seq]?.answer?.stored, detail.categoryRows[seq]?.answer?.stored].filter((a) => a !== undefined),
          ...(detail.stopAnswerRows[seq]?.answers ?? []), ...(detail.undoRows[seq] ?? [])], timeZone, vehicles);
        return (
          <li key={seq} className={`row${color ? ` c-${color}` : ''}${isSel ? ' selected' : ''}${picked ? ' picked' : ''}`}>
            <button type="button" className="rowbtn" onClick={() => (marking ? onPick(seq) : onSelect(seq))}>
              <span className="num">{seq}</span>{' '}
              {it.kind === 'stop' ? <StopRow it={it} detail={detail} timeZone={timeZone} /> : <>{timeText(it.start, timeZone)} – {timeText(it.end, timeZone)} <TripRow it={it} /></>}
              {it.reviews.some((r) => !NOTE_RULES.includes(r.rule)) || rowItems.some((q) => (q.rule === 'LOC-04' || q.rule === 'LOC-07') && q.answered === null) ? <span className="tag review">To review</span> : null}
              {rules.map((r) => <span key={r} className="tag">{r}</span>)}
            </button>
            {it.kind === 'stop' && it.events.length > 0 ? (
              <ul className="events" aria-label={`Order events in item ${seq}`}>
                {it.events.map((e, k) => <li key={k}>{timeText(e.time, timeZone)} {e.kind} {detail.stores[e.order] ?? ''}</li>)}
              </ul>
            ) : null}
            {fuel.length > 0 ? (
              <ul className="events" aria-label={`Fuel payments in item ${seq}`}>
                {fuel.map(({ p, n }) => <li key={n}>{fuelLine(p, n, timeText(p.time, timeZone))}</li>)}
              </ul>
            ) : null}
            {refuelNotes.filter((r) => r.seq === seq).map((r, k) => <p key={k} className="note">{r.text}</p>)}
            {queueItems === null ? it.reviews.map((r, k) => (
              <p key={k} className="reviewitem">
                <ItemQuestion item={r} zone={timeZone} computedAt={road.computedAt} />
              </p>
            )) : null}
            {queueItems !== null ? rowItems.map((q, k) => (
              <div key={k} className="reviewitem">
                <p>
                  <ItemQuestion item={q} zone={timeZone} computedAt={road.computedAt} />
                </p>
                <ItemAnswers item={q} zone={timeZone} vehicles={vehicles} busy={busy} onOffer={onOffer} onRemove={onRemove} onClock={(ms) => onClock(q, ms)}>
                  {/* DIST-09, D-32: the button inside the first item of the row that doubts the distance. */}
                  {q.road !== null && rowItems.find((x) => x.road !== null) === q ? <RoadDistance computedAt={road.computedAt} seq={q.road} asked waiting={q.answered !== null} again={q.rule === 'DIST-09'} busy={busy} onRoutes={road.onRoutes} onChanged={road.onChanged} />
                    : q.road !== null && q.answered === null ? <span>The answer above settles this too.</span> : null}
                </ItemAnswers>
              </div>
            )) : null}
            {queueItems !== null ? it.reviews.filter((r) => !rowItems.some((q) => same(q, r))).map((r, k) => {
              // Only this day's items are searched: an item of another day is answered on that day or on the Review page.
              const there = queueItems.find((q) => q.seq !== null && q.seq !== seq && same(q, r)); // REV-05: shown on an earlier row of the same key (design 0033, 5.4)
              return (
                <p key={k} className="reviewitem">
                  <ItemQuestion item={r} zone={timeZone} computedAt={road.computedAt} />{' '}
                  {there ? <button type="button" onClick={() => onSelect(there.seq!)}>Answer it on row {there.seq}</button> : null}
                </p>
              );
            }) : null}
            {it.kind === 'trip' && detail.vehicleRows[seq] ? <TripAnswer row={detail.vehicleRows[seq]} trip={it} timeZone={timeZone} onOffer={onOffer} onRemove={onRemove} busy={busy} summary="Which car was this?" yours="Your answer" wider {...controlHidden(rowItems, 'tripVehicles', detail.vehicleRows[seq].answer?.stored.key)} /> : null}
            {/* DIST-09 (design 0004): the answer after a road check with Undo, or the button when no item on the row carries it. A drive the road map measured (DIST-12) has it only in an item that asks about its distance. */}
            {it.kind === 'trip' && detail.roadRows[seq]?.answer && !onItem(detail.roadRows[seq].answer) ? (
              <p className="reviewitem">{describe(detail.roadRows[seq].answer, timeZone, vehicles)}{pendingNote(detail.roadRows[seq].answer)}{' '}<button type="button" disabled={busy} onClick={() => onRemove(detail.roadRows[seq]!.answer!)}>Undo</button></p>
            ) : null}
            {it.kind === 'trip' && it.distance?.source !== 'map' && detail.roadRows[seq]?.plan && !rowItems.some((q) => q.road !== null) ? (
              <RoadDistance computedAt={road.computedAt} seq={seq} busy={busy} onRoutes={road.onRoutes} onChanged={road.onChanged} />
            ) : null}
            {/* DIST-07 h (issue #518): the drive as it was drawn without the road map, to compare by eye. */}
            {it.kind === 'trip' && it.distance?.source === 'map' && it.distance.map && detail.tracks[seq]?.some((p) => p.source === 'google') ? (
              <div className="vehicleanswer">
                <button type="button" aria-pressed={google === seq} disabled={marking !== null || placing !== null} onClick={() => { if (google === seq) onGoogle(null); else { onSelect(seq); onGoogle(seq); } }}>{google === seq ? "Hide Google's route" : "Show Google's route"}</button>
                {google === seq ? <p>Pink on the map: {it.way ? 'the straight line' : 'the route and the recorded points'} without the road map, {miles(it.distance.map.meters)} mi ({SOURCE_WORDS[it.distance.map.source]}).</p> : null}
              </div>
            ) : null}
            {/* CLS-13 (design 0045): the category control; a category item on the row already has these buttons and its own Undo. */}
            {it.kind === 'trip' && detail.categoryRows[seq] ? (
              <TripAnswer row={detail.categoryRows[seq]} trip={it} timeZone={timeZone} onOffer={onOffer} onRemove={onRemove} busy={busy} summary="Change category" yours="Your category"
                {...controlHidden(rowItems, 'categories', detail.categoryRows[seq].answer?.stored.key)} />
            ) : null}
            {/* CAN-07 (design 0050): the answer an unexplained stop follows, with Undo, and the four answers (optional on a short window; an open item shows its own buttons). */}
            {it.kind === 'stop' && detail.stopAnswerRows[seq] ? (
              <div className="vehicleanswer">
                {detail.stopAnswerRows[seq].answers.filter((a) => !onItem(a)).map((a) => (
                  <p key={`${a.kind}/${a.key}`}>{(a.pending ? buttonWords(detail.stopAnswerRows[seq]!.offers, a) : null) ?? stopAnswerText(a, it.personal, it.asks !== undefined && !it.reviews.some((r) => r.rule === 'CAN-07'))}{venueText(a.value)}{pendingNote(a)}{' '}<button type="button" disabled={busy} onClick={() => onRemove(a)}>Undo</button></p>
                ))}
                {detail.stopAnswerRows[seq].answers.some(pickedOnMap) ? <OsmCredit what="Places" /> : null}
                {rowItems.some((q) => q.places !== undefined) || detail.stopAnswerRows[seq].places === null ? null : (
                  <details>
                    <summary>What was this stop?</summary>
                    <StopQuestion key={`${it.start}/${it.end}`} places={detail.stopAnswerRows[seq].places} offers={detail.stopAnswerRows[seq].offers} busy={busy} onOffer={onOffer} />
                  </details>
                )}
              </div>
            ) : null}
            {/* VEN-07, EVT-02 (design 0055): an interpolated pickup stop of one store; the store name is the file's text, shown as text. */}
            {it.kind === 'stop' && detail.placeRows[seq] ? (() => {
              const row = detail.placeRows[seq]!;
              return (
                <p className="reviewitem">
                  {row.placed ? <>{row.store}: placed by hand{pendingNote(row.placed)}{' '}<button type="button" disabled={busy || placing !== null} onClick={() => onPlace(seq)}>Move</button>{' '}<button type="button" disabled={busy || placing !== null} onClick={() => onRemove(row.placed!)}>Undo</button></>
                    : <button type="button" disabled={busy || placing !== null} onClick={() => onPlace(seq)}>Place {row.store} on the map</button>}
                </p>
              );
            })() : null}
            {/* REV-05 (designs 0048, 0052, 0066): saved answers that no other control on the row shows, with Undo ("No stop here" sits on the joined trip, its stop row being gone).
                An open REV-07 item on the row has the Undo of the answer it is about. */}
            {(detail.undoRows[seq] ?? []).filter((a) => !onItem(a) && !undoHidden(rowItems, a)).map((a) => (
              <p key={`${a.kind}/${a.key}`} className="reviewitem">{describe(a, timeZone, vehicles)}{pendingNote(a)}{' '}<button type="button" disabled={busy} onClick={() => onRemove(a)}>Undo</button></p>
            ))}
            <details className="why">
              <summary>Why</summary>
              {fromOsm(rowItems) ? <OsmCredit /> : null}
              <ul>{[...asks, ...why.map((e) => `${e.rule}: ${e.note}`), ...extra, ...followed].map((t, k) => <li key={k}>{t}</li>)}</ul>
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

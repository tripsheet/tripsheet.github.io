// One review item's answers, shared by the Review page and the day view (design 0045; REV-05, D-67).
// Text from files and questions is rendered as React text only (CLAUDE.md rule 7). The component never decides; the worker stores.
import { useState, type ReactNode } from 'react';
import { CANCELLED_NAME, categoryButton, DRIVE_MISSING, DRIVE_WORDS, HOME_NO, HOME_YES, keepDistance, KEEP_STOP, NO_DRIVE_THEN, OK, ONE_DRIVE, PERSONAL_NAME, STATEMENT_RULES, TRIPS_MISSING, USE_TIMES, useRoad, WAITING_NAME } from '../core/answer-words';
import { offsetText, parseOffset, type ClockQuestion } from '../core/dashcam';
import { DROVE_BUTTONS } from '../core/drove';
import type { Category } from '../core/golden';
import { distanceText } from '../core/geo';
import type { Drove, PickedVenue } from '../core/items';
import type { RoadAnswer } from '../core/road';
import { dateFormat } from '../core/time';
import type { Offer, QueueItem, StoredAnswer } from '../worker/protocol';
import { HomeQuestionMap } from './HomeMap';
import { aroundLines, drivesLink, isSuggested, itemWhen, otherUndo, undoText } from './itemText';
import { pendingNote } from './pendingText';
import { GAS_ANSWER, buttonWords } from './rowAnswers';
import { StopQuestion } from './StopQuestion';

export const words = (c: string): string => c.replaceAll('_', ' ');
export const DRIVE_CHOICES = DRIVE_WORDS.map((w) => [w.answer, w.button] as const);
/** A time the Date range cannot hold (a camera clock read years off, SRC-06 a) shows as text instead of throwing. */
const format = (f: Intl.DateTimeFormat, ms: number): string => (Number.isFinite(new Date(ms).getTime()) ? f.format(ms) : 'an impossible date');
export const when = (ms: number, timeZone: string): string => format(dateFormat('en-GB', { timeZone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }), ms);

/** `keptFacts` (REV-07): a changed answer is a new claim, so it starts with none. */
export interface Value { keptFacts?: string[]; vehicle?: string; start?: number; end?: number; category?: string; answer?: string; drove?: Drove; meters?: number; closes?: string[]; epoch?: number; offsetMs?: number | null; name?: string; kind?: string; store?: string; lat?: number; lng?: number; venue?: PickedVenue }
/** CAN-07 (d), VEN-06 (design 0063): the place saved with an answer, as text. */
export const venueText = (v: unknown): string => { const name = (v as Value).venue?.name; return name === undefined ? '' : ` (${name})`; };
/** REV-08, REV-09 (f): what each question left as computed, or statement answered "OK", was about, in plain words. */
const LEFT: Readonly<Record<string, string>> = {
  'EVT-02': 'guessed place of an order', 'EVT-06': 'two orders close in time', 'EVT-07': 'order marked while driving',
  'CAN-01': 'possible cancelled order', 'CAN-02': 'stop with no order', 'CAN-05': 'long stop with no order', 'VEN-04': 'place of a store',
  'SEG-05': 'short movement not counted', 'SRC-06': 'overlapping dashcam recordings',
};
/** DIST-09 (design 0072): a road check's answer in the words of its button. */
const roadWords = (a: StoredAnswer): string => { const v = a.value as RoadAnswer; return v.keep ? keepDistance(v.replaced.meters) : useRoad(v.meters); };
/** REV-05, REV-09: a stored answer in the words of its button, with its time. */
export function describe(a: StoredAnswer, timeZone: string, vehicles: readonly { id: string; name: string }[]): string {
  const v = a.value as Value;
  const span = typeof v.start === 'number' && typeof v.end === 'number' ? `${when(v.start, timeZone)} to ${when(v.end, timeZone)}` : '';
  switch (a.kind) {
    case 'categories': return `Drive ${span}: ${v.category === undefined ? '' : categoryButton(v.category as Category)}${venueText(v)}`;
    case 'drives': return `Drive ${span}: ${DRIVE_CHOICES.find(([k]) => k === v.answer)?.[1] ?? ''}`;
    case 'stretches': return `Which file is right, ${span}: ${a.file ?? 'a file you chose'}`;
    case 'flexMarks': return `Flex block ${span}`;
    case 'tripVehicles': { // VEH-03 (a): a vehicle's name is the user's text, shown as text
      const who = v.vehicle === 'taxi' ? 'No car (taxi or ride-share)' : v.vehicle === 'other' ? 'Another vehicle, or on foot' : vehicles.find((x) => x.id === v.vehicle)?.name ?? 'a deleted vehicle';
      return `Drives ${span}: ${who}`;
    }
    case 'kept': // REV-08; design 0050: CAN-07 is "Personal stop" or, marked, "Waiting for the next order" or "Cancelled order"; the effect is the stop's, so only its row names it (design 0070)
      if ((a.value as { rule?: string }).rule === 'CAN-07') return `${(a.value as { waiting?: boolean }).waiting === true ? WAITING_NAME : (a.value as { cancelled?: boolean }).cancelled === true ? CANCELLED_NAME : PERSONAL_NAME}${venueText(v)}: ${span}`;
      if ((a.value as { rule?: string }).rule === 'LOC-04') return `Did you refuel? No: ${span}`; // LOC-04 (d)
      if ((a.value as { rule?: string }).rule === 'LOC-07') return `Did you stop for gas? No, leave the drive as it is: ${when(v.start!, timeZone)}`; // LOC-07
      if ((a.value as { rule?: string }).rule === 'LOC-08') return `${(a.value as { unsure?: true }).unsure === true ? "Refuels: I don't know" : 'Refuels: both are right and none is missing between them'}: ${span}`; // design 0075
      if ((a.value as { rule?: string }).rule === 'FLX-02') return `Suggested Flex block declined: ${span}`; // D-106: true for both "No" answers
      if (['SEG-07', 'SEG-08'].includes((a.value as { rule?: string }).rule ?? '')) return `${(a.value as { noStop?: boolean }).noStop === true ? ONE_DRIVE : KEEP_STOP}: ${span}`; // designs 0048, 0071
      if ((a.value as { rule?: string }).rule === 'SEG-19') return `${(a.value as { missing?: true }).missing === true ? DRIVE_MISSING : NO_DRIVE_THEN}: ${span}`; // design 0085
      if (v.meters !== undefined) return `${keepDistance(v.meters)} (without a road check): ${span}`; // design 0073
      if (v.drove !== undefined) return `${DROVE_BUTTONS[v.drove]}: ${span}`; // design 0071
      return `${STATEMENT_RULES.includes((a.value as { rule?: string }).rule ?? '') ? OK : 'Leave as computed'} (${LEFT[(a.value as { rule?: string }).rule ?? ''] ?? 'an earlier question'}): ${span}`;
    case 'gas': return (a.value as { tap?: true }).tap === true ? `Yes, add the gas station stop: ${when(v.start!, timeZone)}` : `${GAS_ANSWER}${venueText(v)}: ${span}`; // LOC-07; // CAN-07 (design 0050); LOC-04 d
    case 'clock': { // SRC-06 (e): the camera's own reading of the period's first fix, in UTC
      const at = typeof v.epoch === 'number' ? format(dateFormat('en-GB', { timeZone: 'UTC', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' }), v.epoch * 1000) : '';
      return `Dashcam clock from camera time ${at} UTC: ${typeof v.offsetMs === 'number' ? `offset ${offsetText(v.offsetMs)}` : USE_TIMES}`;
    }
    case 'odometerIntervals': { // VEH-09: a vehicle's name is the user's text, shown as text
      const w = a.value as { vehicle?: string; from?: number; to?: number };
      const who = vehicles.find((x) => x.id === w.vehicle)?.name ?? 'a deleted vehicle';
      return `Odometer of ${who}, ${typeof w.from === 'number' ? when(w.from, timeZone) : ''} to ${typeof w.to === 'number' ? when(w.to, timeZone) : ''}: ${v.answer === 'computed' ? TRIPS_MISSING : 'the difference is explained (someone else drove, or both figures are right)'}`;
    }
    case 'roads': return `${roadWords(a)}${(a.value as RoadAnswer).keep ? ` (the road check gave ${distanceText((a.value as RoadAnswer).meters)})` : ''}: ${span}`; // DIST-09
    case 'venues': return `Store placed by hand: ${v.store ?? ''}`; // VEN-07 (design 0055): the store name is the file's text, shown as text
    case 'labels': return v.kind === 'home' ? `${HOME_YES}: "${v.name ?? ''}"` : `Place "${v.name ?? ''}" (${v.kind ?? ''})`;
    default: return `${HOME_NO}: ${v.lat ?? ''}, ${v.lng ?? ''}`;
  }
}

/** VEH-03 (a): Undo removes a vehicle answer only; the dates it added stay. Null unless the answer names a vehicle the user has. */
export function keptNote(a: StoredAnswer, vehicles: readonly { id: string; name: string }[]): string | null {
  const name = vehicles.find((x) => x.id === (a.value as Value).vehicle)?.name;
  return name === undefined ? null : `Undo keeps the dates added to ${name}'s in-use periods; change them under Vehicles and settings.`;
}

/** REV-05 (D-107): a review item starts with its date and time; its rule is named under "Why". */
export function ItemQuestion({ item, zone, computedAt }: { item: Pick<QueueItem, 'key' | 'clock' | 'question'>; zone: string; computedAt: number }) {
  return <><strong>{itemWhen(item, zone, computedAt)}</strong> {item.question}</>;
}

/** LOC-04 (b): the refuels around the stop, under its question. Station and vehicle names are shown as text. */
function RefuelsAroundList({ around, zone, at: asked }: { around: NonNullable<QueueItem['around']>; zone: string; at: number }) {
  return (
    <div className="around">
      <p>Refuels{around.vehicle === null ? '' : ` of ${around.vehicle}`} around this stop:</p>
      <ul>
        {aroundLines(around, zone, asked).map(({ at, text }, k) => (
          <li key={k}>{at === null ? text : <>{at.day === null ? at.when : <a href={drivesLink({ day: at.day, seq: at.seq })}>{at.when}</a>}: {text}</>}</li>
        ))}
      </ul>
    </div>
  );
}

/** The words of the button that stores this answer; null when the item has none for it. */
function answerButton(item: Pick<QueueItem, 'offers'>, a: StoredAnswer): string | null {
  const low = a.kind === 'kept' ? (a.value as Value).meters : undefined; // design 0073
  // DIST-12 (EVT-08): the button for both parts of a split drive names their sum, its answer the first part.
  return low !== undefined ? item.offers.find((o) => o.kind === 'kept' && (o.value as Value).meters === low)?.label ?? keepDistance(low) : a.kind === 'roads' ? roadWords(a) : buttonWords(item.offers, a);
}

/** REV-05, STO-16 (e): the answer waiting on an item, in the words of the item's button, with the place saved with it (VEN-06). */
export function waitingText(item: Pick<QueueItem, 'offers'>, a: StoredAnswer, zone: string, vehicles: readonly { id: string; name: string }[]): string {
  const button = answerButton(item, a);
  return button === null ? describe(a, zone, vehicles) : `${button}${venueText(a.value)}`;
}

/** REV-09 (a): the list of the other categories is the "no" of a yes/no question whose first answers have none. */
export const moreText = (offers: readonly Offer[]): string => {
  const first = offers.filter((o) => !o.more);
  return first.length > 0 && first.every((o) => o.label.startsWith('Yes, ')) ? 'No, something else' : 'Something else';
};

/** REV-05: the offers still worth a button: without the one already given, which waits with its own Undo (issue #581). */
export function offersLeft(item: Pick<QueueItem, 'offers' | 'answered'>): Offer[] {
  const given = item.answered === null ? null : answerButton(item, item.answered);
  return item.offers.filter((o) => o.label !== given);
}

/** REV-05 (design 0045): the buttons of one item: its offers, Undo, the typed clock offset, the VEH-04 setup link, the kept note, and why there is no answer. */
export function ItemAnswers({ item, zone, vehicles, busy, onOffer, onRemove, onClock, children }: {
  item: QueueItem; zone: string; vehicles: readonly { id: string; name: string }[]; busy: boolean;
  onOffer: (o: Offer) => void; onRemove: (a: StoredAnswer) => void; onClock: (offsetMs: number) => void; children?: ReactNode;
}) {
  const left = offersLeft(item), more = left.filter((o) => o.more);
  return (
    <>
      {item.rule === 'LOC-01' && item.key.position !== undefined ? <HomeQuestionMap lat={item.key.position.lat} lng={item.key.position.lng} /> : null}
      {item.around !== undefined ? <RefuelsAroundList around={item.around} zone={zone} at={item.key.start} /> : null}
      {/* STO-16 (e): the answer saved for this item and not applied yet; another offer below replaces it, the one given has no button (a stop's answers keep theirs: a place can be added). */}
      {item.answered !== null ? <p>Your answer: {waitingText(item, item.answered, zone, vehicles)}{pendingNote(item.answered)}{' '}<button type="button" disabled={busy} onClick={() => onRemove(item.answered!)}>Undo</button></p> : null}
      {item.places !== undefined && item.offers.length > 0 ? <StopQuestion key={JSON.stringify(item.key)} places={item.places} offers={item.offers} busy={busy} onOffer={onOffer} /> : null}
      <div className="bar">
        {item.places !== undefined ? null : left.filter((o) => !o.more).map((o, k) => <button key={k} type="button" disabled={busy} onClick={() => onOffer(o)}>{o.label}{isSuggested(item, o) ? <> <span className="tag">suggested</span></> : null}</button>)}
        {/* REV-07, SEG-12, DIST-09 (design 0004, 5.6): the question names the answer, so the button only removes it. */}
        {otherUndo(item).map((u) => <button key={u.key} type="button" disabled={busy} onClick={() => onRemove(u)}>{undoText(item) ?? `Undo my old answer: ${describe(u, zone, vehicles)}`}</button>)}
        {item.rule === 'VEH-04' && item.seq === null ? <a href="#setup">Add a vehicle or its dates</a> : null}
        {item.check !== undefined ? <><a href="#setup">Check the readings</a> <a href={drivesLink(item.check)}>See the drives</a></> : null}
        {(item.stops ?? []).map((s) => <a key={s.at} href={drivesLink(s)}>See {when(s.at, zone)}</a>)}
        {children}
      </div>
      {/* D-107 (3): the unlikely categories; open when the question has no likely one. */}
      {more.length > 0 ? (
        <details className="more" open={item.offers.every((o) => o.more)}>
          <summary>{moreText(item.offers)}</summary>
          <div className="bar">{more.map((o, k) => <button key={k} type="button" disabled={busy} onClick={() => onOffer(o)}>{o.label}</button>)}</div>
        </details>
      ) : null}
      {item.clock !== undefined ? <ClockOffset key={JSON.stringify(item.clock.key)} clock={item.clock} zone={zone} busy={busy} onSave={onClock} /> : null}
      {item.undo.filter((u) => u.kind === 'tripVehicles').map((u) => keptNote(u, vehicles)).map((t, k) => (t === null ? null : <p key={k}>{t}</p>))}
      {item.noAnswer !== null ? <p>{item.noAnswer}</p> : null}
    </>
  );
}

/** SRC-06 (e), design 0039, 5.4: type the offset to add to the camera clock; the preview shows where it puts the recording. */
export function ClockOffset({ clock, zone, busy, onSave }: { clock: ClockQuestion; zone: string; busy: boolean; onSave: (offsetMs: number) => void }) {
  const [text, setText] = useState('');
  const [typing, setTyping] = useState(clock.reasons.includes('no-winner')); // else the app's correction is the question, and "No" opens the field
  const ms = parseOffset(text);
  if (!typing) return <div className="bar"><button type="button" disabled={busy} onClick={() => setTyping(true)}>No, I will type the correction</button></div>;
  return (
    <div>
      <label>Offset to add to the camera clock (for example +8:00 or -7:30){' '}
        <input type="text" maxLength={8} value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      <button type="button" disabled={busy || ms === null} onClick={() => { if (ms !== null) onSave(ms); }}>Save offset</button>
      {text.trim() !== '' && ms === null ? <p>Type hours and minutes, like +8:00.</p> : null}
      {ms !== null ? <p>This puts the recording at {when(clock.firstEpoch * 1000 + ms, zone)} to {when(clock.lastEpoch * 1000 + ms, zone)}</p> : null}
    </div>
  );
}

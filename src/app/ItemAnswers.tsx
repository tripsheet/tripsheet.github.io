// One review item's answers, shared by the Review page and the day view (design 0045; REV-05, D-67).
// Text from files and questions is rendered as React text only (CLAUDE.md rule 7). The component never decides; the worker stores.
import { useState, type ReactNode } from 'react';
import { offsetText, parseOffset, type ClockQuestion } from '../core/dashcam';
import type { PickedVenue } from '../core/candidates';
import type { Offer, QueueItem, StoredAnswer } from '../worker/protocol';
import { pendingNote } from './pendingText';
import { buttonWords } from './rowAnswers';
import { StopQuestion } from './StopQuestion';

export const words = (c: string): string => c.replaceAll('_', ' ');
export const DRIVE_CHOICES = [['own_car', 'my own car, camera off'], ['taxi', 'a taxi or ride-share'], ['other', 'another vehicle, or on foot']] as const;
/** A time the Date range cannot hold (a camera clock read years off, SRC-06 a) shows as text instead of throwing. */
const format = (f: Intl.DateTimeFormat, ms: number): string => (Number.isFinite(new Date(ms).getTime()) ? f.format(ms) : 'an impossible date');
export const when = (ms: number, timeZone: string): string => format(new Intl.DateTimeFormat('en-GB', { timeZone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }), ms);

/** `keptFacts` (REV-07): a changed answer is a new claim, so it starts with none. */
export interface Value { keptFacts?: string[]; vehicle?: string; start?: number; end?: number; category?: string; answer?: string; epoch?: number; offsetMs?: number | null; name?: string; kind?: string; store?: string; lat?: number; lng?: number; venue?: PickedVenue }
/** CAN-07 (d), VEN-06 (design 0063): the place saved with an answer, as text. */
export const venueText = (v: unknown): string => { const name = (v as Value).venue?.name; return name === undefined ? '' : ` (${name})`; };
export function describe(a: StoredAnswer, timeZone: string, vehicles: readonly { id: string; name: string }[]): string {
  const v = a.value as Value;
  const span = typeof v.start === 'number' && typeof v.end === 'number' ? `${when(v.start, timeZone)} to ${when(v.end, timeZone)}` : '';
  switch (a.kind) {
    case 'categories': return `Drive ${span}: ${words(v.category ?? '')}${venueText(v)}`;
    case 'drives': return `Gap ${span}: ${DRIVE_CHOICES.find(([k]) => k === v.answer)?.[1] ?? ''}`;
    case 'stretches': return `Which file is right, ${span}: a file you chose`;
    case 'flexMarks': return `Flex block ${span}`;
    case 'tripVehicles': { // VEH-03 (a): a vehicle's name is the user's text, shown as text
      const who = v.vehicle === 'taxi' ? 'No car (taxi or ride-share)' : v.vehicle === 'other' ? 'Another vehicle, or on foot' : vehicles.find((x) => x.id === v.vehicle)?.name ?? 'a deleted vehicle';
      return `Drives ${span}: ${who}`;
    }
    case 'kept': // REV-08; design 0048: "No stop here" names its time range; design 0050: CAN-07 is "Personal stop" or, marked, "Waiting for the next order"
      if ((a.value as { rule?: string }).rule === 'CAN-07') return `${(a.value as { waiting?: boolean }).waiting === true ? 'Waiting for the next order' : 'Personal stop'}${venueText(v)}: ${span}`;
      if ((a.value as { rule?: string }).rule === 'LOC-04') return `Not a gas station: ${span}`; // LOC-04 (d)
      if ((a.value as { rule?: string }).rule === 'LOC-07') return `No gas station stop: ${when(v.start!, timeZone)}`; // LOC-07
      if ((a.value as { rule?: string }).rule === 'FLX-02') return `Suggested Flex block declined: ${span}`; // D-106: true for both "No" answers
      return (a.value as { noStop?: boolean }).noStop === true ? `No stop here: ${span}` : `Left as computed: ${(a.value as { rule?: string }).rule ?? ''}`;
    case 'gas': return (a.value as { tap?: true }).tap === true ? `Gas station stop added: ${when(v.start!, timeZone)}` : `Refueling${venueText(v)}: ${span}`; // LOC-07; // CAN-07 (design 0050); LOC-04 d
    case 'clock': { // SRC-06 (e): the camera's own reading of the period's first fix, in UTC
      const at = typeof v.epoch === 'number' ? format(new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' }), v.epoch * 1000) : '';
      return `Dashcam clock from camera time ${at}: ${typeof v.offsetMs === 'number' ? `offset ${offsetText(v.offsetMs)}` : 'computed offsets kept'}`;
    }
    case 'odometerIntervals': { // VEH-09: a vehicle's name is the user's text, shown as text
      const w = a.value as { vehicle?: string; from?: number; to?: number };
      const who = vehicles.find((x) => x.id === w.vehicle)?.name ?? 'a deleted vehicle';
      return `Odometer of ${who}, ${typeof w.from === 'number' ? when(w.from, timeZone) : ''} to ${typeof w.to === 'number' ? when(w.to, timeZone) : ''}: ${v.answer === 'computed' ? 'not explained, computed factor kept' : 'explained'}`;
    }
    case 'roads': return `Road distance you accepted, ${span}: ${(Number((a.value as { meters?: number }).meters ?? 0) / 1609.344).toFixed(1)} mi`; // DIST-09
    case 'venues': return `Store placed by hand: ${v.store ?? ''}`; // VEN-07 (design 0055): the store name is the file's text, shown as text
    case 'labels': return `Place "${v.name ?? ''}" (${v.kind ?? ''})`;
    default: return `Not my home: ${v.lat ?? ''}, ${v.lng ?? ''}`;
  }
}

/** VEH-03 (a): Undo removes a vehicle answer only; the dates it added stay. Null unless the answer names a vehicle the user has. */
export function keptNote(a: StoredAnswer, vehicles: readonly { id: string; name: string }[]): string | null {
  const name = vehicles.find((x) => x.id === (a.value as Value).vehicle)?.name;
  return name === undefined ? null : `Undo keeps the dates added to ${name}'s in-use periods; change them under Vehicles and settings.`;
}

/** REV-05 (design 0045): the buttons of one item: its offers, Undo, the typed clock offset, the VEH-04 setup link, the kept note, and why there is no answer. */
export function ItemAnswers({ item, zone, vehicles, busy, onOffer, onRemove, onClock, children }: {
  item: QueueItem; zone: string; vehicles: readonly { id: string; name: string }[]; busy: boolean;
  onOffer: (o: Offer) => void; onRemove: (a: StoredAnswer) => void; onClock: (offsetMs: number) => void; children?: ReactNode;
}) {
  return (
    <>
      {/* STO-16 (e): the answer saved for this item and not applied yet; another offer below replaces it. */}
      {item.answered !== null ? <p>Your answer: {buttonWords(item.offers, item.answered) ?? describe(item.answered, zone, vehicles)}{pendingNote(item.answered)}{' '}<button type="button" disabled={busy} onClick={() => onRemove(item.answered!)}>Undo</button></p> : null}
      {item.places !== undefined && item.offers.length > 0 ? <StopQuestion key={JSON.stringify(item.key)} places={item.places} offers={item.offers} busy={busy} onOffer={onOffer} /> : null}
      <div className="bar">
        {item.places !== undefined ? null : item.offers.map((o, k) => <button key={k} type="button" disabled={busy} onClick={() => onOffer(o)}>{o.label}</button>)}
        {/* DIST-09 (design 0004, 5.6): removing a stale road answer keeps the trip's current distance. */}
        {item.undo.map((u) => <button key={u.key} type="button" disabled={busy} onClick={() => onRemove(u)}>{u.kind === 'roads' ? 'Keep the current distance (removes ' : 'Undo my old answer: '}{describe(u, zone, vehicles)}{u.kind === 'roads' ? ')' : ''}</button>)}
        {item.rule === 'VEH-04' && item.seq === null ? <a href="#setup">Add a vehicle or an in-use period</a> : null}
        {children}
      </div>
      {item.clock !== undefined ? <ClockOffset clock={item.clock} zone={zone} busy={busy} onSave={onClock} /> : null}
      {item.undo.filter((u) => u.kind === 'tripVehicles').map((u) => keptNote(u, vehicles)).map((t, k) => (t === null ? null : <p key={k}>{t}</p>))}
      {item.noAnswer !== null ? <p>{item.noAnswer}</p> : null}
    </>
  );
}

/** SRC-06 (e), design 0039, 5.4: type the offset to add to the camera clock; the preview shows where it puts the recording. */
export function ClockOffset({ clock, zone, busy, onSave }: { clock: ClockQuestion; zone: string; busy: boolean; onSave: (offsetMs: number) => void }) {
  const [text, setText] = useState('');
  const ms = parseOffset(text);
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

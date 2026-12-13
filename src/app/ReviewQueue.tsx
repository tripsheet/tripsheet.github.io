// The review queue (design 0027; REV-05, REV-06): open items with their question, evidence and one-tap answers.
// Text from files and questions is rendered as React text only (CLAUDE.md rule 7). The page never decides; the worker stores.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { offsetText, parseOffset, type ClockQuestion } from '../core/dashcam';
import { CATEGORIES } from '../core/golden';
import type { AnswerKind } from '../storage/vault';
import type { Offer, QueueIndex, StoredAnswer } from '../worker/protocol';
import { getQueue, sendAnswers, watchStorage, type StorageState } from '../worker/client';
import { dayText } from './WorkDayList';
import './golden.css';
import './days.css';

const ALL = '';
const words = (c: string): string => c.replaceAll('_', ' ');
/** D-52: every category but `unknown` is offered. */
const CATEGORY_CHOICES = CATEGORIES.filter((c) => c !== 'unknown');
const DRIVE_CHOICES = [['own_car', 'my own car, camera off'], ['taxi', 'a taxi or ride-share'], ['other', 'another vehicle, or on foot']] as const;
/** A time the Date range cannot hold (a camera clock read years off, SRC-06 a) shows as text instead of throwing. */
const format = (f: Intl.DateTimeFormat, ms: number): string => (Number.isFinite(new Date(ms).getTime()) ? f.format(ms) : 'an impossible date');
const when = (ms: number, timeZone: string): string => format(new Intl.DateTimeFormat('en-GB', { timeZone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }), ms);

/** `keptFacts` (REV-07): a changed answer is a new claim, so it starts with none. */
interface Value { keptFacts?: string[]; vehicle?: string; start?: number; end?: number; category?: string; answer?: string; epoch?: number; offsetMs?: number | null; name?: string; kind?: string; lat?: number; lng?: number }
function describe(a: StoredAnswer, timeZone: string, vehicles: readonly { id: string; name: string }[]): string {
  const v = a.value as Value;
  const span = typeof v.start === 'number' && typeof v.end === 'number' ? `${when(v.start, timeZone)} to ${when(v.end, timeZone)}` : '';
  switch (a.kind) {
    case 'categories': return `Drive ${span}: ${words(v.category ?? '')}`;
    case 'drives': return `Gap ${span}: ${DRIVE_CHOICES.find(([k]) => k === v.answer)?.[1] ?? ''}`;
    case 'stretches': return `Which file is right, ${span}: a file you chose`;
    case 'flexMarks': return `Flex block ${span}`;
    case 'tripVehicles': { // VEH-03 (a): a vehicle's name is the user's text, shown as text
      const who = v.vehicle === 'taxi' ? 'no car' : v.vehicle === 'other' ? 'another vehicle' : vehicles.find((x) => x.id === v.vehicle)?.name ?? 'a deleted vehicle';
      return `Drives ${span}: ${who}`;
    }
    case 'kept': return `Left as computed: ${(a.value as { rule?: string }).rule ?? ''}`; // REV-08
    case 'clock': { // SRC-06 (e): the camera's own reading of the period's first fix, in UTC
      const at = typeof v.epoch === 'number' ? format(new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' }), v.epoch * 1000) : '';
      return `Dashcam clock from camera time ${at}: ${typeof v.offsetMs === 'number' ? `offset ${offsetText(v.offsetMs)}` : 'computed offsets kept'}`;
    }
    case 'odometerIntervals': { // VEH-09: a vehicle's name is the user's text, shown as text
      const w = a.value as { vehicle?: string; from?: number; to?: number };
      const who = vehicles.find((x) => x.id === w.vehicle)?.name ?? 'a deleted vehicle';
      return `Odometer of ${who}, ${typeof w.from === 'number' ? when(w.from, timeZone) : ''} to ${typeof w.to === 'number' ? when(w.to, timeZone) : ''}: ${v.answer === 'computed' ? 'not explained, computed factor kept' : 'explained'}`;
    }
    case 'labels': return `Place "${v.name ?? ''}" (${v.kind ?? ''})`;
    default: return `Not my home: ${v.lat ?? ''}, ${v.lng ?? ''}`;
  }
}

/** VEH-03 (a): Undo removes a vehicle answer only; the dates it added stay. Null unless the answer names a vehicle the user has. */
function keptNote(a: StoredAnswer, vehicles: readonly { id: string; name: string }[]): string | null {
  const name = vehicles.find((x) => x.id === (a.value as Value).vehicle)?.name;
  return name === undefined ? null : `Undo keeps the dates added to ${name}'s in-use periods; change them under Vehicles and settings.`;
}

export function ReviewQueue() {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [queue, setQueue] = useState<QueueIndex | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dayFilter, setDayFilter] = useState(ALL);
  const [ruleFilter, setRuleFilter] = useState(ALL);

  useEffect(() => watchStorage(setState), []);
  const reload = useCallback((): void => {
    getQueue().then(setQueue, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => { if (state.kind === 'ready') reload(); }, [state.kind, reload]);

  /** One request: the changes and the recompute. The list is read again whether it worked or not. */
  const run = (put: Offer[] | { kind: AnswerKind; value: unknown }[], remove: { kind: AnswerKind; key: string }[]): void => {
    if (!queue || busy) return;
    setBusy(true);
    setError(null);
    sendAnswers(queue.computedAt, put.map((o) => ({ kind: o.kind, value: o.value })), remove)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => { setBusy(false); reload(); });
  };

  const items = queue?.items ?? [];
  const shown = useMemo(() => items.filter((i) => (dayFilter === ALL || i.day === dayFilter) && (ruleFilter === ALL || i.rule === ruleFilter)), [items, dayFilter, ruleFilter]);
  const approvable = shown.filter((i) => i.approve !== null);
  const dayKeys = [...new Set(items.map((i) => i.day).filter((d): d is string => d !== null))].sort();
  const rules = [...new Set(items.map((i) => i.rule))].sort();
  const answers = (queue?.answers ?? []).filter((a) => dayFilter === ALL || a.day === null || a.day === dayFilter);
  const zone = queue?.timeZone ?? 'UTC';

  return (
    <div className="golden">
      <p><a href="#">Home</a> · <a href="#days">Work days</a></p>
      <h1>Review</h1>
      {state.kind === 'failed' ? <p className="err">{state.error}</p> : null}
      {state.kind === 'busy' ? <p>Another tab is using Tripsheet's storage. Close it to continue.</p> : null}
      {error !== null ? <p className="err">{error}</p> : null}
      {busy ? <p role="status">Recomputing...</p> : null}
      {queue && queue.weeks.some((w) => w.open > 0) ? (
        <ul aria-label="Open items by week">
          {queue.weeks.filter((w) => w.open > 0).map((w) => <li key={w.week}>Week of {dayText(w.monday)}: {w.open} to review</li>)}
        </ul>
      ) : null}
      {queue && queue.unplaced > 0 ? <p>Not in a work day: {queue.unplaced} to review</p> : null}
      {queue ? (
        <>
          <div className="bar">
            <select aria-label="Work day" value={dayFilter} onChange={(e) => setDayFilter(e.target.value)}>
              <option value={ALL}>All work days</option>
              {dayKeys.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
            <select aria-label="Rule" value={ruleFilter} onChange={(e) => setRuleFilter(e.target.value)}>
              <option value={ALL}>All rules</option>
              {rules.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
            <button type="button" disabled={busy || approvable.length === 0} onClick={() => run(approvable.map((i) => i.approve!), [])}>
              Approve {approvable.length} shown
            </button>
          </div>
          {items.length === 0 ? <p>Nothing to review.</p> : <p>{shown.length} of {items.length} items shown.</p>}
          <ul className="rows">
            {shown.map((i, n) => (
              <li key={`${i.rule}-${i.key.start}-${n}`} className="row">
                <p><strong>{i.rule}</strong> {i.question}</p>
                <details className="why" open>
                  <summary>Why</summary>
                  <ul>{i.evidence.map((e, k) => <li key={k}>{e.rule}: {e.note}</li>)}</ul>
                </details>
                <div className="bar">
                  {i.offers.map((o, k) => <button key={k} type="button" disabled={busy} onClick={() => run([o], [])}>{o.label}</button>)}
                  {i.undo.map((u) => <button key={u.key} type="button" disabled={busy} onClick={() => run([], [{ kind: u.kind, key: u.key }])}>Undo my old answer: {describe(u, zone, queue.vehicles)}</button>)}
                  {i.rule === 'VEH-04' && i.seq === null ? <a href="#setup">Add a vehicle or an in-use period</a> : null}
                  {i.day !== null ? <a href={`#days/${encodeURIComponent(i.day)}${i.seq === null ? '' : `/${i.seq}`}`}>Open day</a> : null}
                </div>
                {i.clock !== undefined ? <ClockOffset clock={i.clock} zone={zone} busy={busy} onSave={(offsetMs) => run([{ kind: 'clock', value: { ...i.clock!.key, offsetMs } }], [])} /> : null}
                {i.undo.filter((u) => u.kind === 'tripVehicles').map((u) => keptNote(u, queue.vehicles)).map((t, k) => (t === null ? null : <p key={k}>{t}</p>))}
                {i.clock === undefined && i.offers.length === 0 && i.undo.length === 0 && !(i.rule === 'VEH-04' && i.seq === null) ? <p>No answer is available for this question yet.</p> : null}
              </li>
            ))}
          </ul>
          <h2>Your answers</h2>
          {answers.length === 0 ? <p>None yet.</p> : (
            <ul className="rows">
              {answers.map((a) => <AnswerRow key={`${a.kind}/${a.key}`} a={a} zone={zone} vehicles={queue?.vehicles ?? []} busy={busy} onUndo={() => run([], [{ kind: a.kind, key: a.key }])}
                onChange={(value) => run([{ kind: a.kind, value }], [{ kind: a.kind, key: a.key }])} />)}
            </ul>
          )}
        </>
      ) : null}
    </div>
  );
}

/** SRC-06 (e), design 0039, 5.4: type the offset to add to the camera clock; the preview shows where it puts the recording. */
function ClockOffset({ clock, zone, busy, onSave }: { clock: ClockQuestion; zone: string; busy: boolean; onSave: (offsetMs: number) => void }) {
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

/** REV-05: undo for every kind; change for categories and drives, with the same range and a new choice. */
function AnswerRow({ a, zone, vehicles, busy, onUndo, onChange }: { a: StoredAnswer; zone: string; vehicles: readonly { id: string; name: string }[]; busy: boolean; onUndo: () => void; onChange: (value: unknown) => void }) {
  const v = a.value as Value;
  const choices: readonly (readonly [string, string])[] | null = a.kind === 'categories' ? CATEGORY_CHOICES.map((c) => [c, words(c)] as const) : a.kind === 'drives' ? DRIVE_CHOICES : null;
  const field = a.kind === 'categories' ? 'category' : 'answer';
  const current = a.kind === 'categories' ? v.category : v.answer;
  const [pick, setPick] = useState(current ?? '');
  return (
    <li className="row">
      <p>{describe(a, zone, vehicles)}</p>
      <div className="bar">
        <button type="button" disabled={busy} onClick={onUndo}>Undo</button>
        {a.kind === 'tripVehicles' && keptNote(a, vehicles) !== null ? <span>{keptNote(a, vehicles)}</span> : null}
        {choices ? (
          <>
            <select aria-label="Change to" value={pick} onChange={(e) => setPick(e.target.value)}>
              {choices.map(([k, text]) => <option key={k} value={k}>{text}</option>)}
              {!choices.some(([k]) => k === current) ? <option value={current ?? ''}>{words(current ?? '')}</option> : null}
            </select>
            <button type="button" disabled={busy || pick === current} onClick={() => { const { keptFacts: _kept, ...rest } = v; onChange({ ...rest, [field]: pick }); }}>Change</button>
          </>
        ) : null}
      </div>
    </li>
  );
}

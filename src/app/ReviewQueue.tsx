// The review queue (design 0027; REV-05, REV-06): open items with their question, evidence and one-tap answers.
// Text from files and questions is rendered as React text only (CLAUDE.md rule 7). The page never decides; the worker stores.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { categoryButton } from '../core/answer-words';
import { CATEGORIES } from '../core/golden';
import type { AnswerKind } from '../storage/vault';
import type { Offer, QueueIndex, StoredAnswer } from '../worker/protocol';
import { getQueue, sendAnswers, watchSaves, watchStorage, type StorageState } from '../worker/client';
import { ApplyBar } from './ApplyBar';
import { FuelLookup } from './FuelLookup';
import { OsmCredit, fromOsm, pickedOnMap } from './OsmCredit';
import { Confirm } from './Confirm';
import { acceptText, changedValue, isKeptLow, keepLowQuestion, keepLowText, keptLowText, lowOffers, savedNote, undoRequest } from './itemText';
import { pendingNote } from './pendingText';
import { ItemLinks, ItemWhy } from './ItemWhy';
import { questionsSubject, useShowsSubject } from './subject';
import { suggestedCount, suggestedNote } from './suggestedText';
import { offerRequest, useWaiting, withoutHeld } from './suggestions';
import { dayText } from './WorkDayList';
import { RoadDistance } from './RoadDistance';
import { DRIVE_CHOICES, ItemAnswers, ItemQuestion, describe, keptNote, words, type Value } from './ItemAnswers';
import './golden.css';
import './days.css';

const ALL = '';
/** REV-05: how many questions, and how many saved answers, the page adds at a time; thousands at once run a phone out of memory (issue #577). */
const PAGE = 50;
/** D-52: every category but `unknown` is offered. */
const CATEGORY_CHOICES = CATEGORIES.filter((c) => c !== 'unknown');

export function ReviewQueue() {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [queue, setQueue] = useState<QueueIndex | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dayFilter, setDayFilter] = useState(ALL);
  const [ruleFilter, setRuleFilter] = useState(ALL);
  const [applied, setApplied] = useState(false);
  const [keeping, setKeeping] = useState(false); // DIST-04: the question before the one answer for many drives
  const [limits, setLimits] = useState({ items: PAGE, answers: PAGE }); // how much of each list is on the page
  const read = useRef<number | null>(null); // the `computedAt` of the list on screen

  useEffect(() => watchStorage(setState), []);
  const reload = useCallback((): void => {
    getQueue().then((q) => {
      // STO-16 (f): a run ended since the list on screen was read: the list is new, and the page says so.
      if (read.current !== null && read.current !== q.computedAt) setApplied(true);
      read.current = q.computedAt;
      setQueue(q);
    }, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  const computedAt = state.kind === 'ready' ? state.status.computedAt : null;
  useEffect(() => { if (state.kind === 'ready') reload(); }, [state.kind, computedAt, reload]);

  useEffect(() => watchSaves(reload), [reload]); // a save here, or in the assistant's panel

  const filter = (set: (v: string) => void, v: string): void => { setKeeping(false); setLimits({ items: PAGE, answers: PAGE }); set(v); };

  /** One request: the changes, saved at once and applied by a later run (STO-16). The list is read again whether it worked or not. */
  const run = (put: Offer[] | { kind: AnswerKind; value: unknown }[], remove: { kind: AnswerKind; key: string }[]): void => {
    if (!queue || busy) return;
    setBusy(true);
    setError(null);
    setApplied(false);
    sendAnswers(queue.computedAt, put.map((o) => ({ kind: o.kind, value: o.value })), remove)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };

  // REV-06: where a suggestion of the assistant waits, nothing is approved in bulk.
  const waiting = useWaiting();
  const items = useMemo(() => withoutHeld(queue?.items ?? [], waiting), [queue, waiting]);
  useShowsSubject(questionsSubject(dayFilter, ruleFilter)); // the assistant asks about the questions shown (design 0064)
  const shown = useMemo(() => items.filter((i) => (dayFilter === ALL || i.day === dayFilter) && (ruleFilter === ALL || i.rule === ruleFilter)), [items, dayFilter, ruleFilter]);
  const listed = useMemo(() => shown.slice(0, limits.items), [shown, limits.items]); // the counts and the bulk buttons cover all of `shown`
  // By content, not by place in the list: a place marked on a row (VEN-06) must outlive items leaving or joining above it. Equal items are numbered.
  const rowKeys = useMemo(() => {
    const seen = new Map<string, number>();
    return listed.map((i) => { const k = JSON.stringify([i.rule, i.key, i.question]), c = seen.get(k) ?? 0; seen.set(k, c + 1); return `${k}${c}`; });
  }, [listed]);
  const approvable = shown.flatMap((i) => (i.approve !== null && i.answered === null ? [i.approve] : [])); // STO-16 (e): an item with an answer waiting is left out
  // DIST-04 (D-110, D-114): the drives shown whose distance can be kept without a road check; the confirmation and the save use this same list.
  const low = lowOffers(shown);
  const lowValues = low.map((o) => o.value as Value);
  const dayKeys = [...new Set(items.map((i) => i.day).filter((d): d is string => d !== null))].sort();
  const rules = [...new Set(items.map((i) => i.rule))].sort();
  const answers = (queue?.answers ?? []).filter((a) => dayFilter === ALL || a.day === null || a.day === dayFilter);
  const keptLow = answers.filter(isKeptLow), otherAnswers = answers.filter((a) => !isKeptLow(a));
  const zone = queue?.timeZone ?? 'UTC';

  return (
    <div className="golden">
      <p><a href="#">Home</a> · <a href="#days">Work days</a></p>
      <h1>Review</h1>
      {state.kind === 'failed' ? <p className="err">{state.error}</p> : null}
      {state.kind === 'busy' ? <p>Another tab is using Tripsheet's storage. Close it to continue.</p> : null}
      {error !== null ? <p className="err">{error}</p> : null}
      <ApplyBar state={state} />
      {applied ? <p role="status">Your latest changes were applied; the list was updated.</p> : null}
      {queue ? <FuelLookup tiles={queue.gasTiles} onFound={reload} /> : null}
      {queue && queue.weeks.some((w) => w.open > 0) ? (
        <ul aria-label="Open items by week">
          {queue.weeks.filter((w) => w.open > 0).map((w) => <li key={w.week}>Week of {dayText(w.monday)}: {w.open} to review</li>)}
        </ul>
      ) : null}
      {queue && queue.unplaced > 0 ? <p>Not in a work day: {queue.unplaced} to review</p> : null}
      {queue ? (
        <>
          <div className="bar">
            <select aria-label="Work day" value={dayFilter} onChange={(e) => filter(setDayFilter, e.target.value)}>
              <option value={ALL}>All work days</option>
              {dayKeys.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
            <select aria-label="Rule" value={ruleFilter} onChange={(e) => filter(setRuleFilter, e.target.value)}>
              <option value={ALL}>All rules</option>
              {rules.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
            <button type="button" disabled={busy || approvable.length === 0} onClick={() => run(approvable.flatMap((o) => [o, ...(o.also ?? [])]), [])}>
              {acceptText(approvable.length)}
            </button>
            {low.length > 0 && !keeping ? <button type="button" disabled={busy} onClick={() => setKeeping(true)}>{keepLowText(lowValues)}</button> : null}
          </div>
          {low.length > 0 && keeping ? <Confirm text={keepLowQuestion(lowValues)} action={keepLowText(lowValues)} busy={busy} onCancel={() => setKeeping(false)} onConfirm={() => { setKeeping(false); run(low, []); }} /> : null}
          {items.length === 0 ? <p>Nothing to review.</p> : <p>{shown.length === items.length ? `${items.length} items.` : `${shown.length} of ${items.length} items match.`}{listed.length < shown.length ? ` The first ${listed.length} are listed below.` : ''}</p>}
          <ul className="rows">
            {listed.map((i, n) => (
              <li key={rowKeys[n]} className="row">
                <p><ItemQuestion item={i} zone={zone} computedAt={queue.computedAt} /></p>
                <ItemWhy item={i} zone={zone} vehicles={queue.vehicles} open />
                <ItemAnswers item={i} zone={zone} vehicles={queue.vehicles} busy={busy} onOffer={(o) => run(...offerRequest(o, queue.computedAt))} onRemove={(u) => run(...undoRequest(u))}
                  onClock={(offsetMs) => run([{ kind: 'clock', value: { ...i.clock!.key, offsetMs } }], [])}>
                  {/* DIST-09, D-32: the "Check by road" button inside the trip's distance items (and "Check by road again" on a stale answer's). */}
                  {i.road !== null ? <RoadDistance computedAt={queue.computedAt} seq={i.road} asked waiting={i.answered !== null} again={i.rule === 'DIST-09'} busy={busy} onRoutes={() => {}} onChanged={(notice) => { if (notice !== null) setError(notice); reload(); }} /> : null}
                  <ItemLinks item={i} />
                </ItemAnswers>
              </li>
            ))}
          </ul>
          <ShowMore left={shown.length - listed.length} what="questions" onMore={() => setLimits((l) => ({ ...l, items: l.items + PAGE }))} />
          {fromOsm(listed) ? <OsmCredit /> : null}
          <h2>Your answers</h2>
          {answers.some(pickedOnMap) ? <OsmCredit what="Places" /> : null}
          {answers.length === 0 ? <p>None yet.</p> : (
            <ul className="rows">
              {keptLow.length > 0 ? (
                <li className="row">
                  <p>{keptLowText(keptLow.map((a) => a.value as Value))}{pendingNote(keptLow.find((a) => a.pending))}{suggestedCount(keptLow)}{savedNote(keptLow, zone)}</p>
                  <div className="bar">
                    <button type="button" disabled={busy} onClick={() => run([], keptLow.map((a) => ({ kind: a.kind, key: a.key })))}>{keptLow.length === 1 ? 'Undo' : `Undo for all ${keptLow.length}`}</button>
                    {keptLow.length > 1 ? <span>To undo one drive, open its day.</span> : null}
                  </div>
                </li>
              ) : null}
              {otherAnswers.slice(0, limits.answers).map((a) => <AnswerRow key={`${a.kind}/${a.key}`} a={a} zone={zone} vehicles={queue?.vehicles ?? []} busy={busy} onUndo={() => run([], [{ kind: a.kind, key: a.key }])}
                onChange={(value) => run([{ kind: a.kind, value }], [{ kind: a.kind, key: a.key }])} />)}
            </ul>
          )}
          <ShowMore left={otherAnswers.length - limits.answers} what="answers" onMore={() => setLimits((l) => ({ ...l, answers: l.answers + PAGE }))} />
        </>
      ) : null}
    </div>
  );
}

/** REV-05: adds the next part of a list that is not all on the page. */
function ShowMore({ left, what, onMore }: { left: number; what: string; onMore: () => void }) {
  return left > 0 ? <p><button type="button" onClick={onMore}>Show {Math.min(PAGE, left)} more {what} ({left} left)</button></p> : null;
}

/** REV-05: undo for every kind; change for categories and drives, with the same range and a new choice (a picked place belongs to the old one, VEN-06). */
function AnswerRow({ a, zone, vehicles, busy, onUndo, onChange }: { a: StoredAnswer; zone: string; vehicles: readonly { id: string; name: string }[]; busy: boolean; onUndo: () => void; onChange: (value: unknown) => void }) {
  const v = a.value as Value;
  const choices: readonly (readonly [string, string])[] | null = a.kind === 'categories' ? CATEGORY_CHOICES.map((c) => [c, categoryButton(c)] as const) : a.kind === 'drives' ? DRIVE_CHOICES : null;
  const field = a.kind === 'categories' ? 'category' : 'answer';
  const current = a.kind === 'categories' ? v.category : v.answer;
  const [pick, setPick] = useState(current ?? '');
  return (
    <li className="row">
      <p>{describe(a, zone, vehicles)}{a.unused === true ? ' (not used now)' : ''}{pendingNote(a)}{suggestedNote(a)}{savedNote([a], zone)}</p>
      <div className="bar">
        <button type="button" disabled={busy} onClick={onUndo}>Undo</button>
        {a.kind === 'tripVehicles' && keptNote(a, vehicles) !== null ? <span>{keptNote(a, vehicles)}</span> : null}
        {choices ? (
          <>
            <select aria-label="Change to" value={pick} onChange={(e) => setPick(e.target.value)}>
              {choices.map(([k, text]) => <option key={k} value={k}>{text}</option>)}
              {!choices.some(([k]) => k === current) ? <option value={current ?? ''}>{words(current ?? '')}</option> : null}
            </select>
            <button type="button" disabled={busy || pick === current} onClick={() => onChange(changedValue(v, field, pick))}>Change</button>
          </>
        ) : null}
      </div>
    </li>
  );
}

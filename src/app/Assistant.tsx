// The assistant's bubble and panel (design 0064, 5.3 and 5.5; AI-04, AI-05): the user copies a text about open questions, a day or a year into
// Claude, pastes the reply back and accepts or ignores each suggestion. Nothing is sent by the app: typed text, reply and suggestions live here, in page memory.
// The reply, vehicle names and store names are untrusted: rendered as React text only (CLAUDE.md rule 7).
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { askedQuestions, LIMITS, openQuestions, packDay, packQuestions, packYear, type Days, type PackedText } from '../ai/pack';
import { matchReply, readReply, type Matched, type ReplySuggestion } from '../ai/reply';
import type { AnswerKind } from '../storage/vault';
import { sendAnswers } from '../worker/client';
import type { QueueItem } from '../worker/protocol';
import { ApplyBar } from './ApplyBar';
import { useDetails, useLists, type Lists } from './assistantData';
import { SuggestionList } from './SuggestionList';
import { ALL_QUESTIONS, chooseSubject, idOf, isAbout, kindOf, useOnScreen, type Choices, type Page, type Subject, type SubjectKind } from './subject';
import type { NoteDay } from './suggestionNotes';
import { holdAll, setWaiting, useWaiting } from './suggestions';
import { dayText } from './WorkDayList';
import './assistant.css';

/** Copies the text; when the browser refuses, selects it in its box, so the user can copy it by hand. The clipboard is only written, never read. */
export async function copyText(text: string, box: Pick<HTMLTextAreaElement, 'focus' | 'select'>, clipboard: Pick<Clipboard, 'writeText'> | undefined): Promise<'copied' | 'failed'> {
  try {
    if (clipboard === undefined) throw new Error('no clipboard');
    await clipboard.writeText(text);
    return 'copied';
  } catch {
    box.focus();
    box.select();
    return 'failed';
  }
}

/** AI-01: the whole text before it leaves, in a box that holds nothing else; the real names stand outside it. */
export function QuestionText({ packed, pending }: { packed: PackedText; pending: boolean }) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [done, setDone] = useState<{ text: string; how: 'copied' | 'failed' } | null>(null);
  const how = done?.text === packed.text ? done.how : null; // the text changed since: no longer true
  const copy = (): void => { void copyText(packed.text, box.current!, navigator.clipboard).then((h) => setDone({ text: packed.text, how: h })); };
  return (
    <>
      {pending ? <p className="warn">Your latest changes are not applied to this text yet. The text says so.</p> : null}
      {packed.rows.shown < packed.rows.total ? <p className="warn">This day is long: the text has {packed.rows.shown} of its {packed.rows.total} stops and trips.</p> : null}
      <label>The whole text that you copy
        <textarea ref={box} readOnly rows={10} value={packed.text} />
      </label>
      {packed.legend.length > 0 ? (
        <div className="note">
          <p>Only you see these names; Tripsheet does not put them in the text:</p>
          <ul>{packed.legend.map((l, i) => <li key={i}>{l.name}: {l.real}</li>)}</ul>
        </div>
      ) : null}
      <p><button type="button" onClick={copy}>Copy</button></p>
      {how === 'copied' ? <p role="status">Copied.</p> : null}
      {how === 'failed' ? <p className="err" role="alert">The browser did not copy the text. It is selected in the box: press and hold it, then choose Copy.</p> : null}
    </>
  );
}

/** AI-05: the reply as plain text, marked as the assistant's. Its suggestions are checked and shown apart (AI-04). */
export function ReplyText({ reply }: { reply: string }) {
  const read = useMemo(() => (reply.trim() === '' ? null : readReply(reply)), [reply]);
  if (read === null) return null;
  if (!read.ok) return <p className="err" role="alert">{read.message}</p>;
  return (
    <section className="answer" aria-label="The assistant's answer">
      <h3>The assistant's answer</h3>
      <p className="note">Written by the assistant, not by Tripsheet. It can be wrong, and it changes nothing in your log until you accept an answer yourself.</p>
      <p className="words">{read.text === '' ? 'The answer holds no text.' : read.text}</p>
    </section>
  );
}

const NO_SUGGESTIONS: readonly ReplySuggestion[] = [];
/** The work-day key in front of a question's id (AI-02). It comes from the reply, so it is only compared with the days there are. */
const dayOfId = (id: string): string => id.slice(0, Math.max(0, id.lastIndexOf('.')));
/** The questions of a `questions/` subject. */
const about = (lists: Lists, s: Subject): Lists['queue'] => ({ ...lists.queue, items: lists.queue.items.filter((i) => isAbout(s, i)) });
const SENT: Readonly<Record<SubjectKind, string>> = {
  questions: 'The text holds these questions with their answers, dates and times, the stops and trips up to 2 hours around each (times, miles, categories, how you moved, kinds of stops, home too, order times, what is in review; with several vehicles also which one, as "Vehicle A"), store names as DoorDash wrote them, stores near a stop with no order and how far they were, your earlier answer where a question is about it, and your question as you typed it.',
  day: 'The text holds this day\'s dates, times, miles, categories, how you moved, kinds of stops (home too), order times, what is in review, with several vehicles which one (as "Vehicle A"), store names as DoorDash wrote them, stores near a stop with no order and how far they were, its open questions with their answers, your earlier answer where a question is about it, and your question as you typed it.',
  year: 'The text holds the year\'s total miles, business share and deduction, and your question as you typed it.',
};
const dayName = (key: string): string => `${dayText(key.slice(0, 10))}${key.slice(10)}`;
function nameOf(s: Subject): string {
  const id = idOf(s);
  if (kindOf(s) !== 'questions') return kindOf(s) === 'year' ? id : dayName(id);
  const [day, rule] = id.split('|') as [string, string];
  return s === ALL_QUESTIONS ? 'All open questions' : `Open questions shown on the Review page (${[...(day === '' ? [] : [dayName(day)]), ...(rule === '' ? [] : [rule])].join(', ')})`;
}
const KINDS: readonly [SubjectKind, string][] = [['questions', 'Open questions'], ['day', 'A day'], ['year', 'A year']];

const NO_REPLY = { text: '', about: '' };
/** Rendered once beside the page, so typed text, reply and suggestions outlive every page change. Not on the golden check, which does not open the app's storage. */
export function Assistant({ page }: { page: Page }) {
  const shown = useOnScreen();
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(0);
  const [typed, setTyped] = useState('');
  const [reply, setReply] = useState(NO_REPLY);
  // A pick lasts until the page shows something else.
  const [pick, setPick] = useState<Subject | null>(null);
  useEffect(() => setPick(null), [page, shown]);
  useEffect(() => { // a page change, also by Back, closes the panel
    const close = (): void => setOpen(false);
    window.addEventListener('hashchange', close);
    return () => window.removeEventListener('hashchange', close);
  }, []);
  const waiting = useWaiting().list.length;

  const pasted = useDeferredValue(reply.text);
  const suggestions = useMemo(() => { const r = pasted.trim() === '' ? null : readReply(pasted); return r?.ok ? r.suggestions : NO_SUGGESTIONS; }, [pasted]);
  // Suggestions are checked again after each run and each save, also while the panel is closed: the pages leave their questions out of "Accept N".
  const { state, lists, error: listError } = useLists(page !== 'golden' && (open || suggestions.length > 0), opened);
  const computedAt = state.kind === 'ready' ? state.status.computedAt : null;
  const pending = state.kind === 'ready' && state.status.pending;

  const choices = useMemo((): Choices => ({
    questions: lists === null ? [] : [...new Set([shown, ALL_QUESTIONS])].filter((s): s is Subject => s !== null && kindOf(s) === 'questions' && openQuestions(about(lists, s)).length > 0),
    days: (lists?.days.days ?? []).map((d): Subject => `day/${d.key}`).reverse(),
    years: (lists?.report.years ?? []).map((y) => y.year).sort((a, b) => b - a).map((y): Subject => `year/${y}`),
  }), [lists, shown]);
  const subject = chooseSubject(page, shown, pick, choices);
  const kind = subject === null ? null : kindOf(subject);
  const [at, setAt] = useState<{ subject: Subject; from: number } | null>(null); // "Next 10"
  const view = useMemo(() => (lists === null || subject === null || kind !== 'questions' ? null : about(lists, subject)), [lists, subject, kind]);
  const questions = useMemo(() => (view === null ? [] : openQuestions(view)), [view]);
  const from = at !== null && at.subject === subject && at.from < questions.length ? at.from : 0;

  const { details, error: dayError } = useDetails(lists, [
    ...(open && subject !== null && kind === 'day' ? [idOf(subject)] : []),
    ...(open ? questions.slice(from, from + LIMITS.questions).map((q) => q.day ?? '') : []),
    ...suggestions.map((s) => dayOfId(s.question)),
  ]);
  const days = useMemo((): Days | null => (details === null ? null : new Map([...details].map(([key, d]) => [key, d.detail]))), [details]);

  const packed = useMemo((): PackedText | null => {
    // Lists read before the last run are never offered: they are out of date, and `pending` no longer says so.
    if (!open || lists === null || subject === null || lists.computedAt !== computedAt) return null;
    if (kind === 'year') return packYear(lists.report, Number(idOf(subject)), { typed, pending });
    if (days === null) return null;
    return view !== null ? packQuestions(view, days, from, { typed, pending }) : packDay(lists.queue, days, idOf(subject), true, { typed, pending });
  }, [open, lists, days, view, subject, kind, from, typed, pending, computedAt]);

  // AI-03, AI-04: null while the results the suggestions would be checked against are being read; nothing can be accepted then.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set()); // question ids: an answer that a run applied takes its question away
  const matched = useMemo((): Matched[] | null => {
    if (suggestions.length === 0) return [];
    return lists === null || days === null || lists.computedAt !== computedAt ? null : matchReply(suggestions, askedQuestions(lists.queue, days), answered);
  }, [suggestions, lists, days, computedAt, answered]);
  useEffect(() => {
    if (matched === null) { holdAll(); return; }
    const seen = matched.flatMap((m) => (m.item !== undefined && m.item.answered !== null ? [m.id!] : []));
    setAnswered((a) => (seen.every((id) => a.has(id)) ? a : new Set([...a, ...seen])));
    setWaiting({ computedAt: lists?.computedAt ?? 0, list: matched.flatMap((m) => (m.kind === 'suggestion' ? [{ item: m.item, offer: m.offer }] : [])) });
  }, [matched, lists]);

  const [saving, setSaving] = useState<Lists | null>(null); // the lists a save was made on: no other save until they are read again
  const [saveError, setSaveError] = useState<string | null>(null);
  const send = (put: { kind: AnswerKind; value: unknown }[], remove: { kind: AnswerKind; key: string }[], id?: string): void => {
    if (lists === null || saving === lists) return;
    setSaving(lists); setSaveError(null);
    sendAnswers(lists.computedAt, put, remove).then(() => { if (id !== undefined) setAnswered((a) => new Set(a).add(id)); }, (e: unknown) => setSaveError(e instanceof Error ? e.message : String(e)));
  };
  const dayOf = (item: QueueItem): NoteDay | null => (item.day === null ? null : details?.get(item.day) ?? null);

  const dialog = useRef<HTMLDialogElement>(null);
  const results = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (open && !dialog.current!.open) dialog.current!.showModal(); }, [open]);
  if (page === 'golden') return null;
  const name = subject === null ? '' : nameOf(subject);
  const error = saveError ?? listError ?? dayError;
  const list = kind === null ? [] : { questions: choices.questions, day: choices.days, year: choices.years }[kind];
  return (
    <>
      <button type="button" className="bubble" aria-label={waiting === 0 ? 'Ask the assistant' : `Ask the assistant, ${waiting} ${waiting === 1 ? 'suggestion waits' : 'suggestions wait'}`} aria-haspopup="dialog" onClick={() => { setOpen(true); setOpened((n) => n + 1); }}>
        <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="currentColor" d="M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-5 4v-4H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" /></svg>
        {waiting > 0 ? <span className="count" aria-hidden="true">{waiting}</span> : null}
      </button>
      {open ? (
        <dialog ref={dialog} className="assistant" aria-label="Ask the assistant" onClose={() => setOpen(false)}>
          <p className="top"><button type="button" onClick={() => dialog.current!.close()}>Close</button></p>
          <h2>Ask the assistant</h2>
          <p>Copy a text about open questions, a day or a year into Claude, then paste its answer here. Tripsheet itself sends nothing.</p>
          {waiting > 0 ? <p><button type="button" onClick={() => results.current?.scrollIntoView()}>See {waiting === 1 ? 'the suggestion' : `the ${waiting} suggestions`}</button></p> : null}
          {state.kind === 'failed' ? <p className="err">{state.error}</p> : null}
          {state.kind === 'busy' ? <p>Another tab is using Tripsheet's storage. Close it to continue.</p> : null}
          {error !== null ? <p className="err" role="alert">{error}</p> : null}
          <ApplyBar state={state} />
          {lists !== null && subject === null ? <p>No results yet. Import files on the home page.</p> : null}
          {subject !== null ? (
            <>
              <h3>1. Your question</h3>
              <div className="pair" role="group" aria-label="Ask about">
                {KINDS.map(([k, words]) => { const first = { questions: choices.questions, day: choices.days, year: choices.years }[k][0]; return <button key={k} type="button" aria-pressed={kind === k} disabled={first === undefined} onClick={() => { if (kind !== k) setPick(first!); }}>{words}</button>; })}
              </div>
              {choices.questions.length === 0 ? <p className="note">No open question has answers the assistant could choose from.</p> : null}
              <label>{kind === 'year' ? 'Year' : kind === 'day' ? 'Work day' : 'Questions'}
                <select value={subject} onChange={(e) => setPick(e.target.value as Subject)}>
                  {list.map((s) => <option key={s} value={s}>{nameOf(s)}</option>)}
                </select>
              </label>
              {packed !== null && kind === 'questions' ? (
                <p>{from === 0 ? `The text has the first ${packed.shown}` : `The text has ${packed.shown}, from number ${from + 1},`} of {packed.total} open {packed.total === 1 ? 'question' : 'questions'}.{' '}
                  {packed.next !== null ? <button type="button" onClick={() => setAt({ subject, from: packed.next! })}>Next {LIMITS.questions}</button> : null}{' '}
                  {from > 0 ? <button type="button" onClick={() => setAt(null)}>Back to the first</button> : null}</p>
              ) : null}
              {packed !== null && kind === 'day' && packed.total > 0 ? <p>{packed.shown < packed.total ? `The text has the first ${packed.shown} of this day's ${packed.total} open questions.` : `The text has this day's ${packed.total} open ${packed.total === 1 ? 'question' : 'questions'}.`}</p> : null}
              <label>Your question (you can leave it empty)
                <textarea rows={3} maxLength={LIMITS.typed} value={typed} onChange={(e) => setTyped(e.target.value)} />
              </label>
              <h3>2. Copy the text into Claude</h3>
              <ul className="note">
                <li>{SENT[kind!]} Tripsheet adds no coordinates, order numbers, or names of your vehicles, homes and places; leave them out of your question too.</li>
                <li>It is not anonymous. {kind === 'year' ? 'These are your tax figures.' : 'It shows when you were at home and which stores you were at, and someone could roughly work out where you live.'}</li>
                <li>What you paste goes into your own Claude account and falls under that account's history and model training settings.</li>
                <li>Use a new chat with connectors and web search off.</li>
                <li>Do not paste the text into a GitHub issue: issues are public.</li>
                <li>Copied text may also reach your other devices, if they share a clipboard.</li>
              </ul>
              {packed !== null ? <QuestionText packed={packed} pending={pending} /> : <p>Loading...</p>}
              <p><a className="open" href="https://claude.ai/new" target="_blank" rel="noopener noreferrer">Open Claude</a></p>
            </>
          ) : null}
          <h3>3. Paste the answer</h3>
          <label>The answer from Claude
            <textarea rows={4} value={reply.text} onChange={(e) => setReply({ text: e.target.value, about: name })} />
          </label>
          {reply.text !== '' ? <p><button type="button" onClick={() => setReply(NO_REPLY)}>Clear the answer</button></p> : null}
          {reply.text !== '' && reply.about !== '' && reply.about !== name ? <p className="warn">You pasted this answer while the panel was on: {reply.about}.</p> : null}
          <ReplyText reply={pasted} />
          {suggestions.length > 0 ? (
            <>
              <h3 ref={results}>4. Suggested answers</h3>
              <p className="note">Suggested by the assistant, which can be wrong. Nothing is saved until you tap an answer.</p>
              {matched === null || lists === null ? <p role="status">Checking the suggestions against your current questions...</p>
                : <SuggestionList matched={matched} queue={lists.queue} dayOf={dayOf} busy={saving === lists} onSend={send} onLeave={() => dialog.current!.close()} />}
            </>
          ) : null}
        </dialog>
      ) : null}
    </>
  );
}

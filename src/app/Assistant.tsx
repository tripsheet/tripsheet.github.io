// The assistant's bubble and panel (design 0064, 5.3 and 5.5; AI-05): the user copies a text about a day or a year into Claude and pastes the
// reply back. Nothing is sent by the app and nothing is stored: typed text and reply live here, in page memory.
// The reply, vehicle names and store names are untrusted: rendered as React text only (CLAUDE.md rule 7).
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { LIMITS, packDay, packYear, type PackedText } from '../ai/pack';
import { readReply } from '../ai/reply';
import { getQueue, getReport, getWorkDay, getWorkDays, watchStorage, type StorageState } from '../worker/client';
import type { QueueIndex, ReportIndex, WorkDayDetail, WorkDayIndex } from '../worker/protocol';
import { ApplyBar } from './ApplyBar';
import { chooseSubject, idOf, kindOf, useOnScreen, type Choices, type Page, type Subject } from './subject';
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
      {pending ? <p className="warn">Your latest answers are not applied to this text yet. The text says so.</p> : null}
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

/** AI-05: the reply as plain text, marked as the assistant's. Suggestions are not shown (issue #295). */
export function ReplyText({ reply }: { reply: string }) {
  const read = useMemo(() => (reply.trim() === '' ? null : readReply(reply)), [reply]);
  if (read === null) return null;
  if (!read.ok) return <p className="err" role="alert">{read.message}</p>;
  return (
    <section className="answer" aria-label="The assistant's answer">
      <h3>The assistant's answer</h3>
      <p className="note">Written by the assistant, not by Tripsheet. It can be wrong, and it changes nothing in your log.</p>
      <p className="words">{read.text === '' ? 'The answer holds no text.' : read.text}</p>
    </section>
  );
}

interface Data { computedAt: number; days: WorkDayIndex; queue: QueueIndex; report: ReportIndex }
interface PanelProps {
  page: Page; shown: Subject | null; pick: Subject | null; onPick: (s: Subject) => void;
  typed: string; onTyped: (s: string) => void;
  reply: { text: string; about: string }; onReply: (r: { text: string; about: string }) => void;
  onClose: () => void;
}

function Panel({ page, shown, pick, onPick, typed, onTyped, reply, onReply, onClose }: PanelProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (!dialog.current!.open) dialog.current!.showModal(); }, []);
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  useEffect(() => watchStorage(setState), []);
  const [data, setData] = useState<Data | null>(null);
  const [detail, setDetail] = useState<{ key: string; computedAt: number; data: WorkDayDetail } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const failed = (e: unknown): void => setError(e instanceof Error ? e.message : String(e));

  // Lists of two computations are not mixed: a run that lands in between changes `computedAt`, which reads them again.
  const computedAt = state.kind === 'ready' ? state.status.computedAt : null;
  const pending = state.kind === 'ready' && state.status.pending;
  useEffect(() => {
    if (state.kind !== 'ready') return;
    let stale = false;
    Promise.all([getWorkDays(), getQueue(), getReport()]).then(([days, queue, report]) => {
      if (stale || days.computedAt !== queue.computedAt || days.computedAt !== report.computedAt) return;
      setError(null); setData({ computedAt: days.computedAt, days, queue, report });
    }, (e: unknown) => { if (!stale) failed(e); });
    return () => { stale = true; };
  }, [state.kind, computedAt]);

  const choices = useMemo((): Choices => ({
    days: (data?.days.days ?? []).map((d): Subject => `day/${d.key}`).reverse(),
    years: (data?.report.years ?? []).map((y) => y.year).sort((a, b) => b - a).map((y): Subject => `year/${y}`),
  }), [data]);
  const subject = chooseSubject(page, shown, pick, choices);
  const kind = subject === null ? null : kindOf(subject);
  const day = data !== null && subject !== null && kind === 'day' ? data.days.days.find((d) => d.key === idOf(subject)) : undefined;
  useEffect(() => {
    if (data === null || day === undefined) return;
    let stale = false;
    getWorkDay(data.computedAt, day.first, day.last).then((d) => { if (!stale && d !== null) { setError(null); setDetail({ key: day.key, computedAt: data.computedAt, data: d }); } }, (e: unknown) => { if (!stale) failed(e); });
    return () => { stale = true; };
  }, [data, day]);

  const packed = useMemo((): PackedText | null => {
    // Lists read before the last run are never offered: they are out of date, and `pending` no longer says so.
    if (data === null || subject === null || data.computedAt !== computedAt) return null;
    if (kind === 'year') return packYear(data.report, Number(idOf(subject)), { typed, pending });
    if (detail === null || detail.key !== idOf(subject) || detail.computedAt !== data.computedAt) return null;
    return packDay(data.queue, new Map([[detail.key, detail.data]]), detail.key, false, { typed, pending }); // no open questions until issue #295
  }, [data, detail, subject, kind, typed, pending, computedAt]);

  const nameOf = (s: Subject): string => { const id = idOf(s); return kindOf(s) === 'year' ? id : `${dayText(id.slice(0, 10))}${id.slice(10)}`; };
  const about = subject === null ? '' : nameOf(subject);
  const pasted = useDeferredValue(reply.text);
  const list = kind === 'year' ? choices.years : choices.days;

  return (
    <dialog ref={dialog} className="assistant" aria-label="Ask the assistant" onClose={onClose}>
      <p className="top"><button type="button" onClick={() => dialog.current!.close()}>Close</button></p>
      <h2>Ask the assistant</h2>
      <p>Copy a text about a day or a year into Claude, then paste its answer here. Tripsheet itself sends nothing.</p>
      {state.kind === 'failed' ? <p className="err">{state.error}</p> : null}
      {state.kind === 'busy' ? <p>Another tab is using Tripsheet's storage. Close it to continue.</p> : null}
      {error !== null ? <p className="err">{error}</p> : null}
      <ApplyBar state={state} />
      {data !== null && subject === null ? <p>No results yet. Import files on the home page.</p> : null}
      {subject !== null ? (
        <>
          <h3>1. Your question</h3>
          <div className="pair" role="group" aria-label="Ask about">
            <button type="button" aria-pressed={kind === 'day'} disabled={choices.days.length === 0} onClick={() => { if (kind !== 'day') onPick(choices.days[0]!); }}>A day</button>
            <button type="button" aria-pressed={kind === 'year'} disabled={choices.years.length === 0} onClick={() => { if (kind !== 'year') onPick(choices.years[0]!); }}>A year</button>
          </div>
          <label>{kind === 'year' ? 'Year' : 'Work day'}
            <select value={subject} onChange={(e) => onPick(e.target.value as Subject)}>
              {list.map((s) => <option key={s} value={s}>{nameOf(s)}</option>)}
            </select>
          </label>
          <label>Your question (you can leave it empty)
            <textarea rows={3} maxLength={LIMITS.typed} value={typed} onChange={(e) => onTyped(e.target.value)} />
          </label>
          <h3>2. Copy the text into Claude</h3>
          <ul className="note">
            <li>{kind === 'year' ? 'The text holds the year\'s total miles, business share and deduction, and your question as you typed it.'
              : 'The text holds this day\'s dates, times, miles, categories, kinds of stops (home too), order times, what is in review, and store names as DoorDash wrote them, and your question as you typed it.'} Tripsheet adds no coordinates, order numbers, or names of your vehicles, homes and places; leave them out of your question too.</li>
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
        <textarea rows={4} value={reply.text} onChange={(e) => onReply({ text: e.target.value, about })} />
      </label>
      {reply.text !== '' ? <p><button type="button" onClick={() => onReply({ text: '', about: '' })}>Clear the answer</button></p> : null}
      {reply.text !== '' && reply.about !== '' && reply.about !== about ? <p className="warn">You pasted this answer while the panel was on {reply.about}.</p> : null}
      <ReplyText reply={pasted} />
    </dialog>
  );
}

const NO_REPLY = { text: '', about: '' };
/** Rendered once beside the page, so typed text and reply outlive every page change. Not on the golden check, which does not open the app's storage. */
export function Assistant({ page }: { page: Page }) {
  const shown = useOnScreen();
  const [open, setOpen] = useState(false);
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
  if (page === 'golden') return null;
  return (
    <>
      <button type="button" className="bubble" aria-label="Ask the assistant" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="currentColor" d="M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-5 4v-4H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" /></svg>
      </button>
      {open ? (
        <Panel page={page} shown={shown} pick={pick} onPick={setPick}
          typed={typed} onTyped={setTyped} reply={reply} onReply={setReply} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

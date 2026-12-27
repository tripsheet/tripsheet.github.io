// What the assistant's panel reads (design 0064, 5.1 and 5.3): the same requests as the pages, read again after each run and each save.
import { useEffect, useMemo, useState } from 'react';
import { getQueue, getReport, getWorkDay, getWorkDays, watchSaves, watchStorage, type StorageState } from '../worker/client';
import type { QueueIndex, ReportIndex, WorkDayDetail, WorkDayIndex } from '../worker/protocol';

export interface Lists { computedAt: number; days: WorkDayIndex; queue: QueueIndex; report: ReportIndex }
const textOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The lists while `on`; `opened` changes with each opening of the panel, since odometer readings and names change without a run. */
export function useLists(on: boolean, opened: number): { state: StorageState; lists: Lists | null; error: string | null } {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [lists, setLists] = useState<Lists | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => (on ? watchStorage(setState) : undefined), [on]);
  const computedAt = state.kind === 'ready' ? state.status.computedAt : null;
  useEffect(() => {
    if (!on || state.kind !== 'ready') return;
    let stale = false;
    // Lists of two computations are not mixed: a run that lands in between changes `computedAt`, which reads them again.
    Promise.all([getWorkDays(), getQueue(), getReport()]).then(([days, queue, report]) => {
      if (stale || days.computedAt !== queue.computedAt || days.computedAt !== report.computedAt) return;
      setError(null); setLists({ computedAt: days.computedAt, days, queue, report });
    }, (e: unknown) => { if (!stale) setError(textOf(e)); });
    return () => { stale = true; };
  }, [on, opened, state.kind, computedAt]);
  // STO-16: a save runs nothing, so only the questions and answers change.
  useEffect(() => (on ? watchSaves(() => {
    getQueue().then((queue) => { setError(null); setLists((l) => (l !== null && l.computedAt === queue.computedAt ? { ...l, queue } : l)); }, (e: unknown) => setError(textOf(e)));
  }) : undefined), [on]);
  return { state, lists, error };
}

export type Details = ReadonlyMap<string, { detail: WorkDayDetail; first: number }>;
/** The days with these keys, those that exist; null until every one is read from the same results. Read again with the lists: a day shows its saved answers. */
export function useDetails(lists: Lists | null, keys: readonly string[]): { details: Details | null; error: string | null } {
  const [read, setRead] = useState<{ computedAt: number; days: Details } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wanted = lists === null ? [] : lists.days.days.filter((d) => keys.includes(d.key));
  const id = wanted.map((d) => d.key).join(' ');
  useEffect(() => {
    if (lists === null) return;
    let stale = false;
    Promise.all(wanted.map(async (d) => [d.key, d.first, await getWorkDay(lists.computedAt, d.first, d.last)] as const)).then((all) => {
      if (stale) return;
      setError(null);
      // A null day: a run landed in between, and the lists are read again.
      if (all.every(([, , detail]) => detail !== null)) setRead({ computedAt: lists.computedAt, days: new Map(all.map(([key, first, detail]) => [key, { detail: detail!, first }])) });
    }, (e: unknown) => { if (!stale) setError(textOf(e)); });
    return () => { stale = true; };
  }, [lists, id]); // eslint-disable-line react-hooks/exhaustive-deps
  const details = useMemo(() => (read !== null && lists !== null && read.computedAt === lists.computedAt && id.split(' ').every((k) => k === '' || read.days.has(k)) ? read.days : null), [read, lists, id]);
  return { details, error };
}

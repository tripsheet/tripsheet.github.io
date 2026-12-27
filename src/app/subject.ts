// What the assistant's panel asks about (design 0064, 5.3): open questions, one work day or one year. A page tells the panel what it shows through this small store.
import { useEffect, useSyncExternalStore } from 'react';

export type Page = 'home' | 'days' | 'review' | 'setup' | 'report' | 'log' | 'golden';
/** `day/<work-day key>`, `year/<year>` or `questions/<work-day key>|<rule>`, both parts empty for all open questions: also the values of the panel's list. */
export type Subject = `day/${string}` | `year/${number}` | `questions/${string}|${string}`;
export type SubjectKind = 'questions' | 'day' | 'year';
export const kindOf = (s: Subject): SubjectKind => (s.startsWith('questions/') ? 'questions' : s.startsWith('day/') ? 'day' : 'year');
/** The Review page's filters; an empty one lets every question through. */
export const questionsSubject = (day: string, rule: string): Subject => `questions/${day}|${rule}`;
export const ALL_QUESTIONS = questionsSubject('', '');
/** Whether an item is among the questions of a `questions/` subject. */
export function isAbout(s: Subject, item: { day: string | null; rule: string }): boolean {
  const [day, rule] = idOf(s).split('|');
  return (day === '' || item.day === day) && (rule === '' || item.rule === rule);
}
export const idOf = (s: Subject): string => s.slice(s.indexOf('/') + 1);

let onScreen: Subject | null = null;
const listeners = new Set<() => void>();
const set = (s: Subject | null): void => { onScreen = s; for (const l of listeners) l(); };
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** For a page: this day or year is on screen, until it changes or the page is left. */
export function useShowsSubject(s: Subject | null): void {
  useEffect(() => { set(s); return () => set(null); }, [s]);
}
export const useOnScreen = (): Subject | null => useSyncExternalStore(subscribe, () => onScreen);

/** What can be asked about, days and years newest first; `questions`: the ones the page shows, then all; only those with an open question. */
export interface Choices { questions: readonly Subject[]; days: readonly Subject[]; years: readonly Subject[] }
/** The user's own pick while it exists; else what the page shows; else the newest year on the Report and the IRS log, the newest day on the work days, all open questions elsewhere, with none open the newest day; null with no data. */
export function chooseSubject(page: Page, shown: Subject | null, pick: Subject | null, { questions, days, years }: Choices): Subject | null {
  const all = [...questions, ...days, ...years];
  for (const s of [pick, shown]) if (s !== null && all.includes(s)) return s;
  return (page === 'report' || page === 'log' ? years[0] : page === 'days' ? days[0] : questions.at(-1) ?? days[0]) ?? null;
}

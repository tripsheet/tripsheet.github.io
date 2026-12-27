// What the assistant's panel asks about (design 0064, 5.3): one work day or one year. A page tells the panel what it shows through this small store.
import { useEffect, useSyncExternalStore } from 'react';

export type Page = 'home' | 'days' | 'review' | 'setup' | 'report' | 'log' | 'golden';
/** `day/<work-day key>` or `year/<year>`: also the values of the panel's list. */
export type Subject = `day/${string}` | `year/${number}`;
export type SubjectKind = 'day' | 'year';
export const kindOf = (s: Subject): SubjectKind => (s.startsWith('day/') ? 'day' : 'year');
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

/** What can be asked about, newest first. */
export interface Choices { days: readonly Subject[]; years: readonly Subject[] }
/** The user's own pick while it exists; else what the page shows; else the newest year on the Report and the IRS log, the newest day elsewhere; null with no data. */
export function chooseSubject(page: Page, shown: Subject | null, pick: Subject | null, { days, years }: Choices): Subject | null {
  const all = [...days, ...years];
  for (const s of [pick, shown]) if (s !== null && all.includes(s)) return s;
  return (page === 'report' || page === 'log' ? years[0] : days[0]) ?? null;
}

// Untrusted text for the screen and the requests: `visibleText`, cut to a length.
import { visibleText } from '../core/text';

const NAME_MAX = 80;

/** One line of text, cut at `max` characters, or null when it is not text or nothing is left. */
export const cleanLine = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const t = visibleText(v);
  return t === '' ? null : [...t].slice(0, max).join('').trim(); // by code point, so no character is cut in half
};
/** The cleaned name, or null when it is not text or nothing is left. */
export const cleanName = (v: unknown): string | null => cleanLine(v, NAME_MAX);
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

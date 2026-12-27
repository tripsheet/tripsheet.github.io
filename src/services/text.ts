// Text from files, map services and the assistant is untrusted: no control or invisible characters (bidi, zero-width, variation selectors, private use).
const NAME_MAX = 80;

/** One line of text, cut at `max` characters, or null when it is not text or nothing is left. */
export const cleanLine = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.replace(/[\p{Cf}\p{Co}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return t === '' ? null : [...t].slice(0, max).join('').trim(); // by code point, so no character is cut in half
};
/** The cleaned name, or null when it is not text or nothing is left. */
export const cleanName = (v: unknown): string | null => cleanLine(v, NAME_MAX);
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

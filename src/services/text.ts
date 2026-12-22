// Names from map services are untrusted text: one short line, without control or invisible format characters (bidi, zero-width).
const NAME_MAX = 80;

/** The cleaned name, or null when it is not text or nothing is left. */
export const cleanName = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\p{Cf}/gu, '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return t === '' ? null : [...t].slice(0, NAME_MAX).join('').trim(); // by code point, so no character is cut in half
};
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

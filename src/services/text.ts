// Names from map services are untrusted text: one short line, without control, bidi or zero-width characters.
const NAME_MAX = 80;

/** The cleaned name, or null when it is not text or nothing is left. */
export const cleanName = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, NAME_MAX).trim();
  return t === '' ? null : t;
};
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

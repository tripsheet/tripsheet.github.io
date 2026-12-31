// The day view's hash: `#days/<key>` or `#days/<key>/<seq>`.
const DAY = /^#days\/([^/]+)(?:\/(\d+))?$/;

export function dayHash(hash: string): { key: string; seq: number | null } | null {
  const m = DAY.exec(hash);
  if (!m) return null;
  let key: string;
  try { key = decodeURIComponent(m[1]!); } catch { return null; } // a malformed link falls back to the first day
  return { key, seq: m[2] === undefined ? null : Number(m[2]) };
}

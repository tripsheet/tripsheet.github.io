// The day view's hash: `#days/<key>`, `#days/<key>/<seq>`, `#days/<key>/<seq>/place` (design 0055: the Review page's "Place <store> on the map" link).
const DAY = /^#days\/([^/]+)(?:\/(\d+)(\/place)?)?$/;

export function dayHash(hash: string): { key: string; seq: number | null; place: boolean } | null {
  const m = DAY.exec(hash);
  if (!m) return null;
  let key: string;
  try { key = decodeURIComponent(m[1]!); } catch { return null; } // a malformed link falls back to the first day
  return { key, seq: m[2] === undefined ? null : Number(m[2]), place: m[3] !== undefined };
}

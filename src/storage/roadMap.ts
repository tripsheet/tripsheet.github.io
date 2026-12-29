// DIST-12, STO-07 (design 0079, section 4): the check a road map passes before it is stored, whether it comes from a download or from a backup file.
import { unpackRoadMap } from '../core/roadMapPack';
import type { RoadMapRow } from './vault';

/** The real map of 33 tiles has 8.3 MB; a map of this size already breaks the limits of the unpacking. */
export const MAX_ROAD_MAP_BYTES = 32 * 1024 * 1024;
const MAX_TILES = 2000;
const RELEASE = /^\d{4}-\d{2}-\d{2}\.\d{1,3}$/;
const TILE = /^(0|-?[1-9]\d{0,2}),(0|-?[1-9]\d{0,3})$/;
/** Everything stored of a map but its bytes and the kept routes. */
const FIELDS = ['sha256', 'release', 'madeAt', 'area'] as const;
export type RoadMapInfo = Pick<RoadMapRow, (typeof FIELDS)[number]>;

export const digestHex = async (bytes: Uint8Array): Promise<string> => {
  const d = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

/** The map to store, without routes; null when a field, the SHA-256 or the map itself is wrong. The map is unpacked whole, so every index and coordinate is checked; one without roads is wrong too. */
export async function checkRoadMap(info: unknown, bytes: Uint8Array): Promise<RoadMapRow | null> {
  if (typeof info !== 'object' || info === null || Object.keys(info).length !== FIELDS.length || !FIELDS.every((f) => Object.hasOwn(info, f))) return null;
  const { sha256, release, madeAt, area } = info as Record<string, unknown>;
  if (typeof release !== 'string' || !RELEASE.test(release) || typeof madeAt !== 'number' || !Number.isSafeInteger(madeAt) || madeAt < 0) return null;
  if (!Array.isArray(area) || area.length === 0 || area.length > MAX_TILES || new Set(area).size !== area.length || !area.every((t) => typeof t === 'string' && TILE.test(t))) return null;
  if (bytes.length > MAX_ROAD_MAP_BYTES || typeof sha256 !== 'string' || (await digestHex(bytes)) !== sha256) return null;
  try { if (unpackRoadMap(bytes).from.length === 0) return null; } catch { return null; }
  return { sha256, release, madeAt, area: area as string[], bytes, routes: null };
}

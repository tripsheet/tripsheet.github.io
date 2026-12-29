// Full backup and restore (design 0021; STO-07): a store-only zip of the vault export, the raw sources and the road map.
import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { isCutRanges, type CutRanges } from '../core/cleanup';
import { ImportError, damaged } from './importError';
import { pack, unpackDigest } from './gzip';
import { checkRoadMap, digestHex, type RoadMapInfo } from './roadMap';
import { addRawSource, listRawSources, markExported, putRoadMap, readRawSourceById, readRoadMap, type RoadMapRow, type SourceKind } from './vault';
import { loadVaultFile, needsConfirm, seamOf, replaceVault, vaultJson, type ImportConfirm } from './vaultFile';
import { readZip, writeZip } from './zip';

const SOURCES_FORMAT = 'tripsheet-sources';
/**
 * STO-07, STO-12: an entry that passes this many bytes decompressed is refused (a bomb). Not MAX_SOURCE_BYTES (128 MiB): SRC-11's
 * upgrade joins an old copy's segments (up to 128 MiB) with a new read's positions (up to 128 MiB), so a stored row can pass it.
 * A whole backup may hold 4 times this (`checkBackup`).
 */
export const MAX_SOURCE_BYTES_DECOMPRESSED = 512 * 1024 * 1024;
const KINDS: readonly string[] = ['timeline', 'doordash', 'dashcam', 'sms', 'card', 'gpay'];
const HEX64 = /^[0-9a-f]{64}$/;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/** STO-13: `cutBefore` is present only for a row a removal cut, and the seam it was cut at. STO-15: `cutRanges` only for a row a range removal cut. */
export interface ManifestSource { kind: SourceKind; fileName: string; sha256: string; bytesSha256: string; importedAt: number; cutBefore?: number; cutRanges?: CutRanges }
/** `bytes` is the row's gzip bytes (STO-12), `size` the stored bytes' length uncompressed. */
export interface CheckedBackup { sources: (ManifestSource & { bytes: Uint8Array; size: number })[]; roadMap: RoadMapRow | null; temp: Database }
/** DIST-12 (design 0079): the two parts of the road map; both or neither. The kept routes are left out: they are found again. */
const MAP_INFO = 'road-map.json', MAP_BYTES = 'road-map';

export { digestHex };

/**
 * STO-07, STO-12: the vault export, the manifest in import order and each source's gzip bytes (a `none` row is compressed
 * for the backup). Each row is read and decompressed as a stream one at a time to get `bytesSha256`; a row that does not
 * decompress stops the backup. The vault is marked exported (STO-08) only after the zip was built, so a refused backup does not mark it.
 */
export async function makeBackup(vault: Database, now: number): Promise<Uint8Array[]> {
  const rows: ManifestSource[] = [];
  const entries: { name: string; data: Uint8Array }[] = [];
  // `bytesSha256`: SMS keeps a filtered copy whose hash is not the file id (SRC-09), so the two are stored apart.
  for (const info of listRawSources(vault)) {
    const row = readRawSourceById(vault, info.id)!;
    let gz: Uint8Array, bytesSha256: string;
    // STO-15: a stored `cut_ranges` that is not a well-formed list would be refused by the restore, so no backup is made of it.
    let cutRanges: CutRanges | null = null;
    if (info.cutRanges !== null) {
      try { const v: unknown = JSON.parse(info.cutRanges); if (isCutRanges(v)) cutRanges = v; } catch { /* damaged: stays null */ }
      if (cutRanges === null) throw new Error(`The stored copy of ${info.fileName} is damaged; no backup was made.`);
    }
    try {
      gz = row.encoding === 'gzip' ? row.bytes : await pack(row.bytes);
      bytesSha256 = (await unpackDigest(gz, MAX_SOURCE_BYTES_DECOMPRESSED)).sha256;
    } catch { throw new Error(`The stored copy of ${info.fileName} is damaged; no backup was made.`); }
    rows.push({ kind: info.kind, fileName: info.fileName, sha256: info.sha256, bytesSha256, importedAt: info.importedAt, ...(info.cutBefore !== null ? { cutBefore: info.cutBefore } : {}), ...(cutRanges !== null ? { cutRanges } : {}) });
    entries.push({ name: `sources/${info.sha256}`, data: gz });
  }
  const map = readRoadMap(vault);
  // A restore refuses a map whose bytes changed, and the raw sources with it, so no backup is made of it.
  if (map !== null && (await digestHex(map.bytes)) !== map.sha256) throw new Error('The stored road map is damaged; no backup was made. Remove the road map, then try again.');
  const parts = writeZip([
    { name: 'vault.json', data: enc(vaultJson(vault, now)) },
    { name: 'sources.json', data: enc(JSON.stringify({ format: SOURCES_FORMAT, encoding: 'gzip', sources: rows })) },
    ...entries,
    ...(map === null ? [] : [{ name: MAP_INFO, data: enc(JSON.stringify({ sha256: map.sha256, release: map.release, madeAt: map.madeAt, area: map.area } satisfies RoadMapInfo)) }, { name: MAP_BYTES, data: map.bytes }]),
  ]);
  markExported(vault, now);
  return parts;
}

/** STO-07 steps 1 to 4: the zip, the manifest, every SHA-256, and vault.json as in STO-06. Writes nothing. */
export async function checkBackup(sqlite3: Sqlite3Static, bytes: Uint8Array, cap = MAX_SOURCE_BYTES_DECOMPRESSED): Promise<CheckedBackup> {
  const bad = (what: string): ImportError => new ImportError(damaged(what));
  const entries = new Map(readZip(bytes).map((e) => [e.name, e.data]));
  const vaultJson = entries.get('vault.json');
  const manifestBytes = entries.get('sources.json');
  if (!vaultJson || !manifestBytes) throw bad('backup: a part is missing');
  let manifest: unknown;
  try { manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)); } catch { throw bad('sources.json: not JSON'); }
  const m = manifest as { format?: unknown; encoding?: unknown; sources?: unknown } | null;
  // STO-07: `{format, sources}` (a backup made before design 0031: plain entries) or `{format, encoding: "gzip", sources}`.
  if (typeof m !== 'object' || m === null || Array.isArray(m) || m.format !== SOURCES_FORMAT || !Array.isArray(m.sources)
    || (Object.keys(m).length !== 2 && !(Object.keys(m).length === 3 && m.encoding === 'gzip'))) {
    throw bad('sources.json: shape');
  }
  const gzip = m.encoding === 'gzip';
  const seen = new Set<string>();
  const sources: CheckedBackup['sources'] = [];
  let total = 0; // STO-07: decompressed bytes over all entries, bounded by 4 caps
  for (const [i, raw] of (m.sources as unknown[]).entries()) {
    const at = `source ${i + 1}`;
    const s = raw as Record<string, unknown> | null;
    if (typeof s !== 'object' || s === null || Array.isArray(s)) throw bad(`${at}: shape`);
    const keys = Object.keys(s);
    const hasCut = Object.hasOwn(s, 'cutBefore'), hasRanges = Object.hasOwn(s, 'cutRanges');
    if (keys.length !== 5 + (hasCut ? 1 : 0) + (hasRanges ? 1 : 0) || !['kind', 'fileName', 'sha256', 'bytesSha256', 'importedAt'].every((k) => keys.includes(k))) throw bad(`${at}: fields`);
    if (hasCut && (typeof s.cutBefore !== 'number' || !Number.isSafeInteger(s.cutBefore) || s.cutBefore < 0)) throw bad(`${at}: cut time`);
    if (hasRanges && !isCutRanges(s.cutRanges)) throw bad(`${at}: cut ranges`); // STO-15
    if (typeof s.kind !== 'string' || !KINDS.includes(s.kind)) throw bad(`${at}: kind`);
    if (typeof s.fileName !== 'string' || s.fileName.length < 1) throw bad(`${at}: file name`);
    if (typeof s.sha256 !== 'string' || !HEX64.test(s.sha256) || seen.has(s.sha256)) throw bad(`${at}: SHA-256`);
    if (typeof s.bytesSha256 !== 'string' || !HEX64.test(s.bytesSha256)) throw bad(`${at}: stored bytes SHA-256`);
    if (typeof s.importedAt !== 'number' || !Number.isSafeInteger(s.importedAt) || s.importedAt < 0) throw bad(`${at}: import time`);
    seen.add(s.sha256);
    const data = entries.get(`sources/${s.sha256}`);
    if (!data) throw bad(`${at}: its bytes are missing`);
    sources.push({ kind: s.kind as SourceKind, fileName: s.fileName, sha256: s.sha256, bytesSha256: s.bytesSha256, importedAt: s.importedAt, ...(hasCut ? { cutBefore: s.cutBefore as number } : {}), ...(hasRanges ? { cutRanges: s.cutRanges as CutRanges } : {}), bytes: data, size: 0 });
  }
  const mapInfo = entries.get(MAP_INFO), mapBytes = entries.get(MAP_BYTES), hasMap = mapInfo !== undefined && mapBytes !== undefined;
  if (entries.size !== 2 + sources.length + (hasMap ? 2 : 0)) throw bad('backup: an unexpected part');
  for (const [i, s] of sources.entries()) {
    // STO-07: a DoorDash or dashcam file is stored as the file itself, so its stored bytes' hash is its id (SRC-05), unless a
    // removal cut it (STO-13) or a range removal did (STO-15): then `cutBefore` or `cutRanges` says so.
    if ((s.kind === 'doordash' || s.kind === 'dashcam') && s.cutBefore === undefined && s.cutRanges === undefined && s.bytesSha256 !== s.sha256) throw bad(`source ${i + 1}: SHA-256 does not match`);
    if (gzip) {
      // STO-12: streamed, nothing kept; the counted size becomes the row's `size`. The entry may use what is left of the total.
      let r: { sha256: string; size: number };
      try { r = await unpackDigest(s.bytes, Math.min(cap, 4 * cap - total)); } catch { throw bad(`source ${i + 1}: the stored bytes cannot be decompressed within the size limit`); }
      if (r.sha256 !== s.bytesSha256) throw bad(`source ${i + 1}: SHA-256 does not match`);
      s.size = r.size;
      total += r.size;
    } else {
      // The same limits for a plain entry, before it is hashed and packed.
      if (s.bytes.length > cap || total + s.bytes.length > 4 * cap) throw bad(`source ${i + 1}: too large`);
      total += s.bytes.length;
      if ((await digestHex(s.bytes)) !== s.bytesSha256) throw bad(`source ${i + 1}: SHA-256 does not match`);
      s.size = s.bytes.length;
      try { s.bytes = await pack(s.bytes); } catch { throw bad(`source ${i + 1}: the stored bytes cannot be compressed`); }
    }
  }
  let roadMap: RoadMapRow | null = null;
  if (hasMap) {
    let info: unknown;
    try { info = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(mapInfo)); } catch { throw bad('road map: not JSON'); }
    roadMap = await checkRoadMap(info, mapBytes);
    if (roadMap === null) throw bad('road map');
  }
  const temp = loadVaultFile(sqlite3, vaultJson);
  // STO-13: a `cutBefore` is believed only when the backup's own vault holds the facts of a removal (a file fact) and the time is not
  // after the backup was made (a row cut at import is cut at the cutoff's January 1, which can be later than the seam).
  const madeAt = (JSON.parse(new TextDecoder().decode(vaultJson)) as { exportedAt: number }).exportedAt;
  const hasFacts = seamOf(temp) !== null;
  for (const [i, s] of sources.entries()) {
    if (s.cutBefore !== undefined && (!hasFacts || s.cutBefore > madeAt)) { temp.close(); throw bad(`source ${i + 1}: cut time`); }
    // STO-15: ranges need no facts; none reaches past the backup's own time.
    if (s.cutRanges !== undefined && s.cutRanges[s.cutRanges.length - 1]![1] > madeAt) { temp.close(); throw bad(`source ${i + 1}: cut ranges`); }
  }
  return { sources, roadMap, temp };
}

/** STO-07 step 5: one vault transaction; the temp database is closed always. Returns the confirmation when one is needed. */
export function restoreBackup(vault: Database, checked: CheckedBackup, now: number, replace: boolean): ImportConfirm | null {
  try {
    return vault.transaction(() => {
      const confirm = needsConfirm(vault, checked.temp, checked.sources.map((s) => s.sha256), replace);
      if (confirm !== null) return confirm;
      // The restore replaces raw sources too (Q1).
      vault.exec('DELETE FROM raw_source');
      // STO-01: insert in manifest order with the original import times, so the import order is kept.
      for (const s of checked.sources) addRawSource(vault, { kind: s.kind, fileName: s.fileName, sha256: s.sha256, importedAt: s.importedAt, bytes: s.bytes, encoding: 'gzip', size: s.size, cutBefore: s.cutBefore ?? null, cutRanges: s.cutRanges === undefined ? null : JSON.stringify(s.cutRanges) });
      if (checked.roadMap !== null) putRoadMap(vault, checked.roadMap); // DIST-12: a backup without a map leaves the one here
      replaceVault(vault, checked.temp, now);
      return null;
    });
  } finally {
    checked.temp.close();
  }
}

// Full backup and restore (design 0021; STO-07): a store-only zip of the vault export and the raw sources.
import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { ImportError, damaged } from './importError';
import { addRawSource, markExported, readRawSources, type SourceKind } from './vault';
import { loadVaultFile, needsConfirm, replaceVault, vaultJson, type ImportConfirm } from './vaultFile';
import { readZip, writeZip } from './zip';

const SOURCES_FORMAT = 'tripsheet-sources';
const KINDS: readonly string[] = ['timeline', 'doordash', 'dashcam', 'sms'];
const HEX64 = /^[0-9a-f]{64}$/;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

export interface ManifestSource { kind: SourceKind; fileName: string; sha256: string; bytesSha256: string; importedAt: number }
export interface CheckedBackup { sources: (ManifestSource & { bytes: Uint8Array })[]; temp: Database }

export const digestHex = async (bytes: Uint8Array): Promise<string> => {
  const d = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

/**
 * STO-07: the vault export, the manifest in import order and each source's bytes. The vault is marked exported
 * (STO-08) only after the zip was built, so a refused backup does not mark it.
 */
export async function makeBackup(vault: Database, now: number): Promise<Uint8Array[]> {
  const sources = readRawSources(vault);
  const rows: ManifestSource[] = [];
  // `bytesSha256`: SMS keeps a filtered copy whose hash is not the file id (SRC-09), so the two are stored apart.
  for (const s of sources) rows.push({ kind: s.kind, fileName: s.fileName, sha256: s.sha256, bytesSha256: await digestHex(s.bytes), importedAt: s.importedAt });
  const parts = writeZip([
    { name: 'vault.json', data: enc(vaultJson(vault, now)) },
    { name: 'sources.json', data: enc(JSON.stringify({ format: SOURCES_FORMAT, sources: rows })) },
    ...sources.map((s) => ({ name: `sources/${s.sha256}`, data: s.bytes })),
  ]);
  markExported(vault, now);
  return parts;
}

/** STO-07 steps 1 to 4: the zip, the manifest, every SHA-256, and vault.json as in STO-06. Writes nothing. */
export async function checkBackup(sqlite3: Sqlite3Static, bytes: Uint8Array): Promise<CheckedBackup> {
  const bad = (what: string): ImportError => new ImportError(damaged(what));
  const entries = new Map(readZip(bytes).map((e) => [e.name, e.data]));
  const vaultJson = entries.get('vault.json');
  const manifestBytes = entries.get('sources.json');
  if (!vaultJson || !manifestBytes) throw bad('backup: a part is missing');
  let manifest: unknown;
  try { manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)); } catch { throw bad('sources.json: not JSON'); }
  const m = manifest as { format?: unknown; sources?: unknown } | null;
  if (typeof m !== 'object' || m === null || Array.isArray(m) || Object.keys(m).length !== 2 || m.format !== SOURCES_FORMAT || !Array.isArray(m.sources)) {
    throw bad('sources.json: shape');
  }
  const seen = new Set<string>();
  const sources: CheckedBackup['sources'] = [];
  for (const [i, raw] of (m.sources as unknown[]).entries()) {
    const at = `source ${i + 1}`;
    const s = raw as Record<string, unknown> | null;
    if (typeof s !== 'object' || s === null || Array.isArray(s)) throw bad(`${at}: shape`);
    const keys = Object.keys(s);
    if (keys.length !== 5 || !['kind', 'fileName', 'sha256', 'bytesSha256', 'importedAt'].every((k) => keys.includes(k))) throw bad(`${at}: fields`);
    if (typeof s.kind !== 'string' || !KINDS.includes(s.kind)) throw bad(`${at}: kind`);
    if (typeof s.fileName !== 'string' || s.fileName.length < 1) throw bad(`${at}: file name`);
    if (typeof s.sha256 !== 'string' || !HEX64.test(s.sha256) || seen.has(s.sha256)) throw bad(`${at}: SHA-256`);
    if (typeof s.bytesSha256 !== 'string' || !HEX64.test(s.bytesSha256)) throw bad(`${at}: stored bytes SHA-256`);
    if (typeof s.importedAt !== 'number' || !Number.isSafeInteger(s.importedAt) || s.importedAt < 0) throw bad(`${at}: import time`);
    seen.add(s.sha256);
    const data = entries.get(`sources/${s.sha256}`);
    if (!data) throw bad(`${at}: its bytes are missing`);
    sources.push({ kind: s.kind as SourceKind, fileName: s.fileName, sha256: s.sha256, bytesSha256: s.bytesSha256, importedAt: s.importedAt, bytes: data });
  }
  if (entries.size !== 2 + sources.length) throw bad('backup: an unexpected part');
  for (const [i, s] of sources.entries()) {
    if ((await digestHex(s.bytes)) !== s.bytesSha256) throw bad(`source ${i + 1}: SHA-256 does not match`);
  }
  return { sources, temp: loadVaultFile(sqlite3, vaultJson) };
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
      for (const s of checked.sources) addRawSource(vault, { kind: s.kind, fileName: s.fileName, sha256: s.sha256, importedAt: s.importedAt, bytes: s.bytes });
      replaceVault(vault, checked.temp, now);
      return null;
    });
  } finally {
    checked.temp.close();
  }
}

// Export, backup, import and restore on the worker's databases (design 0021; STO-05 to STO-08). No browser APIs
// beyond Web Crypto, so Node tests run it.
import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { checkBackup, makeBackup, restoreBackup } from '../storage/backup';
import { ImportError, MSG_TOO_LARGE } from '../storage/importError';
import { exportVault, importVaultFile, loadVaultFile } from '../storage/vaultFile';
import type { StorageStatus } from './protocol';
import { readStatus, recompute } from './recompute';

export const MAX_IMPORT_BYTES = 0xffffffff;

/** An error that follows a committed import: the vault was changed, the status says how. */
export class RecomputeAfterImportError extends Error {
  constructor(message: string, readonly status: StorageStatus) { super(message); }
}

/** STO-05: the vault JSON as bytes; the vault is marked exported. */
export function exportVaultBytes(vault: Database, now: number): Uint8Array {
  return new TextEncoder().encode(exportVault(vault, now));
}

/** STO-07: the backup as zip parts; the vault is marked exported. */
export const backupParts = (vault: Database, now: number): Uint8Array[] => makeBackup(vault, now);

const isZip = (b: Uint8Array): boolean => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

/**
 * STO-06, STO-07: told apart by the first bytes; every check runs before any vault write; then STO-03's recompute.
 * A recompute that fails after the commit keeps the restored vault (RecomputeAfterImportError).
 */
export async function importFile(vault: Database, work: Database, sqlite3: Sqlite3Static, bytes: Uint8Array, now: number): Promise<StorageStatus> {
  if (bytes.length > MAX_IMPORT_BYTES) throw new ImportError(MSG_TOO_LARGE);
  if (isZip(bytes)) restoreBackup(vault, await checkBackup(sqlite3, bytes), now);
  else importVaultFile(vault, loadVaultFile(sqlite3, bytes), now);
  try {
    return recompute(vault, work, now);
  } catch (e) {
    throw new RecomputeAfterImportError(e instanceof Error ? e.message : String(e), readStatus(vault, work));
  }
}

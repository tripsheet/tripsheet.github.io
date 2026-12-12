// Export, backup, import and restore on the worker's databases (design 0021; STO-05 to STO-08). No browser APIs
// beyond Web Crypto, so Node tests run it.
import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { checkBackup, restoreBackup } from '../storage/backup';
import { ImportError, MSG_TOO_LARGE } from '../storage/importError';
import { importVaultFile, loadVaultFile, type ImportConfirm } from '../storage/vaultFile';
import { MAX_ZIP_BYTES } from '../storage/zip';
import type { StorageStatus } from './protocol';
import { readStatus, recompute } from './recompute';

/** An error that follows a committed import: the vault was changed, the status says how. */
export class RecomputeAfterImportError extends Error {
  constructor(message: string, readonly status: StorageStatus) { super(message); }
}

const isZip = (b: Uint8Array): boolean => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

/**
 * STO-06, STO-07: told apart by the first bytes; every check runs before any vault write; then STO-03's recompute.
 * A recompute that fails after the commit keeps the restored vault (RecomputeAfterImportError).
 */
export async function importFile(
  vault: Database, work: Database, sqlite3: Sqlite3Static, bytes: Uint8Array, now: number, replace = false,
): Promise<{ status: StorageStatus } | { confirm: ImportConfirm }> {
  if (bytes.length > MAX_ZIP_BYTES) throw new ImportError(MSG_TOO_LARGE);
  // Q1: without `replace`, a vault that holds data is not touched; the confirmation says what would be replaced.
  const confirm = isZip(bytes)
    ? restoreBackup(vault, await checkBackup(sqlite3, bytes), now, replace)
    : importVaultFile(vault, loadVaultFile(sqlite3, bytes), now, replace);
  if (confirm !== null) return { confirm };
  try {
    return { status: await recompute(vault, work, now) };
  } catch (e) {
    throw new RecomputeAfterImportError(`The file was imported, but recomputing failed: ${e instanceof Error ? e.message : String(e)}`, readStatus(vault, work));
  }
}

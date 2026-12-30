// Export, backup, import and restore on the worker's databases (design 0021; STO-05 to STO-08). No browser APIs
// beyond Web Crypto, so Node tests run it.
import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { checkBackup, digestHex, restoreBackup } from '../storage/backup';
import { ImportError, MSG_TOO_LARGE } from '../storage/importError';
import { exportVault, importVaultFile, loadVaultFile, type ImportConfirm } from '../storage/vaultFile';
import { markSaved } from '../storage/vault';
import { MAX_ZIP_BYTES } from '../storage/zip';
import { MSG_IMPORT_RUN_FAILED, type MadeFile, type StorageStatus } from './protocol';
import { readStatus, recompute } from './recompute';

/** STO-08: names the export or backup made at `at` from the vault as it is now. */
export const madeFile = async (vault: Database, at: number): Promise<MadeFile> =>
  ({ at, sha256: await digestHex(new TextEncoder().encode(exportVault(vault, at))) });

/** STO-08 (D-120): the user said the file was saved. The mark is cleared only when the vault still is what the file holds. */
export async function confirmSaved(vault: Database, file: MadeFile): Promise<void> {
  if (!Number.isSafeInteger(file.at) || typeof file.sha256 !== 'string') throw new Error('Not an export.');
  markSaved(vault, file.at, (await madeFile(vault, file.at)).sha256 === file.sha256);
}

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
    throw new RecomputeAfterImportError(`${MSG_IMPORT_RUN_FAILED}${e instanceof Error ? e.message : String(e)}`, readStatus(vault, work));
  }
}

// Browser only (a worker): start SQLite and open the vault and the working DB on OPFS (design 0020; D-13).
import sqlite3InitModule, { type Database, type Sqlite3Static } from '@sqlite.org/sqlite-wasm';

export interface OpenDatabases { sqlite3: Sqlite3Static; vault: Database; work: Database }

/** Both files live in one opfs-sahpool pool, which needs no COOP/COEP headers. */
export async function openDatabases(): Promise<OpenDatabases> {
  const sqlite3 = await sqlite3InitModule();
  const pool = await sqlite3.installOpfsSAHPoolVfs({});
  // Two databases, their journals and spare; the pool never has to grow while a database is open.
  await pool.reserveMinimumCapacity(8);
  const vault = new pool.OpfsSAHPoolDb('/vault.sqlite3');
  const work = new pool.OpfsSAHPoolDb('/work.sqlite3');
  // Keep SQLite's temporary files out of the pool.
  vault.exec('PRAGMA temp_store = MEMORY');
  work.exec('PRAGMA temp_store = MEMORY');
  return { sqlite3, vault, work };
}

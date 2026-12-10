// An in-memory SQLite for tests: the same oo1.DB class the app uses on OPFS (design 0020, section 7).
import sqlite3InitModule, { type Database, type Sqlite3Static } from '@sqlite.org/sqlite-wasm';

let loaded: Promise<Sqlite3Static> | null = null;

/** One module load per test file. */
export function sqlite(): Promise<Sqlite3Static> {
  loaded ??= sqlite3InitModule();
  return loaded;
}

/** A fresh empty database. */
export async function memoryDb(): Promise<Database> {
  const s = await sqlite();
  return new s.oo1.DB(':memory:');
}

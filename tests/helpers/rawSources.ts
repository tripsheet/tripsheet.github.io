// Test helper: every raw source with its stored bytes, in import order. A recompute reads row by row; tests may read all.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { listRawSources, readRawSourceById, type RawSource } from '../../src/storage/vault';

export const readRawSources = (db: Database): RawSource[] => listRawSources(db).map((i) => readRawSourceById(db, i.id)!);

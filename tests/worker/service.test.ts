import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrateVault } from '../../src/storage/vault';
import { runServiceCall, type ServiceCall } from '../../src/worker/service';
import { memoryDb } from '../helpers/memoryDb';

const KEY = 'a'.repeat(64);
let db: Database;
beforeEach(async () => { db = await memoryDb(); migrateVault(db); });

describe('NET-03, NET-04 worker messages check every field', () => {
  it('a valid put is read back by get', () => {
    runServiceCall(db, { type: 'serviceCachePut', key: KEY, service: 'osrm', request: '/r', fetchedAt: 5, answer: 'x' });
    expect(runServiceCall(db, { type: 'serviceCacheGet', key: KEY })).toEqual({ entry: { answer: 'x', fetchedAt: 5 } });
  });

  it.each<[string, ServiceCall]>([
    ['key not 64 hex', { type: 'serviceCacheGet', key: 'A'.repeat(64) }],
    ['service with a capital', { type: 'serviceCachePut', key: KEY, service: 'Osrm', request: '/r', fetchedAt: 5, answer: 'x' }],
    ['negative time', { type: 'serviceCachePut', key: KEY, service: 'osrm', request: '/r', fetchedAt: -1, answer: 'x' }],
    ['request over 8000 characters', { type: 'serviceCachePut', key: KEY, service: 'osrm', request: 'a'.repeat(8001), fetchedAt: 1, answer: 'x' }],
    ['answer over 4 MiB', { type: 'serviceCachePut', key: KEY, service: 'osrm', request: '/r', fetchedAt: 1, answer: 'a'.repeat(4 * 1024 * 1024 + 1) }],
    ['day not a date', { type: 'serviceReserve', service: 'overpass', day: 'today', maxQueries: 1, maxBytes: 1 }],
    ['limit not an integer', { type: 'serviceReserve', service: 'overpass', day: '2026-12-19', maxQueries: 1.5, maxBytes: 1 }],
    ['bytes unsafe', { type: 'serviceSpend', service: 'overpass', day: '2026-12-19', bytes: Number.MAX_SAFE_INTEGER + 1 }],
  ])('%s is refused and nothing is written', (_n, call) => {
    expect(() => runServiceCall(db, call)).toThrow(/Not a valid service/);
    expect(db.selectValue('SELECT count(*) FROM service_cache')).toBe(0);
    expect(db.selectValue('SELECT count(*) FROM service_budget')).toBe(0);
  });
});

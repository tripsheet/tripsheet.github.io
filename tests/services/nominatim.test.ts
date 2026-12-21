import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withPlace } from '../../src/core/log';
import { createServiceClient, type Clock, type ServiceStore } from '../../src/services/client';
import { cellOf, keepPlace, readPlace, reversePath } from '../../src/services/nominatim';
import { migrateVault } from '../../src/storage/vault';
import { runServiceCall } from '../../src/worker/service';
import { memoryDb } from '../helpers/memoryDb';

// Synthetic answers only: an invented town with an invented road and house number.
const answer = (address: Record<string, string>) => JSON.stringify({ place_id: 1, display_name: '12 Imaginary Road, Springfield', address: { house_number: '12', road: 'Imaginary Road', ...address } });
const HIT = answer({ neighbourhood: 'Downtown', city: 'Springfield' });
// Time moves 2 s at every reading, so the 1 s lane interval is always over; a sleep ends only when its signal aborts (as the timeout does).
let t = 1_000_000;
const CLOCK: Clock = { now: () => (t += 2000), sleep: (_ms, signal) => new Promise<void>((done) => signal?.addEventListener('abort', () => done(), { once: true })) };

let db: Database;
beforeEach(async () => { db = await memoryDb(); migrateVault(db); });
const store = (): ServiceStore => ({
  get: async (key) => { const r = runServiceCall(db, { type: 'serviceCacheGet', key }); return 'entry' in r ? r.entry : null; },
  put: async (e) => { runServiceCall(db, { type: 'serviceCachePut', ...e }); },
  reserve: async () => 'ok', spend: async () => {},
});
const clientOver = (f: ReturnType<typeof vi.fn>) => createServiceClient({ fetch: f as unknown as typeof fetch, clock: CLOCK, online: () => true, store: store() });
const ask = (c: ReturnType<typeof clientOver>, lat: number, lng: number) =>
  c.request({ service: 'nominatim', path: reversePath(cellOf({ lat, lng })), valid: (t) => readPlace(t) !== null });

describe('LOC-06 reverse lookup through the client', () => {
  it('hit: one request for the rounded cell; the store holds only the city and neighborhood; a second position in the cell is a cache hit', async () => {
    const f = vi.fn(async () => new Response(HIT));
    const c = clientOver(f);
    const a = await ask(c, 40.12345, -75.98765);
    expect(f).toHaveBeenCalledTimes(1);
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe('https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=40.123&lon=-75.988&zoom=14&addressdetails=1&accept-language=en');
    expect(a).toMatchObject({ ok: true, cached: false, text: '{"city":"Springfield","neighborhood":"Downtown"}' });
    const rows = db.selectObjects('SELECT answer FROM service_cache') as { answer: string }[];
    expect(rows).toEqual([{ answer: '{"city":"Springfield","neighborhood":"Downtown"}' }]);
    expect(rows[0]!.answer).not.toMatch(/Imaginary|12/);
    const b = await ask(c, 40.1234, -75.9879);
    expect(b).toMatchObject({ ok: true, cached: true });
    expect(f).toHaveBeenCalledTimes(1);
    expect(withPlace({ destination: 'DoorDash customer', named: 'customer' }, readPlace((b as { text: string }).text)!)).toBe('DoorDash customer, Springfield, Downtown');
  });

  it('failure: HTTP 500 and a network error store nothing and give no place', async () => {
    for (const f of [vi.fn(async () => new Response('x', { status: 500 })), vi.fn(async () => { throw new Error('down'); })]) {
      const r = await ask(clientOver(f), 40.1, -75.1);
      expect(r.ok).toBe(false);
      expect(db.selectValue('SELECT count(*) FROM service_cache')).toBe(0);
      expect(withPlace({ destination: 'DoorDash customer', named: 'customer' }, undefined)).toBe('DoorDash customer');
    }
  });
});

describe('LOC-06 keepPlace', () => {
  it('keeps city then neighborhood in a fixed key order and drops street fields', () => {
    expect(keepPlace(answer({ suburb: 'Eastside', town: 'Shelbyville' }))).toBe('{"city":"Shelbyville","neighborhood":"Eastside"}');
    expect(keepPlace(answer({ village: 'Ogdenville', hamlet: 'Tiny', quarter: 'Old Quarter', neighbourhood: 'First' }))).toBe('{"city":"Ogdenville","neighborhood":"First"}');
  });
  it('removes bidi and zero-width characters from names', () => {
    expect(keepPlace(answer({ city: 'Spring\u202efield\u200b', suburb: '\u2066East\u2069' }))).toBe('{"city":"Springfield","neighborhood":"East"}');
  });
  it('drops a neighborhood equal to the city, ignoring case', () => {
    expect(keepPlace(answer({ city: 'Springfield', suburb: 'SPRINGFIELD' }))).toBe('{"city":"Springfield","neighborhood":null}');
  });
  it('an error answer is kept empty; junk and a missing address are bad', () => {
    expect(keepPlace('{"error":"Unable to geocode"}')).toBe('{"city":null,"neighborhood":null}');
    expect(keepPlace('not json')).toBeNull();
    expect(keepPlace('[]')).toBeNull();
    expect(keepPlace('{"place_id":1}')).toBeNull();
  });
  it('turns control characters and runs of space into one space and cuts to 80 characters', () => {
    const k = JSON.parse(keepPlace(answer({ city: '  Spring\n\u0007 field  ', suburb: 'x'.repeat(100) }))!);
    expect(k.city).toBe('Spring field');
    expect(k.neighborhood).toBe('x'.repeat(80));
  });
  it('readPlace reads only a kept part', () => {
    expect(readPlace('{"city":null,"neighborhood":null}')).toEqual({ city: null, neighborhood: null });
    expect(readPlace(HIT)).toBeNull();
  });
});

describe('LOC-06 cellOf', () => {
  it('rounds to 0.001 with three decimals and never writes -0.000', () => {
    expect(cellOf({ lat: 40.12349, lng: -75.9876 })).toEqual({ lat: '40.123', lng: '-75.988' });
    expect(cellOf({ lat: -0.0004, lng: -0 })).toEqual({ lat: '0.000', lng: '0.000' });
  });
});

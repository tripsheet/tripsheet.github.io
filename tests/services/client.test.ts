import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cacheKey, createServiceClient, type Clock, type ServiceStore } from '../../src/services/client';
import { migrateVault } from '../../src/storage/vault';
import { runServiceCall } from '../../src/worker/service';
import { memoryDb } from '../helpers/memoryDb';

const T0 = Date.UTC(2026, 11, 19, 12, 0, 0);
const DAY = 24 * 3600 * 1000;

/** A clock that only moves when the test says so; sleeping tasks wake when time passes them. */
function fakeClock() {
  let t = T0;
  let timers: { at: number; wake: () => void }[] = [];
  const clock: Clock = { now: () => t, sleep: (ms) => new Promise<void>((wake) => { timers.push({ at: t + ms, wake }); }) };
  const tick = (ms: number): void => {
    t += ms;
    const due = timers.filter((x) => x.at <= t);
    timers = timers.filter((x) => x.at > t);
    due.forEach((x) => x.wake());
  };
  return { clock, tick, pending: () => timers.length };
}
/** Lets the awaiting code run (macrotask, not a wait on the real clock). */
const settle = (): Promise<void> => new Promise<void>((r) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); });

/** The real store: the worker's handler over a `:memory:` vault. */
function storeOver(db: Database): ServiceStore {
  return {
    get: async (key) => { const r = runServiceCall(db, { type: 'serviceCacheGet', key }); return 'entry' in r ? r.entry : null; },
    put: async (e) => { runServiceCall(db, { type: 'serviceCachePut', ...e }); },
    reserve: async (service, day, maxQueries, maxBytes) => { const r = runServiceCall(db, { type: 'serviceReserve', service, day, maxQueries, maxBytes }); return 'verdict' in r ? r.verdict : 'ok'; },
    spend: async (service, day, bytes) => { runServiceCall(db, { type: 'serviceSpend', service, day, bytes }); },
  };
}

let db: Database;
beforeEach(async () => { db = await memoryDb(); migrateVault(db); });

const ok = (body = '{"ok":true}', status = 200) => vi.fn(async (..._a: Parameters<typeof fetch>) => new Response(body, { status }));
const cacheRows = (): number => db.selectValue('SELECT count(*) FROM service_cache') as number;
const budget = (): unknown[] => db.selectObjects('SELECT service, day, queries, bytes FROM service_budget');

/** A client whose first slot is already open (NET-02 opens it one interval after creation). */
function setup(fetchFn: typeof fetch, opts: { online?: boolean; store?: ServiceStore } = {}) {
  const fc = fakeClock();
  const client = createServiceClient({ fetch: fetchFn, clock: fc.clock, online: () => opts.online ?? true, store: opts.store ?? storeOver(db) });
  fc.tick(5000);
  return { ...fc, client };
}

describe('NET-04, NET-02 main path', () => {
  it('a miss sends once with the policy options and stores the answer; the same request is a cache hit; a different one waits 1 s', async () => {
    const f = ok('{"name":"x"}');
    const { client, tick } = setup(f as unknown as typeof fetch);
    const a = await client.request({ service: 'nominatim', path: '/reverse?lat=1&lon=2&format=json' });
    expect(a).toMatchObject({ ok: true, text: '{"name":"x"}', cached: false });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('https://nominatim.openstreetmap.org/reverse?lat=1&lon=2&format=json');
    expect(init).toMatchObject({ method: 'GET', referrerPolicy: 'strict-origin-when-cross-origin', credentials: 'omit', redirect: 'error', cache: 'no-store' });
    expect(db.selectObjects('SELECT key, service, request FROM service_cache')).toEqual([{ key: cacheKey('nominatim', '/reverse?lat=1&lon=2&format=json'), service: 'nominatim', request: '/reverse?lat=1&lon=2&format=json' }]);

    const b = await client.request({ service: 'nominatim', path: '/reverse?lat=1&lon=2&format=json' });
    expect(b).toMatchObject({ ok: true, cached: true, text: '{"name":"x"}' });
    expect(f).toHaveBeenCalledTimes(1);

    // NET-02: the second, different request starts after the interval; the caller is told.
    const waits: number[] = [];
    const c = client.request({ service: 'nominatim', path: '/reverse?lat=3&lon=4&format=json', onWait: (ms) => waits.push(ms) });
    await settle();
    expect(waits).toEqual([1000]);
    expect(f).toHaveBeenCalledTimes(1);
    tick(1000);
    expect(await c).toMatchObject({ ok: true, cached: false });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('NET-02 the first slot opens one interval after the client is created, so a reload cannot double up', async () => {
    const f = ok();
    const fc = fakeClock();
    const client = createServiceClient({ fetch: f as unknown as typeof fetch, clock: fc.clock, online: () => true, store: storeOver(db) });
    const waits: number[] = [];
    const p = client.request({ service: 'osrm', path: '/route/v1/driving/1,2;3,4', onWait: (ms) => waits.push(ms) });
    await settle();
    expect(waits).toEqual([1000]);
    expect(f).not.toHaveBeenCalled();
    fc.tick(1000);
    expect((await p).ok).toBe(true);
  });

  it('NET-04 two identical requests in flight share one fetch', async () => {
    const f = ok();
    const { client } = setup(f as unknown as typeof fetch);
    const [a, b] = await Promise.all([client.request({ service: 'nominatim', path: '/search?q=a' }), client.request({ service: 'nominatim', path: '/search?q=a' })]);
    expect(a.ok && b.ok).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('NET-01 refusals', () => {
  it.each([
    ['unknown service', { service: 'google', path: '/x' }, 'unknown-service'],
    ['path without a slash', { service: 'nominatim', path: 'x' }, 'bad-request'],
    ['another origin by //', { service: 'nominatim', path: '//evil.example/x' }, 'bad-request'],
    ['a full URL', { service: 'nominatim', path: 'https://evil.example/x' }, 'bad-request'],
    ['a path that is too long', { service: 'nominatim', path: `/${'a'.repeat(8000)}` }, 'bad-request'],
    ['a body on a GET service', { service: 'nominatim', path: '/x', body: '{}' }, 'bad-request'],
    ['a header the policy does not allow', { service: 'nominatim', path: '/x', headers: { 'x-api-key': 'k' } }, 'bad-request'],
  ])('%s: refused, nothing sent or stored', async (_n, req, reason) => {
    const f = ok();
    const { client } = setup(f as unknown as typeof fetch);
    const r = await client.request(req);
    expect(r).toMatchObject({ ok: false, failure: { kind: 'refused', reason } });
    expect(f).not.toHaveBeenCalled();
    expect(cacheRows()).toBe(0);
    expect(budget()).toEqual([]);
  });
});

describe('NET-03 daily budget', () => {
  const day = '2026-12-19';
  const use = (n: number): void => { for (let i = 0; i < n; i++) runServiceCall(db, { type: 'serviceReserve', service: 'overpass', day, maxQueries: 100, maxBytes: 10_000_000 }); };

  it('the 101st query is refused with the reason, the limit and the next UTC midnight; fetch is not called; a new client over the same vault refuses too', async () => {
    use(100);
    const f = ok();
    const { client } = setup(f as unknown as typeof fetch);
    const r = await client.request({ service: 'overpass', path: '/interpreter?data=a' });
    expect(r).toMatchObject({ ok: false, failure: { kind: 'over-budget', reason: 'queries', limit: 100, resumesAt: Date.UTC(2026, 11, 20) } });
    if (!r.ok) expect(r.failure.message).toBe("Today's Overpass limit (100 requests) is used up. It resets at midnight UTC.");
    expect(f).not.toHaveBeenCalled();
    const again = setup(f as unknown as typeof fetch).client; // a reload
    expect(await again.request({ service: 'overpass', path: '/interpreter?data=b' })).toMatchObject({ ok: false, failure: { kind: 'over-budget' } });
    expect(f).not.toHaveBeenCalled();
    expect(budget()).toEqual([{ service: 'overpass', day, queries: 100, bytes: 0 }]);
  });

  it('the byte limit refuses with reason bytes', async () => {
    use(1);
    runServiceCall(db, { type: 'serviceSpend', service: 'overpass', day, bytes: 10_000_000 });
    const f = ok();
    const r = await setup(f as unknown as typeof fetch).client.request({ service: 'overpass', path: '/interpreter?data=a' });
    expect(r).toMatchObject({ ok: false, failure: { kind: 'over-budget', reason: 'bytes', limit: 10_000_000 } });
    expect(f).not.toHaveBeenCalled();
  });

  it('a query counts its bytes; a cache hit counts nothing; an http error still counts the query and caches nothing', async () => {
    const f = ok('12345');
    const { client } = setup(f as unknown as typeof fetch);
    await client.request({ service: 'overpass', path: '/interpreter?data=a' });
    expect(budget()).toEqual([{ service: 'overpass', day, queries: 1, bytes: 5 }]);
    await client.request({ service: 'overpass', path: '/interpreter?data=a' });
    expect(budget()).toEqual([{ service: 'overpass', day, queries: 1, bytes: 5 }]);
    const bad = ok('busy', 429);
    const r = await setup(bad as unknown as typeof fetch).client.request({ service: 'overpass', path: '/interpreter?data=b' });
    expect(r).toMatchObject({ ok: false, failure: { kind: 'http', status: 429 } });
    expect(budget()).toEqual([{ service: 'overpass', day, queries: 2, bytes: 9 }]);
    expect(cacheRows()).toBe(1);
  });

  it('an expired Overpass row is not served, not even offline', async () => {
    const f = ok();
    const { client, tick } = setup(f as unknown as typeof fetch);
    await client.request({ service: 'overpass', path: '/interpreter?data=a' });
    tick(181 * DAY);
    const off = setup(f as unknown as typeof fetch, { online: false });
    off.tick(181 * DAY);
    expect(await off.client.request({ service: 'overpass', path: '/interpreter?data=a' })).toMatchObject({ ok: false, failure: { kind: 'offline' } });
  });
});

describe('NET-05 typed failures, nothing cached', () => {
  it('offline: nothing sent, nothing counted', async () => {
    const f = ok();
    const r = await setup(f as unknown as typeof fetch, { online: false }).client.request({ service: 'overpass', path: '/interpreter?data=a' });
    expect(r).toMatchObject({ ok: false, failure: { kind: 'offline' } });
    expect(f).not.toHaveBeenCalled();
    expect(budget()).toEqual([]);
    expect(cacheRows()).toBe(0);
  });

  it('a thrown fetch is network; a non-2xx is http; a failed shape check is bad-answer; none is cached', async () => {
    const thrown = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    expect(await setup(thrown as unknown as typeof fetch).client.request({ service: 'nominatim', path: '/a' })).toMatchObject({ ok: false, failure: { kind: 'network' } });
    expect(await setup(ok('x', 500) as unknown as typeof fetch).client.request({ service: 'nominatim', path: '/b' })).toMatchObject({ ok: false, failure: { kind: 'http', status: 500 } });
    const bad = await setup(ok('{"remark":"runtime error"}') as unknown as typeof fetch).client.request({ service: 'nominatim', path: '/c', valid: () => false });
    expect(bad).toMatchObject({ ok: false, failure: { kind: 'bad-answer' } });
    expect(cacheRows()).toBe(0);
  });

  it('an answer over 4 MiB is bad-answer and is not stored', async () => {
    const big = 'a'.repeat(4 * 1024 * 1024 + 1);
    expect(await setup(ok(big) as unknown as typeof fetch).client.request({ service: 'nominatim', path: '/big' })).toMatchObject({ ok: false, failure: { kind: 'bad-answer' } });
    expect(cacheRows()).toBe(0);
  });

  it('a request that does not end in the policy timeout is timeout, aborted, and not stored', async () => {
    let signal: AbortSignal | undefined;
    const hang = vi.fn((_u: unknown, init?: RequestInit) => { signal = init?.signal ?? undefined; return new Promise<Response>(() => {}); });
    const { client, tick } = setup(hang as unknown as typeof fetch);
    const p = client.request({ service: 'nominatim', path: '/slow' });
    await settle();
    tick(20_000);
    expect(await p).toMatchObject({ ok: false, failure: { kind: 'timeout' } });
    expect(signal?.aborted).toBe(true);
    expect(cacheRows()).toBe(0);
  });

  it('storage failure on read: nothing is sent; a failing write still returns the answer', async () => {
    const f = ok();
    const broken: ServiceStore = { ...storeOver(db), get: async () => { throw new Error('closed'); } };
    expect(await setup(f as unknown as typeof fetch, { store: broken }).client.request({ service: 'nominatim', path: '/a' })).toMatchObject({ ok: false, failure: { kind: 'storage' } });
    expect(f).not.toHaveBeenCalled();
    const noPut: ServiceStore = { ...storeOver(db), put: async () => { throw new Error('full'); } };
    expect(await setup(f as unknown as typeof fetch, { store: noPut }).client.request({ service: 'nominatim', path: '/a' })).toMatchObject({ ok: true, cached: false });
  });

  it('failures carry a fixed message, never the server text', async () => {
    const r = await setup(ok('secret server text', 503) as unknown as typeof fetch).client.request({ service: 'nominatim', path: '/a' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failure.message).not.toContain('secret');
  });
});

describe('NET-01, NET-04 Anthropic', () => {
  it('is never cached, gets the browser-access header, passes the allowed headers and sends the body', async () => {
    const f = ok('{"id":"m"}');
    const { client } = setup(f as unknown as typeof fetch);
    const req = { service: 'anthropic', path: '/v1/messages', body: '{"a":1}', headers: { 'x-api-key': 'k', 'content-type': 'application/json' } };
    expect(await client.request(req)).toMatchObject({ ok: true, cached: false });
    expect(await client.request(req)).toMatchObject({ ok: true, cached: false });
    expect(f).toHaveBeenCalledTimes(2);
    expect(cacheRows()).toBe(0);
    const [, init] = f.mock.calls[0]!;
    expect(init).toMatchObject({ method: 'POST', body: '{"a":1}', headers: { 'x-api-key': 'k', 'content-type': 'application/json', 'anthropic-dangerous-direct-browser-access': 'true' } });
    expect(await client.request({ ...req, headers: { authorization: 'x' } })).toMatchObject({ ok: false, failure: { kind: 'refused' } });
  });
});

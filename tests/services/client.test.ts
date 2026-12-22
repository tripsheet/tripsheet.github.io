import type { Database } from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cacheKey, createServiceClient, type Clock, type ServiceRequest, type ServiceStore } from '../../src/services/client';
import { migrateVault } from '../../src/storage/vault';
import { runServiceCall } from '../../src/worker/service';
import { memoryDb } from '../helpers/memoryDb';

const T0 = Date.UTC(2026, 11, 19, 12, 0, 0);
const DAY = 24 * 3600 * 1000;

/** A clock that only moves when the test says so; sleeping tasks wake when time passes them. */
function fakeClock() {
  let t = T0;
  let timers: { at: number; wake: () => void }[] = [];
  const clock: Clock = {
    now: () => t,
    sleep: (ms, signal) => new Promise<void>((wake) => {
      const timer = { at: t + ms, wake };
      timers.push(timer);
      signal?.addEventListener('abort', () => { timers = timers.filter((x) => x !== timer); wake(); }, { once: true });
    }),
  };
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
  const raw = createServiceClient({ fetch: fetchFn, clock: fc.clock, online: () => opts.online ?? true, store: opts.store ?? storeOver(db) });
  fc.tick(5000);
  // Tests that do not care about the shape check pass an accepting one (NET-04 makes it required for cached services).
  const client = { request: (r: Omit<ServiceRequest, 'valid'> & { valid?: (t: string) => boolean }) => raw.request({ valid: () => true, ...r } as ServiceRequest) };
  return { ...fc, client, raw };
}

describe('NET-04, NET-02 main path', () => {
  it('a miss sends once with the policy options and stores the answer; the same request is a cache hit; a different one waits 1 s', async () => {
    const f = ok('{"name":"x"}');
    const { client, tick } = setup(f as unknown as typeof fetch);
    const a = await client.request({ service: 'osrm', path: '/reverse?lat=1&lon=2&format=json' });
    expect(a).toMatchObject({ ok: true, text: '{"name":"x"}', cached: false });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('https://router.project-osrm.org/reverse?lat=1&lon=2&format=json');
    expect(init).toMatchObject({ method: 'GET', referrerPolicy: 'strict-origin-when-cross-origin', credentials: 'omit', redirect: 'error', cache: 'no-store' });
    expect(db.selectObjects('SELECT key, service, request FROM service_cache')).toEqual([{ key: cacheKey('osrm', '/reverse?lat=1&lon=2&format=json'), service: 'osrm', request: '/reverse?lat=1&lon=2&format=json' }]);

    const b = await client.request({ service: 'osrm', path: '/reverse?lat=1&lon=2&format=json' });
    expect(b).toMatchObject({ ok: true, cached: true, text: '{"name":"x"}' });
    expect(f).toHaveBeenCalledTimes(1);

    // NET-02: the second, different request starts after the interval; the caller is told.
    const waits: number[] = [];
    const c = client.request({ service: 'osrm', path: '/reverse?lat=3&lon=4&format=json', onWait: (ms) => waits.push(ms) });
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
    const p = client.request({ service: 'osrm', path: '/route/v1/driving/1,2;3,4', valid: () => true, onWait: (ms) => waits.push(ms) });
    await settle();
    expect(waits).toEqual([1000]);
    expect(f).not.toHaveBeenCalled();
    fc.tick(1000);
    expect((await p).ok).toBe(true);
  });

  it('NET-04 two identical requests in flight share one fetch', async () => {
    const f = ok();
    const { client } = setup(f as unknown as typeof fetch);
    const [a, b] = await Promise.all([client.request({ service: 'osrm', path: '/search?q=a' }), client.request({ service: 'osrm', path: '/search?q=a' })]);
    expect(a.ok && b.ok).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('NET-01 refusals', () => {
  it.each([
    ['unknown service', { service: 'google', path: '/x' }, 'unknown-service'],
    ['path without a slash', { service: 'osrm', path: 'x' }, 'bad-request'],
    ['another origin by //', { service: 'osrm', path: '//evil.example/x' }, 'bad-request'],
    ['a full URL', { service: 'osrm', path: 'https://evil.example/x' }, 'bad-request'],
    ['a path that is too long', { service: 'osrm', path: `/${'a'.repeat(8000)}` }, 'bad-request'],
    ['a body on a GET service', { service: 'osrm', path: '/x', body: '{}' }, 'bad-request'],
    ['a header the policy does not allow', { service: 'osrm', path: '/x', headers: { 'x-api-key': 'k' } }, 'bad-request'],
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
    const f = ok('{"elements":[]}');
    const { client } = setup(f as unknown as typeof fetch);
    await client.request({ service: 'overpass', path: '/interpreter?data=a' });
    expect(budget()).toEqual([{ service: 'overpass', day, queries: 1, bytes: 15 }]);
    await client.request({ service: 'overpass', path: '/interpreter?data=a' });
    expect(budget()).toEqual([{ service: 'overpass', day, queries: 1, bytes: 15 }]);
    const bad = ok('busy', 429);
    const r = await setup(bad as unknown as typeof fetch).client.request({ service: 'overpass', path: '/interpreter?data=b' });
    expect(r).toMatchObject({ ok: false, failure: { kind: 'http', status: 429 } });
    expect(budget()).toEqual([{ service: 'overpass', day, queries: 2, bytes: 19 }]);
    expect(cacheRows()).toBe(1);
  });

  it('an expired Overpass row is not served, not even offline', async () => {
    const f = ok('{"elements":[]}');
    const { client } = setup(f as unknown as typeof fetch);
    await client.request({ service: 'overpass', path: '/interpreter?data=a' });
    expect(cacheRows()).toBe(1);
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
    expect(await setup(thrown as unknown as typeof fetch).client.request({ service: 'osrm', path: '/a' })).toMatchObject({ ok: false, failure: { kind: 'network' } });
    expect(await setup(ok('x', 500) as unknown as typeof fetch).client.request({ service: 'osrm', path: '/b' })).toMatchObject({ ok: false, failure: { kind: 'http', status: 500 } });
    const bad = await setup(ok('{"remark":"runtime error"}') as unknown as typeof fetch).client.request({ service: 'osrm', path: '/c', valid: () => false });
    expect(bad).toMatchObject({ ok: false, failure: { kind: 'bad-answer' } });
    expect(cacheRows()).toBe(0);
  });

  it('an answer over 4 MiB is bad-answer and is not stored', async () => {
    const big = 'a'.repeat(4 * 1024 * 1024 + 1);
    expect(await setup(ok(big) as unknown as typeof fetch).client.request({ service: 'osrm', path: '/big' })).toMatchObject({ ok: false, failure: { kind: 'bad-answer' } });
    expect(cacheRows()).toBe(0);
  });

  it('a request that does not end in the policy timeout is timeout, aborted, and not stored', async () => {
    let signal: AbortSignal | undefined;
    const hang = vi.fn((_u: unknown, init?: RequestInit) => { signal = init?.signal ?? undefined; return new Promise<Response>(() => {}); });
    const { client, tick } = setup(hang as unknown as typeof fetch);
    const p = client.request({ service: 'osrm', path: '/slow' });
    await settle();
    tick(20_000);
    expect(await p).toMatchObject({ ok: false, failure: { kind: 'timeout' } });
    expect(signal?.aborted).toBe(true);
    expect(cacheRows()).toBe(0);
  });

  it('storage failure on read: nothing is sent; a failing write still returns the answer', async () => {
    const f = ok();
    const broken: ServiceStore = { ...storeOver(db), get: async () => { throw new Error('closed'); } };
    expect(await setup(f as unknown as typeof fetch, { store: broken }).client.request({ service: 'osrm', path: '/a' })).toMatchObject({ ok: false, failure: { kind: 'storage' } });
    expect(f).not.toHaveBeenCalled();
    const noPut: ServiceStore = { ...storeOver(db), put: async () => { throw new Error('full'); } };
    expect(await setup(f as unknown as typeof fetch, { store: noPut }).client.request({ service: 'osrm', path: '/a' })).toMatchObject({ ok: true, cached: false });
  });

  it('failures carry a fixed message, never the server text', async () => {
    const r = await setup(ok('secret server text', 503) as unknown as typeof fetch).client.request({ service: 'osrm', path: '/a' });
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

describe('NET-02 lanes', () => {
  it('a request waits for the previous one of its service to end, even when the interval has passed, and is told at once', async () => {
    let finish!: () => void;
    const slow = vi.fn((_u: unknown, _i?: RequestInit) => new Promise<Response>((done) => { finish = () => done(new Response('{}')); }));
    const { client, tick } = setup(slow as unknown as typeof fetch);
    const first = client.request({ service: 'osrm', path: '/a' });
    await settle();
    const waits: number[] = [];
    const second = client.request({ service: 'osrm', path: '/b', onWait: (ms) => waits.push(ms) });
    await settle();
    expect(waits).toEqual([1000]); // told on joining a busy lane, with the least it must wait
    tick(5000);
    await settle();
    expect(slow).toHaveBeenCalledTimes(1); // the first has not ended
    finish();
    await first;
    await settle();
    expect(slow).toHaveBeenCalledTimes(2);
    finish();
    expect((await second).ok).toBe(true);
    expect(waits).toEqual([1000]); // told once
  });

  it('Anthropic requests are serialized too', async () => {
    let finish!: () => void;
    const slow = vi.fn((_u: unknown, _i?: RequestInit) => new Promise<Response>((done) => { finish = () => done(new Response('{}')); }));
    const { client } = setup(slow as unknown as typeof fetch);
    const req = { service: 'anthropic', path: '/v1/messages', body: '{}' };
    const a = client.request(req);
    await settle();
    const b = client.request(req);
    await settle();
    expect(slow).toHaveBeenCalledTimes(1);
    finish();
    await a;
    await settle();
    expect(slow).toHaveBeenCalledTimes(2);
    finish();
    expect((await b).ok).toBe(true);
  });
});

describe('NET-04 the caller\'s check', () => {
  it('a cached row that fails the caller\'s check is a miss and is fetched again', async () => {
    const f = ok('{"v":2}');
    const { client, tick } = setup(f as unknown as typeof fetch);
    runServiceCall(db, { type: 'serviceCachePut', key: cacheKey('osrm', '/a'), service: 'osrm', request: '/a', fetchedAt: T0, answer: '{"v":1}' });
    const r = await client.request({ service: 'osrm', path: '/a', valid: (t) => t.includes('"v":2') });
    expect(r).toMatchObject({ ok: true, cached: false, text: '{"v":2}' });
    expect(f).toHaveBeenCalledTimes(1);
    tick(0);
    expect(await client.request({ service: 'osrm', path: '/a', valid: (t) => t.includes('"v":2') })).toMatchObject({ cached: true });
  });

  it('a joiner on a shared fetch gets its own check and the same failure', async () => {
    const f = ok('{"v":1}');
    const a = setup(f as unknown as typeof fetch);
    const [x, y] = await Promise.all([
      a.client.request({ service: 'osrm', path: '/a' }),
      a.client.request({ service: 'osrm', path: '/a', valid: () => false }),
    ]);
    expect(x.ok).toBe(true);
    expect(y).toMatchObject({ ok: false, failure: { kind: 'bad-answer' } });
    expect(f).toHaveBeenCalledTimes(1);
    const g = vi.fn(async () => new Response('x', { status: 500 }));
    const b = setup(g as unknown as typeof fetch);
    const [p, q] = await Promise.all([b.client.request({ service: 'osrm', path: '/z' }), b.client.request({ service: 'osrm', path: '/z' })]);
    expect([p, q].map((r) => (r.ok ? 'ok' : r.failure.kind))).toEqual(['http', 'http']);
    expect(g).toHaveBeenCalledTimes(1);
  });

  it('a cached service refuses a request with no check; Anthropic does not need one', async () => {
    const f = ok();
    const { raw } = setup(f as unknown as typeof fetch);
    expect(await raw.request({ service: 'osrm', path: '/a' } as ServiceRequest)).toMatchObject({ ok: false, failure: { kind: 'refused', reason: 'bad-request' } });
    expect(f).not.toHaveBeenCalled();
    expect((await raw.request({ service: 'anthropic', path: '/v1/messages', body: '{}' })).ok).toBe(true);
  });
});

describe('NET-04 answer size and the timer', () => {
  const streamOf = (chunks: Uint8Array[], headers: Record<string, string> = {}) => {
    let read = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { if (read < chunks.length) { c.enqueue(chunks[read++]!); } else c.close(); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }); // pull only when the client reads
    return { res: new Response(body, { status: 200, headers }), chunksRead: () => read, cancelled: () => cancelled };
  };
  const MIB = 1024 * 1024;

  it('a stream past 4 MiB is cancelled early, is bad-answer, and only the bytes received are counted', async () => {
    const s = streamOf([new Uint8Array(3 * MIB).fill(97), new Uint8Array(2 * MIB).fill(97), new Uint8Array(MIB).fill(97)]);
    const f = vi.fn(async () => s.res);
    const r = await setup(f as unknown as typeof fetch).client.request({ service: 'overpass', path: '/interpreter?data=big' });
    expect(r).toMatchObject({ ok: false, failure: { kind: 'bad-answer' } });
    expect(s.cancelled()).toBe(true);
    expect(s.chunksRead()).toBeLessThan(3);
    expect(budget()).toEqual([{ service: 'overpass', day: '2026-12-19', queries: 1, bytes: 5 * MIB }]);
    expect(cacheRows()).toBe(0);
  });

  it('Content-Length over the cap is refused without reading the body', async () => {
    const s = streamOf([new Uint8Array(10)], { 'content-length': String(5 * MIB) });
    const f = vi.fn(async () => s.res);
    expect(await setup(f as unknown as typeof fetch).client.request({ service: 'osrm', path: '/big' })).toMatchObject({ ok: false, failure: { kind: 'bad-answer' } });
    expect(s.chunksRead()).toBe(0);
    expect(cacheRows()).toBe(0);
  });

  it('a normal streamed answer is joined and returned', async () => {
    const s = streamOf([new TextEncoder().encode('{"a":'), new TextEncoder().encode('1}')]);
    const f = vi.fn(async () => s.res);
    expect(await setup(f as unknown as typeof fetch).client.request({ service: 'osrm', path: '/s' })).toMatchObject({ ok: true, text: '{"a":1}' });
  });

  it('the timeout timer is cleared once the fetch settles', async () => {
    const fc = setup(ok() as unknown as typeof fetch);
    await fc.client.request({ service: 'osrm', path: '/a' });
    expect(fc.pending()).toBe(0);
  });
});

describe('NET-04 a policy keep', () => {
  it('the check, the cache and a sharing caller see only the kept part; a keep that gives null or throws is a bad answer and caches nothing', async () => {
    const { POLICIES } = await import('../../src/services/policies');
    const orig = POLICIES['osrm']!;
    const seen: string[] = [];
    try {
      (POLICIES as Record<string, unknown>)['osrm'] = { ...orig, keep: (t: string) => (t === 'bad' ? null : t === 'boom' ? (() => { throw new Error('x'); })() : t.slice(0, 2)) };
      const f = ok('abcdef');
      const { client } = setup(f as unknown as typeof fetch);
      const [a, b] = await Promise.all([1, 2].map(() => client.request({ service: 'osrm', path: '/route/v1/driving/1,2;3,4', valid: (t) => { seen.push(t); return true; } })));
      expect(a).toMatchObject({ ok: true, text: 'ab' });
      expect(b).toMatchObject({ ok: true, text: 'ab' });
      expect(new Set(seen)).toEqual(new Set(['ab']));
      expect(db.selectValue('SELECT answer FROM service_cache')).toBe('ab');
      for (const body of ['bad', 'boom']) {
        const { client: c2 } = setup(ok(body) as unknown as typeof fetch);
        expect(await c2.request({ service: 'osrm', path: `/route/v1/driving/${body}`, valid: () => true })).toMatchObject({ ok: false, failure: { kind: 'bad-answer' } });
      }
      expect(db.selectValue('SELECT count(*) FROM service_cache')).toBe(1);
    } finally { (POLICIES as Record<string, unknown>)['osrm'] = orig; }
  });
});

// The shared client for every external service (design 0055; NET-01 to NET-05). Pure of the browser: the network, the clock, the
// online flag and the vault come in as arguments, so Node tests run it with a fake clock and a fake fetch.
import { Sha256 } from '../storage/sha256';
import { MAX_ANSWER_BYTES, MAX_PART_BYTES, MAX_REQUEST_PATH } from './limits';
import { POLICIES, type ServicePolicy } from './policies';

interface RequestBase {
  /** Path and query, appended to the policy's base URL. */
  path: string;
  /** POST services only. */
  body?: string;
  /** Only names the policy allows. */
  headers?: Record<string, string>;
  /**
   * Told once, with a lower bound of the wait in ms, when the request joins a busy lane or must sleep for the interval (NET-02).
   * It can be 0: the wait for the requests ahead is not known.
   */
  onWait?: (ms: number) => void;
}
type Check = (text: string) => boolean;
/**
 * `valid` is the consumer's shape check; false means the text is not an answer. It is required for a service whose answers are
 * cached (NET-04) and runs on every answer this request gets: fetched, cached or shared.
 */
export type ServiceRequest =
  | (RequestBase & { /** A policy id; anything else is refused. */ service: string; valid: Check })
  | (RequestBase & { service: 'anthropic'; valid?: Check });

/** NET-05: one typed failure, each with a fixed plain-English message. */
export type ServiceFailure = { message: string } & (
  | { kind: 'refused'; reason: 'unknown-service' | 'bad-request' }
  | { kind: 'over-budget'; reason: 'queries' | 'bytes'; limit: number; resumesAt: number }
  | { kind: 'offline' } | { kind: 'network' } | { kind: 'timeout' }
  | { kind: 'http'; status: number } | { kind: 'bad-answer' } | { kind: 'storage' });
export type ServiceResult =
  | { ok: true; text: string; cached: boolean; fetchedAt: number }
  | { ok: false; failure: ServiceFailure };

/** NET-06: a file of a store, whole (at most 4 MiB) or the bytes from `start` up to, not including, `end`. */
export interface PartRequest { service: string; path: string; range?: { start: number; end: number } }
export type PartResult = { ok: true; bytes: Uint8Array } | { ok: false; failure: ServiceFailure };

/** `sleep` ends early, and quietly, when `signal` aborts, so a finished request leaves no timer behind. */
export interface Clock { now(): number; sleep(ms: number, signal?: AbortSignal): Promise<void> }
/** The vault, through the storage worker. */
export interface ServiceStore {
  get(key: string): Promise<{ answer: string; fetchedAt: number } | null>;
  put(e: { key: string; service: string; request: string; fetchedAt: number; answer: string }): Promise<void>;
  reserve(service: string, day: string, maxQueries: number, maxBytes: number): Promise<'ok' | 'queries' | 'bytes'>;
  spend(service: string, day: string, bytes: number): Promise<void>;
}
export interface ServiceClientDeps { fetch: typeof fetch; clock: Clock; online: () => boolean; store: ServiceStore }

const DAY_MS = 24 * 3600 * 1000;

const MESSAGES = {
  unknown: 'This service is not one Tripsheet may call.',
  badRequest: 'This request is not allowed.',
  offline: 'You are offline. Try again when you are back online.',
  network: 'The service could not be reached.',
  timeout: 'The service did not answer in time.',
  http: 'The service answered with an error.',
  badAnswer: 'The service gave an answer Tripsheet cannot use.',
  storage: 'Saved data could not be read, so nothing was sent.',
} as const;

/** NET-04: the cache key, the SHA-256 hex of `<service> <path>` (design 0004). */
export function cacheKey(service: string, path: string): string {
  const h = new Sha256();
  h.update(new TextEncoder().encode(`${service} ${path}`));
  return h.hex();
}

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const fail = (failure: ServiceFailure): { ok: false; failure: ServiceFailure } => ({ ok: false, failure });

export function createServiceClient(deps: ServiceClientDeps): { request(r: ServiceRequest): Promise<ServiceResult>; part(r: PartRequest): Promise<PartResult> } {
  const { clock, store } = deps;
  const createdAt = clock.now();
  const lanes = new Map<string, { tail: Promise<void>; lastStart: number; busy: number }>();
  const inFlight = new Map<string, Promise<ServiceResult>>();

  /** NET-01: the URL to send, or null when the request is refused. The same URL is the one fetched. */
  function allowed(p: ServicePolicy, r: ServiceRequest): string | null {
    if (p.parts !== undefined) return null; // NET-06: read with `part` only
    return urlOf(p, r) === null || !shaped(p, r) ? null : urlOf(p, r);
  }

  function urlOf(p: ServicePolicy, r: { path: string }): string | null {
    if (typeof r.path !== 'string' || !r.path.startsWith('/') || r.path.startsWith('//') || r.path.includes('\\') || r.path.length > MAX_REQUEST_PATH) return null;
    let href: string;
    try {
      const base = new URL(p.base);
      const u = new URL(p.base + r.path);
      if (u.origin !== base.origin || !u.pathname.startsWith(base.pathname)) return null;
      href = u.href;
    } catch { return null; }
    return href;
  }

  function shaped(p: ServicePolicy, r: ServiceRequest): boolean {
    if (p.cacheMs !== null && typeof r.valid !== 'function') return false;
    if (p.method === 'GET' && r.body !== undefined) return false;
    if (r.body !== undefined && typeof r.body !== 'string') return false;
    for (const name of Object.keys(r.headers ?? {})) if (!p.allowHeaders.includes(name.toLowerCase())) return false;
    return true;
  }

  /** NET-02: one lane per service for the whole app; the first slot opens one interval after the client was created. */
  async function inLane<T>(p: ServicePolicy, onWait: ((ms: number) => void) | undefined, run: () => Promise<T>): Promise<T> {
    let lane = lanes.get(p.id);
    if (!lane) { lane = { tail: Promise.resolve(), lastStart: createdAt, busy: 0 }; lanes.set(p.id, lane); }
    let told = false;
    const tell = (ms: number): void => {
      if (told) return;
      told = true;
      try { onWait?.(ms); } catch { /* a caller's callback must not stop the request */ }
    };
    // A request behind others learns it at once, with the least it must wait: the requests ahead are not counted.
    if (lane.busy > 0) tell(Math.max(0, lane.lastStart + p.intervalMs - clock.now()));
    lane.busy++;
    const prev = lane.tail;
    let release!: () => void;
    lane.tail = new Promise<void>((done) => { release = done; });
    await prev;
    try {
      const wait = lane.lastStart + p.intervalMs - clock.now();
      if (wait > 0) {
        tell(wait);
        await clock.sleep(wait);
      }
      lane.lastStart = clock.now();
      return await run();
    } finally { lane.busy--; release(); }
  }

  /** What `send` read: the bytes received, and whether the answer was too large (then only the part read is counted). */
  interface Sent { status: number; bytes: Uint8Array; received: number; tooLarge: boolean }

  /** Reads the body with a running count; stops past the cap, or at once when Content-Length already says so. */
  async function readBody(res: Response, cap: number): Promise<{ bytes: Uint8Array; received: number; tooLarge: boolean }> {
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > cap) { await res.body?.cancel().catch(() => {}); return { bytes: new Uint8Array(0), received: 0, tooLarge: true }; }
    if (!res.body) { // no stream to count: read it whole
      const all = new Uint8Array(await res.arrayBuffer());
      return { bytes: all, received: all.length, tooLarge: all.length > cap };
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
      if (total > cap) { await reader.cancel().catch(() => {}); return { bytes: new Uint8Array(0), received: total, tooLarge: true }; }
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { bytes.set(c, at); at += c.length; }
    return { bytes, received: total, tooLarge: false };
  }

  /** NET-01, NET-05: send, bounded by the policy's timeout; the timer is cleared once the fetch settles. */
  async function send(p: ServicePolicy, r: Pick<RequestBase, 'headers' | 'body'>, url: string, cap = MAX_ANSWER_BYTES): Promise<Sent | { ok: false; failure: ServiceFailure }> {
    const controller = new AbortController();
    const settled = new AbortController();
    const headers: Record<string, string> = { ...(r.headers ?? {}), ...p.addHeaders };
    const work = (async (): Promise<Sent | { ok: false; failure: ServiceFailure }> => {
      try {
        const res = await deps.fetch(url, {
          method: p.method, headers, ...(r.body !== undefined ? { body: r.body } : {}), signal: controller.signal,
          referrerPolicy: 'strict-origin-when-cross-origin', credentials: 'omit', redirect: 'error', cache: 'no-store',
        });
        return { status: res.status, ...(await readBody(res, cap)) };
      } catch { return fail({ kind: 'network', message: MESSAGES.network }); }
    })();
    const timeout = clock.sleep(p.timeoutMs, settled.signal).then(() => {
      if (!settled.signal.aborted) controller.abort();
      return fail({ kind: 'timeout', message: MESSAGES.timeout });
    });
    try { return await Promise.race([work, timeout]); } finally { settled.abort(); }
  }

  /** NET-04: the caller's own shape check; a check that throws is a failed check. */
  const passes = (r: ServiceRequest, text: string): boolean => {
    try { return r.valid === undefined || r.valid(text); } catch { return false; }
  };

  async function fetchOne(p: ServicePolicy, r: ServiceRequest, url: string, key: string | null): Promise<ServiceResult> {
    if (!deps.online()) return fail({ kind: 'offline', message: MESSAGES.offline });
    const day = utcDay(clock.now());
    if (p.budget) { // NET-03: a query counts once reserved, whatever its outcome
      let verdict: 'ok' | 'queries' | 'bytes';
      try { verdict = await store.reserve(p.id, day, p.budget.queries, p.budget.bytes); } catch { return fail({ kind: 'storage', message: MESSAGES.storage }); }
      if (verdict !== 'ok') {
        const limit = verdict === 'queries' ? p.budget.queries : p.budget.bytes;
        const what = verdict === 'queries' ? `${limit} requests` : `${limit / 1_000_000} MB of data`;
        return fail({ kind: 'over-budget', reason: verdict, limit, resumesAt: (Math.floor(clock.now() / DAY_MS) + 1) * DAY_MS,
          message: `Today's ${p.label} limit (${what}) is used up. It resets at midnight UTC.` });
      }
    }
    const sent = await inLane(p, r.onWait, () => send(p, r, url));
    if ('ok' in sent) return sent;
    const fetchedAt = clock.now();
    if (p.budget) await store.spend(p.id, day, sent.received).catch(() => { /* the answer is still returned */ });
    if (sent.status < 200 || sent.status > 299) return fail({ kind: 'http', status: sent.status, message: MESSAGES.http });
    if (sent.tooLarge) return fail({ kind: 'bad-answer', message: MESSAGES.badAnswer });
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(sent.bytes);
    } catch { return fail({ kind: 'bad-answer', message: MESSAGES.badAnswer }); }
    if (p.keep) { // NET-04: only the kept part goes on; the full answer is never checked, stored or returned
      try {
        const kept = p.keep(text);
        if (kept === null) return fail({ kind: 'bad-answer', message: MESSAGES.badAnswer });
        text = kept;
      } catch { return fail({ kind: 'bad-answer', message: MESSAGES.badAnswer }); }
    }
    if (!passes(r, text)) return fail({ kind: 'bad-answer', message: MESSAGES.badAnswer });
    if (key !== null) await store.put({ key, service: p.id, request: r.path, fetchedAt, answer: text }).catch(() => { /* the answer is still returned */ });
    return { ok: true, text, cached: false, fetchedAt };
  }

  async function request(r: ServiceRequest): Promise<ServiceResult> {
    const p = typeof r?.service === 'string' && Object.hasOwn(POLICIES, r.service) ? POLICIES[r.service]! : undefined;
    if (!p) return fail({ kind: 'refused', reason: 'unknown-service', message: MESSAGES.unknown });
    const url = allowed(p, r);
    if (url === null) return fail({ kind: 'refused', reason: 'bad-request', message: MESSAGES.badRequest });
    const key = p.method === 'GET' && p.cacheMs !== null ? cacheKey(p.id, r.path) : null;
    if (key !== null) {
      let hit: { answer: string; fetchedAt: number } | null;
      try { hit = await store.get(key); } catch { return fail({ kind: 'storage', message: MESSAGES.storage }); }
      // A row that fails this caller's check is treated as a miss and fetched again (NET-04).
      if (hit && clock.now() - hit.fetchedAt < p.cacheMs! && passes(r, hit.answer)) return { ok: true, text: hit.answer, cached: true, fetchedAt: hit.fetchedAt };
      const shared = inFlight.get(key);
      // A joiner gets the same failure, and its own check on the same text.
      if (shared) return shared.then((res) => (res.ok && !passes(r, res.text) ? fail({ kind: 'bad-answer', message: MESSAGES.badAnswer }) : res));
      const running = fetchOne(p, r, url, key).finally(() => { inFlight.delete(key); });
      inFlight.set(key, running);
      return running;
    }
    return fetchOne(p, r, url, null);
  }

  /** NET-06: the running and waiting requests of each file store. */
  const slots = new Map<string, { free: number; queue: (() => void)[] }>();
  async function part(r: PartRequest): Promise<PartResult> {
    const p = typeof r?.service === 'string' && Object.hasOwn(POLICIES, r.service) ? POLICIES[r.service]! : undefined;
    if (!p) return fail({ kind: 'refused', reason: 'unknown-service', message: MESSAGES.unknown });
    const url = p.parts === undefined ? null : urlOf(p, r), g = r.range;
    const size = g ? g.end - g.start : MAX_ANSWER_BYTES;
    if (url === null || p.parts === undefined || (g && !(Number.isSafeInteger(g.start) && Number.isSafeInteger(g.end) && g.start >= 0 && size > 0 && size <= MAX_PART_BYTES))) return fail({ kind: 'refused', reason: 'bad-request', message: MESSAGES.badRequest });
    let s = slots.get(p.id);
    if (!s) { s = { free: p.parts, queue: [] }; slots.set(p.id, s); }
    const mine = s;
    if (mine.free > 0) mine.free--; else await new Promise<void>((go) => mine.queue.push(go)); // a finished request hands its slot on
    try {
      if (!deps.online()) return fail({ kind: 'offline', message: MESSAGES.offline });
      const sent = await send(p, g ? { headers: { Range: `bytes=${g.start}-${g.end - 1}` } } : {}, url, size);
      if ('ok' in sent) return sent;
      if (sent.status < 200 || sent.status > 299) return fail({ kind: 'http', status: sent.status, message: MESSAGES.http });
      // A server that ignores the range would send the whole file: only exactly the part asked for is an answer.
      if (sent.tooLarge || (g && (sent.status !== 206 || sent.received !== size))) return fail({ kind: 'bad-answer', message: MESSAGES.badAnswer });
      return { ok: true, bytes: sent.bytes };
    } finally { const next = mine.queue.shift(); if (next) next(); else mine.free++; }
  }

  return { part: async (r) => { try { return await part(r); } catch { return fail({ kind: 'network', message: MESSAGES.network }); } }, request: async (r) => { try { return await request(r); } catch { return fail({ kind: 'network', message: MESSAGES.network }); } } };
}

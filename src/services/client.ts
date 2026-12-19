// The shared client for every external service (design 0055; NET-01 to NET-05). Pure of the browser: the network, the clock, the
// online flag and the vault come in as arguments, so Node tests run it with a fake clock and a fake fetch.
import { Sha256 } from '../storage/sha256';
import { POLICIES, type ServicePolicy } from './policies';

export interface ServiceRequest {
  /** A policy id; anything else is refused. */
  service: string;
  /** Path and query, appended to the policy's base URL. */
  path: string;
  /** POST services only. */
  body?: string;
  /** Only names the policy allows. */
  headers?: Record<string, string>;
  /** The consumer's shape check; false means the text is not an answer. */
  valid?: (text: string) => boolean;
  /** Told once, with the wait in ms, when the request must queue (NET-02). */
  onWait?: (ms: number) => void;
}

/** NET-05: one typed failure, each with a fixed plain-English message. */
export type ServiceFailure = { message: string } & (
  | { kind: 'refused'; reason: 'unknown-service' | 'bad-request' }
  | { kind: 'over-budget'; reason: 'queries' | 'bytes'; limit: number; resumesAt: number }
  | { kind: 'offline' } | { kind: 'network' } | { kind: 'timeout' }
  | { kind: 'http'; status: number } | { kind: 'bad-answer' } | { kind: 'storage' });
export type ServiceResult =
  | { ok: true; text: string; cached: boolean; fetchedAt: number }
  | { ok: false; failure: ServiceFailure };

export interface Clock { now(): number; sleep(ms: number): Promise<void> }
/** The vault, through the storage worker. */
export interface ServiceStore {
  get(key: string): Promise<{ answer: string; fetchedAt: number } | null>;
  put(e: { key: string; service: string; request: string; fetchedAt: number; answer: string }): Promise<void>;
  reserve(service: string, day: string, maxQueries: number, maxBytes: number): Promise<'ok' | 'queries' | 'bytes'>;
  spend(service: string, day: string, bytes: number): Promise<void>;
}
export interface ServiceClientDeps { fetch: typeof fetch; clock: Clock; online: () => boolean; store: ServiceStore }

const MAX_PATH = 8000;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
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
const fail = (failure: ServiceFailure): ServiceResult => ({ ok: false, failure });

export function createServiceClient(deps: ServiceClientDeps): { request(r: ServiceRequest): Promise<ServiceResult> } {
  const { clock, store } = deps;
  const createdAt = clock.now();
  const lanes = new Map<string, { tail: Promise<void>; lastStart: number }>();
  const inFlight = new Map<string, Promise<ServiceResult>>();

  /** NET-01: the refusal check; true when the request is allowed. */
  function allowed(p: ServicePolicy, r: ServiceRequest): boolean {
    if (typeof r.path !== 'string' || !r.path.startsWith('/') || r.path.length > MAX_PATH) return false;
    try {
      if (new URL(r.path, p.base).origin !== new URL(p.base).origin) return false;
    } catch { return false; }
    if (p.method === 'GET' && r.body !== undefined) return false;
    if (r.body !== undefined && typeof r.body !== 'string') return false;
    for (const name of Object.keys(r.headers ?? {})) if (!p.allowHeaders.includes(name.toLowerCase())) return false;
    return true;
  }

  /** NET-02: one lane per service for the whole app; the first slot opens one interval after the client was created. */
  async function inLane<T>(p: ServicePolicy, onWait: ((ms: number) => void) | undefined, run: () => Promise<T>): Promise<T> {
    if (p.intervalMs === 0) return run();
    let lane = lanes.get(p.id);
    if (!lane) { lane = { tail: Promise.resolve(), lastStart: createdAt }; lanes.set(p.id, lane); }
    const prev = lane.tail;
    let release!: () => void;
    lane.tail = new Promise<void>((done) => { release = done; });
    await prev;
    try {
      const wait = lane.lastStart + p.intervalMs - clock.now();
      if (wait > 0) {
        try { onWait?.(wait); } catch { /* a caller's callback must not stop the request */ }
        await clock.sleep(wait);
      }
      lane.lastStart = clock.now();
      return await run();
    } finally { release(); }
  }

  /** NET-01, NET-05: send, bounded by the policy's timeout. */
  async function send(p: ServicePolicy, r: ServiceRequest): Promise<{ status: number; bytes: Uint8Array } | ServiceResult> {
    const controller = new AbortController();
    const headers: Record<string, string> = { ...(r.headers ?? {}), ...p.addHeaders };
    const work = (async (): Promise<{ status: number; bytes: Uint8Array } | ServiceResult> => {
      try {
        const res = await deps.fetch(p.base + r.path, {
          method: p.method, headers, ...(r.body !== undefined ? { body: r.body } : {}), signal: controller.signal,
          referrerPolicy: 'strict-origin-when-cross-origin', credentials: 'omit', redirect: 'error', cache: 'no-store',
        });
        return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
      } catch { return fail({ kind: 'network', message: MESSAGES.network }); }
    })();
    const timeout = clock.sleep(p.timeoutMs).then((): ServiceResult => { controller.abort(); return fail({ kind: 'timeout', message: MESSAGES.timeout }); });
    return Promise.race([work, timeout]);
  }

  async function fetchOne(p: ServicePolicy, r: ServiceRequest, key: string | null): Promise<ServiceResult> {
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
    const sent = await inLane(p, r.onWait, () => send(p, r));
    if ('ok' in sent) return sent;
    const fetchedAt = clock.now();
    if (p.budget) await store.spend(p.id, day, sent.bytes.length).catch(() => { /* the answer is still returned */ });
    if (sent.status < 200 || sent.status > 299) return fail({ kind: 'http', status: sent.status, message: MESSAGES.http });
    if (sent.bytes.length > MAX_ANSWER_BYTES) return fail({ kind: 'bad-answer', message: MESSAGES.badAnswer });
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(sent.bytes);
      if (r.valid && !r.valid(text)) return fail({ kind: 'bad-answer', message: MESSAGES.badAnswer });
    } catch { return fail({ kind: 'bad-answer', message: MESSAGES.badAnswer }); }
    if (key !== null) await store.put({ key, service: p.id, request: r.path, fetchedAt, answer: text }).catch(() => { /* the answer is still returned */ });
    return { ok: true, text, cached: false, fetchedAt };
  }

  async function request(r: ServiceRequest): Promise<ServiceResult> {
    const p = typeof r?.service === 'string' && Object.hasOwn(POLICIES, r.service) ? POLICIES[r.service]! : undefined;
    if (!p) return fail({ kind: 'refused', reason: 'unknown-service', message: MESSAGES.unknown });
    if (!allowed(p, r)) return fail({ kind: 'refused', reason: 'bad-request', message: MESSAGES.badRequest });
    const key = p.method === 'GET' && p.cacheMs !== null ? cacheKey(p.id, r.path) : null;
    if (key !== null) {
      let hit: { answer: string; fetchedAt: number } | null;
      try { hit = await store.get(key); } catch { return fail({ kind: 'storage', message: MESSAGES.storage }); }
      if (hit && clock.now() - hit.fetchedAt < p.cacheMs!) return { ok: true, text: hit.answer, cached: true, fetchedAt: hit.fetchedAt };
      const shared = inFlight.get(key);
      if (shared) return shared;
      const running = fetchOne(p, r, key).finally(() => { inFlight.delete(key); });
      inFlight.set(key, running);
      return running;
    }
    return fetchOne(p, r, null);
  }

  return { request: async (r) => { try { return await request(r); } catch { return fail({ kind: 'network', message: MESSAGES.network }); } } };
}

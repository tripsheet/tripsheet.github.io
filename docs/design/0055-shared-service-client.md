# 0055 — Shared external-service client

Issue #261 (feature), the first task of phase 4 (ROADMAP). Decisions read: D-06, D-10, D-12, D-14,
D-15, D-22, D-31, D-48, D-64, D-74. Rules: NET-01 to NET-05 (new family); STO-05 (changed: schema
6, two tables not exported); DIST-06, DIST-09, LOC-04 (c), LOC-06 (read, unchanged). Vault schema
5 to 6. No pipeline change, so `PIPELINE_VERSION` stays. No new dependency, no CSP host, nothing
the user sees.

## 1. Context

Every phase 4 feature calls a service on the internet: road distance on request (#19, DIST-09),
city and neighborhood names for the IRS log (LOC-06), gas stations per tile (LOC-04 c), venue
lookup and the assistant (D-06). docs/ARCHITECTURE.md already says all of them go through one
client in src/services with a per-service rate limiter and a cache in the vault. This note
defines that client. No feature uses it yet; each lands with its own issue and adds its host to
the CSP then (CLAUDE.md, hard rule 6).

Earlier notes fixed pieces of it:

- Design 0004, 4 and 5.7 (DIST-09): cache key = SHA-256 of `service + " " + path and query`; only
  successful answers cached; 1 request per second; 20 s timeout; the origin as Referer to
  identify the app, since a page cannot set User-Agent.
- Design 0005, 4 and 5 (LOC-04 c): one Overpass answer per 0.1° tile, cached with its fetch date,
  within the daily budget.
- Design 0020, 1: cache tables come "in a later migration"; the storage worker never does network
  I/O (tests/worker/noNetwork.test.ts).

v1: osrm.py kept a persistent route cache and a request budget; with the budget used up it sent
nothing (docs/spec/V1_TRACE.md:120, `test_osrm::test_budget_exhausted_skips_network_call`; backlog
T1.3 and T7.1, LEGACY_MAP.md:73, 196). v1 was a server with threads, so it also needed a
thread-safe cache; one tab here needs none (design 0020). The v1 repository was not reachable in
this session, so these references come from V1_TRACE and design 0004.

## 2. Goal and non-goals

Goal: one client, one call per request. For each service it enforces that service's policy: app
identification, a rate limit for the whole app, a daily budget where the policy has one, and a
vault cache, so the same question is not sent twice. A caller always gets either an answer or a
typed failure it can show.

Non-goals:

- No consumer: no routing, geocoding, Overpass query or assistant; no CSP host.
- No retries, no background or bulk work (D-22). A request is sent only when a feature asks.
- Map tiles stay outside (D-14). The service worker stays as it is (STO-14).
- No UI. Cleanup of the cache and its place in backups: see 4.3 and section 8.
- Storing the user's Anthropic key is the assistant's task (D-31 asks to reconsider a custom
  domain first). The client only passes a key the caller gives it.

## 3. Rules

New family **NET — External services**, stated in RULES.md:

- **NET-01** Policies. Only src/services and the service worker name a network API (a test scans
  src). One policy per service (table in 5.1). Unknown service, a path off the policy's origin,
  a body on a GET service, or a header the policy does not allow: refused, nothing sent.
- **NET-02** Rate limit. One queue per service for the whole app; requests of a service run one
  at a time, at least the interval apart; the caller is told when it waits.
- **NET-03** Daily budget (Overpass). Counted in the vault per UTC day; over it, refused with a
  reason.
- **NET-04** Cache. Key, lifetime per service, success only, never Anthropic; not exported.
- **NET-05** Typed failures; nothing cached from them.

STO-05 changed: schema 6; `service_cache` and `service_budget` are not exported.

## 4. Data

### 4.1 Vault, migration 6 (STO-04)

```sql
CREATE TABLE service_cache (
  key        TEXT    PRIMARY KEY CHECK (length(key) = 64),  -- SHA-256 hex, NET-04
  service    TEXT    NOT NULL,
  request    TEXT    NOT NULL,   -- the path and query sent: what left the browser
  fetched_at INTEGER NOT NULL,   -- epoch ms UTC
  answer     TEXT    NOT NULL    -- the response body as received
) STRICT;
CREATE TABLE service_budget (
  service TEXT    NOT NULL,
  day     TEXT    NOT NULL,      -- UTC date, YYYY-MM-DD
  queries INTEGER NOT NULL,
  bytes   INTEGER NOT NULL,
  PRIMARY KEY (service, day)
) STRICT;
```

No change triggers (STO-08): a cached answer is not a user change, so it never sets the export
reminder.

### 4.2 Core

Nothing. src/core stays pure; a consumer's pure code builds the request path and reads the
answer text.

### 4.3 Export, import, cleanup

- Not in the vault export or the backup (STO-05, STO-07). Reasons: the cache is not the user's
  data and can be fetched again; the export stays small; and an imported cache would let a file
  supply "service answers" that later turn into miles (DIST-09) — a path for untrusted input
  into tax figures.
- Vault import and restore leave both tables alone: D-48 replaces answers, settings and raw
  sources (vaultFile.ts:337, backup.ts:144 delete only those).
- No Advanced cleanup action now (STO-15): nothing is cached until a consumer exists. Whether
  removals should also clear it is Q1.

## 5. Algorithm

### 5.1 Policies (src/services/policies.ts)

| Service id | Base URL | Method | Interval | Daily budget | Cache lifetime | Timeout |
| --- | --- | --- | --- | --- | --- | --- |
| `nominatim` | https://nominatim.openstreetmap.org | GET | 1 s | none | forever | 20 s |
| `overpass` | https://overpass-api.de/api | GET | 1 s | 100 queries, 10 MB | 180 days | 60 s |
| `osrm` | https://router.project-osrm.org | GET | 1 s | none | forever | 20 s |
| `anthropic` | https://api.anthropic.com | POST | none | none | never cached | 120 s |

- Identification: every request is sent with `referrerPolicy: 'strict-origin-when-cross-origin'`,
  so the server sees `https://tripsheet.github.io/` (Nominatim and Overpass ask the app to
  identify itself; a page cannot set User-Agent). Also `credentials: 'omit'`,
  `redirect: 'error'`, `cache: 'no-store'` (the vault is the only cache).
- Allowed caller headers: none for the OSM services; `x-api-key`, `anthropic-version` and
  `content-type` for Anthropic. The client adds `anthropic-dangerous-direct-browser-access: true`.
- Lifetimes: an IRS log name and an accepted road route must never change on their own, and
  DIST-09 reads the stored answer again on every recompute (design 0004), so Nominatim and OSRM
  keep forever. Gas stations open and close, so an Overpass tile is fetched again when asked
  after 180 days (a starting value). Assistant answers are conversations, not lookups: never
  cached, and the user's data in prompts is not kept.
- Overpass numbers are ARCHITECTURE's (the wiki could not be reached from this session; these
  are the stricter figures already agreed). The OSRM host may change with #19 (design 0004, 5.8).
- Nominatim's 1 per second applies to the whole application, all users together. A browser can
  only hold its own share; at Tripsheet's few users that is within policy.

### 5.2 Interface (src/services/client.ts)

```ts
interface ServiceRequest {
  service: string;                      // a policy id; anything else is refused
  path: string;                         // path and query, appended to the policy's base URL
  body?: string;                        // POST services only
  headers?: Record<string, string>;     // only names the policy allows
  valid: (text: string) => boolean;     // the consumer's shape check; required when the service caches (optional for anthropic); runs on fetched, cached and shared answers
  onWait?: (ms: number) => void;        // told once, before waiting, with a lower bound in ms (0 when unknown)
}
type ServiceResult =
  | { ok: true; text: string; cached: boolean; fetchedAt: number }
  | { ok: false; failure: ServiceFailure };
type ServiceFailure = { message: string } & (
  | { kind: 'refused'; reason: 'unknown-service' | 'bad-request' }
  | { kind: 'over-budget'; reason: 'queries' | 'bytes'; limit: number; resumesAt: number }
  | { kind: 'offline' } | { kind: 'network' } | { kind: 'timeout' }
  | { kind: 'http'; status: number } | { kind: 'bad-answer' } | { kind: 'storage' });

interface Clock { now(): number; sleep(ms: number, signal?: AbortSignal): Promise<void> }  // sleep ends quietly on abort, so the timeout timer is cleared
interface ServiceStore {                // the vault, through the storage worker
  get(key: string): Promise<{ answer: string; fetchedAt: number } | null>;
  put(e: { key: string; service: string; request: string; fetchedAt: number; answer: string }): Promise<void>;
  reserve(service: string, day: string, maxQueries: number, maxBytes: number): Promise<'ok' | 'queries' | 'bytes'>;
  spend(service: string, day: string, bytes: number): Promise<void>;
}
function createServiceClient(deps: { fetch: typeof fetch; clock: Clock; online: () => boolean; store: ServiceStore }):
  { request(r: ServiceRequest): Promise<ServiceResult> };
```

`request` never throws. Every `message` is a fixed plain-English text, never the server's.
src/services/index.ts creates the one instance for the app, with `window.fetch`, `Date.now`
and `setTimeout`, `navigator.onLine`, and the storage worker as the store. Features import only
that instance, so limits are per app, not per caller. Tests build their own with a fake clock,
a fake fetch and a store over a `:memory:` vault: no real waits.

### 5.3 One request, in order

1. Refuse (NET-01): no policy; path not starting with `/` (or starting `//`, or holding a backslash), longer than
   8,000 characters, or `base + path` with another origin or outside the base path (that URL is the one
   fetched); no `valid` for a cached service; a body on GET; a header not allowed.
2. Cache (GET services): key = SHA-256 hex of `<service> <path>` (design 0004's key). A row
   younger than the lifetime that passes the caller's `valid` is returned with `cached: true`: no wait,
   no budget, nothing sent. A row that fails `valid` is a miss.
3. In flight: the same key already being fetched shares that request's result; the joiner runs its own
   `valid` on it and gets the same failure otherwise.
4. `online()` false: `offline`, nothing counted.
5. Budget (NET-03): `reserve` runs one vault statement that adds a query only while queries and
   bytes are under the limits, and drops the service's rows of other days. Refused:
   `over-budget`, with `resumesAt` = next UTC midnight and a message such as "Today's Overpass
   limit (100 requests) is used up. It resets at midnight UTC." The query counts from here,
   whatever the outcome.
6. Rate limit (NET-02): each service has a queue. A request starts when the previous one of the
   same service has ended and at least the interval after its start. The first slot opens one
   interval after the client was created, so a fast reload cannot double up. A request joining a busy
   lane calls `onWait(ms)` at once with a lower bound; one that must sleep for the interval calls it
   (once) before `clock.sleep`. Every service has a lane, Anthropic too.
7. Send with the policy's options; abort at the timeout (raced against `clock.sleep`). A thrown
   fetch is `network` (no connection, CORS or CSP; the browser does not say which); the timeout
   is `timeout`.
8. Read the body as a stream with a running count (a Content-Length over 4 MiB, or a stream past it, is
   cancelled: `bad-answer`); `spend` adds the bytes received (budget services). Then: not 2xx: `http`
   with the status; over 4 MiB or `valid` false: `bad-answer`. Only now, for a cached service,
   `put` stores the answer.

Store failures: if `get` or `reserve` fails (storage not open), the result is `storage` and
nothing is sent, because the budget cannot be checked. If `put` or `spend` fails, the answer is
still returned.

### 5.4 Page and worker (network stays on the main thread)

Four new messages in src/worker/protocol.ts, one function each in src/worker/client.ts, which
together are the real `ServiceStore`: `serviceCacheGet`, `serviceCachePut`, `serviceReserve`,
`serviceSpend`. The worker only reads and writes the two tables (src/storage/vault.ts), checking
each field: key 64 lowercase hex; service `[a-z]{1,16}`; day `YYYY-MM-DD`; integers safe and
not negative; request at most 8,000 characters; answer at most 4 MiB. They join the worker's
one request chain, so a lookup asked during a recompute waits for it to end.

Size: Overpass at most 10 MB a day; Nominatim and OSRM one answer per user action. No eviction.

## 6. Edge cases

- Budget used up (v1 `test_budget_exhausted_skips_network_call`): refused, fetch never called.
- Reload: budget rows stay in the vault; a new client over the same vault refuses the 101st query.
- A new UTC day: counters restart; the old day's row is dropped on the first reserve.
- Two callers at once on Nominatim: the second starts 1 s after the first, and after it ended.
- Same tile asked twice at once: one fetch.
- HTTP 429 or 504 from Overpass: `http`, the query still counts, nothing cached, no retry.
- Overpass 200 with a runtime-error remark: the consumer's `valid` says no: `bad-answer`.
- Expired Overpass row and offline: `offline` (a stale answer is not served).
- Path `//evil.example/x` or `https://...`: resolves off the origin: refused.
- A vault export of schema 5 imports into schema 6; import never touches the cache.

## 7. Test plan

- tests/services/client.test.ts, with a fake clock, fake fetch and a `:memory:` vault store:
  - main path: a Nominatim miss sends once with the policy options and stores the answer; the
    same request again returns `cached: true` with no fetch; a second, different request waits
    1 s of fake time (`onWait(1000)`).
  - critical failure path: Overpass over budget refused with reason and `resumesAt`, no fetch;
    budget kept by a new client over the same vault; offline, thrown fetch, timeout, 500 and
    `valid` false each give their failure and store nothing.
  - unknown service and off-origin path refused; Anthropic never cached and gets its header;
    two identical requests in flight share one fetch.
- tests/storage/vault.test.ts: migration 6; `reserve` refuses at the limit and drops old days.
- tests/storage/vaultFile.test.ts: export unchanged (no cache tables); import keeps the cache.
- tests/worker/noNetwork.test.ts: unchanged test still passes; a new test checks that network
  API names appear only in src/services and src/pwa/serviceWorker.ts.
- tests/storage/history.test.ts:42 pins schema 5: becomes 6.

No synthetic fixture files and no golden impact: no figure changes.

## 8. Open questions

None block this task: no answer is cached until a consumer exists, so everything above is right
whichever option Kirill picks. Q1 must be answered before the first consumer (#19) merges.

**Q1. Should removing history also clear saved map answers?** The cache holds requests with
positions: rounded customer stops (LOC-06) and a trip's points (DIST-09). After "Remove old
history" (STO-13) or an Advanced cleanup (STO-15), those requests for removed dates would stay.

- (a) Add one action, "Clear saved map answers", to Advanced cleanup; removals leave the cache
  alone. Clearing only means some lookups are asked again.
- (b) Every removal also clears the whole cache.
- (c) No way to clear it; it only grows with use (small: see 5.4).

Recommendation: (a). Removal is about space and history, and a full clear on every removal would
send every IRS-log name lookup again at 1 per second; a separate action lets the user clear it
when they want.

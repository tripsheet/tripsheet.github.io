# Architecture

Tripsheet is a static site. The browser loads it from GitHub Pages; the user's files are imported and
processed locally and stored in the browser's private file system. There is no server.

```
GitHub Pages (static files)
        │ page code
        ▼
┌──────────────────────── Browser on the user's device ────────────────────────┐
│  UI (React)  ─────────────  AI chat (question text, D-86) ── model API (later) │
│      │                              │                                         │
│      ▼                              ▼                                         │
│  Web Worker: core pipeline (pure TypeScript)  ── shared client ── map services │
│      │                                             (rate limit + cache)       │
│      ▼                                                                         │
│  Raw sources (OPFS)   Working DB (SQLite, disposable)   Vault (SQLite, kept)  │
└────────────────────────────────────────────────────────────────────────────────┘
        ▲ import                                        │ export
        └──────── user's files: Timeline.json, DoorDash CSV, dashcam GPS, vault backup
```

## Code layout

| Path | What lives there | Rules |
| --- | --- | --- |
| src/core | Domain model and processing rules | Pure: no DOM, network, storage, clock, randomness |
| src/worker | The storage worker: holds the single-tab lock, opens SQLite and serves the page's requests (design 0020). The pipeline worker (`pipeline.worker.ts`, started by the storage worker; design 0060, STO-16) parses raw sources, keeps each file's parse result between runs (STO-11) and runs the pipeline, so the storage worker keeps reading and saving while a run goes on; it asks the storage worker for one raw row at a time and never touches a database. The same code (`compute.ts`) runs in the storage worker where a worker cannot start one | Thin glue around src/core and src/storage |
| src/storage | SQLite on OPFS: vault, raw sources, working DB, import/export; `persist()` | Only layer that touches storage |
| src/services | Shared client for external services | Rate limits, cache in the vault, usage policies |
| src/ai | The assistant's question text and reply reader (design 0064) | Pure; the reply can only name an answer the app offers |
| src/app | React UI | Untrusted text rendered as text only |

Folders appear when the first code needs them; do not create empty structure ahead of time.

## Data layers (D-12)

| Layer | Holds | On a new pipeline version |
| --- | --- | --- |
| Raw sources | Imported files as they are, except a Timeline export, stored as a compact copy from the cutoff year on, and a texts file with other senders (D-53, D-45), kept gzip-compressed (D-58, STO-12); an older file that adds nothing is removed after an import (STO-09) | Kept; parsed again |
| Vault | User labels for places, the external-service cache and daily budget counts (NET-03, NET-04), venue registry, answers to review questions, Amazon Flex marks, vehicles with in-use periods, odometer readings, settings | Kept; versioned schema with migrations |
| Working DB | Stops, trips, attached order events, classifications, review queue, report tables | Dropped and rebuilt from raw sources and the vault |

- Files (design 0020): `/vault.sqlite3` holds the vault and the raw sources (rows with the bytes as
  imported, or a compact copy for Timeline, gzip-compressed; STO-01, STO-12); `/work.sqlite3` holds the working DB. Both live in one `opfs-sahpool` pool and are
  opened only by the storage worker; the page talks to it through typed messages (src/worker/protocol.ts).
- `PIPELINE_VERSION` is a constant in src/core/pipeline.ts. When the stored version differs, the app drops the working
  DB and recomputes. A "Recompute from scratch" button does the same on demand (STO-03).
- Saving an answer runs nothing (design 0060, D-83, STO-16): the answers are pending until one whole run applies them, started
  3 minutes after the last save, when the user leaves the day view, on "Apply now", when the report or the IRS log opens, and
  when storage opens. The working DB records the vault inputs its run read, so what is pending is exact and survives a reload.
- The vault's schema version is SQLite's `user_version`; migrations are append-only, and STO-04
  says how a PR that changes the stored form of an answer keeps the old ones readable.
- User answers are keyed to source facts (an order ID, a time window plus place), not to IDs of computed
  stops, so they survive recomputation (STO-02).
- Vault export is one small JSON file of an allowlist of vault tables (STO-05); a full backup is a
  store-only zip of that file, the raw sources' compressed bytes and the road map, when there is one (STO-07). Either one imports back, checked as
  untrusted input and applied in one transaction, then the working DB is recomputed (STO-06, STO-07;
  design 0021). API keys are stored separately, never in `/vault.sqlite3`, so they are never exported.
- The app asks for persistent storage (`navigator.storage.persist()`, on the main thread once storage
  is open), so the browser does not evict the data on its own, shows whether it was granted, and reminds
  the user to export the vault (STO-08).

## Pipeline

1. Import: parse Timeline JSON, DoorDash CSV and dashcam GPS into normalized tables (docs/spec/SOURCES.md).
2. Segmentation: build the stop → trip → stop sequence from the track (SEG rules).
3. Event attachment: order events go to the stop that contains their time (EVT rules). Then the vehicle
   of each drive trip, or `taxi` when no vehicle is in use (VEH-02 to VEH-04).
4. Enrichment: venues from the registry, the cache and map lookups (VEN, CAN rules).
5. Sessions and classification: dash sessions, IRS category per drive trip, confidence, review
   queue (SES, CLS, REV rules).
6. Reports: drive total, business-use share, odometer-adjusted figure, per-vehicle Form 4562 Part V rows,
   IRS mileage log CSV and PDF (OUT, VEH-07 to VEH-09).

Every step is deterministic given its inputs. Each inference records the rule IDs that produced it.

## External services

All calls go through one client in src/services with a per-service rate limiter and a cache in the vault
(design 0055; NET-01 to NET-05). Every host must also be allowed in the CSP (vite.config.ts), by the task that
first calls it.

- One client for the app, on the main thread; only src/services and the service worker name a network API
  (a test scans src). The storage worker only keeps the client's two vault tables.
- Each service has one policy: base URL, method, interval, daily budget, cache lifetime, timeout, headers. A
  request to a service without a policy is refused.
- Requests of one service run one at a time, at least the interval apart. Every request sends the page origin
  as Referer to identify the app (a page cannot set User-Agent), omits credentials and refuses redirects. The
  client never retries and does no background work; only the gas station lookup asks again after a pause (LOC-04 c).
- Overpass's daily budget is counted per UTC day in the vault table `service_budget`, so a reload keeps it;
  over it, a request is refused with a reason the caller can show.
- Successful answers of GET services are cached in the vault table `service_cache`, keyed by the SHA-256 of
  service and path: Nominatim and OSRM forever, Overpass 180 days; assistant answers are never cached. A policy may
  keep only part of an answer: Nominatim's keeps the city and neighborhood, never the street address (LOC-06, design
  0061); Overpass's keeps position, kind and name, no address or phone (design 0063). The cache is not exported or backed up; vault import and restore leave it alone.
- A failure (refused, over budget, offline, network, timeout, HTTP status, bad answer, storage) comes back typed,
  with a fixed message; nothing from a failure is cached.

| Service | Use | Policy limits we must respect |
| --- | --- | --- |
| [Nominatim](https://operations.osmfoundation.org/policies/nominatim/) | City and neighborhood of a customer stop or gas station for the IRS log (LOC-06), only while the log is open; about 3,400 lookups the first time a year's log opens, then about 10 per work day (design 0061) | At most 1 request per second for the whole app; identify the app (User-Agent or Referer); show OSM attribution; cache results; no periodic bulk geocoding |
| [Overpass API](https://wiki.openstreetmap.org/wiki/Overpass_API) | Gas stations (`amenity=fuel`) per 0.1 degree tile for LOC-04 suggestions, only while the Review page is open; 31 tiles for about 18 months of Kirill's data, each asked again after 180 days (design 0062). Places around one stop (VEN-06), one query per button press for the center of its ~100 m cell (design 0063) | For regular use, under about 100 queries and 10 MB per day; identify the app |
| [OSRM demo server](https://github.com/Project-OSRM/osrm-backend/wiki/API%20Usage%20Policy) | Road distance of one trip on the user's request (DIST-09); never automatic, also for GPS gaps (DIST-06, D-81) | Demo service: no heavy use, may disappear without notice. DIST-09 sends one request per button press, cached, never in bulk. Checked 2026-12-19 (issue #19): `/match` is enabled and answers with `Access-Control-Allow-Origin: *`; it refuses more than 10 coordinates per request (`TooBig`, "Too many trace coordinates") and any radius over 40 m (`TooBig`); NoMatch and TooBig come as HTTP 400. routing.openstreetmap.de (FOSSGIS, whose terms the OSRM wiki names for the demo) has the same limits; the app calls router.project-osrm.org |
| [Overture Maps](https://docs.overturemaps.org/getting-data/cloud-sources/) | The road map (D-115), read in parts from its public files on Amazon S3, with its catalog at stac.overturemaps.org; only after the user presses a button. The first one reads the catalog and the files' indexes, the second says the size and downloads. Used by the Road map page (`#road-map`, DIST-12) | Files meant to be read in place; no limit on reading is named. A release stays online 60 days at most. Credit: "© OpenStreetMap contributors, Overture Maps Foundation" (ODbL). Checked 2026-12-29 |
| [OpenFreeMap](https://openfreemap.org) | Map tiles | Free, no key; keep OSM attribution. MapLibre fetches style, tiles, glyphs and sprites directly, an exception to the shared client (D-14); no rate limits are published |
| Anthropic API (user's key) | In-app assistant | Direct browser calls need the `anthropic-dangerous-direct-browser-access: true` header; the key stays in the user's browser |

If a single user's history would exceed a policy, the fallback is a provider with the user's own key
(for example Google Places), never a workaround around the policy.

## Security

- CSP is shipped as a meta tag at build time (GitHub Pages cannot send headers). Hosts are added one by
  one with a reason.
- The meta CSP does not bind the same-origin map worker (workers get no policy from a page meta tag, and GitHub Pages
  sends no headers), so `worker-src` is only advisory (`'self'` also covers the pipeline worker, which the storage worker starts). The same holds for the storage worker, the only
  place SQLite's WASM is compiled, so `script-src` should need no `'wasm-unsafe-eval'` (design 0020).
  The storage worker and the pipeline worker must never do network I/O: all network goes through the shared client on the main
  thread (a test scans src/worker and src/storage; the build also fails when the built map or pipeline worker names a network call,
  which a dependency could bring in). If SQLite ever moves to the main thread or to a
  `blob:` worker, `script-src` needs `'wasm-unsafe-eval'` (and `worker-src` needs `blob:`) after a CSP review.
- Browser storage belongs to the whole origin, not to a path. Tripsheet is the only GitHub Pages site
  of the `tripsheet` organization, so no other site shares its origin `tripsheet.github.io` (D-31). Do
  not publish another Pages site from that organization.
- The service worker (`/sw.js`, STO-14) answers only same-origin GET requests and caches only the build's own
  files (the list and each file's SHA-256 are fixed at build time; a file that does not match fails the install);
  it never stores user data or a service's answer, and never touches cross-origin requests such as the map's.
  Cached files are not re-checked when served: overwriting them needs script already running in the origin.
- No HTML from strings: React text rendering only. No `eval`.
- The AI assistant has no tools (D-86, design 0064): it gets one text the user has seen, and may suggest only answers the
  app already offers; nothing changes until the user accepts. Texts are size-limited, and untrusted text (store names) is
  delimited as data.
- Only the data needed for a question leaves the browser: no coordinates or addresses for the assistant, and vehicles and
  files under neutral names. The user copies the assistant's text into Claude himself; the app sends nothing there
  and never reads the clipboard. Map services get the positions their rows above name.
- The repository and its issues are public: no real data, keys or personal details anywhere in git.

## Hosting

GitHub Pages, deployed by .github/workflows/pages.yml on every push to `main`, after the type check and the
tests pass on that commit (D-119). The repository uses SHA-256 object IDs (D-18). The repository is
`tripsheet/tripsheet.github.io`, an organization Pages site served from the root of
`https://tripsheet.github.io/`, so the build uses base path `/`. GitHub Pages has no built-in preview per pull
request; if previews become important, add a workflow for them in a separate task.

The build also emits `sw.js` and ships a web app manifest, so the site can be installed and opens offline
(STO-14, design 0043). A new deploy waits: the app shows an update prompt and switches only on "Reload".

## Known limits

- An installed app on iPhone or iPad keeps its own storage, apart from Safari (WebKit), so it starts empty;
  data does not move between the two except through backup and restore. The installed app says so in its
  storage panel (D-66).
- Browser data belongs to one browser on one device; moving between phone and laptop goes through
  export and import.
- A full backup or restore holds every raw source's compressed bytes in the worker's memory once; a backup cannot pass 4 GiB (no zip64).
- `opfs-sahpool` allows one connection at a time, so the app runs in a single tab: the storage worker
  holds the Web Lock `tripsheet-storage`; a second tab shows a message and opens when the first closes
  (design 0020). The golden review screen does not use the worker.
- A Timeline export can be several GB. The worker reads it once as a stream and stores a compact copy
  of at most 128 MiB (SRC-11, design 0028); other files are read whole and capped at 128 MiB (SRC-10).
- An archive (SRC-12, design 0042) is read file by file and never loaded whole: at most 10 000 files,
  no size limit (memory stays bounded as above); a tar.gz or gzip is decompressed twice (check, then import).

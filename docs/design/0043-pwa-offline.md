# 0043 — PWA install and offline use

Issue #153 (feature). Rules: STO-14 (new). Decisions read: D-08, D-13, D-14, D-31, D-62. No new
dependency, no new host, no CSP change, no storage change. Open questions: Q1 (iPhone storage), Q2 (icon).

## 1. Context

Tripsheet loads from GitHub Pages on every visit, so with no network it does not open, although all
data is already in the browser (OPFS, design 0020). The issue asks for an installable app that opens
offline, and for a visible "update available" prompt instead of a silent swap.

v1 was a Flask server app: it had no offline mode, so nothing to port. LEGACY_MAP is unchanged.

What the build emits today (checked with `npm run build`): `index.html`, the app chunk and CSS, lazy
chunks (DayMap, maplibre-gl JS and CSS), two worker scripts (`storage.worker`, `maplibre-gl-worker`),
`sqlite3-*.wasm` (fetched by the storage worker via `new URL(..., import.meta.url)`) and
`sqlite3-opfs-async-proxy` (unused by `opfs-sahpool`, emitted anyway). About 3.5 MB. The app makes no
same-origin `fetch` of its own (src has none); OpenFreeMap is fetched by MapLibre (D-14).

## 2. Goal and non-goals

Goal: install from the browser; open offline with the stored data; a new deploy waits for the user.

Non-goals: background sync, push, offline map tiles, an in-app install button, periodic update checks.

## 3. Rules

STO-14 (new), stated in RULES.md. In short: the service worker caches exactly one build's files,
answers only same-origin GETs for them, never caches anything else, and a new build waits for "Reload".

## 4. Data

No data change. One Cache Storage entry, `tripsheet-<version>`, holds the build's files. It is app
code, not user data: not in the vault, not exported, not in the working DB.

Files:

- `public/manifest.webmanifest`: `name` "Tripsheet — mileage log", `short_name` "Tripsheet",
  `start_url` "/", `scope` "/", `display` "standalone", `theme_color` "#1565c0" (the app's blue),
  `background_color` "#ffffff"; icons 192, 512 and 512 `maskable` PNG.
- `public/icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png` (180).
- `index.html`: `<link rel="manifest">`, `<link rel="apple-touch-icon">`, `<meta name="theme-color">`.
- `src/pwa/serviceWorker.ts`: pure `cacheUrls(distFiles)` and `serviceWorkerSource(files: Record<url, sha256>, version)`.
- `vite.config.ts`: plugin `service-worker` (build only) writes `dist/sw.js`.
- `src/app/UpdateBanner.tsx`: registration and the prompt; rendered in `src/main.tsx` in its own root
  (`#update`, above `#root`), so it shows on every screen and survives a build that crashes while rendering.

## 5. Algorithm

**Build.** The plugin's `closeBundle` reads every file written to `dist/` (bundle, worker chunks,
`.wasm` and the copied `public/` files) and writes `dist/sw.js` with each file's URL and the SHA-256 of
its bytes (`index.html` becomes `/`; `sw.js` is not in its own list). It reads `dist/` rather than the
bundle in `generateBundle` because public files are not in the bundle and Vite still rewrites chunks
after that hook (checked: the entry chunk's hash differed). `version` = first 12 hex of the SHA-256 of
the worker's source with that map, so a change to the worker's own code also gets a new cache name.

**Install.** Fetch every listed URL with `cache: 'reload'` (bypass the HTTP cache: Pages sends
max-age=600). A response that is not OK, was redirected, or whose SHA-256 differs from the listed one
fails the install (review finding: the Pages CDN can serve the previous `index.html` for minutes after a
deploy, past `cache: 'reload'`, and caching it would pin a page whose assets are gone until the next
deploy). Only when every file passed are they put in the cache; a failed put deletes the cache. The old
version stays, and the browser retries on a later load. No `skipWaiting()` here.

**Activate.** Delete every cache whose name starts with `tripsheet-` other than its own. No
`clients.claim()`: the first visit stays uncontrolled until its next load, which is fine online, and
it means `controllerchange` fires only on an update.

**Fetch.** Only same-origin GET. A navigation to `/index.html` answers the cached `/`; any other request,
navigation or not, is answered from the cache only when its path is listed (hash routing: `/` is the
only page; other paths, such as another site under the same origin, D-31, are not ours to answer). Otherwise the worker does not call
`respondWith`: the request goes to the network untouched and nothing is stored. Cross-origin requests
(OpenFreeMap) are never touched.

**Message.** `{type: 'SKIP_WAITING'}` from a page calls `skipWaiting()`. The banner posts it to the
registration's current `waiting` worker (a newer build may have replaced the one it was shown for).

**Cache contents are trusted once stored.** Script that already runs in the page (an XSS) could
overwrite a cached file and persist until the next build activates. That needs an XSS first, which would
already expose everything in the origin, so serving is not re-checked against the hashes (security
review, accepted).

**Page.** Only when `import.meta.env.PROD` and `'serviceWorker' in navigator`: register `/sw.js`,
scope `/`. Default `updateViaCache` already bypasses the HTTP cache for `sw.js`, so no option needed.
Show the banner when `registration.waiting` exists and a controller exists, or on `updatefound` when
the new worker reaches `installed` while a controller exists. Banner (role="status", ExportBanner
style): "A new version of Tripsheet is available. Reload to use it; an import still running would
stop." and a "Reload" button that posts `SKIP_WAITING` to the waiting worker. Every tab listens to
`controllerchange` and reloads once. So a second tab never runs old JS against the new cache (its
lazy chunks would 404 after a deploy).

Reload during an import or recompute is safe without a guard: a killed tab is already handled
(import is one transaction; a cut-off recompute is recovered by STO-11). The user chose it.

No periodic `update()`: the browser checks `sw.js` on every page load, and an installed app on a phone
is reopened often. Revisit only if Kirill sees stale versions.

**Map.** MapView already shows a message when the style cannot load (offline: the style fetch fails
before `load`). Change only its text to "The map could not load. It needs a network connection; the
list still works." Tiles failing after load stay as today (blank areas).

**CSP.** No change. `manifest-src` falls back to `default-src 'self'`; registering `/sw.js` is
checked against `worker-src 'self'`; icons are `img-src 'self'`. The service worker itself gets no
policy (no headers on Pages), like the other workers; it only reads same-origin files.

## 6. Edge cases

- First visit then offline before install finished: no offline yet. Next online load completes it.
- Deploy while the app is open: the banner appears after the next page load (or install while open).
- STO-04 "Reload the page to get the new version": the first reload installs the new worker and shows
  the banner; "Reload" in the banner finishes it. Two taps, no text change.
- CDN serving a mix of old and new files during a deploy: a 404 fails the install atomically; retried.
- Two tabs (design 0020 single-tab lock): both reload on `controllerchange`.
- Dev server: no registration, so hot reload is unaffected.
- iPhone/iPad home-screen apps have storage separate from Safari (WebKit): see Q1.

## 7. Test plan

Unit (vitest, `tests/app/serviceWorker.test.ts`, no fixture): the list includes `/`, a `.wasm`, both
workers, the manifest and icons; excludes `index.html` and `sw.js`; same input gives the same source;
the source names no host other than the page's own (no `http` in it).

Playwright, run once in-session (preinstalled 1.63, no devDependency) against `npm run build` and
`npx vite preview`:

1. Open `/`, wait for `navigator.serviceWorker.ready`. Import `tests/fixtures/synthetic/SRC-01-valid-day.json`
   and `SRC-03-normal.csv`; the storage panel shows them; `#days` lists the day.
2. `context.setOffline(true)`, reload: home and storage panel render with the stored files; `#days`
   lists the day; the map shows the network message.
3. `caches.keys()` is one `tripsheet-*`; its entries equal the list; none cross-origin.
4. Online; rebuild with a one-line change; reload: the old version still runs and the banner shows.
   Click Reload: the page reloads on the new version, one cache remains, no banner.

Golden impact: none (no pipeline change).

## 8. Open questions

**Q1. Installed app on iPhone has separate storage (issue #218).** Answered by Kirill 2026-12-16: (b), D-66. On iOS/iPadOS a home-screen web app keeps its
own storage, apart from Safari, so the installed Tripsheet starts empty and data does not move
between the two. Android and desktop Chrome share it. Options: (a) document it only (ARCHITECTURE
Known limits); (b) also show one line in the storage panel when the app runs installed on iOS:
"This installed app keeps its own data, apart from Safari. To bring data over, make a full backup in
Safari and restore it here." Recommendation: (b). Until answered, build everything else; (b) is a
separate small change.

**Q2. Icon.** Answered by Kirill 2026-12-16: a car in front of a sign reading "TS", on the app's blue; the PNGs were replaced (issue #218's PR). Proposed: a white "T" on the app's blue (#1565c0), plain, made once and committed as
PNG. Kirill can replace the files later; nothing else depends on the art.

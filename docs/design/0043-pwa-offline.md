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
- `src/pwa/serviceWorker.ts`: pure `serviceWorkerSource(files: string[], version: string): string`.
- `vite.config.ts`: plugin `service-worker` (build only) emits `sw.js`.
- `src/app/UpdateBanner.tsx`: registration and the prompt; rendered in `src/main.tsx` above `<App />`
  so it shows on every screen.

## 5. Algorithm

**Build.** The plugin's `generateBundle` (`enforce: 'post'`) takes every file name in the bundle and
every file in `public/`. Correction to the first plan: public files are copied by Vite and are not in
the bundle (checked), so they are listed from `publicDir`. Worker chunks and the `.wasm` are in the
bundle (checked). `index.html` becomes `/`. `version` = SHA-256 (node:crypto) of the sorted names and
their bytes, first 12 hex. It emits `sw.js` (not in public/, not in its own list).

**Install.** Fetch every listed URL with `cache: 'reload'` (bypass the HTTP cache: Pages sends
max-age=600, and a stale `index.html` would point at the previous build's assets) and `cache.addAll`
semantics: one failure fails the install, the old version stays, the browser retries on a later
load. No `skipWaiting()` here.

**Activate.** Delete every cache whose name starts with `tripsheet-` other than its own. No
`clients.claim()`: the first visit stays uncontrolled until its next load, which is fine online, and
it means `controllerchange` fires only on an update.

**Fetch.** Only same-origin GET. A navigation answers the cached `/` (hash routing: `/` is the only
page). Another request answers from the cache when it is there. Otherwise the worker does not call
`respondWith`: the request goes to the network untouched and nothing is stored. Cross-origin requests
(OpenFreeMap) are never touched.

**Message.** `{type: 'SKIP_WAITING'}` from a page calls `skipWaiting()`.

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

**Q1. Installed app on iPhone has separate storage.** On iOS/iPadOS a home-screen web app keeps its
own storage, apart from Safari, so the installed Tripsheet starts empty and data does not move
between the two. Android and desktop Chrome share it. Options: (a) document it only (ARCHITECTURE
Known limits); (b) also show one line in the storage panel when the app runs installed on iOS:
"This installed app keeps its own data, apart from Safari. To bring data over, make a full backup in
Safari and restore it here." Recommendation: (b). Until answered, build everything else; (b) is a
separate small change.

**Q2. Icon.** Proposed: a white "T" on the app's blue (#1565c0), plain, made once and committed as
PNG. Kirill can replace the files later; nothing else depends on the art.

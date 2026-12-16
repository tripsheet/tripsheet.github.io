// STO-14 (design 0043): the service worker is generated at build time from the list of the build's files.
// Pure: no DOM, no clock, no Node. The Vite plugin supplies the names and the version.

/** STO-14: build file names plus public file names become same-origin URLs; index.html is `/`, sw.js is left out. */
export function cacheUrls(buildFiles: readonly string[], publicFiles: readonly string[]): string[] {
  const urls = new Set<string>();
  for (const name of [...buildFiles, ...publicFiles]) {
    if (name === 'sw.js') continue;
    urls.add(name === 'index.html' ? '/' : `/${name}`);
  }
  return [...urls].sort();
}

/** STO-14: source text of /sw.js. It touches only same-origin GET requests for the listed files. */
export function serviceWorkerSource(files: string[], version: string): string {
  return `// Tripsheet service worker, build ${version} (STO-14).
const CACHE = ${JSON.stringify(`tripsheet-${version}`)};
const FILES = ${JSON.stringify(files)};

self.addEventListener('install', (event) => {
  // Every file or none: one failure fails the install and the previous version stays.
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(FILES.map(async (url) => {
      const response = await fetch(new Request(url, { cache: 'reload' }));
      if (!response.ok) throw new Error('Could not fetch ' + url);
      await cache.put(url, response);
    }));
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('tripsheet-') && key !== CACHE) await caches.delete(key);
    }
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const path = request.mode === 'navigate' ? '/' : url.pathname;
  if (!FILES.includes(path)) return; // anything else goes to the network untouched
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    return (await cache.match(path)) || fetch(request);
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
`;
}

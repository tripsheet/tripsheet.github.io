// STO-14 (design 0043): the service worker is generated at build time from the list of the build's files.
// Pure: no DOM, no clock, no Node. The Vite plugin supplies the names and the version.

/** STO-14: the names of the files written to dist/ become same-origin URLs; index.html is `/`, sw.js is left out. */
export function cacheUrls(distFiles: readonly string[]): string[] {
  const urls = new Set<string>();
  for (const name of distFiles) {
    if (name === 'sw.js') continue;
    urls.add(name === 'index.html' ? '/' : `/${name}`);
  }
  return [...urls].sort();
}

/**
 * STO-14: source text of /sw.js. `files` maps each URL to the SHA-256 (hex) of its bytes in this build. It touches
 * only same-origin GET requests for the listed files.
 */
export function serviceWorkerSource(files: Readonly<Record<string, string>>, version: string): string {
  return `// Tripsheet service worker, build ${version} (STO-14).
const CACHE = ${JSON.stringify(`tripsheet-${version}`)};
const HASHES = ${JSON.stringify(files)};
const FILES = Object.keys(HASHES);

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');

self.addEventListener('install', (event) => {
  // Every file or none: one failure fails the install and the previous version stays. Each file must be this
  // build's bytes: the CDN can still serve the previous index.html for a while after a deploy, and caching it
  // would pin a page whose assets are gone.
  event.waitUntil((async () => {
    const fetched = await Promise.all(FILES.map(async (url) => {
      const response = await fetch(new Request(url, { cache: 'reload' }));
      if (!response.ok || response.redirected) throw new Error('Could not fetch ' + url);
      const body = await response.clone().arrayBuffer();
      if (hex(await crypto.subtle.digest('SHA-256', body)) !== HASHES[url]) throw new Error('Not this build: ' + url);
      return [url, response];
    }));
    const cache = await caches.open(CACHE);
    try {
      for (const [url, response] of fetched) await cache.put(url, response);
    } catch (error) {
      await caches.delete(CACHE);
      throw error;
    }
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
  // A page load of / (or /index.html) gets the cached page; any other path is not ours to answer.
  const path = request.mode === 'navigate' && url.pathname === '/index.html' ? '/' : url.pathname;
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

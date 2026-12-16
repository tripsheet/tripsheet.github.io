import { describe, expect, it } from 'vitest';
import { cacheUrls, serviceWorkerSource } from '../../src/pwa/serviceWorker';

// STO-14: the service worker caches exactly one build's files.
const build = ['index.html', 'assets/index-abc.js', 'assets/storage.worker-def.js', 'assets/maplibre-gl-worker-ghi.js', 'assets/sqlite3-xyz.wasm', 'sw.js'];
const publicFiles = ['manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png'];

const hashed = (urls: string[]): Record<string, string> => Object.fromEntries(urls.map((u, i) => [u, String(i).padStart(64, '0')]));

describe('STO-14 service worker', () => {
  it('lists the build files and the public files as URLs, index.html as /', () => {
    const urls = cacheUrls([...build, ...publicFiles]);
    expect(urls).toContain('/');
    expect(urls).toContain('/assets/sqlite3-xyz.wasm');
    expect(urls).toContain('/assets/storage.worker-def.js');
    expect(urls).toContain('/assets/maplibre-gl-worker-ghi.js');
    expect(urls).toContain('/manifest.webmanifest');
    expect(urls).toContain('/icon-512.png');
    expect(urls).not.toContain('/index.html');
    expect(urls).not.toContain('/sw.js');
    expect(urls).toHaveLength(build.length - 1 + publicFiles.length);
  });

  it('gives the same source for the same input and names its version', () => {
    const files = hashed(cacheUrls([...build, ...publicFiles]));
    expect(serviceWorkerSource(files, 'abc123def456')).toBe(serviceWorkerSource(files, 'abc123def456'));
    expect(serviceWorkerSource(files, 'abc123def456')).toContain('tripsheet-abc123def456');
  });

  it('checks every fetched file against its build hash and refuses redirects before caching', () => {
    const files = hashed(cacheUrls([...build, ...publicFiles]));
    const src = serviceWorkerSource(files, 'abc123def456');
    expect(src).toContain(JSON.stringify(files));
    expect(src).toContain("crypto.subtle.digest('SHA-256'");
    expect(src).toContain('response.redirected');
  });

  it('names no host (no http) and never skips waiting on its own', () => {
    const src = serviceWorkerSource(hashed(cacheUrls([...build, ...publicFiles])), 'abc123def456');
    expect(src).not.toContain('http');
    expect(src.match(/skipWaiting\(\)/g)).toHaveLength(1); // only in the message handler
    expect(src).toContain('SKIP_WAITING');
    expect(src).not.toContain('clients.claim');
  });
});

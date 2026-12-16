import { describe, expect, it } from 'vitest';
import { cacheUrls, serviceWorkerSource } from '../../src/pwa/serviceWorker';

// STO-14: the service worker caches exactly one build's files.
const build = ['index.html', 'assets/index-abc.js', 'assets/storage.worker-def.js', 'assets/maplibre-gl-worker-ghi.js', 'assets/sqlite3-xyz.wasm', 'sw.js'];
const publicFiles = ['manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png'];

describe('STO-14 service worker', () => {
  it('lists the build files and the public files as URLs, index.html as /', () => {
    const urls = cacheUrls(build, publicFiles);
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
    const urls = cacheUrls(build, publicFiles);
    expect(serviceWorkerSource(urls, 'abc123def456')).toBe(serviceWorkerSource(urls, 'abc123def456'));
    expect(serviceWorkerSource(urls, 'abc123def456')).toContain('tripsheet-abc123def456');
  });

  it('names no host (no http) and never skips waiting on its own', () => {
    const src = serviceWorkerSource(cacheUrls(build, publicFiles), 'abc123def456');
    expect(src).not.toContain('http');
    expect(src.match(/skipWaiting\(\)/g)).toHaveLength(1); // only in the message handler
    expect(src).toContain('SKIP_WAITING');
    expect(src).not.toContain('clients.claim');
  });
});

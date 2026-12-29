import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { networkCalls } from './scripts/worker-network';
import { cacheUrls, serviceWorkerSource } from './src/pwa/serviceWorker';

// Content Security Policy for the built site. GitHub Pages cannot send HTTP headers,
// so the policy ships as a <meta> tag. It is added at build time only, because the
// dev server injects inline scripts for hot reload.
// When a feature needs a new external host (map tiles, geocoder, model API), add it to
// connect-src / img-src here in the same PR and say why (see docs/ARCHITECTURE.md).
const csp = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  // OpenFreeMap (D-14): the day review map fetches its style JSON, vector tiles, glyphs and sprites
  // from this host. Sprite images are decoded to blobs, which img-src already allows.
  // Nominatim (LOC-06, design 0061): place names of the log's delivery and refuel rows, through the shared client.
  // Overpass (LOC-04 c, design 0062): the gas stations of a map tile, while the Review page is open, through the shared client.
  // OSRM demo server (DIST-09, issue #19): one map-matching request per press of Road distance, through the
  // shared client (src/services/policies.ts); its usage policy is in docs/ARCHITECTURE.md.
  // Overture Maps (D-115, design 0078): the road map's catalog and files, read in parts when the user presses the button (NET-06).
  "connect-src 'self' https://tiles.openfreemap.org https://router.project-osrm.org https://nominatim.openstreetmap.org https://overpass-api.de https://stac.overturemaps.org https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com",
  // A page's meta CSP does not bind workers and Pages sends no headers, so this is advisory ('self' also covers the pipeline
  // worker that the storage worker starts, design 0060). The storage
  // worker must never do network I/O. If SQLite moves to the main thread or a blob: worker, script-src
  // needs 'wasm-unsafe-eval' and worker-src needs blob: (docs/ARCHITECTURE.md, Security).
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join('; ');

const cspMeta = (): Plugin => ({
  name: 'csp-meta',
  apply: 'build',
  transformIndexHtml: (html) =>
    html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${csp}" />`),
});

// STO-14 (design 0043): writes sw.js listing every file of this build, with the SHA-256 of its bytes. It reads
// dist/ once everything is written (Vite still rewrites chunks after generateBundle, and copies public/ apart from
// the bundle), so each hash is of the bytes served. Version = first 12 hex of SHA-256 of the worker's source.
const serviceWorker = (): Plugin => {
  let outDir = '';
  const listFiles = (dir: string, prefix = ''): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? listFiles(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]);
  const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
  return {
    name: 'service-worker',
    apply: 'build',
    configResolved: (config) => { outDir = resolve(config.root, config.build.outDir); },
    closeBundle() {
      const files: Record<string, string> = {};
      for (const url of cacheUrls(listFiles(outDir))) {
        files[url] = sha256(readFileSync(join(outDir, url === '/' ? 'index.html' : url.slice(1))));
      }
      if (!files['/']) throw new Error('service-worker: no index.html in ' + outDir);
      // The version covers the worker's own code too, so a changed sw.js never reuses the live cache's name.
      writeFileSync(join(outDir, 'sw.js'), serviceWorkerSource(files, sha256(serviceWorkerSource(files, '')).slice(0, 12)));
    },
  };
};

// Design 0079, section 5: the build fails when the map or pipeline worker could reach the network. The test on src does not see what a
// dependency brings in. The storage worker cannot be checked so: SQLite's own loader names `fetch`.
const workersWithoutNetwork = (): Plugin => {
  let outDir = '';
  return {
    name: 'workers-without-network',
    apply: 'build',
    configResolved: (config) => { outDir = resolve(config.root, config.build.outDir); },
    closeBundle() {
      const files = readdirSync(join(outDir, 'assets'));
      for (const name of ['roadMap.worker', 'pipeline.worker']) {
        const built = files.filter((f) => f.startsWith(`${name}-`) && f.endsWith('.js'));
        if (built.length !== 1) throw new Error(`workers-without-network: expected one built ${name}, found ${built.length}`);
        const calls = networkCalls(readFileSync(join(outDir, 'assets', built[0]!), 'utf8'));
        if (calls.length > 0) throw new Error(`workers-without-network: ${built[0]} names ${calls.join(', ')}`);
      }
    },
  };
};

export default defineConfig({
  // tripsheet.github.io is an organization Pages site, served from the domain root.
  base: '/',
  plugins: [react(), cspMeta(), workersWithoutNetwork(), serviceWorker()],
  // D-13: the official SQLite WASM build loads its own .wasm and worker files, so Vite must not pre-bundle it.
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
  // The storage worker is an ES module worker (it imports the app's modules).
  worker: { format: 'es' },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});

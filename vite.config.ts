import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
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
  "connect-src 'self' https://tiles.openfreemap.org",
  // A page's meta CSP does not bind workers and Pages sends no headers, so this is advisory. The storage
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

// STO-14 (design 0043): emits sw.js listing every file of this build. Public files are copied by Vite and are
// not in the bundle, so they are read from publicDir here. Version = first 12 hex of SHA-256 over sorted names and bytes.
const serviceWorker = (): Plugin => {
  let publicDir = '';
  const listFiles = (dir: string, prefix = ''): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? listFiles(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]);
  return {
    name: 'service-worker',
    apply: 'build',
    enforce: 'post',
    configResolved: (config) => { publicDir = config.publicDir; },
    generateBundle(_options, bundle) {
      const bytes = new Map<string, Uint8Array | string>();
      for (const [name, item] of Object.entries(bundle)) bytes.set(name, item.type === 'chunk' ? item.code : item.source);
      const publicFiles = publicDir && existsSync(publicDir) ? listFiles(publicDir) : [];
      for (const name of publicFiles) bytes.set(name, readFileSync(join(publicDir, name)));
      const hash = createHash('sha256');
      for (const name of [...bytes.keys()].sort()) hash.update(name).update('\0').update(bytes.get(name) as Uint8Array | string).update('\0');
      const version = hash.digest('hex').slice(0, 12);
      const files = cacheUrls([...Object.keys(bundle)], publicFiles);
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: serviceWorkerSource(files, version) });
    },
  };
};

export default defineConfig({
  // tripsheet.github.io is an organization Pages site, served from the domain root.
  base: '/',
  plugins: [react(), cspMeta(), serviceWorker()],
  // D-13: the official SQLite WASM build loads its own .wasm and worker files, so Vite must not pre-bundle it.
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
  // The storage worker is an ES module worker (it imports the app's modules).
  worker: { format: 'es' },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});

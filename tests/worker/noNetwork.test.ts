import { describe, expect, it } from 'vitest';
import { networkCalls } from '../../scripts/worker-network';

// The storage worker is outside the page's CSP (meta tags do not bind workers), so it must never do
// network I/O: all network stays on the main thread through the shared client (docs/ARCHITECTURE.md, Security).
const FORBIDDEN = ['fetch(', 'XMLHttpRequest', 'WebSocket', 'importScripts', 'EventSource', 'sendBeacon'];

const sources = import.meta.glob<string>('../../src/{worker,storage}/*.ts', { query: '?raw', import: 'default', eager: true });

describe('storage worker network ban', () => {
  it('no source file of src/worker or src/storage names a network API', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(5);
    const hits: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      for (const word of FORBIDDEN) if (text.includes(word)) hits.push(`${file}: ${word}`);
    }
    expect(hits).toEqual([]);
  });
});

// NET-01 (design 0055): beyond the worker and storage, only src/services and the service worker (STO-14) name a network API.
const allSources = import.meta.glob<string>('../../src/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true });
const ALLOWED = ['/src/services/', '/src/pwa/serviceWorker.ts'];

describe('NET-01 network API names', () => {
  it('only src/services and src/pwa/serviceWorker.ts name a network API', () => {
    expect(Object.keys(allSources).length).toBeGreaterThan(50);
    expect(Object.keys(allSources).some((f) => f.includes('/src/services/client.ts'))).toBe(true);
    const hits: string[] = [];
    for (const [file, text] of Object.entries(allSources)) {
      if (ALLOWED.some((a) => file.includes(a))) continue;
      for (const word of FORBIDDEN) if (text.includes(word)) hits.push(`${file}: ${word}`);
    }
    expect(hits).toEqual([]);
  });
});

describe('the check of the built workers (design 0079, section 5)', () => {
  it('finds network calls however they are written, and imports of other files', () => {
    expect(networkCalls('const f=globalThis.fetch;f(u);new WebSocket(u)')).toEqual(['WebSocket', 'fetch']);
    expect(networkCalls('caches.open("a");new FontFace("a",u);new Worker(u);new SharedWorker(u)')).toEqual(['FontFace', 'SharedWorker', 'Worker', 'caches']);
    expect(networkCalls('import{a}from"./a.js";')).toEqual(['import']);
    expect(networkCalls('postMessage({prefetched:1});import.meta.url')).toEqual([]);
  });
});

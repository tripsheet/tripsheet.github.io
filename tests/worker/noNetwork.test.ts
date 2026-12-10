import { describe, expect, it } from 'vitest';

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

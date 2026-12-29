// NET-01 (design 0055): one policy per external service. A service not listed here cannot be called.
// A host is allowed in the CSP (vite.config.ts) by the task that first calls it (CLAUDE.md, rule 6).

import { keepPlace } from './nominatim';
import { keepElements } from './overpass';

export interface ServicePolicy {
  id: string;
  /** Shown in messages. */
  label: string;
  /** Base URL; a request's path is appended to it. */
  base: string;
  method: 'GET' | 'POST';
  /** NET-02: the least time between the starts of two requests; 0 = no limit. */
  intervalMs: number;
  /** NET-03: the daily limits per UTC day, or null. */
  budget: { queries: number; bytes: number } | null;
  /** NET-04: how long an answer is kept: milliseconds, Infinity = forever, null = never cached. */
  cacheMs: number | null;
  timeoutMs: number;
  /** Headers the client adds to every request. */
  addHeaders: Readonly<Record<string, string>>;
  /** Lower-case names of the headers a caller may set. */
  allowHeaders: readonly string[];
  /**
   * NET-01, NET-04: the part of a fetched answer to keep. The client applies it first, so the check, the cache and the caller see only
   * its result; null or a throw is a bad answer. Absent: the whole answer is kept.
   */
  keep?: (text: string) => string | null;
  /** NET-06: a public file store read in parts, and how many requests may run at once. Such a service takes no text requests. */
  parts?: number;
}

const DAY_MS = 24 * 3600 * 1000;

export const POLICIES: Readonly<Record<string, ServicePolicy>> = {
  nominatim: { id: 'nominatim', label: 'Nominatim', base: 'https://nominatim.openstreetmap.org', method: 'GET', intervalMs: 1000, budget: null, cacheMs: Infinity, timeoutMs: 20_000, addHeaders: {}, allowHeaders: [], keep: keepPlace },
  overpass: { id: 'overpass', label: 'Overpass', base: 'https://overpass-api.de/api', method: 'GET', intervalMs: 1000, budget: { queries: 100, bytes: 10_000_000 }, cacheMs: 180 * DAY_MS, timeoutMs: 60_000, addHeaders: {}, allowHeaders: [], keep: keepElements },
  osrm: { id: 'osrm', label: 'OSRM', base: 'https://router.project-osrm.org', method: 'GET', intervalMs: 1000, budget: null, cacheMs: Infinity, timeoutMs: 20_000, addHeaders: {}, allowHeaders: [] },
  // D-115: Overture Maps, the road map: the catalog that names the files, and the files.
  overturecatalog: { id: 'overturecatalog', label: 'Overture Maps', base: 'https://stac.overturemaps.org', method: 'GET', intervalMs: 0, budget: null, cacheMs: null, timeoutMs: 20_000, addHeaders: {}, allowHeaders: [], parts: 6 },
  overture: { id: 'overture', label: 'Overture Maps', base: 'https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/release', method: 'GET', intervalMs: 0, budget: null, cacheMs: null, timeoutMs: 180_000, addHeaders: {}, allowHeaders: [], parts: 6 },
  anthropic: {
    id: 'anthropic', label: 'Anthropic', base: 'https://api.anthropic.com', method: 'POST', intervalMs: 0, budget: null, cacheMs: null, timeoutMs: 120_000,
    addHeaders: { 'anthropic-dangerous-direct-browser-access': 'true' }, allowHeaders: ['x-api-key', 'anthropic-version', 'content-type'],
  },
};

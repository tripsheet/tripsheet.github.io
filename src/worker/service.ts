// NET-03, NET-04 (design 0055): the worker's side of the shared service client. It only reads and writes the two vault tables
// and checks every field it is sent; the network stays on the main thread.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { getServiceCache, putServiceCache, reserveServiceQuery, spendServiceBytes } from '../storage/vault';

export const MAX_SERVICE_REQUEST_CHARS = 8000;
export const MAX_SERVICE_ANSWER_BYTES = 4 * 1024 * 1024;

export type ServiceCall =
  | { type: 'serviceCacheGet'; key: string }
  | { type: 'serviceCachePut'; key: string; service: string; request: string; fetchedAt: number; answer: string }
  | { type: 'serviceReserve'; service: string; day: string; maxQueries: number; maxBytes: number }
  | { type: 'serviceSpend'; service: string; day: string; bytes: number };
export type ServiceReply = { entry: { answer: string; fetchedAt: number } | null } | { verdict: 'ok' | 'queries' | 'bytes' } | { done: true };

const nat = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const isKey = (k: unknown): k is string => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k);
const isService = (s: unknown): s is string => typeof s === 'string' && /^[a-z]{1,16}$/.test(s);
const isDay = (d: unknown): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
const bad = (what: string): Error => new Error(`Not a valid service ${what}.`);

/** Runs one service message after checking its fields; throws a fixed message on a bad field. */
export function runServiceCall(vault: Database, req: ServiceCall): ServiceReply {
  switch (req.type) {
    case 'serviceCacheGet':
      if (!isKey(req.key)) throw bad('key');
      return { entry: getServiceCache(vault, req.key) };
    case 'serviceCachePut':
      if (!isKey(req.key)) throw bad('key');
      if (!isService(req.service)) throw bad('name');
      if (!nat(req.fetchedAt)) throw bad('time');
      if (typeof req.request !== 'string' || req.request.length > MAX_SERVICE_REQUEST_CHARS) throw bad('request');
      if (typeof req.answer !== 'string' || req.answer.length > MAX_SERVICE_ANSWER_BYTES) throw bad('answer');
      putServiceCache(vault, req);
      return { done: true };
    case 'serviceReserve':
      if (!isService(req.service)) throw bad('name');
      if (!isDay(req.day)) throw bad('day');
      if (!nat(req.maxQueries) || !nat(req.maxBytes)) throw bad('limit');
      return { verdict: reserveServiceQuery(vault, req.service, req.day, req.maxQueries, req.maxBytes) };
    case 'serviceSpend':
      if (!isService(req.service)) throw bad('name');
      if (!isDay(req.day)) throw bad('day');
      if (!nat(req.bytes)) throw bad('byte count');
      spendServiceBytes(vault, req.service, req.day, req.bytes);
      return { done: true };
  }
}

// DIST-09 (design 0004): the worker's side of road distance on request. The worker never sends anything (NET-01): it
// gives the page a trip's stored plan, and on accept it reads the service answer the page saved in the vault cache and
// computes the accepted distance itself, so the page never supplies a distance. Pure of the browser, so Node tests run it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { readMatch, roadAnswer, ROAD_SERVICE, type RoadPlan } from '../core/road';
import { Sha256 } from '../storage/sha256';
import { answerKey, deleteAnswer, getServiceCache, putAnswer, readAnswers } from '../storage/vault';
import { SHAPES } from '../storage/vaultFile';
import { readRoadPlan } from '../storage/work';
import { computedAt } from './days';
import { MSG_CHANGED, type StorageStatus } from './protocol';
import { recompute } from './recompute';

/** NET-04: the cache key the shared client stores a routing answer under (src/services/client.ts, cacheKey). */
export function roadCacheKey(path: string): string {
  const h = new Sha256();
  h.update(new TextEncoder().encode(`${ROAD_SERVICE} ${path}`));
  return h.hex();
}

const checkSeq = (work: Database, req: { computedAt: unknown; seq: unknown }): number => {
  if (!Number.isSafeInteger(req.computedAt) || computedAt(work) !== req.computedAt) throw new Error(MSG_CHANGED);
  if (!Number.isSafeInteger(req.seq) || (req.seq as number) < 0) throw new Error('Not a trip.');
  return req.seq as number;
};

/** DIST-09: the plan of one trip of the current results; null when the trip has none (the dashcam covers it, or not a drive). */
export function readRoad(work: Database, req: { computedAt: unknown; seq: unknown }): RoadPlan | null {
  return readRoadPlan(work, checkSeq(work, req));
}

/**
 * DIST-09 (design 0004, 5.5): accept the routed distance of one trip. The answer comes from the cached service answer for the
 * trip's current plan; nothing is written unless it reads as a whole routed distance. Accepting deletes every road answer
 * whose time range overlaps the trip's, then the full recompute runs.
 */
export async function acceptRoad(vault: Database, work: Database, now: number, req: { computedAt: unknown; seq: unknown }): Promise<StorageStatus> {
  const plan = readRoadPlan(work, checkSeq(work, req));
  if (plan === null || plan.path === null) throw new Error('This trip cannot be routed now. Reload the day.');
  const key = roadCacheKey(plan.path);
  const entry = getServiceCache(vault, key);
  if (entry === null) throw new Error('The routing answer for this trip is not saved. Press Road distance again.');
  const r = readMatch(plan, entry.answer);
  if (!r.ok) throw new Error(r.reason);
  const answer = roadAnswer(plan, r, key, entry.fetchedAt);
  if (!SHAPES.roads(answer as unknown as Record<string, unknown>)) throw new Error('This road distance cannot be stored.');
  vault.transaction(() => {
    for (const s of readAnswers(vault, ['roads'])) {
      const v = s.value as { start: number; end: number };
      if (v.start < answer.end && v.end > answer.start) deleteAnswer(vault, 'roads', s.key);
    }
    deleteAnswer(vault, 'roads', answerKey('roads', answer));
    putAnswer(vault, 'roads', answer);
  });
  try {
    return await recompute(vault, work, now);
  } catch (e) {
    throw new Error(`Your answer was saved, but recomputing failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** DIST-09, NET-04 (D-78): "Clear saved map answers": every cached service answer goes; nothing else changes. Returns how many. */
export function clearServiceCache(vault: Database): number {
  vault.exec('DELETE FROM service_cache');
  return vault.changes();
}

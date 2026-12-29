// The trial page of the road map (design 0078, section 7; design 0079, section 7, number 3): the drives it would measure (D-114), and the whole
// pipeline run with a map that is not stored. Writes nothing; Node tests run it. Goes away with the page.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { PIPELINE_VERSION, runPipeline, type PipelineInput } from '../core/pipeline';
import { roadEligible } from '../core/road';
import type { MapDrive } from '../core/roadMap';
import { sameOutcome, supersededCandidates } from '../core/supersede';
import { pointsIn, type TimedPoint } from '../core/track';
import { checkRoadMap, digestHex } from '../storage/roadMap';
import { serializeWork, type SerializedWork } from '../storage/work';
import { buildRoadPlans, buildTracks, outputOf, readItems } from './days';
import { computerOf, load, snapshot, waitForBatch } from './recompute';
import { openRoadMap } from './roadMap';

/** What the full test run measured. `same`: both runs gave the same rows. */
export interface FullTrial { batchMs: number; importMs: number; drives: number; mapped: number; mapBytes: number; routesBytes: number; same: boolean }

/**
 * Runs the whole pipeline with this map as a batched run does (in the pipeline worker), then as an import does (every file and two results held in the
 * storage worker). Both find every route themselves, so each is the longest and largest run of its kind. Nothing is written, STO-11's mark neither: a
 * tab killed here must not stop the next start.
 */
export async function fullTrial(vault: Database, work: Database, now: number, req: { release: unknown; area: unknown; bytes: unknown }, clock: () => number, onHalf: () => void): Promise<FullTrial> {
  if (!(req.bytes instanceof ArrayBuffer)) throw new Error('This is not a road map.');
  const bytes = new Uint8Array(req.bytes), map = await checkRoadMap({ sha256: await digestHex(bytes), release: req.release, madeAt: now, area: req.area }, bytes);
  if (map === null) throw new Error('This is not a road map.');
  await waitForBatch(work);
  const t0 = clock();
  const digest = (r: SerializedWork): Promise<string> => digestHex(new TextEncoder().encode(JSON.stringify([r.items, r.tracks, r.roads])));
  // Only the digest and the size stay: a real import holds no earlier result, so this one must not either.
  const first = await (async () => { const c = await computerOf(vault).run({ ...snapshot(vault, now), map }); return { ms: clock() - t0, rows: await digest(c.rows), routesBytes: c.routes?.length ?? 0 }; })();
  onHalf();
  const t1 = clock(), l = await load(vault), roads = openRoadMap(map);
  const input: PipelineInput = { ...l.files, given: l.given, answers: l.answers };
  const full = runPipeline({ ...input, ...roads.run().input });
  supersededCandidates(l.files, full);
  const again = runPipeline({ ...input, ...roads.run().input }); // the run of STO-09's proof, held beside the first
  const same = sameOutcome(full, again);
  const rows = serializeWork(full, l.rejected, PIPELINE_VERSION, now, l.sources, buildTracks(full), buildRoadPlans(full), l.record);
  const t2 = clock();
  const drives = full.items.filter((i) => i.kind === 'trip' && i.mode === 'drive' && i.distance !== null);
  return {
    batchMs: first.ms, importMs: t2 - t1, drives: drives.length, mapped: drives.filter((d) => d.kind === 'trip' && d.distance?.source === 'map').length,
    mapBytes: bytes.length, routesBytes: first.routesBytes, same: same && (await digest(rows)) === first.rows,
  };
}

/** Counted drives with a distance the camera had no part in, whole or partly (D-114: partly covered drives stay as they are). */
export function mapDrives(work: Database): MapDrive[] {
  const points = outputOf<{ points: TimedPoint[] }>(work, 'facts')?.points ?? [];
  const items = readItems(work), out: MapDrive[] = [];
  items.forEach((t, i) => {
    const a = items[i - 1], b = items[i + 1];
    if (!roadEligible(t) || t.awaiting !== null || t.distance.source === 'track_gaps' || a?.kind !== 'stop' || b?.kind !== 'stop') return;
    const at = (p: { lat: number; lng: number }): { lat: number; lng: number } => ({ lat: p.lat, lng: p.lng });
    // As DIST-09 (core/road.ts, routePieces): from where an absorbed drive ended; a missing way (SEG-18) has no points of its own.
    out.push({ from: at(t.way?.from ?? a.leave ?? a.position.value), to: at(t.way?.to ?? b.position.value), points: t.way ? [] : pointsIn(points, t.start, t.end).map(at), meters: t.distance.value - t.carryInMeters }); // SEG-05: the absorbed drive's own meters are not on this way
  });
  return out;
}

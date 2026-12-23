// STO-09 (design 0022): which older raw sources may add nothing, and whether two results are the same outcome.
// Pure: the caller runs the pipeline twice and decides.
import { rowKey } from './card';
import { tapKey } from './gpay';
import type { PipelineInput, PipelineResult } from './pipeline';

export type SourceFiles = Pick<PipelineInput, 'timeline' | 'doordash' | 'dashcam' | 'sms' | 'card' | 'gpay'>;

/**
 * Walks `files` newest first; a file other than the newest is a candidate when everything it holds is held by a
 * newer file (`keys` lists what a file holds).
 */
function coveredByNewer<T extends { fileId: string }>(files: readonly T[], keys: (f: T) => string[], out: Set<string>): void {
  const newer = new Set<string>();
  for (let i = files.length - 1; i >= 0; i--) {
    const ks = keys(files[i]!);
    if (i < files.length - 1 && ks.every((k) => newer.has(k))) out.add(files[i]!.fileId);
    for (const k of ks) newer.add(k);
  }
}

/**
 * STO-09: the cheap test on the full run's result; only narrows the search, `sameOutcome` is the proof. Ids of files.
 * `remove`: files that add nothing. `trim` (D-55; design 0030): Timeline files that add only raw positions.
 */
export function supersededCandidates(input: SourceFiles, result: PipelineResult): { remove: Set<string>; trim: Set<string> } {
  const out = new Set<string>();
  const trim = new Set<string>();
  // Timeline: a file with no owned piece and no pending stretch. The newest file of the kind is never one.
  const used = new Set<string>();
  const { facts } = result;
  for (const v of facts.visits) for (const o of v.origins) used.add(o.fileId);
  for (const a of facts.activities) for (const o of a.origins) used.add(o.fileId);
  for (const p of facts.points) used.add(p.origin.fileId);
  for (const p of facts.droppedPoints) used.add(p.origin.fileId);
  // STO-09 (D-55): a file whose only origins are raw positions is cut to them, not removed.
  const positional = new Set<string>();
  for (const p of facts.positions) positional.add(p.origin.fileId);
  for (const p of facts.droppedPositions) positional.add(p.origin.fileId);
  for (const s of facts.stretches) {
    if (s.resolution !== 'pending') continue;
    used.add(s.newerFile);
    for (const id of s.olderFiles) used.add(id);
  }
  input.timeline.slice(0, -1).forEach((f) => {
    if (used.has(f.fileId)) return;
    if (positional.has(f.fileId)) trim.add(f.fileId); else out.add(f.fileId);
  });
  // SRC-04 order ids, SRC-06 (f) fix keys, SRC-09 text records, SRC-13 fuel rows, SRC-14 taps.
  coveredByNewer(input.doordash, (f) => f.orders.map((o) => o.id), out);
  coveredByNewer(input.dashcam, (f) => [...f.fixes, ...f.glitches].map((x) => `${x.epoch},${x.lat},${x.lng}`), out);
  coveredByNewer(input.sms, (f) => f.texts.map((t) => `${t.kind}|${t.time}|${t.store ?? ''}`), out);
  coveredByNewer(input.card ?? [], (f) => f.rows.map(rowKey), out);
  coveredByNewer(input.gpay ?? [], (f) => f.taps.map(tapKey), out);
  return { remove: out, trim };
}

/** What SRC-08 reads of the file summaries: the union of the [first, last] ranges. */
function unionRanges(files: PipelineResult['dashcam']['files']): [number, number][] {
  const rs = files.flatMap((f): [number, number][] => (f.first === null || f.last === null ? [] : [[f.first, f.last]]))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  for (const r of rs) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

function same(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') return a === b || (Number.isNaN(a) && Number.isNaN(b));
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((x, i) => same(x, bb[i]));
  }
  const keys = (o: object): string[] => Object.keys(o).filter((k) => k !== 'origin' && k !== 'origins' && (o as Record<string, unknown>)[k] !== undefined);
  const ka = keys(a), kb = keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

const normal = (r: PipelineResult): unknown => ({
  ...r,
  answerRows: r.answerRows.filter((a) => a.kind !== 'stretches'), // an answered stretch goes with the file that lost it, as below
  facts: { ...r.facts, stretches: r.facts.stretches.filter((s) => s.resolution === 'pending') },
  dashcam: { ...r.dashcam, files: unionRanges(r.dashcam.files) },
});

/**
 * STO-09: the proof. Deep equality, numbers exact; SRC-05 origins ignored; of the SRC-07
 * stretches only pending ones; the dashcam file summaries as the union of their ranges. Every doubt says "different".
 */
export function sameOutcome(a: PipelineResult, b: PipelineResult): boolean {
  return same(normal(a), normal(b));
}

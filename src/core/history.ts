// STO-13 (design 0041): what stands in for removed history. Pure: no DOM, network, storage, clock or randomness.
import type { LatLng } from './geo';
import type { FixKey, DayOffset } from './dashcam';
import type { PickupObservation } from './venues';

export type HistorySourceKind = 'timeline' | 'doordash' | 'dashcam' | 'sms';

/** STO-13: the file a removal cut or removed, kept for evidence and origins. */
export interface PreservedFile { fileId: string; kind: HistorySourceKind; fileName: string }
/** LOC-01 reads only these fields of a visit. */
export interface PreservedVisit { start: number; end: number; position: LatLng; semanticType: string | null }
/**
 * SRC-06 (STO-13): the clock period that crossed the seam, as the full run found it. `key` is its first fix (what an answer is
 * keyed to); `lastKey` its last fix, which a cut never removes, so the period is found again after the cut.
 */
export interface PreservedClock {
  key: FixKey; lastKey: FixKey; winningBinMs: number;
  /** The anchors of the days whose first vote is before the seam, as computed (`firstEpoch` included). */
  anchors: DayOffset[];
  /** The UTC day number (`epoch` / 86 400) of the last kept anchor's day: a later computed day must come after it. */
  lastDay: number;
}
/** VEH-07, VEH-09, OUT-09 (STO-13): one counted drive trip before the seam. */
export interface PreservedTrip { vehicle: string; start: number; miles: number; dashcam: boolean; business: boolean }

/** STO-13: what stands for the removed data, all before `at` (the seam T). */
export interface PreservedFacts {
  at: number;
  files: PreservedFile[];
  pickups: PickupObservation[];
  visits: PreservedVisit[];
  clocks: PreservedClock[];
  trips: PreservedTrip[];
}

/** STO-13: one `history_fact` row; `json` is the fact as JSON text. */
export interface HistoryFactRow { kind: 'file' | 'pickup' | 'visit' | 'clock' | 'trip'; json: string }

/**
 * STO-13: the facts as vault rows. The seam travels with the facts: each `file` row holds the seam of the removal that
 * wrote it, and the facts' seam is the latest (design 0041, Q1 option b: a reset of the cutoff keeps the facts and their seam).
 */
export function factRows(f: PreservedFacts): HistoryFactRow[] {
  return [
    ...f.files.map((x): HistoryFactRow => ({ kind: 'file', json: JSON.stringify({ ...x, at: f.at }) })),
    ...f.pickups.map((x): HistoryFactRow => ({ kind: 'pickup', json: JSON.stringify(x) })),
    ...f.visits.map((x): HistoryFactRow => ({ kind: 'visit', json: JSON.stringify(x) })),
    ...f.clocks.map((x): HistoryFactRow => ({ kind: 'clock', json: JSON.stringify(x) })),
    ...f.trips.map((x): HistoryFactRow => ({ kind: 'trip', json: JSON.stringify(x) })),
  ];
}

/** STO-13: the facts of the vault's rows, or null when there are none. */
export function factsOf(rows: readonly HistoryFactRow[]): PreservedFacts | null {
  const f: PreservedFacts = { at: 0, files: [], pickups: [], visits: [], clocks: [], trips: [] };
  for (const r of rows) {
    const v = JSON.parse(r.json) as Record<string, unknown>;
    switch (r.kind) {
      case 'file': { const { at, ...file } = v as unknown as { at: number } & PreservedFile; f.at = Math.max(f.at, at); f.files.push(file); break; }
      case 'pickup': f.pickups.push(v as unknown as PickupObservation); break;
      case 'visit': f.visits.push(v as unknown as PreservedVisit); break;
      case 'clock': f.clocks.push(v as unknown as PreservedClock); break;
      case 'trip': f.trips.push(v as unknown as PreservedTrip); break;
    }
  }
  return f.files.length === 0 ? null : f;
}

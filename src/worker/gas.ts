// LOC-04 (b) to (e), design 0062: the gas station suggestions, computed when the queue is read from the run's candidate stops, the
// applied answers and the cached map tiles. They change no miles, so a tile that arrives needs no run. No network here.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { answerMatches, gasAnswerAt, stopKey } from '../core/classify';
import type { FuelPayment } from '../core/fuel';
import { suggestGas, type Fuel, type GasStop, type GasSuggestion } from '../core/gas';
import { learnStations, type GasYes } from '../core/places';
import type { KeptAnswer } from '../core/pipeline';
import type { Item, Stop } from '../core/segment';
import { keptKeyMatches } from '../core/segment-google';
import type { TimeRange } from '../core/timeline';
import { POLICIES } from '../services/policies';
import { fuelPath, readFuel } from '../services/overpass';
import { answerKey, cutoffMs, freshServiceAnswers, readAnswers, readVaultInputs, type AnswerKind, type AnswerTypes, type StoredRow } from '../storage/vault';
import { isUnapplied, readAppliedSet } from './pending';

export interface GasFound extends GasSuggestion { stop: GasStop }
export interface GasIndex {
  /** By the stop's seq. */
  found: Map<number, GasFound>;
  /** LOC-04 (c): the request paths of the tiles that hold a candidate stop and have no fresh answer, newest stop first. */
  waiting: string[];
}

/** LOC-04 (b): `stops` is the run's `gasStops` output. */
export function readGas(vault: Database, work: Database, items: readonly Item[], stops: readonly GasStop[], now: number): GasIndex {
  const found = new Map<number, GasFound>();
  if (stops.length === 0) return { found, waiting: [] };
  const applied = readAppliedSet(work);
  const stored = readAnswers(vault, ['gas', 'kept', 'categories']);
  // STO-16 (e): an answer not applied yet keeps its item, which then shows the answer.
  const read = stored.filter((s) => !isUnapplied(applied, s));
  const yes = read.filter((s) => s.kind === 'gas').map((s) => s.value as GasYes);
  const kept = (rows: readonly StoredRow[], rule: KeptAnswer['rule']): KeptAnswer[] => rows.filter((s) => s.kind === 'kept').map((s) => s.value as KeptAnswer).filter((k) => k.rule === rule);
  const no = kept(read, 'LOC-04'), explained = kept(stored, 'CAN-07');
  const cancelled = stored.filter((s) => s.kind === 'categories' && (s.value as { category: string }).category === 'cancelled_order').map((s) => s.value as TimeRange);
  const pending = stored.filter((s) => isUnapplied(applied, s));
  const pendingYes = pending.filter((s) => s.kind === 'gas').map((s) => s.value as GasYes), pendingNo = kept(pending, 'LOC-04');
  const stations = learnStations(yes);
  const from = cutoffMs(readVaultInputs(vault)); // STO-13 (i): removed history asks nothing and sends nothing
  const answers = freshServiceAnswers(vault, 'overpass', now - POLICIES['overpass']!.cacheMs!); // NET-04: an expired tile is not read
  const tiles = new Map<string, Fuel[]>();
  const waiting = new Set<string>();
  for (const stop of [...stops].sort((a, b) => b.start - a.start)) {
    const it = items[stop.seq] as Stop, into = items[stop.seq - 1];
    if (from !== null && stop.end < from) continue;
    if (gasAnswerAt(yes, it) !== null || no.some((k) => keptKeyMatches(k, stopKey(it)))) continue; // (d)
    // The user already said what this stop was: "Personal stop", "Waiting", "Cancelled order", or left its CAN-01 or CAN-02 item as computed (e).
    if (explained.some((k) => keptKeyMatches(k, stopKey(it))) || (into !== undefined && cancelled.some((c) => answerMatches(c, it.cancels ?? into)))
      || it.closed?.some((c) => c.rule === 'CAN-01' || c.rule === 'CAN-02') === true) continue;
    const path = fuelPath(stop.position);
    // A stop over 15 min is suggested by its payments alone (LOC-07): no map tile is asked for it.
    let fuel = stop.long ? [] : tiles.get(path);
    if (fuel === undefined) {
      const text = answers.get(path);
      const read = text === undefined ? null : readFuel(text);
      if (read === null) waiting.add(path);
      fuel = read ?? [];
      tiles.set(path, fuel);
    }
    // STO-16 (e), REV-06: a saved answer keeps its item until a run applies it, even when its source is gone (a cleared or expired tile), so nothing
    // else can be approved over it. A CAN-07 stop's own row shows its answer.
    const waits = !it.evidence.some((e) => e.rule === 'CAN-07') && (gasAnswerAt(pendingYes, it) !== null || pendingNo.some((k) => keptKeyMatches(k, stopKey(it))));
    const s = suggestGas(stop, stations, fuel) ?? (waits ? { confidence: 1, evidence: [{ rule: 'LOC-04', note: 'you answered this; the answer is not applied yet' }] } : null);
    if (s !== null) found.set(stop.seq, { ...s, stop });
  }
  return { found, waiting: [...waiting] };
}

const rulesOf = (it: Item | undefined): string[] => (it === undefined ? [] : it.reviews.map((r) => r.rule));
/** LOC-04 (e): the stop's own item that takes the suggestion in: an open CAN-07, CAN-01, CAN-02 or CAN-05, which offers "Refueling" itself and only gains the evidence; null when the suggestion is its own item. */
export const gasCarrier = (it: Item | undefined): 'CAN-01' | 'CAN-02' | 'CAN-05' | 'CAN-07' | null => {
  const rules = rulesOf(it);
  return (['CAN-07', 'CAN-01', 'CAN-02', 'CAN-05'] as const).find((r) => rules.includes(r)) ?? null;
};

/**
 * LOC-07 step 10: the fuel payments inside a drive that still ask whether to add a gas station stop: no applied answer of either kind. A saved
 * answer not applied yet keeps the question, which then shows it (STO-16 e).
 */
export function fuelQuestions(vault: Database, work: Database, payments: readonly FuelPayment[]): FuelPayment[] {
  const asked = payments.filter((p) => p.ask);
  if (asked.length === 0) return [];
  const applied = readAppliedSet(work);
  const answered = readAnswers(vault, ['gas', 'kept']).filter((s) => !isUnapplied(applied, s) && (s.kind === 'gas' || (s.value as KeptAnswer).rule === 'LOC-07'));
  return asked.filter((p) => !answered.some((s) => keptKeyMatches(s.value as KeptAnswer, { start: p.time, end: p.time, position: p.position! })));
}

/** LOC-04 (d), (e): "gas station" and "not a gas station" (or a CAN-01 or CAN-02 item left as computed) of one stop replace each other; the stored answers to delete. */
export function gasExclusions(stored: readonly StoredRow[], put: readonly { kind: AnswerKind; value: Record<string, unknown> }[]): { kind: AnswerKind; key: string }[] {
  const against = (k: AnswerKind, v: unknown): boolean => k === 'kept' && ['LOC-04', 'LOC-07', 'CAN-01', 'CAN-02'].includes((v as KeptAnswer).rule);
  const sided = (p: { kind: AnswerKind; value: unknown }): boolean => p.kind === 'gas' || against(p.kind, p.value);
  const puts = put.filter(sided);
  if (puts.length === 0) return [];
  return stored.filter((s) => sided(s) && puts.some((p) => (p.kind === 'gas') !== (s.kind === 'gas') && keptKeyMatches(p.value as unknown as KeptAnswer, s.value as KeptAnswer)))
    .map((s) => ({ kind: s.kind, key: answerKey(s.kind, s.value as AnswerTypes[typeof s.kind]) }));
}

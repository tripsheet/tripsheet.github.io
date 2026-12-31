// Gas station suggestions (LOC-04 b, designs 0005 and 0062): which stops can be one, and what says so.
// Pure: no DOM, network, storage, clock or randomness. Nothing here types a stop: only the user's answer does (LOC-04 d).
import type { OrderEvent } from './doordash';
import type { FuelPayment } from './fuel';
import { distanceText, haversineMeters, type LatLng } from './geo';
import { DEDUCTIBLE } from './golden';
import type { Evidence, Item } from './items';
import { stationAt, type Station } from './places';
import { clearDrive } from './report';

const MINUTE_MS = 60_000;
/** LOC-04 b: starting values, to check on golden data. */
const MIN_STAY_MS = 3 * MINUTE_MS;
const MAX_STAY_MS = 15 * MINUTE_MS;
/** LOC-07 step 9: a stop with a fuel payment may be suggested up to this long. */
const MAX_PAID_STAY_MS = 30 * MINUTE_MS;
const EVENT_NEAR_MS = 2 * MINUTE_MS;
const FUEL_METERS = 100;
const STATION_CONFIDENCE = 0.85;
const FUEL_CONFIDENCE = 0.7;

/** A stop that can get a suggestion, by its place in the timeline; answers are not looked at here. `placeId`: its Google visit's. */
export interface GasStop {
  seq: number; start: number; end: number; position: LatLng; placeId: string | null;
  /** LOC-07: the fuel payments at this stop, as a source of the suggestion. */
  paid?: GasSuggestion;
  /** Over 15 min: only the payments suggest it (LOC-07), not a learned station or OpenStreetMap. */
  long?: true;
}
/** An OpenStreetMap `amenity=fuel` element: `id` as `node/123`; `name` is untrusted text. */
export interface Fuel { id: string; name: string | null; position: LatLng }
/** `station`: the nearest OpenStreetMap station's name (untrusted text), null when it has none or only a learned station matches; absent when only a payment suggests it. */
export interface GasSuggestion { confidence: number; evidence: Evidence[]; station?: string | null }

/**
 * LOC-04 (b): the stops that are not home, last 3 to 15 min (to 30 min with a fuel payment, LOC-07) and have no order event inside
 * them or within 2 min.
 */
export function gasStops(items: readonly Item[], unattached: readonly Pick<OrderEvent, 'time'>[], visits: readonly { placeId: string | null }[], payments: readonly FuelPayment[] = []): GasStop[] {
  const paidAt = new Map<number, GasSuggestion>();
  for (const p of payments) {
    if (!p.atStop || p.seq === null) continue;
    const at = paidAt.get(p.seq) ?? { confidence: 0, evidence: [] };
    paidAt.set(p.seq, { confidence: Math.max(at.confidence, p.confidence), evidence: [...at.evidence, ...p.evidence] });
  }
  const times = [...items.flatMap((it) => (it.kind === 'stop' ? it.events.map((e) => e.time) : [])), ...unattached.map((e) => e.time)].sort((a, b) => a - b);
  const out: GasStop[] = [];
  let k = 0; // items run in time order, so the first event that is not too early only moves forward
  items.forEach((it, seq) => {
    if (it.kind !== 'stop') return;
    while (k < times.length && times[k]! < it.start - EVENT_NEAR_MS) k++;
    const stay = it.end - it.start;
    const paid = paidAt.get(seq);
    if (it.type.value === 'home' || stay < MIN_STAY_MS || stay > (paid ? MAX_PAID_STAY_MS : MAX_STAY_MS) || (k < times.length && times[k]! <= it.end + EVENT_NEAR_MS)) return;
    out.push({ seq, start: it.start, end: it.end, position: it.position.value, placeId: it.visit === null ? null : visits[it.visit]?.placeId ?? null,
      ...(paid ? { paid } : {}), ...(stay > MAX_STAY_MS ? { long: true as const } : {}) });
  });
  return out;
}

/** LOC-04 (b): the suggestion of one stop: a learned station (0.85), the nearest fuel element within 100 m (0.7), its fuel payments (LOC-07), or null when no source fires. */
export function suggestGas(stop: Pick<GasStop, 'position' | 'placeId' | 'paid' | 'long'>, stations: readonly Station[], fuel: readonly Fuel[]): GasSuggestion | null {
  const evidence: Evidence[] = [];
  let confidence = 0;
  const at = stop.long ? null : stationAt(stations, stop.position, stop.placeId);
  if (at !== null) {
    confidence = STATION_CONFIDENCE;
    evidence.push({ rule: 'LOC-04', note: `${at.station.id}, a gas station learned from ${at.station.answers === 1 ? 'your answer' : `${at.station.answers} answers of yours`}, ${distanceText(at.meters)} away, matched by ${at.by === 'placeId' ? "Google's place id" : 'position'} (confidence ${STATION_CONFIDENCE})` });
  }
  let near: { fuel: Fuel; meters: number } | null = null;
  for (const f of stop.long ? [] : fuel) {
    const meters = haversineMeters(f.position, stop.position);
    if (meters <= FUEL_METERS && (near === null || meters < near.meters)) near = { fuel: f, meters };
  }
  if (near !== null) {
    confidence = Math.max(confidence, FUEL_CONFIDENCE);
    evidence.push({ rule: 'LOC-04', note: `OpenStreetMap has a gas station ${distanceText(near.meters)} away${near.fuel.name === null ? '' : `, "${near.fuel.name}"`} (${near.fuel.id}, amenity=fuel; confidence ${FUEL_CONFIDENCE})` });
  }
  if (stop.paid) { confidence = Math.max(confidence, stop.paid.confidence); evidence.push(...stop.paid.evidence); }
  return evidence.length === 0 ? null : { confidence, evidence, ...(at !== null || near !== null ? { station: near?.fuel.name ?? null } : {}) };
}

/**
 * REV-06 (design 0062): whether a "gas station" answer on this stop could add deductible miles, so it is never marked "suggested". CLS-14 can only
 * act between two stops that are not home; there, every drive in and out must already be deductible with nothing in review.
 */
export function gasMayAddMiles(items: readonly Item[], seq: number): boolean {
  let open = false;
  for (const step of [-1, 1]) {
    for (let i = seq + step; ; i += step) {
      const it = items[i];
      if (it === undefined || (it.kind === 'stop' && !it.offerPoint && it.type.value === 'home')) return false;
      if (it.kind === 'stop') { if (it.offerPoint) continue; break; } // EVT-08 c: an offer point is passed over
      if (it.mode === 'drive' && !(clearDrive(it) && (DEDUCTIBLE as readonly string[]).includes(it.category.value))) open = true;
    }
  }
  return open;
}

// Gas station suggestions (LOC-04 b, designs 0005 and 0062): which stops can be one, and what says so.
// Pure: no DOM, network, storage, clock or randomness. Nothing here types a stop: only the user's answer does (LOC-04 d).
import type { OrderEvent } from './doordash';
import { distanceText, haversineMeters, type LatLng } from './geo';
import { DEDUCTIBLE } from './golden';
import { stationAt, type Station } from './places';
import { clearDrive } from './report';
import type { Evidence, Item } from './segment';

const MINUTE_MS = 60_000;
/** LOC-04 b: starting values, to check on golden data. */
const MIN_STAY_MS = 3 * MINUTE_MS;
const MAX_STAY_MS = 15 * MINUTE_MS;
const EVENT_NEAR_MS = 2 * MINUTE_MS;
const FUEL_METERS = 100;
const STATION_CONFIDENCE = 0.85;
const FUEL_CONFIDENCE = 0.7;

/** A stop that can get a suggestion, by its place in the timeline; answers are not looked at here. `placeId`: its Google visit's. */
export interface GasStop { seq: number; start: number; end: number; position: LatLng; placeId: string | null }
/** An OpenStreetMap `amenity=fuel` element: `id` as `node/123`; `name` is untrusted text. */
export interface Fuel { id: string; name: string | null; position: LatLng }
export interface GasSuggestion { confidence: number; evidence: Evidence[] }

/** LOC-04 (b): the stops that are not home, last 3 to 15 min and have no order event inside them or within 2 min. */
export function gasStops(items: readonly Item[], unattached: readonly Pick<OrderEvent, 'time'>[], visits: readonly { placeId: string | null }[]): GasStop[] {
  const times = [...items.flatMap((it) => (it.kind === 'stop' ? it.events.map((e) => e.time) : [])), ...unattached.map((e) => e.time)].sort((a, b) => a - b);
  const out: GasStop[] = [];
  let k = 0; // items run in time order, so the first event that is not too early only moves forward
  items.forEach((it, seq) => {
    if (it.kind !== 'stop') return;
    while (k < times.length && times[k]! < it.start - EVENT_NEAR_MS) k++;
    const stay = it.end - it.start;
    if (it.type.value === 'home' || stay < MIN_STAY_MS || stay > MAX_STAY_MS || (k < times.length && times[k]! <= it.end + EVENT_NEAR_MS)) return;
    out.push({ seq, start: it.start, end: it.end, position: it.position.value, placeId: it.visit === null ? null : visits[it.visit]?.placeId ?? null });
  });
  return out;
}

/** LOC-04 (b): the suggestion of one stop: a learned station (0.85), the nearest fuel element within 100 m (0.7), or null when no source fires. */
export function suggestGas(stop: Pick<GasStop, 'position' | 'placeId'>, stations: readonly Station[], fuel: readonly Fuel[]): GasSuggestion | null {
  const evidence: Evidence[] = [];
  let confidence = 0;
  const at = stationAt(stations, stop.position, stop.placeId);
  if (at !== null) {
    confidence = STATION_CONFIDENCE;
    evidence.push({ rule: 'LOC-04', note: `${at.station.id}, a gas station learned from ${at.station.answers === 1 ? 'your answer' : `${at.station.answers} answers of yours`}, ${distanceText(at.meters)} away, matched by ${at.by === 'placeId' ? "Google's place id" : 'position'} (confidence ${STATION_CONFIDENCE})` });
  }
  let near: { fuel: Fuel; meters: number } | null = null;
  for (const f of fuel) {
    const meters = haversineMeters(f.position, stop.position);
    if (meters <= FUEL_METERS && (near === null || meters < near.meters)) near = { fuel: f, meters };
  }
  if (near !== null) {
    confidence = Math.max(confidence, FUEL_CONFIDENCE);
    evidence.push({ rule: 'LOC-04', note: `OpenStreetMap has a gas station ${distanceText(near.meters)} away${near.fuel.name === null ? '' : `, "${near.fuel.name}"`} (${near.fuel.id}, amenity=fuel; confidence ${FUEL_CONFIDENCE})` });
  }
  return evidence.length === 0 ? null : { confidence, evidence };
}

/**
 * REV-06 (design 0062): whether a "gas station" answer on this stop could add deductible miles, so it is never given in bulk. CLS-14 can only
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

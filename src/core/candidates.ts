// Candidate venues of an unexplained stop (VEN-06, design 0063): registry stores and map places, ranked, never one guess.
// Pure: no DOM, network, storage, clock or randomness. Nothing here says what a stop was: only the user's answer does (CAN-07 d).
import { haversineMeters, type LatLng } from './geo';
import { storeMatchMeters, venuesNear, type Registry } from './venues';

/** The longest name an answer can hold; a longer store name is not offered. */
export const MAX_VENUE_NAME = 200;
/** VEN-06 (c): map places farther than this are dropped. A starting value. */
export const MAP_RADIUS_METERS = 200;
/** VEN-06 (d): starting values, in tenths so that sums stay exact. */
const BANDS: readonly (readonly [meters: number, tenths: number])[] = [[50, 5], [100, 4], [200, 3]];
const FAR_TENTHS = 2;
const REGULAR_PICKUPS = 3;

/** CAN-07 (d): the place the user marked, saved with the answer. `id`: the OpenStreetMap element (`node/1`); null for a registry store. */
export interface PickedVenue { name: string; id: string | null }
/** VEN-06 (b): a store within the store match distance of the stop; `pickups` counts the past pickups at its matching places. */
export interface RegistryCandidate { store: string; meters: number; pickups: number }
/** VEN-06 (c): an OpenStreetMap place; `name` and `kind` are untrusted text. */
export interface MapPlace { id: string; kind: string; name: string; position: LatLng }
export interface Candidate extends PickedVenue { meters: number; /** The map's kind; null for a registry store. */ kind: string | null; pickups: number; confidence: number }

export function registryCandidates(registry: Pick<Registry, 'venues' | 'pins'>, p: LatLng): RegistryCandidate[] {
  const near = [...registry.venues, ...registry.pins].filter((v) => haversineMeters(v.center, p) <= storeMatchMeters(v));
  return venuesNear(registry, p).filter((c) => c.store.trim() !== '' && c.store.length <= MAX_VENUE_NAME)
    .map((c) => ({ ...c, pickups: near.filter((v) => v.store === c.store).reduce((n, v) => n + v.folded.length, 0) }));
}

/** VEN-06 (c) to (e): both sources in one list: by confidence, then distance, then name. */
export function rankCandidates(stores: readonly RegistryCandidate[], map: readonly MapPlace[], p: LatLng): Candidate[] {
  const confidence = (meters: number, pickups: number): number =>
    ((BANDS.find(([m]) => meters <= m)?.[1] ?? FAR_TENTHS) + (pickups >= REGULAR_PICKUPS ? 1 : 0)) / 10;
  const known = new Set(stores.map((s) => s.store.toLowerCase()));
  return [
    ...stores.map((s): Candidate => ({ name: s.store, id: null, meters: s.meters, kind: null, pickups: s.pickups, confidence: confidence(s.meters, s.pickups) })),
    ...map.map((m) => ({ m, meters: haversineMeters(m.position, p) })).filter(({ m, meters }) => meters <= MAP_RADIUS_METERS && !known.has(m.name.toLowerCase()))
      .map(({ m, meters }): Candidate => ({ name: m.name, id: m.id, meters, kind: m.kind, pickups: 0, confidence: confidence(meters, 0) })),
  ].sort((a, b) => b.confidence - a.confidence || a.meters - b.meters || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

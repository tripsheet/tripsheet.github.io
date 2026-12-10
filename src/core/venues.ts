// Venue registry from pickup observations and manual venues (design 0012; rules VEN-01 to VEN-05, VEN-07).
// Pure: no DOM, network, storage, clock or randomness. Recomputed from all observations on every build.
import { clusterWithin, haversineMeters, placeHolds, type LatLng } from './geo';
import type { AttachRule, Evidence, Inferred, KnownPlace, PositionSource, Review } from './segment';
import type { TimeRange } from './timeline';

// ---- Numbers (starting values, to check on golden data; design 0012) ----
/** VEN-01: observations of one store within this distance of each other, transitively, are one place (D-51, design 0023). */
const PLACE_JOIN_METERS = 300;
/** Conventions: store match distance = max(radius, MATCH_MIN_RADIUS) + MATCH_MARGIN. */
const MATCH_MIN_RADIUS_METERS = 200;
const MATCH_MARGIN_METERS = 150;
/** VEN-03: a learned center is offered to EVT-02 only from this many observations at the store's one place. */
export const CENTER_MIN_FOLDED = 3;
const LEARNED_CONFIDENCE = 0.9;
const MANUAL_CONFIDENCE = 1;
/** VEN-02: positions of real stops (SEG-14 a to c). */
const REAL_SOURCES: readonly PositionSource[] = ['dashcam_arrival', 'dashcam_fix', 'timeline_visit'];

// ---- Types (design 0012, section 4) ----
export interface PickupObservation {
  store: string;
  order: string;
  attach: AttachRule;
  stop: TimeRange;
  position: LatLng;
  source: PositionSource;
  visitHome: boolean;
}
/** A venue the user placed by hand (VEN-07); lives in the vault. */
export interface ManualVenue { store: string; position: LatLng }
/** One place of a store (VEN-01); `place` is its index within the store, 0 = first seen. */
export interface Venue {
  store: string; place: number; center: LatLng; radius: number; source: 'learned' | 'manual';
  folded: string[];
  confidence: number; evidence: Evidence[];
}
export interface Registry {
  venues: Venue[];
  reviews: Review[];
  skipped: { order: string; reason: string }[];
}

const evidence = (rule: string, note: string): Evidence => ({ rule, note });
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const mean = (ps: readonly LatLng[]): LatLng => ({
  lat: ps.reduce((s, p) => s + p.lat, 0) / ps.length,
  lng: ps.reduce((s, p) => s + p.lng, 0) / ps.length,
});
const farthest = (center: LatLng, ps: readonly LatLng[]): number =>
  Math.max(0, ...ps.map((p) => haversineMeters(center, p)));

/** Conventions: a point is at a registry venue within this distance of its center. */
export function storeMatchMeters(v: Venue): number {
  return Math.max(v.radius, MATCH_MIN_RADIUS_METERS) + MATCH_MARGIN_METERS;
}

export function buildRegistry(
  obs: readonly PickupObservation[], manual: readonly ManualVenue[], homes: readonly Pick<KnownPlace, 'center' | 'reach' | 'from' | 'until'>[],
): Registry {
  const skipped: Registry['skipped'] = [];
  const reviews: Review[] = [];
  const skip = (o: PickupObservation, reason: string): void => { skipped.push({ order: o.order, reason }); };

  // VEN-04: pickups at a real stop (SEG-14 a to c), whatever the attachment except EVT-07.
  const atRealStop = obs.filter((o) => o.store !== '' && o.attach !== 'EVT-07' && REAL_SOURCES.includes(o.source));
  // VEN-01, VEN-02, VEN-05: which pickups are observations.
  const kept: PickupObservation[] = [];
  for (const o of [...obs].sort((a, b) => byText(a.order, b.order))) {
    if (o.store === '') skip(o, 'SRC-03: no store name');
    else if (o.attach !== 'EVT-01') skip(o, `VEN-01: attached by ${o.attach}, not by time`);
    else if (!REAL_SOURCES.includes(o.source)) skip(o, `VEN-02: ${o.source} is not the position of a real stop`);
    else if (homes.some((h) => placeHolds(h, o.position, o.stop.start, o.stop.end))) skip(o, 'VEN-01: the stop is at a home');
    else if (o.visitHome) skip(o, 'VEN-01: the stop is a Google HOME visit');
    else if (kept.some((k) => k.store === o.store && k.stop.start === o.stop.start && k.stop.end === o.stop.end)) {
      skip(o, 'VEN-01: the stop already counts once for this store'); // the lowest order id stands
    } else kept.push(o);
  }

  const stores = [...new Set([...kept.map((o) => o.store), ...manual.map((m) => m.store)])].sort(byText);
  const venues: Venue[] = [];
  for (const store of stores) {
    const mine = kept.filter((o) => o.store === store).sort((a, b) => a.stop.start - b.stop.start || byText(a.order, b.order));
    const pinned = manual.find((m) => m.store === store);

    if (pinned) {
      // VEN-07: the manual position wins, radius 0; none of the observations build a circle.
      const venue: Venue = {
        store, place: 0, center: pinned.position, radius: 0, source: 'manual',
        folded: [],
        confidence: MANUAL_CONFIDENCE,
        evidence: [evidence('VEN-07', `placed by hand; ${mine.length} observations kept for audit (${mine.map((o) => o.order).join(', ')}), none move it`)],
      };
      // VEN-04: any pickup of this store at a real stop (not only those that are observations) farther
      // than the store match distance may be another branch.
      const limit = storeMatchMeters(venue);
      for (const o of atRealStop.filter((x) => x.store === store).sort((a, b) => a.stop.start - b.stop.start || byText(a.order, b.order))) {
        const m = haversineMeters(pinned.position, o.position);
        if (m <= limit) continue;
        reviews.push({
          rule: 'VEN-04',
          question: `A different branch of ${store}? This pickup stop is ${Math.round(m)} m from where you placed the store.`,
          key: { ...o.stop, position: o.position },
        });
      }
      venues.push(venue);
      continue;
    }

    // VEN-01 (D-51): single linkage at 300 m; groups come in time order, so place 0 is the first seen.
    const groups = clusterWithin(mine.map((o) => o.position), PLACE_JOIN_METERS);
    groups.forEach((g, place) => {
      const ps = g.map((i) => mine[i]!.position);
      const center = mean(ps);
      const ev = [evidence('VEN-01', `${g.length} observations folded`)];
      if (groups.length > 1) ev.push(evidence('VEN-01', `place ${place + 1} of ${groups.length} of ${store}, ${PLACE_JOIN_METERS} m grouping`));
      venues.push({
        store, place, center, radius: farthest(center, ps), source: 'learned',
        folded: g.map((i) => mine[i]!.order), confidence: LEARNED_CONFIDENCE, evidence: ev,
      });
    });
  }
  return { venues, reviews, skipped };
}

/** VEN-03: how many places the store has (0 when it has no venue). */
export function placeCount(reg: Registry, store: string): number {
  return reg.venues.filter((x) => x.store === store).length;
}

/**
 * EVT-02 / SEG-14 d: the center an interpolated pickup stop of this store moves to (VEN-03, VEN-07), else null.
 * A learned store has one only when it has exactly one place, with CENTER_MIN_FOLDED observations or more (D-51).
 */
export function learnedCenter(reg: Registry, store: string): Inferred<LatLng> | null {
  const mine = reg.venues.filter((x) => x.store === store);
  const v = mine[0];
  if (!v) return null;
  if (v.source === 'manual') return { value: v.center, confidence: v.confidence, evidence: [evidence('VEN-07', 'placed by hand')] };
  if (mine.length !== 1 || v.folded.length < CENTER_MIN_FOLDED) return null;
  return { value: v.center, confidence: v.confidence, evidence: [evidence('VEN-03', `${v.folded.length} observations`)] };
}

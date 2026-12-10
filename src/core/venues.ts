// Venue registry from pickup observations and manual venues (design 0012; rules VEN-01 to VEN-05, VEN-07).
// Pure: no DOM, network, storage, clock or randomness. Recomputed from all observations on every build.
import { haversineMeters, placeHolds, type LatLng } from './geo';
import type { AttachRule, Evidence, Inferred, KnownPlace, PositionSource, Review } from './segment';
import type { TimeRange } from './timeline';

// ---- Numbers (starting values, to check on golden data; design 0012) ----
/** VEN-01: an observation that would make the circle's radius exceed this is not folded in. */
const MAX_RADIUS_METERS = 5000;
/** VEN-03: leave-one-out test, only from this many observations; outlier beyond max(floor, factor x radius). */
const OUTLIER_MIN_OBSERVATIONS = 3;
const OUTLIER_FLOOR_METERS = 2000;
const OUTLIER_RADIUS_FACTOR = 2;
/** Conventions: store match distance = max(radius, MATCH_MIN_RADIUS) + MATCH_MARGIN. */
const MATCH_MIN_RADIUS_METERS = 200;
const MATCH_MARGIN_METERS = 150;
/** VEN-03: a learned center is offered to EVT-02 only from this many kept observations. */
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
export interface Venue {
  store: string; center: LatLng; radius: number; source: 'learned' | 'manual';
  folded: string[]; dropped: string[]; capped: string[];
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
        store, center: pinned.position, radius: 0, source: 'manual',
        folded: [], dropped: [], capped: [],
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

    // VEN-03: leave-one-out outliers, one pass against the original others.
    let live = mine;
    const dropped: PickupObservation[] = [];
    const notes: string[] = [];
    if (mine.length >= OUTLIER_MIN_OBSERVATIONS) {
      const flagged = mine.filter((o) => {
        const others = mine.filter((x) => x !== o).map((x) => x.position);
        const center = mean(others);
        const limit = Math.max(OUTLIER_FLOOR_METERS, OUTLIER_RADIUS_FACTOR * farthest(center, others));
        const m = haversineMeters(o.position, center);
        if (m > limit) notes.push(`${o.order} ${Math.round(m)} m from the others (limit ${Math.round(limit)} m)`);
        return m > limit;
      });
      if (flagged.length * 2 < mine.length) {
        dropped.push(...flagged);
        live = mine.filter((o) => !flagged.includes(o));
      } else notes.length = 0; // half or more flagged: none dropped, the 5 km cap decides
    }

    // VEN-01: fold in time order; the first place seen keeps the name.
    const folded: PickupObservation[] = [];
    const capped: PickupObservation[] = [];
    for (const o of live) {
      const ps = [...folded, o].map((x) => x.position);
      const radius = farthest(mean(ps), ps);
      if (radius > MAX_RADIUS_METERS) {
        capped.push(o);
        const away = haversineMeters(mean(folded.map((x) => x.position)), o.position);
        reviews.push({
          rule: 'VEN-01',
          question: `Two places share the store name ${store}? This pickup stop is ${(away / 1000).toFixed(1)} km from the store's other pickups.`,
          key: { ...o.stop, position: o.position },
        });
      } else folded.push(o);
    }
    const center = mean(folded.map((o) => o.position));
    const ev = [evidence('VEN-01', `${folded.length} observations folded`)];
    if (dropped.length > 0) ev.push(evidence('VEN-03', `dropped as outliers: ${notes.join('; ')}`));
    if (capped.length > 0) ev.push(evidence('VEN-01', `${capped.length} observations over the 5 km cap, sent to review`));
    venues.push({
      store, center, radius: farthest(center, folded.map((o) => o.position)), source: 'learned',
      folded: folded.map((o) => o.order), dropped: dropped.map((o) => o.order), capped: capped.map((o) => o.order),
      confidence: LEARNED_CONFIDENCE, evidence: ev,
    });
  }
  return { venues, reviews, skipped };
}

/** EVT-02 / SEG-14 d: the center an interpolated pickup stop of this store moves to (VEN-03, VEN-07), else null. */
export function learnedCenter(reg: Registry, store: string): Inferred<LatLng> | null {
  const v = reg.venues.find((x) => x.store === store);
  if (!v) return null;
  if (v.source === 'manual') return { value: v.center, confidence: v.confidence, evidence: [evidence('VEN-07', 'placed by hand')] };
  if (v.folded.length < CENTER_MIN_FOLDED) return null;
  return { value: v.center, confidence: v.confidence, evidence: [evidence('VEN-03', `${v.folded.length} observations`)] };
}

// Venue registry from pickup observations and manual venues (design 0012; rules VEN-01 to VEN-05, VEN-07).
// Pure: no DOM, network, storage, clock or randomness. Recomputed from all observations on every build.
import { clusterWithin, distanceText, haversineMeters, placeHolds, type LatLng } from './geo';
import type { AttachRule, Evidence, Inferred, KnownPlace, PositionSource, Review } from './segment';
import type { TimeRange } from './timeline';

// ---- Numbers (starting values, to check on golden data; design 0012) ----
/** VEN-01: observations of one store within this distance of each other, transitively, are one place (D-51, design 0023). */
const PLACE_JOIN_METERS = 300;
/** VEN-01: places of one store within this distance, transitively, are one site; a Google visit this close to a dashcam observation of its store is dropped (D-51 amended, design 0024). */
const SAME_SITE_METERS = 1000;
/** VEN-01: reason prefix of a Google visit dropped because the dashcam saw the store nearby (golden counts read it). */
export const DASHCAM_WINS_REASON = 'VEN-01: Google visit';
/** Conventions: store match distance = max(radius, MATCH_MIN_RADIUS) + MATCH_MARGIN. */
const MATCH_MIN_RADIUS_METERS = 200;
const MATCH_MARGIN_METERS = 150;
/** VEN-03: a learned center is offered to EVT-02 only from this many observations at the main place of the store's one site. */
export const CENTER_MIN_FOLDED = 3;
const LEARNED_CONFIDENCE = 0.9;
const MANUAL_CONFIDENCE = 1;
/** VEN-02: positions of real stops (SEG-14 a to c). */
const REAL_SOURCES: readonly PositionSource[] = ['dashcam_arrival', 'dashcam_fix', 'timeline_visit'];
/** VEN-01 (design 0024): positions the car's own fixes give (SEG-14 a, b). */
const DASHCAM_SOURCES: readonly PositionSource[] = ['dashcam_arrival', 'dashcam_fix'];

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
/** One place of a store (VEN-01); `place` and `site` are indexes within the store, 0 = first seen. */
export interface Venue {
  store: string; place: number; site: number; center: LatLng; radius: number; source: 'learned' | 'manual';
  folded: string[];
  confidence: number; evidence: Evidence[];
}
/**
 * Conventions (design 0024): a matching circle from Google visits the dashcam rule dropped (VEN-01). Only
 * "is this point at the store?" reads it; it is no place or site and never gives a center.
 */
export interface PinCircle { store: string; center: LatLng; radius: number; folded: string[]; evidence: Evidence[] }
export interface Registry {
  /** STO-13: every pickup observation the registry learned from, in time order (a removal preserves those before its seam). */
  observations: PickupObservation[];
  venues: Venue[];
  pins: PinCircle[];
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
export function storeMatchMeters(v: Pick<Venue, 'radius'>): number {
  return Math.max(v.radius, MATCH_MIN_RADIUS_METERS) + MATCH_MARGIN_METERS;
}

/**
 * CLS-07, LOC-06: the stores whose circle holds a point, nearest first. Each place of a store is its own circle
 * (VEN-01, D-51), and so is each pin (design 0024); a store is listed once, at its nearest circle.
 */
export function venuesNear(registry: Pick<Registry, 'venues' | 'pins'>, p: LatLng): { store: string; meters: number }[] {
  return [...registry.venues, ...registry.pins].flatMap((v) => { const m = haversineMeters(v.center, p); return m <= storeMatchMeters(v) ? [{ store: v.store, meters: m }] : []; })
    .sort((a, b) => a.meters - b.meters).filter((c, i, all) => all.findIndex((x) => x.store === c.store) === i);
}

export function buildRegistry(
  obs: readonly PickupObservation[], manual: readonly ManualVenue[], homes: readonly Pick<KnownPlace, 'center' | 'reach' | 'from' | 'until'>[],
  /** STO-13: the order ids of observations read from removed history, for the evidence. */
  fromHistory: ReadonlySet<string> = new Set(),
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
  const pins: PinCircle[] = [];
  for (const store of stores) {
    const mine = kept.filter((o) => o.store === store).sort((a, b) => a.stop.start - b.stop.start || byText(a.order, b.order));
    const pinned = manual.find((m) => m.store === store);

    if (pinned) {
      // VEN-07: the manual position wins, radius 0; none of the observations build a circle.
      const venue: Venue = {
        store, place: 0, site: 0, center: pinned.position, radius: 0, source: 'manual',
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
          question: `A different branch of ${store}? This pickup stop is ${distanceText(m)} from where you placed the store.`,
          key: { ...o.stop, position: o.position },
        });
      }
      venues.push(venue);
      continue;
    }

    // VEN-01 (D-51 amended, design 0024): the dashcam wins; a Google visit within 1 km of a dashcam observation of the store is not used.
    const cams = mine.filter((o) => DASHCAM_SOURCES.includes(o.source));
    const dropped: PickupObservation[] = [];
    const used = mine.filter((o) => {
      if (o.source !== 'timeline_visit' || cams.length === 0) return true;
      let near = cams[0]!, d = haversineMeters(o.position, near.position);
      for (const c of cams) { const m = haversineMeters(o.position, c.position); if (m < d) { near = c; d = m; } }
      if (d > SAME_SITE_METERS) return true;
      skip(o, `${DASHCAM_WINS_REASON} ${distanceText(d)} from dashcam observation ${near.order} of ${store}; the dashcam wins (D-51)`);
      dropped.push(o);
      return false;
    });
    // Conventions (design 0024): dropped visits keep small matching circles (300 m groups), so a stop Google
    // recorded at the same pin is still at the store; they make no place, no site and no center.
    for (const g of clusterWithin(dropped.map((o) => o.position), PLACE_JOIN_METERS)) {
      const ps = g.map((i) => dropped[i]!.position);
      const center = mean(ps);
      pins.push({
        store, center, radius: farthest(center, ps), folded: g.map((i) => dropped[i]!.order),
        evidence: [evidence('VEN-01', `${g.length} Google visits near dashcam stops of ${store}; matching only`)],
      });
    }
    // VEN-01: places by single linkage at 300 m, sites at 1 km over the same observations. Both come in time
    // order (0 = first seen); since 300 m < 1 km each place lies in one site, the site of its first observation.
    const positions = used.map((o) => o.position);
    const groups = clusterWithin(positions, PLACE_JOIN_METERS);
    const siteGroups = clusterWithin(positions, SAME_SITE_METERS);
    const siteOf = new Map<number, number>();
    siteGroups.forEach((g, site) => { for (const i of g) siteOf.set(i, site); });
    groups.forEach((g, place) => {
      const ps = g.map((i) => used[i]!.position);
      const center = mean(ps);
      const site = siteOf.get(g[0]!)!;
      const ev = [evidence('VEN-01', `${g.length} observations folded`)];
      const old = g.filter((i) => fromHistory.has(used[i]!.order)).length;
      if (old > 0) ev.push(evidence('STO-13', `${g.length} pickups, ${old} of them from removed history`));
      if (groups.length > 1) {
        ev.push(evidence('VEN-01', `place ${place + 1} of ${groups.length}, site ${site + 1} of ${siteGroups.length} of ${store} (${distanceText(PLACE_JOIN_METERS)} places, ${distanceText(SAME_SITE_METERS)} sites)`));
      }
      venues.push({
        store, place, site, center, radius: farthest(center, ps), source: 'learned',
        folded: g.map((i) => used[i]!.order), confidence: LEARNED_CONFIDENCE, evidence: ev,
      });
    });
  }
  return { observations: [...obs].sort((a, b) => a.stop.start - b.stop.start || byText(a.order, b.order) || byText(a.store, b.store)), venues, pins, reviews, skipped };
}

/** VEN-03: how many sites the store has (0 when it has no venue). */
export function siteCount(reg: Registry, store: string): number {
  return new Set(reg.venues.filter((x) => x.store === store).map((x) => x.site)).size;
}

/** VEN-03: the store's main place: most observations, tie the first seen; undefined when it has no venue. */
function mainPlace(mine: readonly Venue[]): Venue | undefined {
  let best: Venue | undefined;
  for (const v of mine) if (!best || v.folded.length > best.folded.length) best = v;
  return best;
}

/**
 * EVT-02 / SEG-14 d: the center an interpolated pickup stop of this store moves to (VEN-03, VEN-07), else null.
 * A learned store has one only when it has exactly one site whose main place holds CENTER_MIN_FOLDED observations
 * or more (D-51 amended, design 0024); the center is that place's.
 */
export function learnedCenter(reg: Registry, store: string): Inferred<LatLng> | null {
  const mine = reg.venues.filter((x) => x.store === store);
  const first = mine[0];
  if (!first) return null;
  if (first.source === 'manual') return { value: first.center, confidence: first.confidence, evidence: [evidence('VEN-07', 'placed by hand')] };
  const v = mainPlace(mine)!;
  if (siteCount(reg, store) !== 1 || v.folded.length < CENTER_MIN_FOLDED) return null;
  return { value: v.center, confidence: v.confidence, evidence: [evidence('VEN-03', `${v.folded.length} observations at the main place of 1 site`)] };
}

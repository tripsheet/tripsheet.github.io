// Known places: home, regular places, labels, learned gas stations (design 0012; rules LOC-01 to LOC-05).
// Pure: no DOM, network, storage, clock or randomness. Times are epoch ms UTC.
import type { PickedVenue } from './candidates';
import { clusterWithin, distanceText, haversineMeters, placeHolds, type LatLng } from './geo';
import type { Evidence, Inferred, KnownPlace, LabelKind, Review, Stop } from './segment';
import type { TimeRange, Visit } from './timeline';

// ---- Numbers (starting values, to check on golden data; design 0012) ----
const HOUR_MS = 3_600_000;
/** LOC-01: home's radius; also the clustering distance of LOC-01, LOC-02 and LOC-04 a. */
export const HOME_RADIUS_METERS = 150;
/** LOC-01: a visit starting from 23:00 (inclusive) to 07:00 (exclusive) local is a night visit. */
const NIGHT_FROM_MINUTE = 23 * 60;
const NIGHT_TO_MINUTE = 7 * 60;
const NIGHT_MIN_VISITS = 2;
/** LOC-02: a long stop is strictly longer than this; a place needs this many of them. */
const LONG_STOP_MS = 2 * HOUR_MS;
const PLACE_MIN_STOPS = 3;
const PLACE_RADIUS_METERS = 150;
/** LOC-03: a label reattaches to a place whose center is within this of the label's. */
const REATTACH_METERS = 350;
/** LOC-04 a: station radius floor, and the margin added to the radius when matching a position. */
const STATION_MIN_RADIUS_METERS = 120;
const STATION_MATCH_MARGIN_METERS = 150;
/** LOC-01 (issue #85): a Google home is a home from its first HOME visit to its last, this margin added on each side. */
export const HOME_MARGIN_MS = 30 * 24 * HOUR_MS;
const HOME_VISIT_CONFIDENCE = 0.9;
const HOME_NIGHT_CONFIDENCE = 0.7;
const HOME_LABEL_CONFIDENCE = 1;
const PLACE_CONFIDENCE = 0.8;

// ---- Types (design 0012, section 4) ----
/**
 * A place the user labeled; lives in the vault (LOC-03, LOC-05). `until` (home labels only, LOC-01): the label is a
 * home up to this instant, epoch ms; the app sets it to the end of the chosen day in the user's time zone.
 */
export interface PlaceLabel { id: string; kind: LabelKind; name: string; center: LatLng; radius: number; until?: number }
/** `from`/`until`: LOC-01's validity window, epoch ms, ends included; absent means open (issue #85). */
export interface Home extends Inferred<LatLng> {
  id: string; name: string; source: 'google_home' | 'night_visits' | 'label'; from?: number; until?: number;
}
export type PlaceWarningCode = 'LOC_HOME_UNKNOWN';
export interface PlaceWarning { code: PlaceWarningCode; text: string }
export interface HomeResult { homes: Home[]; warnings: PlaceWarning[]; reviews: Review[] }

export interface RegularPlace {
  id: string; center: LatLng; radius: 150;
  stops: TimeRange[];
  label: string | null; labelMeters: number | null;
  confidence: number; evidence: Evidence[];
}

/**
 * A stop the user answered "gas station" (LOC-04 d); lives in the vault. `tap` (LOC-07, design 0065): the answer adds the stop at a
 * fuel payment inside a drive, `start` = `end` = the tap's time.
 */
export interface GasYes { tap?: true; start: number; end: number; position: LatLng; placeId: string | null; /** CAN-07 (d), VEN-06. */ venue?: PickedVenue }
export interface Station {
  id: string; center: LatLng; radius: number; placeIds: string[]; answers: number; evidence: Evidence[];
}

const evidence = (rule: string, note: string): Evidence => ({ rule, note });
const fmtPos = (p: LatLng): string => `(${p.lat.toFixed(5)}, ${p.lng.toFixed(5)})`;
const fmtTime = (ms: number): string => new Date(ms).toISOString();
const mean = (ps: readonly LatLng[]): LatLng => ({
  lat: ps.reduce((s, p) => s + p.lat, 0) / ps.length,
  lng: ps.reduce((s, p) => s + p.lng, 0) / ps.length,
});
const farthest = (center: LatLng, ps: readonly LatLng[]): number =>
  Math.max(0, ...ps.map((p) => haversineMeters(center, p)));
const reviewKey = (v: TimeRange, position: LatLng): Review['key'] => ({ start: v.start, end: v.end, position });

/** Minutes since local midnight and the local date of an instant, from Intl (never from file offsets). */
function localClock(timeZone: string): (ms: number) => { minute: number; date: string } {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  return (ms) => {
    const parts = format.formatToParts(ms);
    const part = (type: string): string => parts.find((x) => x.type === type)!.value;
    return { minute: Number(part('hour')) * 60 + Number(part('minute')), date: `${part('year')}-${part('month')}-${part('day')}` };
  };
}

/** LOC-01: whether a visit starts at night (from 23:00 to 07:00 local), which makes it a home candidate. */
export function startsAtNight(startMs: number, timeZone: string): boolean {
  const m = localClock(timeZone)(startMs).minute;
  return m >= NIGHT_FROM_MINUTE || m < NIGHT_TO_MINUTE;
}

/**
 * LOC-01 (D-38): every Google HOME place and every home label is a home, with no question; only when there
 * is neither, the largest night cluster (not near a "not my home" answer) is a home with one review.
 * Ids home-1, ...: label homes by label id, Google homes by first visit, then the night home.
 */
export function findHome(
  visits: readonly Pick<Visit, 'start' | 'end' | 'position' | 'semanticType'>[], labels: readonly PlaceLabel[], notHome: readonly LatLng[], timeZone: string,
  /** STO-13: visits starting before this are kept from removed history; the evidence says so. */
  preservedAt: number | null = null,
): HomeResult {
  const reviews: Review[] = [];
  const found: Omit<Home, 'id'>[] = [];
  const homeLabels = labels.filter((l) => l.kind === 'home').sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const homeVisits = visits.filter((v) => v.semanticType === 'HOME').sort((a, b) => a.start - b.start);

  // Google homes: HOME visits joined within 150 m, each group at its earliest visit.
  const googleHomes = clusterWithin(homeVisits.map((v) => v.position), HOME_RADIUS_METERS)
    .map((g) => g.map((i) => homeVisits[i]!))
    .map((g) => ({ first: g.reduce((a, b) => (b.start < a.start ? b : a)), last: Math.max(...g.map((v) => v.end)), count: g.length }))
    .sort((a, b) => a.first.start - b.first.start);

  // A Google home within 150 m of a home label is that label's home, not a second one.
  for (const l of homeLabels) {
    const same = googleHomes.filter((g) => haversineMeters(g.first.position, l.center) <= HOME_RADIUS_METERS);
    // The label's own "until" is the window; Google's visits never change it (the user's word wins).
    found.push({
      name: l.name, value: l.center, confidence: HOME_LABEL_CONFIDENCE, source: 'label',
      ...(l.until !== undefined ? { until: l.until } : {}),
      evidence: [evidence('LOC-01', `the home label "${l.name}" ${fmtPos(l.center)}${l.until !== undefined ? `, a home until ${fmtTime(l.until)}` : ''}${same.length ? `; Google's HOME visit at ${fmtTime(same[0]!.first.start)} is the same home` : ''}`)],
    });
  }
  for (const g of googleHomes) {
    if (homeLabels.some((l) => haversineMeters(g.first.position, l.center) <= HOME_RADIUS_METERS)) continue;
    found.push({
      name: 'Home', value: g.first.position, confidence: HOME_VISIT_CONFIDENCE, source: 'google_home',
      from: g.first.start - HOME_MARGIN_MS, until: g.last + HOME_MARGIN_MS,
      evidence: [evidence('LOC-01', `Google HOME visit at ${fmtTime(g.first.start)} ${fmtPos(g.first.position)}; ${g.count} HOME visits here, the last ending ${fmtTime(g.last)}; a home from 30 days before the first to 30 days after the last`),
        ...(preservedAt !== null && g.first.start < preservedAt ? [evidence('STO-13', 'the first HOME visit is kept from removed history')] : [])],
    });
  }

  if (found.length === 0) {
    const clock = localClock(timeZone);
    const night = visits.filter((v) => {
      const m = clock(v.start).minute;
      return m >= NIGHT_FROM_MINUTE || m < NIGHT_TO_MINUTE;
    });
    const groups = clusterWithin(night.map((v) => v.position), HOME_RADIUS_METERS)
      .map((g) => g.map((i) => night[i]!))
      .filter((g) => g.length >= NIGHT_MIN_VISITS)
      .map((g) => ({
        visits: g,
        center: mean(g.map((v) => v.position)),
        time: g.reduce((s, v) => s + (v.end - v.start), 0),
        first: Math.min(...g.map((v) => v.start)),
      }))
      .filter((g) => !notHome.some((n) => haversineMeters(n, g.center) <= HOME_RADIUS_METERS))
      .sort((a, b) => b.visits.length - a.visits.length || b.time - a.time || a.first - b.first);
    const best = groups[0];
    if (best) {
      // One night runs from 23:00 to 07:00, so a start before midnight belongs to the next date's night.
      const nights = new Set(best.visits.map((v) => clock(v.start + HOUR_MS).date)).size;
      const firstVisit = best.visits.reduce((a, b) => (b.start < a.start ? b : a));
      found.push({
        name: 'Home', value: best.center, confidence: HOME_NIGHT_CONFIDENCE, source: 'night_visits',
        evidence: [evidence('LOC-01', `no Google HOME visit and no home label; largest night cluster: ${best.visits.length} visits on ${nights} ${nights === 1 ? 'night' : 'nights'}; runner-up ${groups[1]?.visits.length ?? 0} visits`),
          ...(preservedAt !== null && firstVisit.start < preservedAt ? [evidence('STO-13', 'visits before the seam are kept from removed history')] : [])],
      });
      // The only LOC-01 review: a home found only from night visits is asked once.
      reviews.push({ rule: 'LOC-01', question: `Do you live at this place? You were there on at least ${nights} ${nights === 1 ? 'night' : 'nights'}. Until you answer, the app treats it as your home.`, key: reviewKey(firstVisit, best.center) });
    }
  }

  const homes = found.map((h, i): Home => ({ ...h, id: `home-${i + 1}` }));
  const warnings: PlaceWarning[] = homes.length > 0 ? [] : [{
    code: 'LOC_HOME_UNKNOWN',
    text: 'Home was not found. Mark your home so commutes can be told from business trips.',
  }];
  return { homes, warnings, reviews };
}

/** BuildInput.places: every home with its own id, then every label that is not a home label, by id (LOC-03: labels apply at their own center). */
export function knownPlaces(homes: readonly Home[], labels: readonly PlaceLabel[]): KnownPlace[] {
  const places: KnownPlace[] = homes.map((h) => ({
    kind: 'home', id: h.id, label: h.name, center: h.value, reach: HOME_RADIUS_METERS,
    ...(h.from !== undefined ? { from: h.from } : {}), ...(h.until !== undefined ? { until: h.until } : {}),
  }));
  for (const l of labels.filter((x) => x.kind !== 'home').sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    // LOC-05: a flex_station label is a place like any other, told apart by its tag.
    places.push({ kind: 'place', id: `label:${l.id}`, label: l.name, center: l.center, reach: l.radius, tag: l.kind });
  }
  return places;
}

/** LOC-02 regular places and their LOC-03 label links. */
export function findRegularPlaces(stops: readonly Stop[], homes: readonly Home[], labels: readonly PlaceLabel[]): RegularPlace[] {
  // LOC-01 (issue #85): "at a home" during the stop; after a move the old address can become a regular place.
  const home = (h: Home) => ({ center: h.value, reach: HOME_RADIUS_METERS, from: h.from, until: h.until });
  const long = stops
    .filter((s) => s.end - s.start > LONG_STOP_MS && !homes.some((h) => placeHolds(home(h), s.position.value, s.start, s.end)))
    .sort((a, b) => a.start - b.start);
  const places = clusterWithin(long.map((s) => s.position.value), PLACE_RADIUS_METERS)
    .filter((g) => g.length >= PLACE_MIN_STOPS)
    .map((g) => {
      const members = g.map((i) => long[i]!);
      const center = mean(members.map((s) => s.position.value));
      return { members, center, spread: farthest(center, members.map((s) => s.position.value)) };
    })
    .filter((c) => !homes.some((h) => c.members.some((s) => placeHolds(home(h), c.center, s.start, s.end))))
    .sort((a, b) => b.members.length - a.members.length || a.members[0]!.start - b.members[0]!.start)
    .map((c, i): RegularPlace => ({
      id: `place-${i + 1}`, center: c.center, radius: PLACE_RADIUS_METERS,
      stops: c.members.map((s) => ({ start: s.start, end: s.end })),
      label: null, labelMeters: null, confidence: PLACE_CONFIDENCE,
      evidence: [evidence('LOC-02', `${c.members.length} stops longer than 2 h; farthest ${distanceText(c.spread)} from the center`)],
    }));

  // LOC-03: nearest pairs first, one label per place and one place per label.
  const pairs = labels
    .filter((l) => l.kind !== 'home')
    .flatMap((l) => places.map((p) => ({ l, p, meters: haversineMeters(l.center, p.center) })))
    .filter((x) => x.meters <= REATTACH_METERS)
    .sort((a, b) => a.meters - b.meters || (a.l.id < b.l.id ? -1 : a.l.id > b.l.id ? 1 : 0) || (a.p.id < b.p.id ? -1 : 1));
  const usedLabels = new Set<string>();
  for (const { l, p, meters } of pairs) {
    if (usedLabels.has(l.id) || p.label !== null) continue;
    usedLabels.add(l.id);
    p.label = l.id;
    p.labelMeters = meters;
    p.evidence.push(evidence('LOC-03', `label "${l.name}" ${distanceText(meters)} from the place`));
  }
  return places;
}

/** LOC-04 (a): learned gas stations; a station never types a stop by itself, it only feeds suggestions (b). */
export function learnStations(answers: readonly GasYes[]): Station[] {
  return clusterWithin(answers.map((a) => a.position), HOME_RADIUS_METERS).map((g, i) => {
    const members = g.map((k) => answers[k]!);
    const center = mean(members.map((a) => a.position));
    const spread = farthest(center, members.map((a) => a.position));
    const placeIds = [...new Set(members.flatMap((a) => (a.placeId === null ? [] : [a.placeId])))].sort();
    return {
      id: `station-${i + 1}`, center, radius: Math.max(STATION_MIN_RADIUS_METERS, spread), placeIds, answers: members.length,
      evidence: [evidence('LOC-04', `${members.length} gas station answers (the user's own); farthest ${distanceText(spread)} from the center`)],
    };
  });
}

/** LOC-04 (a) match: by the Timeline placeId first, else the nearest station within radius + 150 m. */
export function stationAt(
  stations: readonly Station[], position: LatLng, placeId: string | null,
): { station: Station; by: 'placeId' | 'position'; meters: number } | null {
  const nearest = (candidates: readonly Station[], within: (s: Station) => number): { station: Station; meters: number } | null => {
    let best: { station: Station; meters: number } | null = null;
    for (const station of candidates) {
      const meters = haversineMeters(station.center, position);
      if (meters > within(station)) continue;
      if (!best || meters < best.meters) best = { station, meters };
    }
    return best;
  };
  if (placeId !== null) {
    const byId = nearest(stations.filter((s) => s.placeIds.includes(placeId)), () => Infinity);
    if (byId) return { ...byId, by: 'placeId' };
  }
  const byPos = nearest(stations, (s) => s.radius + STATION_MATCH_MARGIN_METERS);
  return byPos ? { ...byPos, by: 'position' } : null;
}

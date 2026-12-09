// Known places: home, regular places, labels, learned gas stations (design 0012; rules LOC-01 to LOC-05).
// Pure: no DOM, network, storage, clock or randomness. Times are epoch ms UTC.
import { clusterWithin, haversineMeters, type LatLng } from './geo';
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
const HOME_VISIT_CONFIDENCE = 0.9;
const HOME_NIGHT_CONFIDENCE = 0.7;
const HOME_LABEL_CONFIDENCE = 1;
const PLACE_CONFIDENCE = 0.8;

// ---- Types (design 0012, section 4) ----
/** A place the user labeled; lives in the vault (LOC-03, LOC-05). */
export interface PlaceLabel { id: string; kind: LabelKind; name: string; center: LatLng; radius: number }
export interface Home extends Inferred<LatLng> { source: 'google_home' | 'night_visits' | 'label' }
export type PlaceWarningCode = 'LOC_HOME_UNKNOWN';
export interface PlaceWarning { code: PlaceWarningCode; text: string }
export interface HomeResult { home: Home | null; warnings: PlaceWarning[]; reviews: Review[] }

export interface RegularPlace {
  id: string; center: LatLng; radius: 150;
  stops: TimeRange[];
  label: string | null; labelMeters: number | null;
  confidence: number; evidence: Evidence[];
}

/** A stop the user answered "gas station" (LOC-04 d); lives in the vault. */
export interface GasYes { start: number; end: number; position: LatLng; placeId: string | null }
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

/**
 * LOC-01: home from the first Google HOME visit; else the largest night cluster; else a home label; else
 * null with LOC_HOME_UNKNOWN. Open questions Q1 and Q2 (design 0012, section 8): the doubtful cases go to
 * review with the question as the note, and the rule is applied as written meanwhile.
 */
export function findHome(visits: readonly Visit[], labels: readonly PlaceLabel[], timeZone: string): HomeResult {
  const reviews: Review[] = [];
  const homeLabels = labels.filter((l) => l.kind === 'home').sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let home: Home | null = null;
  let firstVisit: Visit | null = null; // the computed home's first visit, keys the Q1 review

  const homeVisits = visits.filter((v) => v.semanticType === 'HOME').sort((a, b) => a.start - b.start);
  if (homeVisits.length > 0) {
    const first = homeVisits[0]!;
    firstVisit = first;
    home = {
      value: first.position, confidence: HOME_VISIT_CONFIDENCE, source: 'google_home',
      evidence: [evidence('LOC-01', `first Google HOME visit at ${fmtTime(first.start)} ${fmtPos(first.position)}; ${homeVisits.length} HOME visits`)],
    };
    // Q2: Google marks more than one place as home.
    const groups = clusterWithin(homeVisits.map((v) => v.position), HOME_RADIUS_METERS);
    for (const g of groups) {
      if (g.includes(0)) continue;
      const other = homeVisits[g[0]!]!;
      reviews.push({
        rule: 'LOC-01',
        question: 'Google marks more than one place as home. Is this place also your home, or is your home elsewhere?',
        key: reviewKey(other, other.position),
      });
    }
  } else {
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
        time: g.reduce((s, v) => s + (v.end - v.start), 0),
        first: Math.min(...g.map((v) => v.start)),
      }))
      .sort((a, b) => b.visits.length - a.visits.length || b.time - a.time || a.first - b.first);
    const best = groups[0];
    if (best) {
      const center = mean(best.visits.map((v) => v.position));
      const nights = new Set(best.visits.map((v) => clock(v.start).date)).size;
      firstVisit = best.visits.reduce((a, b) => (b.start < a.start ? b : a));
      home = {
        value: center, confidence: HOME_NIGHT_CONFIDENCE, source: 'night_visits',
        evidence: [evidence('LOC-01', `no Google HOME visit; largest night cluster: ${best.visits.length} visits on ${nights} nights; runner-up ${groups[1]?.visits.length ?? 0} visits`)],
      };
      // Q2: a home found only from night visits.
      reviews.push({ rule: 'LOC-01', question: 'Is this your home? It was found only from visits at night.', key: reviewKey(firstVisit, center) });
    }
  }

  if (home && firstVisit) {
    // Q1: a home label that disagrees with the computed home.
    for (const l of homeLabels) {
      if (haversineMeters(home.value, l.center) <= HOME_RADIUS_METERS) continue;
      reviews.push({
        rule: 'LOC-01',
        question: 'Your home label is more than 150 m from the home found in your Timeline. Which one is your home?',
        key: reviewKey(firstVisit, l.center),
      });
    }
  }

  if (!home && homeLabels[0]) {
    const l = homeLabels[0];
    // Q2 interim: several home labels far apart; the first by id stands until the user answers.
    for (const other of homeLabels.slice(1)) {
      if (haversineMeters(l.center, other.center) <= HOME_RADIUS_METERS) continue;
      reviews.push({
        rule: 'LOC-01',
        question: 'You have more than one home label. Which one is your home?',
        key: { start: 0, end: 0, position: other.center },
      });
    }
    home = {
      value: l.center, confidence: HOME_LABEL_CONFIDENCE, source: 'label',
      evidence: [evidence('LOC-01', `no HOME visit and no night cluster; the home label "${l.name}" ${fmtPos(l.center)}`)],
    };
  }

  const warnings: PlaceWarning[] = home ? [] : [{
    code: 'LOC_HOME_UNKNOWN',
    text: 'Home was not found. Mark your home so commutes can be told from business trips.',
  }];
  return { home, warnings, reviews };
}

/** BuildInput.places: home, then every label that is not a home label, by id (LOC-03: labels apply at their own center). */
export function knownPlaces(home: Home | null, labels: readonly PlaceLabel[]): KnownPlace[] {
  const places: KnownPlace[] = [];
  if (home) places.push({ kind: 'home', id: 'home', label: 'Home', center: home.value, reach: HOME_RADIUS_METERS });
  for (const l of labels.filter((x) => x.kind !== 'home').sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    // LOC-05: a flex_station label is a place like any other, told apart by its tag.
    places.push({ kind: 'place', id: `label:${l.id}`, label: l.name, center: l.center, reach: l.radius, tag: l.kind });
  }
  return places;
}

/** LOC-02 regular places and their LOC-03 label links. */
export function findRegularPlaces(stops: readonly Stop[], home: Home | null, labels: readonly PlaceLabel[]): RegularPlace[] {
  const long = stops
    .filter((s) => s.end - s.start > LONG_STOP_MS && !(home && haversineMeters(home.value, s.position.value) <= HOME_RADIUS_METERS))
    .sort((a, b) => a.start - b.start);
  const places = clusterWithin(long.map((s) => s.position.value), PLACE_RADIUS_METERS)
    .filter((g) => g.length >= PLACE_MIN_STOPS)
    .map((g) => {
      const members = g.map((i) => long[i]!);
      const center = mean(members.map((s) => s.position.value));
      return { members, center, spread: farthest(center, members.map((s) => s.position.value)) };
    })
    .filter((c) => !(home && haversineMeters(home.value, c.center) <= HOME_RADIUS_METERS))
    .sort((a, b) => b.members.length - a.members.length || a.members[0]!.start - b.members[0]!.start)
    .map((c, i): RegularPlace => ({
      id: `place-${i + 1}`, center: c.center, radius: PLACE_RADIUS_METERS,
      stops: c.members.map((s) => ({ start: s.start, end: s.end })),
      label: null, labelMeters: null, confidence: PLACE_CONFIDENCE,
      evidence: [evidence('LOC-02', `${c.members.length} stops longer than 2 h; farthest ${Math.round(c.spread)} m from the center`)],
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
    p.evidence.push(evidence('LOC-03', `label "${l.name}" ${Math.round(meters)} m from the place`));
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
      evidence: [evidence('LOC-04', `${members.length} gas station answers (the user's own); farthest ${Math.round(spread)} m from the center`)],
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

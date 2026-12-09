# 0012 — Known places and the venue registry

Issue #70. Rules: LOC-01, LOC-02, LOC-03, LOC-04 (a), LOC-05, VEN-01 to VEN-05, VEN-07
(implemented); clarifying sentences in LOC-01 to LOC-05, VEN-01, VEN-03, VEN-04, VEN-07, EVT-02.
Out of scope: map lookups (VEN-06 map venues, LOC-04 c), which need the shared client (phase 4);
LOC-04 (b) suggestions and (d) answers; LOC-06. Kirill's answers to section 8 (D-38, 2026-12-09)
changed home to several homes; this note is updated to match.

## 1. Context

The timeline builder (design 0011) reads `places: KnownPlace[]` and leaves it empty until this
issue. Event attachment (#71) needs learned store centers for stops made by splitting a trip
(EVT-02, SEG-14 d). This issue computes the homes, regular places, labeled places, learned gas
stations and the venue registry, as pure functions of plain inputs.

What v1 did. v1 could not be re-read in this session (no access to the repository); references
come from docs/spec/V1_TRACE.md:91-97 and :127-131, as in designs 0007, 0008 and 0011.

- Home (Stage 3): classifier/location.py:93-162 `detect_home`, engine.py:549-581, config.py:5.
  HOME visit, then a night cluster, then the user's home label
  (`test_location::test_detect_home_uses_regular_locations_home_label_when_no_visit_or_cluster`);
  a warning when none (`test_classifier::test_home_undetermined_emits_warning`).
- Regular places (Stage 6) and labels (Stage 2.75): location_models.py:23-96, config.py:98-99,
  :106 (`test_post_processing::test_detect_regular_locations_excludes_home`,
  `test_classifier::test_regular_location_label_available_on_first_reimport_after_wipe`).
- Store circles (Stage 2.5, 5.7): location.py:165, :205-477, :596-659, :662-752; config.py:32,
  :162. v1 folded observations one by one as it imported (incremental) and computed a 5 km
  signal it never read (T6.78, fixed in VEN-01).
- Manual stores: location.py:262-306, :1019 (`test_reposition_known_store_sets_center_and_locks`).
- Gas station circles: location.py:480-570, config.py:311.

## 2. Goal and non-goals

Goal: two pure modules. `places.ts` finds the homes (LOC-01), regular places (LOC-02), attaches the
user's labels (LOC-03, LOC-05) and learns gas stations (LOC-04 a). `venues.ts` builds the venue
registry from pickup observations and manual venues (VEN-01 to VEN-05, VEN-07). Every result
carries confidence and evidence; doubtful cases come back as review items keyed to source facts.

Not here: storage (labels, manual venues and gas station answers come in as plain values from
the vault, phase 3); event attachment (#71 provides the observations); suggestions (LOC-04 b,
FLX-02); candidate venue lists (VEN-06); UI.

Money impact: homes decide commute versus business (CLS-01, CLS-05); a wrong home moves many
miles. That is why a home found only from night visits goes to review (D-38). Venue centers only move zero-length
stops made by splitting a Google trip; the trip's total distance does not change (DIST-05).

## 3. Rules

Exact statements in docs/spec/RULES.md; this note adds "design 0012" readings:

- LOC-01 (D-38): several homes. Each 150 m group of `HOME` visits (exactly `HOME`, not
  `INFERRED_HOME`) is a home at its earliest visit; each home label is a home. The night window
  is the visit's start in the user's time zone, from 23:00 inclusive to 07:00 exclusive.
  Clusters: section 5, `clusterWithin`. Tie between night clusters of equal size: more total
  visit time, then the earliest first visit. A night home is used until answered (section 5).
- LOC-02: "longer than 2 h" is strictly longer. Stops within 150 m of any home are left out
  before clustering; then a cluster whose center is within 150 m of a home is dropped.
- LOC-03: a label always applies at its own stored center and radius, whether or not it
  reattaches. Reattachment only links the label to a computed regular place (so the place shows
  the label and is not offered again). Pairs are taken nearest first; one label per place and
  one place per label. A label is never moved without the user.
- LOC-04 (a): stations are `clusterWithin` at 150 m. A station never types a stop by itself
  (SEG-10 reads LOC-04 only through answers): it feeds (b) only.
- LOC-05: a label kind, `flex_station`; any number of them.
- VEN-01: the circle is recomputed from all observations on every build (no incremental state).
  Order: drop VEN-03 outliers first, then fold the rest in time order (stop start, then order
  ID); an observation whose fold would make the radius exceed 5 km is skipped and reviewed. A
  pickup with an empty store name (SRC-03) is no observation. "At a home" means its position
  lies within 150 m of any home, whatever SEG-10 typed it (a store is not at home).
- VEN-03: one pass, each observation against the original others. If the test flags half or
  more of the observations, none are dropped (T6.59: it must never delete the real ones); the
  5 km cap then decides. A learned center is offered to EVT-02 / SEG-14 (d) only for a store
  with 3 or more kept observations, or a manual venue; otherwise EVT-02 interpolates.
- VEN-04 / VEN-07: a manual venue's center is the manual position and its radius is 0, so its
  store match distance is 350 m. Observations of a manual store are kept for audit but never
  move it; the 5 km cap does not apply to it, the branch check does.

## 4. Data

All in core, pure. Times epoch ms UTC. `KnownPlace` (segment.ts) gains one optional field.

```ts
// src/core/segment.ts (changed)
interface KnownPlace {
  kind: 'home' | 'place' | 'venue'; id: string; label: string;
  center: LatLng; reach: number;
  from?: number; until?: number; // issue #85: a home's validity window, ends included; absent = open
  tag?: LabelKind;              // new: which label made a 'place' (CAN-03 work/home, FLX-02 flex)
}

// src/core/geo.ts (issue #85): the one "at this place" test; every home check goes through it
function placeHolds(p: { center; reach; from?; until? }, position: LatLng, start: number, end: number): boolean;
  // within reach, and [from, until] overlaps [start, end]

// src/core/geo.ts (added): one clustering for LOC-01, LOC-02, LOC-04 a
function clusterWithin(points: readonly LatLng[], meters: number): number[][];
  // groups of input indexes; each group ascending; groups ordered by their smallest index

// src/core/places.ts (new)
type LabelKind = 'home' | 'work' | 'flex_station' | 'other';
interface PlaceLabel { id: string; kind: LabelKind; name: string; center: LatLng; radius: number;
  until?: number }              // vault; home labels: end of the chosen day, user's time zone (issue #85)
interface Home extends Inferred<LatLng> {
  id: string;                   // 'home-1', …: label homes by label id, Google homes by first visit, night home
  name: string;                 // the home label's name, else 'Home'
  source: 'google_home' | 'night_visits' | 'label';
  from?: number; until?: number; // issue #85: validity window, copied into KnownPlace
}
type PlaceWarningCode = 'LOC_HOME_UNKNOWN';
interface PlaceWarning { code: PlaceWarningCode; text: string }
interface HomeResult { homes: Home[]; warnings: PlaceWarning[]; reviews: Review[] }  // reviews: the night home only
function findHome(visits: readonly Visit[], labels: readonly PlaceLabel[],
                  notHome: readonly LatLng[],          // vault: "not my home" answers (D-38)
                  timeZone: string): HomeResult;
function knownPlaces(homes: readonly Home[], labels: readonly PlaceLabel[]): KnownPlace[];  // -> BuildInput.places

interface RegularPlace {
  id: string; center: LatLng; radius: 150;
  stops: TimeRange[];                          // the long stops in it, time order
  label: string | null; labelMeters: number | null;   // LOC-03 link: label id, distance
  confidence: number; evidence: Evidence[];
}
function findRegularPlaces(stops: readonly Stop[], homes: readonly Home[],
                           labels: readonly PlaceLabel[]): RegularPlace[];      // LOC-02, LOC-03

interface GasYes { start: number; end: number; position: LatLng; placeId: string | null }  // vault, LOC-04 d
interface Station { id: string; center: LatLng; radius: number; placeIds: string[]; answers: number; evidence: Evidence[] }
function learnStations(answers: readonly GasYes[]): Station[];                  // LOC-04 a
function stationAt(stations: readonly Station[], position: LatLng, placeId: string | null):
  { station: Station; by: 'placeId' | 'position'; meters: number } | null;      // LOC-04 a match

// src/core/venues.ts (new)
interface PickupObservation {        // one per pickup attached to a stop; #71 builds them
  store: string;                     // Order.store, exact (VEN-05)
  order: string;                     // Order.id
  attach: 'EVT-01' | 'EVT-03' | 'EVT-07';   // how the pickup reached the stop
  stop: TimeRange;                   // the stop's [start, end]
  position: LatLng;                  // Stop.position.value (SEG-14)
  source: PositionSource;            // Stop.position.source
  visitHome: boolean;                // facts.visits[Stop.visit].semanticType === 'HOME'
}
interface ManualVenue { store: string; position: LatLng }                       // vault, VEN-07
interface Venue {
  store: string; center: LatLng; radius: number; source: 'learned' | 'manual';
  folded: string[]; dropped: string[]; capped: string[];   // order IDs: VEN-01, VEN-03, cap
  confidence: number; evidence: Evidence[];
}
interface Registry {
  venues: Venue[];                                   // by store name
  reviews: Review[];                                 // VEN-01 cap, VEN-04 branch
  skipped: { order: string; reason: string }[];      // not observations, with the rule that said so
}
function buildRegistry(obs: readonly PickupObservation[], manual: readonly ManualVenue[],
                       homes: readonly LatLng[]): Registry;    // the homes' centers
function learnedCenter(reg: Registry, store: string): Inferred<LatLng> | null;  // EVT-02, SEG-14 d
function storeMatchMeters(v: Venue): number;          // max(radius, 200) + 150 (Conventions)
```

Where things live. Vault (phase 3): `PlaceLabel`, "not my home" answers, `ManualVenue`, gas
station answers, the OUT-12 office home's position; later
also the pickup observations of orders no longer in the raw sources (ARCHITECTURE lists the
registry in the vault). The caller then passes fresh observations plus kept ones for orders
absent from the current orders; until phase 3 it passes fresh ones only. Working DB: home,
regular places, stations, venues, their reviews. Nothing is stored by core.

Confidence (not stated by the rules): home from a HOME visit 0.9, from night visits 0.7, from a
label 1; a regular place 0.8; a station 1 (user answers); a learned venue 0.9 (real stop
positions only, VEN-02), a manual one 1. Review items carry the stop's range and position as
key, like design 0011.

## 5. Algorithm

### Pipeline order

1. `findHome(facts.visits, labels, notHome, timeZone)`; `knownPlaces(homes, labels)` gives `places`.
2. `buildTimeline(...)` (design 0011).
3. #71 attaches events by EVT-01, builds `PickupObservation`s from real stops, calls
   `buildRegistry`, then splits trips (EVT-02, EVT-07) using `learnedCenter`.
4. `findRegularPlaces(stops, homes, labels)`; `learnStations(gasYes)`.

No step feeds an earlier one, so there is no fixpoint and no repair pass. Split stops (step 3)
are never observations (VEN-02), so the registry does not depend on them.

### clusterWithin (single linkage)

Two points within `meters` of each other belong to one group, transitively. Sort indexes by
latitude; for each point compare only the following points whose latitude differs by at most
`meters` / 111 195 m per degree; join pairs within `meters` (haversine) with union-find. The
partition does not depend on input order; output order is fixed by index. Cost
O(n log n + n·k), k the neighbors in the latitude band. Real data: a few thousand points.

### LOC-01 homes

1. Google homes: visits with `semanticType === 'HOME'`, `clusterWithin` 150 m. Each group is a
   home at its earliest visit's position, 0.9, evidence LOC-01 (first visit time, count).
2. Label homes: each label of kind `home` is a home at its center, confidence 1. A Google home
   within 150 m of a label home is dropped; the label home's evidence names it.
3. Only if steps 1 and 2 found nothing: night visits. Local start via `Intl.DateTimeFormat('en-US',
   { timeZone, hourCycle: 'h23', hour, minute })` (as dashcam.ts SRC-08 does; pure given the
   time zone). Keep minutes-of-day >= 1380 or < 420. Cluster at 150 m; groups of 2 or more;
   drop groups whose mean lies within 150 m of a `notHome` position; the largest by count, then
   total visit time, then earliest first visit. Home = mean, 0.7, evidence LOC-01 (count,
   nights, runner-up's count). Review "Is this your home?", keyed to its first visit and mean.
4. Validity windows (issue #85, D-38 (4)). A Google home: `from` = start of its first `HOME`
   visit minus 30 days, `until` = end of its last plus 30 days (a group that Google marks again
   after years keeps one window across the gap). A label home: `until` = the label's `until`, no
   `from`; a Google group it absorbs adds nothing (the user's word wins). The night home: no window.
   Every caller tests a stop with `placeHolds(home, stop.position, stop.start, stop.end)`;
   CAN-03 tests the trip's farthest point with the trip's range; LOC-02 drops a cluster near a
   home only when the home holds at one of its stops; VEN-01 uses the observation's stop range.
5. Nothing: `homes: []` and warning `LOC_HOME_UNKNOWN`: "Home was not found. Mark your home so
   commutes can be told from business trips."

Ids `home-1`, … in the order label homes (by label id), Google homes (by first visit), night
home. No other LOC-01 reviews: several Google homes, several labels, or a label away from a
Google home are simply several homes (D-38).

Until the night question is answered the night home is used like any home. Being a home only
removes deductible miles (business becomes commute or personal; D-34 makes a drive to the first
pickup a commute from anywhere), so trips touching it are not reviewed one by one. Yes stores a
home label (step 2 then applies); no stores a `notHome` position (the next cluster, if any, is
asked next time). OUT-12: picking the night home as the office home also answers yes.

`knownPlaces`: each home as `{ kind: 'home', id: home.id, label: home.name, reach: 150 }`, in id
order; then each label not of kind `home` as `{ kind: 'place', id: 'label:<id>', label: name,
reach: radius, tag: kind }`, by id. Callers that need "at a home" test every `kind: 'home'`
place (sessions.ts and segment-events.ts already do; segment.ts passes all home centers to
`buildRegistry`). SEG-04 (c) and SEG-05 "the same home" compare place ids, as for labels.

OUT-12 (reports, not this issue): the office home is the home nearest the stored position within
150 m; none means the year counts as no, with a warning.

### LOC-02 regular places and LOC-03 labels

1. Long stops: `end - start > 2 h`, position farther than 150 m from every home.
2. `clusterWithin(positions, 150)`; keep groups of 3 or more; center = mean; drop a group whose
   center is within 150 m of a home. Sort by stop count, then first stop; ids `place-1`, ….
3. Labels (all kinds but `home`): every (label, place) pair with centers within 350 m, nearest
   first (ties by label id, then place id); link when both are still free. Evidence LOC-03 with
   the distance. Unlinked labels still apply through `knownPlaces`.

### LOC-04 (a) stations

`clusterWithin(answer positions, 150)`; per group: center = mean, radius = max(120, farthest
answer from the center), `placeIds` = distinct non-null ones, sorted. `stationAt`: a station
whose `placeIds` hold the given `placeId` first (`by: 'placeId'`); else the nearest station
with the position within radius + 150 m (`by: 'position'`).

### VEN registry

Per store, all deterministic:

1. Filter (VEN-01, VEN-02, VEN-05), each skip recorded with its reason: empty store; `attach`
   not `EVT-01`; `source` not one of `dashcam_arrival`, `dashcam_fix`, `timeline_visit`
   (SEG-14 a to c); position within 150 m of any home; `visitHome`. Several pickups of one store
   in one stop (same `stop`) count once (the lowest order id stands for them).
2. Manual store (VEN-07): center = manual position, radius 0, `folded` empty. Each pickup of the store at a real stop (any attachment but EVT-07, SEG-14 a to c; not only observations) farther than
   350 m (store match distance) gets review VEN-04: "A different branch of <store>? This
   pickup stop is <m> m from where you placed the store." Done for this store.
3. VEN-03 when 3 or more: for each observation, others' mean and others' radius (farthest of
   the others from their mean); an outlier lies farther than max(2000, 2 × that radius) from
   that mean. Drop the outliers unless they are half or more of the observations.
4. VEN-01 fold, by stop start then order id: candidate set = folded + this one; radius = farthest
   from its mean; above 5000 m: skip, review VEN-01 "Two places share the store name <store>?
   This pickup stop is <km> km from the store's other pickups." Else fold.
5. Venue: center = mean of folded, radius = farthest folded from it; evidence VEN-01 (count),
   VEN-03 (dropped, with distances), VEN-01 cap (capped).

A manual venue with no observations is still a venue. `learnedCenter`: manual venues (1.0,
VEN-07); learned ones with 3 or more folded observations (0.9, VEN-03); otherwise `null`.

Cost: per store O(n²) for VEN-03; a store has tens to hundreds of pickups.

## 6. Edge cases

From v1 tests (V1_TRACE):

- No HOME visit, no night cluster, a home label: home from the label
  (`test_detect_home_uses_regular_locations_home_label_when_no_visit_or_cluster`).
- Nothing at all: home `null`, `LOC_HOME_UNKNOWN` (`test_home_undetermined_emits_warning`).
- Long stops at home are no regular place (`test_detect_regular_locations_excludes_home`).
- A label applies on the first build after the working DB is dropped, with no regular place
  computed yet (`test_regular_location_label_available_on_first_reimport_after_wipe`): labels
  apply at their own center (LOC-03 reading).
- An observation 6 km away is withheld (`test_update_store_point_outside_max_radius_growth_withheld`),
  now with a review. Close real visits reach the true mean
  (`test_update_store_multiple_close_honest_visits_reach_true_centroid`).
- An interpolated stop is not an observation (`test_update_store_honest_gps_false_does_not_add_observation`).
- Two distinct observations are both kept: no VEN-03 under 3
  (`test_clean_store_obs_outliers_preserves_two_distinct_observations`).
- The branch check measures against the manual center (`test_update_store_locked_mismatch_measured_against_locked_center`);
  interpolated stops are never flagged (`..._honest_gps_false_no_mismatch_within_interpolated_tolerance`).
- Two stacked pickups of one store in one stop: one observation
  (`test_stacked_pickup_same_store_duplicate_does_not_combine`).

New:

- Time zones: a visit at 03:30 UTC in January starts 22:30 in New York (not night); the same in
  July starts 23:30 (night). Local time comes from `Intl`, never from offsets in the file.
- "Taco Place (Main St)" and "Taco Place (Oak Ave)" are two venues (VEN-05).
- Four observations at two places 8 km apart, two each: VEN-03 drops none; the first place in
  time wins; both later ones go to review.
- Long stops chaining 140 m apart along a street form one place (single linkage). Its radius
  stays 150 m around the mean; the evidence records the spread.
- A pickup at a stop inside a home cluster during a short stay (SEG-10 types it a venue stop)
  is still no observation: a store is not at home.
- Moving during the year: both places are homes for the whole build (D-38). A later trip to
  the old address after the move counts as a trip home; rare, and can only remove deductible miles.
- A HOME group and a home label 100 m apart: one home, at the label's center.

## 7. Test plan

Unit tests in tests/core/places.test.ts and tests/core/venues.test.ts read fixtures from
tests/fixtures/synthetic/. Visits and stops are written as `{ at: [x, y] meters, from, to }`
on a local plane (as dayScenario.ts) with local times, converted in the test.

| Fixture | Asserts |
| --- | --- |
| `LOC-01-home-visit` | main path: a home at the first HOME visit, 0.9; night visits elsewhere ignored; a second HOME place 2 km away: a second home, 0.9, no review |
| `LOC-01-night-cluster` | no HOME visit: largest night cluster, 0.7, review "Is this your home?"; 07:00 not night, 23:00 night; New York winter/summer case; a `notHome` answer at it: the runner-up is the home (none left: `[]` and the warning); any home label: no night home, no review |
| `LOC-01-home-unknown` | one night visit, no label: `[]`, `LOC_HOME_UNKNOWN`; with a home label: from the label, 1.0 |
| `LOC-01-several-homes` (renamed from `LOC-01-label-differs`) | HOME visit and a home label 400 m away: two homes (label 1.0, visit 0.9), no review; at 100 m: one home at the label's center; two home labels 3 km apart: two homes, no review |
| `LOC-02-regular-place` | 3 stops of 2 h 1 min: one place; exactly 2 h: none; 2 stops: none; clusters near either of two homes dropped |
| `LOC-03-reattach` | label 300 m from the new center: linked; 360 m: unlinked but still a known place; two labels, one place: nearer wins |
| `LOC-04-stations` | answers 100 m apart chain into one station; radius at least 120; match by `placeId`, by position at radius + 150 |
| `VEN-01-circle` | mean and radius; skipped: at either of two homes, `HOME` visit, EVT-07, `interpolated`, duplicate in one stop, empty store |
| `VEN-01-cap` | critical failure path: second observation 12 km away not folded, review VEN-01, venue unchanged (the radius is measured from the mean, so two points must be more than 10 km apart to exceed 5 km) |
| `VEN-03-outlier` | 4 observations, one 3 km away dropped; `learnedCenter` only from 3 folded; half flagged (-4.5 km, 0, +4.5 km on a line: both ends flagged): none dropped, radius 4.5 km, all fold; the same at 6 km: none dropped, the cap decides (third capped, one review, no learned center) |
| `VEN-04-manual-branch` | manual center wins; real stop at 500 m: review; at 300 m: none; an EVT-03 pickup at 500 m: review |
| `VEN-05-store-names` | two branch names stay two venues |

Inline: `clusterWithin` gives the same partition for shuffled input; `knownPlaces` maps label
kinds to `tag` (LOC-05 `flex_station`) and gives one `kind: 'home'` place per home with its id
and name. Timeline tests: two stops at two different homes 500 m apart do not merge by SEG-04
(c); a SES-02 visit to the second home ends the session.

Golden: no comparison job yet, so no impact now. When it runs, home type and venue centers
change stop types and split positions of drafts; differences are expected only where a review
item explains them.

## 8. Open questions

None. Q1 and Q2 of issue #70 were answered on 2026-12-09 (D-38): every Google home and every
home label is a home, with no question (Q1 is moot); only a home found from night visits is asked
about; the home office names one home (OUT-12).

## 9. Known limits

- A Google `HOME` group whose earliest visit lies 150 to 300 m from a home label stays a second home whose
  circle overlaps the label's; stops at that house can then carry different home ids, so SEG-04 (c) does not
  merge them across a long stay. The effect is an extra reviewed gap trip, never extra miles. Revisit on
  golden data.
- Homes have validity windows (issue #85), but nothing checks that every day is covered by one. A
  Google home whose `HOME` marks stop months before the data ends (Google stopped marking it, not a
  move) leaves the later days without a home: drives to it are then not commutes, which can add
  deductible miles. Check on golden data; if it happens, the next step is a warning for days with
  stops but no valid home.
- `LOC_HOME_UNKNOWN` is raised only when no home exists at all, not for a stretch outside every
  window.


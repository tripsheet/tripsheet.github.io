# 0012 — Known places and the venue registry

Issue #70. Rules: LOC-01, LOC-02, LOC-03, LOC-04 (a), LOC-05, VEN-01 to VEN-05, VEN-07
(implemented); clarifying sentences in LOC-01 to LOC-05, VEN-01, VEN-03, VEN-04, VEN-07, EVT-02.
Out of scope: map lookups (VEN-06 map venues, LOC-04 c), which need the shared client (phase 4);
LOC-04 (b) suggestions and (d) answers; LOC-06. Two questions for Kirill (section 8).

## 1. Context

The timeline builder (design 0011) reads `places: KnownPlace[]` and leaves it empty until this
issue. Event attachment (#71) needs learned store centers for stops made by splitting a trip
(EVT-02, SEG-14 d). This issue computes home, regular places, labeled places, learned gas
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

Goal: two pure modules. `places.ts` finds home (LOC-01), regular places (LOC-02), attaches the
user's labels (LOC-03, LOC-05) and learns gas stations (LOC-04 a). `venues.ts` builds the venue
registry from pickup observations and manual venues (VEN-01 to VEN-05, VEN-07). Every result
carries confidence and evidence; doubtful cases come back as review items keyed to source facts.

Not here: storage (labels, manual venues and gas station answers come in as plain values from
the vault, phase 3); event attachment (#71 provides the observations); suggestions (LOC-04 b,
FLX-02); candidate venue lists (VEN-06); UI.

Money impact: home decides commute versus business (CLS-01, CLS-05); a wrong home moves many
miles. That is why doubtful homes go to review (section 8). Venue centers only move zero-length
stops made by splitting a Google trip; the trip's total distance does not change (DIST-05).

## 3. Rules

Exact statements in docs/spec/RULES.md; this note adds "design 0012" readings:

- LOC-01: "first" is the earliest start among visits whose `semanticType` is exactly `HOME`
  (not `INFERRED_HOME`). The night window is the visit's start in the user's time zone, from
  23:00 inclusive to 07:00 exclusive. Clusters: section 5, `clusterWithin`. Tie between
  night clusters of equal size: more total visit time, then the earliest first visit.
  *Open* Q1 and Q2 (section 8); meanwhile those cases go to review.
- LOC-02: "longer than 2 h" is strictly longer. Stops within home's 150 m are left out before
  clustering; then a cluster whose center is within 150 m of home is dropped, as written.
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
  pickup with an empty store name (SRC-03) is no observation. "The stop is home" means its
  position lies within LOC-01's 150 m, whatever SEG-10 typed it (a store is not at home).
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
  tag?: LabelKind;              // new: which label made a 'place' (CAN-03 work/home, FLX-02 flex)
}

// src/core/geo.ts (added): one clustering for LOC-01, LOC-02, LOC-04 a
function clusterWithin(points: readonly LatLng[], meters: number): number[][];
  // groups of input indexes; each group ascending; groups ordered by their smallest index

// src/core/places.ts (new)
type LabelKind = 'home' | 'work' | 'flex_station' | 'other';
interface PlaceLabel { id: string; kind: LabelKind; name: string; center: LatLng; radius: number }  // vault
interface Home extends Inferred<LatLng> { source: 'google_home' | 'night_visits' | 'label' }
type PlaceWarningCode = 'LOC_HOME_UNKNOWN';
interface PlaceWarning { code: PlaceWarningCode; text: string }
interface HomeResult { home: Home | null; warnings: PlaceWarning[]; reviews: Review[] }
function findHome(visits: readonly Visit[], labels: readonly PlaceLabel[], timeZone: string): HomeResult;
function knownPlaces(home: Home | null, labels: readonly PlaceLabel[]): KnownPlace[];  // -> BuildInput.places

interface RegularPlace {
  id: string; center: LatLng; radius: 150;
  stops: TimeRange[];                          // the long stops in it, time order
  label: string | null; labelMeters: number | null;   // LOC-03 link: label id, distance
  confidence: number; evidence: Evidence[];
}
function findRegularPlaces(stops: readonly Stop[], home: Home | null,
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
                       home: LatLng | null): Registry;
function learnedCenter(reg: Registry, store: string): Inferred<LatLng> | null;  // EVT-02, SEG-14 d
function storeMatchMeters(v: Venue): number;          // max(radius, 200) + 150 (Conventions)
```

Where things live. Vault (phase 3): `PlaceLabel`, `ManualVenue`, gas station answers; later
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

1. `findHome(facts.visits, labels, timeZone)`; `knownPlaces(home, labels)` gives `places`.
2. `buildTimeline(...)` (design 0011).
3. #71 attaches events by EVT-01, builds `PickupObservation`s from real stops, calls
   `buildRegistry`, then splits trips (EVT-02, EVT-07) using `learnedCenter`.
4. `findRegularPlaces(stops, home, labels)`; `learnStations(gasYes)`.

No step feeds an earlier one, so there is no fixpoint and no repair pass. Split stops (step 3)
are never observations (VEN-02), so the registry does not depend on them.

### clusterWithin (single linkage)

Two points within `meters` of each other belong to one group, transitively. Sort indexes by
latitude; for each point compare only the following points whose latitude differs by at most
`meters` / 111 195 m per degree; join pairs within `meters` (haversine) with union-find. The
partition does not depend on input order; output order is fixed by index. Cost
O(n log n + n·k), k the neighbors in the latitude band. Real data: a few thousand points.

### LOC-01 home

1. HOME visits: visits with `semanticType === 'HOME'`, by start. If any: home = the first
   one's position, radius 150, 0.9, evidence LOC-01 (visit time, count). Cluster all HOME
   visits at 150 m; more than one group means Google marks several places as home: review
   (Q2), keyed to the first visit of each other group.
2. Else night visits: local start via `Intl.DateTimeFormat('en-US', { timeZone, hourCycle:
   'h23', hour, minute })` (as dashcam.ts SRC-08 does; pure given the time zone). Keep
   minutes-of-day >= 1380 or < 420. Cluster at 150 m; groups of 2 or more; the largest by count,
   then total visit time, then earliest first visit. Home = mean of its positions, 0.7,
   evidence LOC-01 (count, nights, runner-up's count). Review "Is this your home?" (Q2).
3. Else a label of kind `home` (the first by id if several): home = its center, radius 150,
   confidence 1.
4. Else `null` and warning `LOC_HOME_UNKNOWN`: "Home was not found. Mark your home so commutes
   can be told from business trips."

Q1 interim: when steps 1 or 2 found home and a home label lies more than 150 m from it, review
LOC-01 with the Q1 question, keyed to the label's center and the computed home's first visit.

`knownPlaces`: home as `{ kind: 'home', id: 'home', reach: 150 }`; then each label not of kind
`home` as `{ kind: 'place', id: 'label:<id>', label: name, reach: radius, tag: kind }`, by id.

### LOC-02 regular places and LOC-03 labels

1. Long stops: `end - start > 2 h`, position farther than 150 m from home.
2. `clusterWithin(positions, 150)`; keep groups of 3 or more; center = mean; drop a group whose
   center is within 150 m of home. Sort by stop count, then first stop; ids `place-1`, ….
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
   (SEG-14 a to c); position within 150 m of home; `visitHome`. Several pickups of one store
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
- Moving home during the year is out of scope (one home per build, as v1); Q2 makes it visible.

## 7. Test plan

Unit tests in tests/core/places.test.ts and tests/core/venues.test.ts read fixtures from
tests/fixtures/synthetic/. Visits and stops are written as `{ at: [x, y] meters, from, to }`
on a local plane (as dayScenario.ts) with local times, converted in the test.

| Fixture | Asserts |
| --- | --- |
| `LOC-01-home-visit` | main path: first HOME visit wins, 0.9; night visits elsewhere ignored; second HOME place: review |
| `LOC-01-night-cluster` | no HOME visit: largest night cluster, 0.7, review "Is this your home?"; 07:00 not night, 23:00 night; New York winter/summer case |
| `LOC-01-home-unknown` | one night visit, no label: `null`, `LOC_HOME_UNKNOWN`; with a home label: from the label, 1.0 |
| `LOC-01-label-differs` | HOME visit and a home label 400 m away: home from the visit, review Q1; at 100 m: none |
| `LOC-02-regular-place` | 3 stops of 2 h 1 min: one place; exactly 2 h: none; 2 stops: none; cluster near home dropped |
| `LOC-03-reattach` | label 300 m from the new center: linked; 360 m: unlinked but still a known place; two labels, one place: nearer wins |
| `LOC-04-stations` | answers 100 m apart chain into one station; radius at least 120; match by `placeId`, by position at radius + 150 |
| `VEN-01-circle` | mean and radius; skipped: home, `HOME` visit, EVT-07, `interpolated`, duplicate in one stop, empty store |
| `VEN-01-cap` | critical failure path: second observation 12 km away not folded, review VEN-01, venue unchanged (the radius is measured from the mean, so two points must be more than 10 km apart to exceed 5 km) |
| `VEN-03-outlier` | 4 observations, one 3 km away dropped; `learnedCenter` only from 3 folded; half flagged (-4.5 km, 0, +4.5 km on a line: both ends flagged): none dropped, radius 4.5 km, all fold; the same at 6 km: none dropped, the cap decides (third capped, one review, no learned center) |
| `VEN-04-manual-branch` | manual center wins; real stop at 500 m: review; at 300 m: none; an EVT-03 pickup at 500 m: review |
| `VEN-05-store-names` | two branch names stay two venues |

Inline: `clusterWithin` gives the same partition for shuffled input; `knownPlaces` maps label
kinds to `tag` (LOC-05 `flex_station`).

Golden: no comparison job yet, so no impact now. When it runs, home type and venue centers
change stop types and split positions of drafts; differences are expected only where a review
item explains them.

## 8. Open questions

Asked in issue #70 (`needs-decision`). Until answered, each case goes to review with the
question as the note; the code that applies home stays the rule as written.

Q1. A home label and the computed home disagree. LOC-01 puts the user's home label last (after
the HOME visit and the night cluster), but the Conventions say user answers always win. Options:
(a) keep LOC-01's order: the label is used only when Google gives nothing; (b) the label wins
whenever it exists. Recommendation: (b). The user knows where he lives; and it makes Q2's
answers work (an answer "no, home is elsewhere" is a home label). Affects LOC-01, SEG-10,
CLS-01, CLS-05, SES-02.

Q2. A doubtful home: found only from night visits, or Google marks more than one place as
home (for example after a move). Options: (a) use it silently as LOC-01 says; (b) one review
item "Is this your home?" showing the place(s); the answer becomes a home label. Recommendation:
(b): home decides commute versus business for every trip, and one question is cheap. Affects
LOC-01, REV-02.

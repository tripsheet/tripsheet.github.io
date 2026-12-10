# 0023 — One store name, several places

Issue #161 (bug P2). Decision D-51 (new, Kirill's answer of 2026-12-10, option a). Rules
changed: Conventions (store match distance), VEN-01, VEN-03, VEN-04, VEN-07, EVT-02.
`PIPELINE_VERSION` goes up by one, to 4. No open question.

## 1. Context

VEN-03's leave-one-out test compares each observation with "all the others". A group of far
observations hides itself: each far one sees the rest of its group in the others, so the
others' radius is already large and nothing is flagged (masking). In the issue's example, 35
pickups at one place and 3 about 2 km away all fold in: the center moves about 170 m and the
radius is about 2 km. The store match distance (max(radius, 200 m) + 150 m) then reaches
kilometers, and CLS-07, CLS-10, CAN-01 and CAN-04 match far too widely. EVT-02 snaps
interpolated pickups to the shifted center.

Kirill explained that the far pickups are real (issue comment of 2026-12-10). He shops at a
nearer branch than the one DoorDash named; DoorDash names a branch that does not exist; a food
truck moves. So one store name can have several places. He chose option (a): group the pickup
stops of a name into places, no question to the user.

What v1 did. v1 could not be read in this session (no access to the repository); references come
from docs/spec/V1_TRACE.md:92-95 and design 0012, section 1.

- One circle per store, folded one observation at a time, with a 5 km growth limit
  (classifier/location.py:205-477; config.py:32;
  `test_location::test_update_store_point_outside_max_radius_growth_withheld`).
- Outlier cleanup at Stage 5.7 (location.py:596-659, config.py:162), which must keep two
  distinct observations (`::test_clean_store_obs_outliers_preserves_two_distinct_observations`)
  and must not delete every real observation (T6.59).
- Interpolated stops move to the learned center (location.py:662-752; T6.68, T6.93;
  `::test_correct_interpolated_stop_moves_to_honest_centroid_and_clears_mismatch_flag`).
- A locked (manual) store measures branch mismatch against its own center
  (location.py:282-306; `::test_update_store_locked_mismatch_measured_against_locked_center`).

v1 had no notion of several places per name either; its 5 km limit is the same kind of patch.

Today in v2: src/core/venues.ts `buildRegistry` (one `Venue` per store), `learnedCenter`
(EVT-02 center from `CENTER_MIN_FOLDED` = 3), `storeMatchMeters`. Readers: classify.ts:183
`nearVenue` (already loops over all venues, so several per store work), segment.ts:910-925
(EVT-02 snap), golden-venues.ts:39 (one v2 center per store). The registry is not stored:
only manual venues (VEN-07) are in the vault (src/storage/vault.ts:109). `registry.reviews`
(VEN-01 cap, VEN-04 branch) is not routed to the review queue by pipeline.ts today, so no
review the user can see disappears.

## 2. Goal and non-goals

Goal: one mechanism. A store's observations are grouped into places by single linkage at
300 m; each place is a venue with its own small circle. No observation is ever dropped or capped.

Non-goals: manual venues (VEN-07) keep today's behavior; no new question to the user; map
venues (VEN-06, phase 4); routing `registry.reviews` to the review queue (a separate gap, see 8).

## 3. Rules

- Conventions, store match distance: "a point is at a registry venue when it lies within
  max(radius, 200 m) + 150 m of the center of one of the store's places (VEN-01)".
- VEN-01: observations as today. A store's observations are grouped into places: observations
  within 300 m of each other belong to one place, transitively (single linkage; 300 m is a
  starting value, to check on golden data). Each place is a venue: center = mean, radius =
  farthest observation from it. Places are ordered by their first observation in time. No
  observation is dropped or capped, and no review is raised (D-51). The 5 km cap is gone.
- VEN-03: the leave-one-out test is gone. Interpolated pickup stops move to the store's center
  only when the store has exactly one place and it holds 3 or more observations, or when the
  store is manual (VEN-07). A store with several places gives no center, even when one of them
  is a single stop (D-51 read literally); the stop stays interpolated and its evidence says so.
- VEN-04: a real stop is never flagged as a different branch: it joins a place or starts one.
  The manual-venue branch review stays as is. Interpolated pickups are never flagged.
- VEN-07: unchanged in behavior. A manual store is one point (radius 0); its observations form
  no places and never move it.
- EVT-02: the learned center clause reads "a store with exactly one place holding 3 or more
  observations, or manual (VEN-03)".

## 4. Data

All in src/core/venues.ts; nothing in the working DB or the vault changes.

- `Venue`: one per place. Fields `dropped` and `capped` go (always empty now). New field
  `place: number`, the index of the place within its store (0 = first seen). `folded` holds the
  place's own orders. A manual venue has `place: 0`.
- `Registry.venues`: ordered by store (text order), then `place`.
- Constants: `MAX_RADIUS_METERS`, `OUTLIER_*` go; `PLACE_JOIN_METERS = 300` comes in.
- `PIPELINE_VERSION` 3 to 4 (stored results differ).

## 5. Algorithm

Per learned store (observations already sorted by stop start, then order id):

1. `clusterWithin(positions, 300)` from src/core/geo.ts:52 (the LOC-01/LOC-02 helper). It returns
   groups ordered by their smallest index, so places come in time order and the result does not
   depend on input order.
2. Each group becomes a venue: mean, farthest, confidence 0.9. Evidence: VEN-01 "n observations
   folded", and when the store has more than one place, VEN-01 "place k of m of <store>, 300 m
   grouping".
3. `learnedCenter(reg, store)`: manual venue, its point (unchanged). Learned: the store's venues;
   exactly one, with 3 or more `folded`, its center (VEN-03 evidence); otherwise null.
4. segment.ts (EVT-02 snap): unchanged logic. Added: when a pickup store on an interpolated stop
   has several places, the stop's position evidence gets VEN-03 "<store> has m places; no single
   center, the position stays interpolated".

`nearVenue` (classify.ts:183) needs no change: it already tests every venue and returns
`store` with meters; two places of one store can both match one point only when they are within
about 700 m, and the nearest comes first, which is what CLS-07 (classify.ts:380) reads.

Cost: clusterWithin is a latitude sweep, near O(n log n) per store; less than today's O(n²).

Golden check (golden-venues.ts): v2's side for a store is its largest place (most observations;
tie: first seen), measured against v1's single center, with that place's count for the
3-observation test. Not the nearest place: that would always find agreement. The aggregate line
adds two counts: stores with several places and places wider than 300 m (radius), so the 300 m
value and single-linkage chaining can be judged on golden data. Counts only, as now.

## 6. Edge cases

- Issue example: 35 at one place, 3 at 2 km: two places; the main one keeps its own mean and a
  small radius; no snap for EVT-02 (several places).
- Two observations 50 m apart: one place, no center (fewer than 3) (v1's "two distinct
  observations are both kept").
- Two branches with a lone stray stop 400 m from the main place: two places, no snap. Accepted:
  the decision says one place only; the stop is still interpolated, as for a store with no center.
- Chaining: a food truck moving in steps under 300 m joins into one wide place. Its match
  distance grows with it; the golden count of wide places shows how often.
- A stop holding pickups of two stores, one with one place and one with several: the first
  store's center applies (centers of stores with no center are ignored, as today).
- Manual store with pickups at a real stop 2 km away: VEN-04 review as today; no learned place.
- No observations dropped means T6.59 (deleting every real observation) cannot happen.

## 7. Test plan

Main path, tests/core/venues.test.ts with synthetic fixtures (replacing `VEN-03-outlier` and
`VEN-01-cap`):

- `VEN-01-places`: 35 observations around (1000, 0) within 60 m and 3 around (3000, 0): two
  venues, `place` 0 and 1, folded 35 and 3; place 0's center within 10 m of the 35's mean, radius
  under 100 m; no reviews; `learnedCenter` null. A single-linkage chain (0, 250, 500 m) is one place.
  Input reversed gives an equal registry.
- `VEN-01-places` case "12 km": two observations 12 km apart are two places, no review (was the
  cap's failure path).
- `VEN-03-center`: one place with 3 observations gives a center; with 2, null; with 3 plus one
  stray at 2 km, null.
- `VEN-04-manual-branch`: unchanged and still passing.

Critical failure path, tests/core/events.test.ts with `EVT-02-venue-center`: "3 visits" still
snaps (one place); new case "3 visits and one at 2 km": stays interpolated, evidence has the
VEN-03 "places" note.

Classification: in tests/core/classify.test.ts, a store with places 2 km apart: a stop 100 m
from each place is near the store (CLS-07 / CAN-01 candidate), a stop halfway between is not.

golden-venues.test.ts: largest place is compared; the two new counts appear in the aggregate line.

Golden impact: expected to change only the venue report (the 5 venues with 2 to 5 km radii split
into places) and possibly EVT-02 positions of those stores' interpolated pickups (each now
interpolated or on the main place's center), which can shift how a split trip's miles divide
between its two parts (DIST-05) but not their sum. The issue found no CLS-07 trip through such a
venue on p01 or p02, so no miles or categories are expected to change; any change is a finding.

## 8. Open questions

None for this issue. Noted for a separate issue, not decided here: `registry.reviews` (the
VEN-04 manual-branch review) never reaches the review queue (pipeline.ts:86 passes only
`registry` to classify). Whether a manual store should also learn places for far pickups
(instead of asking VEN-04 each time) would change what the user sees and needs Kirill.

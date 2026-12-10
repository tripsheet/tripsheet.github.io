# 0024 — One store site, several parking spots

Issue #164 (bug P2). Amends D-51 (Kirill's decision of 2026-12-10). Rules changed: Conventions
(store match distance), VEN-01, VEN-03, EVT-02. `PIPELINE_VERSION` goes from 4 to 5. No open
question.

## 1. Context

Since D-51 (design 0023), a store's observations are grouped into places at 300 m, and EVT-02
snaps only for a store with exactly one place. Many stores now get a second place 300 to 950 m
from the main one that is really the same site:

- A Google visit's position (SEG-14 c) is the pin of the place Google chose, not where the car
  stood. The dashcam (SEG-14 a, b) gives the real spot, 300 to 550 m from the pin at big plazas.
  Sometimes Google picks a neighbouring business.
- At big shopping centers the car parks on different sides.

The stray place also blocks EVT-02's snap. On Kirill's data the farthest same-site place is about
0.9 km away and the nearest real other branch about 2.1 km. The dashcam covers only the last 3 of
about 18 months, so a dashcam-only fix is not enough.

Kirill decided (issue #164): miles follow the parking spot, not the building. (1) For a store's
places, the dashcam wins over Google pins within 1 km. (2) Places of one store closer than 1 km
are one site; beyond 1 km it is another branch.

What v1 did: one circle per store with a 5 km growth limit (design 0023, section 1; v1 not
readable in this session). v1 had no sites either.

Today in v2: src/core/venues.ts `buildRegistry` (places by `clusterWithin` at 300 m),
`placeCount` and `learnedCenter` (read by segment.ts:913-930, the EVT-02 snap). classify.ts:184
`nearVenue` tests every venue's own circle. golden-venues.ts compares each store's largest place.

## 2. Goal and non-goals

Goal: two small steps inside `buildRegistry`, nothing else moves.

1. Drop Google-visit observations within 1 km of a dashcam observation of the same store.
2. Group the store's places into sites at 1 km. VEN-03 counts sites, not places.

Matching ("is this point at the store?", Conventions) must not change: each place keeps its own
small circle, so no circle is inflated (#161), and the Google visits step 1 drops keep circles of
their own for matching only (see 4). Without them, a stop Google recorded at the same pin (a
cancelled order, a CAN-05 long stop, a detour's farthest point) would stop being near the store,
and CLS-07, CLS-10, CAN-01, CAN-04 and CAN-05 would change (found in review).

Non-goals:
manual venues (VEN-07); the VEN-04 review routing gap (design 0023, section 8).

## 3. Rules

- Conventions, store match distance: unchanged in effect. Text adds that places of one site keep
  their own circles; a site never makes a bigger circle.
- VEN-01: adds two steps.
  (a) Dashcam wins: when a store has observations from dashcam stops (SEG-14 a, b), its
  observations from Google visits (SEG-14 c) within 1 km of any of them are dropped, whatever the
  dates. Each dropped one is listed in `skipped` with the distance and the dashcam order.
  (b) Sites: the remaining observations within 1 km of each other belong to one site,
  transitively (single linkage). A site holds whole places. Its main place is the one with most
  observations (tie: first seen). 1 km is a starting value, to check on golden data.
- VEN-03: interpolated pickup stops move to the store's center only when the store has exactly
  one site and its main place holds 3 or more observations, or when the store is manual. The
  center is the main place's center. A store with several sites gives no center; the evidence
  says "<store> has m sites".
- EVT-02: the learned center clause reads "a store with exactly one site whose main place holds
  3 or more observations, or manual (VEN-03)".

## 4. Data

All in src/core/venues.ts; nothing in the working DB or the vault changes.

- `Venue`: new field `site: number`, the index of the site within its store (0 = first seen).
  `place` stays the store-wide place index. A manual venue has `site: 0`. One venue is still
  one place, so `nearVenue` and the matching need no change.
- `Registry.pins: PinCircle[]`: the Google visits step 1 dropped, grouped at 300 m like places
  (center = mean, radius = farthest), one list per store in time order. `PinCircle` holds store,
  center, radius, folded and evidence, and no place or site index. `nearVenue` (classify.ts) tests
  `venues` and `pins` alike; `siteCount`, `learnedCenter` and the golden report read `venues`
  only, so a pin is never a place, a site or a center.
- `placeCount` becomes `siteCount` (number of distinct `site` values of the store). Its one
  reader is the segment.ts snap.
- Constant `SAME_SITE_METERS = 1000`, used by both steps (both mean "the same site").
- `PIPELINE_VERSION` 4 to 5.

## 5. Algorithm

Per learned store, observations sorted by stop start, then order id (as today):

1. Dashcam wins. `cams` = observations with source `dashcam_arrival` or `dashcam_fix`. Every
   `timeline_visit` observation within 1000 m of any of them is removed and skipped with reason
   "VEN-01: Google visit <d> m from dashcam observation <order> of <store>; the dashcam wins
   (D-51)", naming the nearest dashcam observation. Cost: visits times cams per store, small.
2. Places: `clusterWithin(positions, 300)`, as today.
3. Sites: `clusterWithin(positions, 1000)` on the same observations. Since 300 m is less than
   1000 m, every place lies inside one site, so no second structure is needed: a place's site is
   the site of its first observation. Both calls order groups by their smallest index, so places
   and sites come in time order and the result does not depend on input order.
   Why over observations and not place centers: it is one more call of the same helper, it
   nests by construction, and a center can sit more than 1 km from a place whose edge is close.
4. Evidence per venue: VEN-01 "n observations folded"; when the store has several places,
   VEN-01 "place k of m, site j of J of <store> (300 m places, 1 km sites)".
5. `learnedCenter`: manual as today. Learned: if `siteCount` is 1, take the main place; with 3
   or more `folded`, its center with VEN-03 evidence "n observations at the main place of 1
   site"; otherwise null.
6. segment.ts snap: `placeCount` becomes `siteCount`; the note reads "<store> has m sites; no
   single center, the position stays interpolated".

Why the main place's count and not the site's total: the center comes from the main place, so
its own count is what makes the center trustworthy. A site of 2 + 1 observations would
otherwise snap to a 2-observation mean.

Golden check (golden-venues.ts): v2's side stays the store's largest place. The aggregate line
adds three counts: stores with several sites, sites whose place centers are more than 1 km apart
(chaining), and Google visits dropped by the dashcam (counted from `skipped` by an exported
reason prefix). Counts only.

## 6. Edge cases

- Issue's case: main place plus one Google pin 500 m away: one site, EVT-02 snaps again.
- Pin 500 m from a dashcam spot: the pin is dropped (step 1), not just merged.
- Google visit 1.5 km from every dashcam observation: kept; another site unless step 3 joins it.
- Store seen only by Google (the 15 months before the dashcam): step 1 does nothing; step 3
  merges pins under 1 km.
- Store with 20 Google pins and 2 dashcam stops 400 m away: the 20 are dropped, the main place
  has 2, so no center until a third dashcam stop. Accepted: the parking spot wins; with fewer
  than 3 observations no store gets a center.
- Chaining: places at 0, 0.9 and 1.8 km form one site, so a real branch 2.1 km out could join
  through a middle place. Matching stays local; only the snap is affected. The golden count of
  wide sites shows how often.
- Real branches 2 km+ apart: several sites, no snap, as in D-51.
- Manual store: unchanged; its observations form no places and no sites.
- A dropped Google observation is never a place, so it cannot block the snap.

## 7. Test plan

Main path, tests/core/venues.test.ts, synthetic fixtures (positions in meters, as today):

- `VEN-01-sites`: places at (1000, 0) with 4 observations and (1600, 0) with 1: two places, one
  site (`site` 0 for both); at (3000, 0) instead: two sites. Chain 0, 900, 1800 m: one site.
  Input reversed gives an equal registry.
- `VEN-01-dashcam-wins`: 3 dashcam observations at (0, 0); Google visits at (500, 0) and
  (1500, 0): the first is skipped with the VEN-01 dashcam reason, the second stays a place of its
  own site. Same visits with no dashcam observation: both kept.
- `VEN-03-center`: new cases "3 at the main place and a stray at 600 m": center at the main
  place; "2 at the main place and 1 at 600 m": null. Existing cases unchanged (stray at 2 km:
  null).

Critical failure path, tests/core/events.test.ts, `EVT-02-venue-center`: new case "3 visits and
one Google pin 500 m away" snaps to the main place (regression for the restored snap); "3 visits
and one at 2 km" still stays interpolated, evidence now says "sites".

golden-venues.test.ts: the three new counts appear in the aggregate line.

Golden impact: stores with places under 1 km apart collapse to one site, so `severalSites`
should be well below today's `severalPlaces`. EVT-02 positions of those stores' interpolated
pickups move to the main place; a split trip's two parts may divide miles differently (DIST-05),
their sum does not change. No position of a stop the dashcam saw changes (SEG-14 a, b never move).
Any change in categories is a finding.

## 8. Open questions

None. 1 km (both steps) is a starting value; the golden counts above are how to check it.

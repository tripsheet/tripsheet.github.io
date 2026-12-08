# 0005 — Refuel trips and gas station detection

Issue #23. Decision D-33. Rules: CLS-14 (new), LOC-04 (rewritten), CLS-07, FLX-03, CAN-03,
LOC-06, OUT-02, OUT-05. Out of scope: fuel costs, bank card fuel payments (issue #25).

## 1. Context

A driver refuels during work. Kirill accepted three points: a deductible `refuel` category
between business stops, suggested gas stations he confirms in bulk, and manual marking.

What v1 did (from docs/spec/V1_TRACE.md; v1 could not be re-read in this session):

- Gas stations were a stop type learned from the user's tags, radius at least 120 m plus
  150 m tolerance; a stop inside a learned circle got a suggestion, never a type
  (classifier/location.py:480-570, Stage 6.5, config.py:311; test
  `test_post_processing::test_suggest_gas_station_stops_flags_ambiguous_unknown_stop`).
- No refuel category. With an order in hand both trips around a gas stop were deductible
  (`test_classifier::test_classify_gas_station_both_surrounding_legs_deductible`, now CLS-03);
  with none, a trip from a gas station inside a session was `between_orders` (Rule 3, CLS-04).

## 2. Goal and non-goals

Goal: the drive into a confirmed gas station between business stops is `refuel`, deductible, and
explained; between a dash session and a Flex block (D-23 pair) the drive out of it is
`between_gigs`. Gas stations are suggested, confirmed by the user, and learned.

Non-goals: fuel costs and receipts; automatic gas station typing; changing commute rules
(issue #24 is separate); any change to distances; Google Places lookups.

Money impact: inside a dash session or a Flex block, `refuel` mostly renames trips that were
already deductible (`between_orders`, `flex`). It adds deductible miles where the trip
would otherwise be FLX-03 review (between gigs) or CLS-07 `cancelled_order` (a gas station that
is also a registry venue). Between gigs the trip out of the gas station also becomes
`between_gigs` (deductible) instead of a commute or an FLX-03 review.

## 3. Rules

- CLS-14 (new): defines `refuel`; checked before CLS-12 and the DoorDash rules. Flex block
  stops count only without a DoorDash order event, so CLS-12's review stays.
- LOC-04: learned stations, two suggestion sources (learned station, OSM `amenity=fuel`), the
  OSM tile lookup, answers. The Timeline `placeId` is used only to match a learned station.
- CLS-07, CAN-03: no cancelled-order inference at a confirmed gas station.
- FLX-03: its "anywhere else" review yields to CLS-14.
- LOC-06, OUT-05: destination "Gas station, <city>", purpose "Refuel during deliveries".
- OUT-02: adds `refuel`. OUT-09 and OUT-10 line 30 follow from OUT-02; commuting is unchanged.

The exact statements are in docs/spec/RULES.md.

## 4. Data

- Vault: gas station answers (yes or no, keyed to the stop's arrival, departure and position,
  plus the visit's `placeId` when there is one); the Overpass cache, one entry per 0.1° tile with
  its `amenity=fuel` features (id, center, name) and fetch date. Learned stations are derived
  from the yes answers, not stored.
- Working DB: suggestions (stop, confidence, sources); stop type gas station from an answer;
  category `refuel` with its evidence.
- Core: `refuel` joins the category union. src/core/golden.ts `CATEGORIES` needs it too, so
  Kirill can label a refuel trip in the day review screen.

## 5. Algorithm

1. Learned stations: cluster yes-answer positions at 150 m (LOC-02 style). Small: one per
   station the user has confirmed.
2. Candidates: stops not home, without order events, without an answer, 3 to 15 min long.
3. OSM: collect the 0.1° tiles of the candidates; for each tile not in the cache, one Overpass
   query `nwr["amenity"="fuel"]` in the tile's box with `out center`. A driver's area is tens of
   tiles, fetched once, so this stays far under the daily budget. Only tile bounds are sent.
4. For each candidate, check the two sources (LOC-04 b); the strongest gives the confidence.
   Each source is a lookup by position or `placeId`: linear in stops times nearby stations.
5. Every suggestion is a review item "Gas station?". Bulk confirm (REV-06) writes yes answers,
   except items combined with a CAN-01 or CAN-02 question, which are answered one by one.
6. Classification (CLS-14): for the drive into a gas station stop G, look at the stops P before
   and N after. Refuel only when P and N lie in the same session, the same Flex block, or form a
   D-23 pair (block stops without DoorDash events), and neither is home. In a D-23 pair the trip out of G is `between_gigs`. No timeline change: only the category of an existing trip.

A suggestion is a stop item, not a trip item, so it never holds a trip out of the IRS log
(OUT-05). Until confirmed, trips keep their normal category.

## 6. Edge cases

- Order in hand on the way to the pump: stays `delivery` (D-26, CLS-03).
- Pickup at a gas station store: `to_pickup` (CLS-02); CLS-14 needs no order event at G.
- Home → gas → first pickup: commute chain, CLS-01. Last delivery → gas → home: not refuel;
  the first trip stays CLS-09 review, the second `commute_from_dash` (superseded by design
  0006: both trips `commute_from_dash`).
- Between two sessions (gap over 180 min) or two Flex blocks: not refuel.
- Last delivery → gas → Flex station: the trip in is `refuel`; the trip out is
  `between_gigs`. Flex block → gas → first pickup: the trip in is `refuel`; the trip out is
  `between_gigs` (question 1, answered).
- Delivery → coffee → gas → pickup: P is the coffee stop, inside the session: `refuel`.
- Google missed the gas stop (it lies inside a trip): no stop, no refuel, miles unchanged.
- A stop also flagged by CAN-01 or CAN-02: one review item with both kinds of answer.
- Overpass budget spent or service down: those tiles wait; other sources still work.

## 7. Test plan

- Main path: synthetic day delivery → gas (answered yes) → pickup: trip in is `refuel` with
  evidence CLS-14 and the answer; trip out is `to_pickup`; deductible miles unchanged.
- Critical failure path: home → gas (answered yes) → first pickup: both trips
  `commute_to_dash`, no `refuel`.
- Suggestions: a 6-min stop 40 m from a fixture OSM fuel node gets 0.7; a 30-min stop gets
  nothing; a stop answered "no" is silenced; a yes answer makes a later stop at the same place
  0.85, with evidence naming the `placeId` or position match.
- Between gigs: in `refuel-between-gigs` (last delivery → gas → Flex station) deductible miles
  rise by exactly the two trips through the gas station once it is answered yes (before: both
  FLX-03 review, not deductible; after: `refuel` in, `between_gigs` out).
- The other direction: in `refuel-flex-to-dash` (Flex block → gas → first pickup) deductible
  miles rise by both trips once the stop is answered yes (before: FLX-03 review and
  `commute_to_dash`; after: `refuel` and `between_gigs`).
- Would-be CLS-07: in `refuel-at-venue`, the gas station is also a registry venue; unanswered,
  the trip in is `cancelled_order`; answered yes, it is `refuel` and deductible.
- Fixtures: `refuel-between-orders`, `refuel-commute-chain`, `refuel-between-gigs`,
  `refuel-flex-to-dash`, `refuel-at-venue`, `gas-suggestion-osm-tile`.
- Golden impact: none. Golden runs carry no gas station answers, so CLS-14 never fires, and
  miles never change. When Kirill labels a refuel trip, the comparison needs the new category.

## 8. Open questions

1. *Answered 2026-12-08 (issue #23): option (a).* A gas stop between gigs (D-23 pair), for
   example Flex block → gas → first DoorDash pickup. The trip into the gas station is `refuel`;
   the trip out is `between_gigs`, because a confirmed gas stop does not break the "straight"
   drive of D-23. Option (b), keeping the normal category (a commute or an FLX-03 review), was
   rejected.

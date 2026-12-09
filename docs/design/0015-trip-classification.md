# 0015 — Trip classification

Issue #73. Decisions D-23, D-26, D-33, D-34, D-38. Rules: CLS-01 to CLS-14, FLX-01 to FLX-03,
CAN-01 to CAN-05, REV-01 to REV-04 (implemented here). Clarifying readings added to EVT-04,
CLS-01, CLS-05, CLS-06, CLS-10, CLS-13, CAN-01, CAN-03, CAN-04, CAN-05, FLX-01, FLX-02, FLX-03,
REV-01 and REV-02. Four questions for Kirill (section 8).

## 1. Context

The builder makes stop → trip → stop (design 0011), events sit on stops (0013), sessions exist
(0013), homes and labels exist (0012) and every drive trip has a distance (0014). No trip has a
category yet, so there are no deductible miles. This issue gives every drive trip its category
with confidence and evidence, and raises the review items of the CAN rules.

What v1 did. v1 could not be re-read in this session (no GitHub access to
`kshilimanov-design/gtldd-parse`); references come from docs/spec/V1_TRACE.md:68-85, :99-107,
:150-157 and LEGACY_MAP.md:44-58, as in designs 0011 to 0014.

- One function, `classify_leg` (classifier/rules.py:107), first match wins: Rule 1 `to_pickup`
  (:193-217), Rules 2/2b `delivery` (:219-256), Rule 3 `between_orders` (:258-306), Rule 4
  `commute_to_dash` (:322-346), Rule 5 `commute_from_dash` (:348-358), Rule 6 mid-dash home
  (:360-367), Rule 7 `cancelled_order` (:387-431), Rule 8 isolated `personal` (:433-452),
  Rules 9/10 `unknown` (:453-470). Tests: `test_classifier::test_classify_to_pickup`,
  `::test_classify_between_orders`, `::test_classify_rule3_requires_empty_stack`,
  `::test_classify_commute_to_dash_intermediate_stop_still_commute`,
  `::test_classify_commute_to_dash_large_pregap_is_personal`, `::test_classify_commute_from_dash`,
  `::test_classify_personal_mid_dash`, `::test_classify_cancelled_order_uses_bounding_circle_radius`,
  `::test_bracket_boundary_14min_both_sides_auto_approved`,
  `::test_classify_personal_by_isolation_no_events`.
- Stage 5.65 relabeled trips next to commutes (CLS-10; graph_repair.py:357-482;
  `test_post_processing::test_resolve_post_dash_unknown_becomes_personal`,
  `::test_cancelled_order_after_commute_from_dash_reclassified_personal`,
  `::test_cancelled_order_user_override_unchanged`).
- Cancelled-order stops (CAN-01 to CAN-03; stops.py:463-501, :652-663), detours (CAN-04;
  detour.py:46-389; `test_detour::test_analyze_leg_significant_detour_no_store`,
  `::test_analyze_leg_high_ratio_small_absolute_extra_not_flagged`,
  `::test_analyze_leg_moderate_detour_no_store_no_flag`), long stops (CAN-05; stops.py:505-530,
  final_polish.py:742; `test_classifier::test_long_restaurant_stop_with_no_pickup_reclassified_to_unknown`,
  `::test_ambiguous_dwell_resolved_by_home_after`).
- Review triggers (REV-02, REV-04; activity.py:808-829;
  `test_activity::test_long_isolated_personal_leg_not_flagged_by_duration_trigger`).

v1 had no Flex, no `refuel` and only the trip into home as a commute home. Those parts are new
(D-23, D-33, D-34).

## 2. Goal and non-goals

Goal: one pure function, run after the build and sessions, that gives every drive trip a
category (or the user's answer), and adds the category reviews to trips and the CAN reviews to
stops. Flex blocks come from user marks passed in as plain ranges.

Non-goals:
- LOC-04 b gas station suggestions and their merge with CAN-01/02 (LOC-04 e): own issue. The
  CAN items carry their rule ID so that merge can find them later.
- Map venues for VEN-06 (OpenStreetMap, Places): phase 4. Candidates are registry venues only.
- The vault (answers, marks, gas answers): phase 3. Here they are plain inputs.
- Reports (OUT-*), the review screen (REV-05, REV-06), #64 (evidence against an answer).
- REV-01 for inferences outside this step (for example SEG-10's 0.6 for an untyped stop).

Money impact: this is where deductible miles appear. Every number below is a starting value.

## 3. Rules

Exact statements in docs/spec/RULES.md. Readings added there, tagged "design 0015":

- EVT-04: "picked up" at a trip's start means the pickup event is on a stop before the trip
  (EVT-07's late taps count); "not delivered" means the delivery event is on no stop before it.
  Events outside the data's span count by their time.
- CLS-01: the trips it takes are those of the chain (Conventions) that ends at the session's
  first pickup stop, starting within 180 min before that pickup. So it never reaches back past a
  home stop. Open: Q1.
- CLS-05: when D's stop is itself at a home, no chain home follows.
- CLS-06: with SES-02 and CLS-05 first, a short visit home after a delivery is a commute home
  and a commute out (design 0006). CLS-06 keeps only a home stop inside a session's span.
- CLS-10: "session context" is a session span holding the trip's start, or SES-03's answer.
  "Immediately followed/preceded" is the next/previous trip, which must be a drive. "Not ending
  at a venue" uses the store match distance. CLS-10 reads final categories (after CLS-13), once.
- CLS-13: an answer matches a drive trip whose start and end are each within 2 min. Evidence
  keeps the computed category. The answer resolves the classification reviews of that trip.
  Open: Q3.
- CAN-01: "during a session" means the stop overlaps the session's span (as CLS-14 c).
  Candidates: registry venues within the store match distance, until phase 4.
- CAN-03: applies to CAN-01, CAN-02 and CAN-04's candidate branch. CLS-07 keeps its own list.
- CAN-04: waypoints are the Timeline points inside the trip plus the fixes of its dashcam
  parts; "farthest from the straight line" is the distance to the segment between the stops; no
  waypoint means none found. A confident CLS-08 trip only records (REV-04). Open: Q2.
- CAN-05: its stops get CAN-05's outcome, not CAN-01's or CAN-02's ("not a venue stop").
- FLX-01: a stop is inside a mark when at least half its time is; overlapping marks are one; a
  mark with no stop makes no block. SES-04 reads the block range (F's arrival to L's departure).
- FLX-02: numbers below.
- FLX-03: an anchor's gig ends at the latest order event on its stop (or within 2 min) and
  begins at the earliest. A chain that runs off the edge of the data has no anchor there.
- REV-01: every category under 0.65 carries a review item, by construction.
- REV-02: "during its Google activity" means inside the trip's range. Open: Q4.

Implemented as written: CLS-02, CLS-03, CLS-04, CLS-07, CLS-08, CLS-09, CLS-11, CLS-12, CLS-14,
CAN-02, REV-03, REV-04.

## 4. Data

All in core, pure. Times epoch ms UTC; meters.

```ts
// src/core/golden.ts (changed): 'refuel' joins CATEGORIES (design 0005 asked for it)
export type Category = (typeof CATEGORIES)[number];

// src/core/segment.ts (changed)
interface Trip { ...; category: Inferred<Category> | null }
  // null from the builder (the six sites that set distance: null); classify sets it on drives

// src/core/classify.ts (new)
export interface FlexBlock {
  first: number; last: number;          // item indices of F and L
  start: number; end: number;           // F.start .. L.end (what SES-04 reads)
  evidence: Evidence[];                 // FLX-01 and the mark(s)
}
export interface CategoryAnswer extends TimeRange { category: Category }  // CLS-13, vault later
export interface ClassifyInput {
  items: readonly Item[];               // Timeline.items, distances set
  orders: readonly Order[];
  sessions: readonly Session[];         // buildSessions(orders, items, places, blocks)
  places: readonly KnownPlace[];        // homes, labels (work: CAN-03; flex_station: FLX-02)
  registry: Registry;                   // Timeline.registry
  blocks: readonly FlexBlock[];         // flexBlocks(items, marks)
  gas: readonly GasYes[];               // LOC-04 d "gas station" answers
  answers: readonly CategoryAnswer[];   // CLS-13
  points: Pick<DistCtx, 'facts' | 'periods'>;  // CAN-04 waypoints
}
/** FLX-01: blocks from the user's marks. Used by buildSessions and classify. */
export function flexBlocks(items: readonly Item[], marks: readonly TimeRange[]): FlexBlock[];
/** CLS, FLX, CAN, REV-01 to REV-04: a new item list; drive trips get `category`,
 *  trips and stops get their review items. Input is not mutated. */
export function classify(input: ClassifyInput): Item[];
```

Writing the category into `Trip` mirrors `distance`: the day view, the golden comparison and
OUT read one list. Reviews go to the item's own `reviews`, so "has an open review item"
(OUT-05) stays one test. FLX-02 is an internal pass of `classify` (it needs the blocks and
places it already has), so there is one entry point.

Numbers (named constants in classify.ts; starting values to check on golden data):

| Constant | Value | Rule |
| --- | --- | --- |
| `SESSION_GAP_MS` (reused) | 180 min | CLS-01, CLS-04, CLS-05, FLX-03 |
| `EVENT_NEAR_MS` | 2 min | anchors, CLS-14 b, CAN-01, CAN-05 |
| `NEAR_EVENT_MS` | 3 h | CLS-07, CLS-08, CAN-03, CAN-05 |
| `BRACKET_MS` | 15 min | CLS-07, CAN-01, CAN-02 |
| `CANCEL_TRIP_MS` | 20 min | CLS-07 |
| `DETOUR_RATIO`, `DETOUR_EXTRA_M` | 2.0, 1000 | CAN-04, CLS-03 exception |
| `DETOUR_MIN_LINE_M` | 100 | CAN-04 |
| `LARGE_DETOUR_RATIO` | 2.5 | CAN-04, REV-03 |
| `LONG_STOP_MS` | 2 h | CAN-05 |
| `LONG_DRIVE_MS` | 90 min | REV-02 |
| `ANSWER_MS`, `ANSWER_M` | 2 min, 200 m | CLS-13, LOC-04 d match |
| `REVIEW_BELOW` | 0.65 | REV-01 |
| `FLEX_SHORT_STOP_MS`, `FLEX_MIN_STOPS` | 10 min, 3 | FLX-02 |

Confidence of a category: 0.9 for CLS-01 to CLS-05, CLS-14, FLX-03 (`flex`, commutes,
`between_gigs`); 0.8 for CLS-08; 0.7 for CLS-07 without review and CLS-10's `personal`;
0.5 for any category with a review item; 1 for an answer.

Storage: the working DB holds `category` with the trip. Nothing new in the vault yet.

## 5. Algorithm

### Pipeline

1. `buildTimeline` (0011 to 0014), `findHome`, `knownPlaces`.
2. `blocks = flexBlocks(items, marks)`.
3. `sessions = buildSessions(orders, items, places, blocks)` (SES-04 reads block ranges).
4. `items = classify({...})`.

No step feeds an earlier one. `classify` changes no times, so SEG-01 holds by construction.

### flexBlocks (FLX-01)

Sort marks, merge overlapping ones. For each, the stops with at least half their time inside
(a zero-length stop: its instant inside). F is the first, L the last. No stop: no block.

### classify, in passes

**Pass 1 — facts.** One walk over items. Per stop: at home (150 m, any home); `anchor`
(home, an event on it or within 2 min, or a block stop); its pickups and deliveries; gas answer
(arrival and departure within 2 min, position within 200 m); block index; registry candidates
within the store match distance. Per trip: the orders in hand at its start (EVT-04 reading:
by the stops the events sit on). Events sorted once; each window test is a binary search.

**Pass 2 — chains.** One walk splits trips into chains between anchors (an index pair per
chain). Then, marking trips:
- CLS-05: for each session, its last delivery D and D's stop. Not at home: follow D's chain.
  It ends at a home, the trip into home is a drive and starts at most 180 min after D: every
  drive trip of the chain is `commute_from_dash`.
- CLS-01: for each session, its first pickup stop P. The chain ending at P: its drive trips
  starting at most 180 min before the pickup, not marked by CLS-05, are `commute_to_dash`.
  Q1: if SES-03 would give the trip the previous session instead, mark it Q1 (below).
- FLX-03 (a) and (b) for each block, as the rule says, on the chain into F and out of L.
  A trip marked twice (two blocks in a row) keeps one review item.
- CLS-14: for each stop G with a gas answer, no event on or within 2 min of it, the trip into
  G a drive with no order in hand: P is the stop before that trip, N the stop after G. Neither
  home, and same session span, same block (no DoorDash event on either), or a D-23 pair
  (P holds a session's last delivery and N is a block's F; or P is a block's L and N holds a
  session's first pickup). Then the trip into G is `refuel`; in a pair the trip out is
  `between_gigs`.

**Pass 3 — base category**, each drive trip, first match wins: CLS-14 mark, CLS-12 (FLX-03
mark; inside a block `flex`, with review when either stop holds a DoorDash event), CLS-01
mark, CLS-02 (end stop holds a pickup), CLS-03 (order in hand), CLS-04, CLS-05 mark, CLS-06,
CLS-07, CLS-08, CLS-09. A Q1 mark gives `unknown` with the Q1 question. Non-drive trips stay
`null` (CLS-11).

**Pass 4 — CLS-03 detour home.** For each home stop H with no delivery on it, both trips
around it drives and both `delivery`: when their distances add up to more than 2.0 × the
straight line from the stop before H to the stop after it, and by more than 1000 m, both go to
review.

**Pass 5 — answers (CLS-13).** Each answer finds its trip (start and end within 2 min). The
trip's category becomes the answer, confidence 1, evidence CLS-13 plus the computed category.
An answer that finds no trip: Q3.

**Pass 6 — CLS-10**, once, on trips without an answer, reading the categories after pass 5.

**Pass 7 — trip reviews.**
- CAN-04 on every drive trip with a distance: line ≥ 100 m, distance > 2.0 × line and > line
  + 1000 m. `to_pickup`, `delivery` and confident CLS-08 trips record the ratio only. Others:
  the farthest waypoint from the segment (points and fixes inside the trip, local flat
  projection, O(n) per detour trip only); registry venues near it, unless CAN-03 says no
  (waypoint at home, or near a work label with no event within 3 h): found, review with the
  list; none and ratio > 2.5, "large detour" review; else evidence only. `flex`: Q2.
- REV-02: a drive over 90 min with no order event inside its range, unless a confident CLS-08
  trip. A `delivery` from a stop of type `stop`: Q4.
- Answered trips drop the items this step raised (CLS, FLX-03, CAN-04, REV-02).

**Pass 8 — stop reviews.**
- CAN-05: a stop over 2 h near a registry venue, no event on or within 2 min. Isolated (each
  side: no event within 3 h, or a home stop between it and the nearest event): no item.
  Otherwise review "possible work or personal".
- CAN-01 / CAN-02 for every other stop that overlaps a session span, has no event on or within
  2 min, and that CAN-03 does not exclude: candidates → CAN-01 with the list, none → CAN-02;
  no item when events lie within 15 min before arrival and within 15 min after departure.
- FLX-02: each stop at a `flex_station` place, not in a block, followed by at least 3 stops
  each under 10 min, not home, no DoorDash event: one review item on the station stop, keyed
  to the suggested range (station arrival to the last such stop's departure).

Review keys are the item's `{ start, end }` (plus `position` for stops). Questions use miles
(REV-05). Store names in questions are untrusted text (CLAUDE.md rule 7).

Cost: O(items + events · log events + stops · venues), plus the waypoints of detour trips.
Fine for a year.

## 6. Edge cases

From v1 tests and the backlog:
- Home → errand → first pickup: both `commute_to_dash`
  (`test_classify_commute_to_dash_intermediate_stop_still_commute`, T6.18). First pickup over
  180 min after the trip starts: CLS-08 or CLS-09 (`..._large_pregap_is_personal`).
- Restaurant → restaurant with an order in hand: `to_pickup` (CLS-02 first;
  `test_classify_restaurant_to_restaurant_uses_next_event_pickup`).
- Pickup confirmed after arrival: still `to_pickup` (EVT-05 merged into CLS-02).
- Between orders needs no order in hand (`test_classify_rule3_requires_empty_stack`).
- Cancelled order bracketed by events 14 min before and after: no review
  (`test_bracket_boundary_14min_both_sides_auto_approved`); 16 min: review.
- Cancelled order next to a commute home: CLS-05 takes it now (design 0006);
  `test_cancelled_order_after_commute_from_dash_reclassified_personal` survives as home →
  venue `cancelled_order` → `personal` by CLS-10.
- Detour ratio 3 but extra 600 m: no item (`test_analyze_leg_high_ratio_small_absolute_extra_not_flagged`);
  ratio 2.3, no venue: evidence only (`..._moderate_detour_no_store_no_flag`).
- Long isolated personal drive: no 90 min item (`test_long_isolated_personal_leg_not_flagged_by_duration_trigger`).
- Long stop near a venue with home after it: isolated, no item (`test_ambiguous_dwell_resolved_by_home_after`).

New:
- Short visit home after a delivery, next pickup 40 min later: SES-02 ends the session, so
  `commute_from_dash` in and `commute_to_dash` out (the "mid-session trip home"; design 0006).
- Last delivery → gas (answered) → home: both `commute_from_dash`, no `refuel` (D-33).
- Delivery → gas (answered) → pickup: `refuel`, then `to_pickup`.
- Last delivery → gas (answered) → Flex station: `refuel`, `between_gigs`; unanswered: the
  trip into F is FLX-03 review, the trip into the gas stop CLS-07/CLS-09.
- Block → straight to first pickup: `between_gigs`. Block → gas (answered) → first pickup:
  `refuel`, `between_gigs`.
- Order in hand across a home stop with a big detour: both `delivery`, both reviewed; a small
  detour: no review (D-26).
- A trip home near a restaurant before the first order: CLS-07 can fire at home, with review
  (CLS-07 excludes only a gas answer; CAN-03 covers the CAN rules).
- A stop over 2 h inside a session near a venue: CAN-05's item only.
- The trip into a cancelled-order stop gets CLS-07's item and the stop CAN-01's: two
  questions about one place; the review screen can show them together (phase 3).
- Walk into home ends no chain home: the drive before it is CLS-09 (Conventions).

## 7. Test plan

New tests/core/classify.test.ts reads fixtures through `dayScenario.ts`, which gains `gas?:
{ start, end, at }[]`, `answers?: { start, end, category }[]` and `categories?: (string |
null)[]` (one per trip, in order). Each case asserts the categories, their evidence rule, the
review rules on trips and stops, and `checkTimeline` empty.

| Fixture | Asserts (Done-when item) |
| --- | --- |
| `CLS-01-commute-chain` | home → errand → first pickup: both `commute_to_dash`; store → first pickup: same; trip start 180 min before: in, 181: out (CLS-10 turns the out trip to `personal`); the trip into the first pickup starting 185 min early (a 30 min drive and a long wait, or a 185 min drive): `unknown` + review, never `to_pickup`; D → P between two gap-split sessions: `unknown` + review; home → shop → home → pickup: only the last (commute chain out) |
| `CLS-02-to-pickup` | delivery → next store: `to_pickup`; pickup tapped after arrival: same |
| `CLS-03-delivery` | store → customer: `delivery` 0.9, no review; via an unanswered short stop: `delivery` |
| `CLS-03-detour-home` | order in hand, home stop, detour ratio 3 and 4 km extra: both `delivery`, both reviewed; ratio 1.5: no review (detour home with an order in hand) |
| `CLS-04-between-orders` | customer → coffee → store: `between_orders`, then `to_pickup` |
| `CLS-05-commute-home` | last delivery → gas → home: both `commute_from_dash`; trip home 181 min after D: CLS-08 `personal` (no event within 3 h); walk into home: CLS-09 (commute chain home) |
| `CLS-06-mid-session-home` | short home visit between orders: `commute_from_dash`, `commute_to_dash` (mid-session trip home); with SES-01-only sessions passed in: `personal` + review |
| `CLS-07-cancelled-order` | venue with no event, events 30 min around: `cancelled_order` + review; 14 min both sides: no review; gas answer there: not CLS-07 |
| `CLS-08-personal` | no event within 3 h: `personal` 0.8, no review, even over 90 min |
| `CLS-09-unknown` | event 2 h away, no session context: `unknown` + review |
| `CLS-10-follow-up` | after a chain home, home → shop: `unknown` becomes `personal`, no review; home → venue: `cancelled_order` becomes `personal`; before `commute_to_dash` with no session context: `personal` |
| `CLS-12-flex` | block trips `flex`; a DoorDash pickup inside the block: `flex` + review |
| `CLS-13-answer` | answer `personal` on a CLS-09 trip: category `personal`, 1, review gone, computed in evidence; answer 1 min off: still applies; answer matching no trip: Q3 review |
| `CLS-14-refuel` | delivery → gas → pickup: `refuel`; home → gas → first pickup: `commute_to_dash` twice; between two sessions: no `refuel` (refuel between orders) |
| `FLX-01-marks` | mark covering home → station and L → home: those are FLX-03's; a mark cutting a stop at 40%: not in; no stop: no block |
| `FLX-02-suggest` | station + 3 short stops: one item on the station; 2 stops: none; inside a block: none |
| `FLX-03-d23-pairs` | D → F straight: `between_gigs`; L → first pickup straight: `between_gigs`; D → gas (answered) → F and L → gas → P: `refuel`, `between_gigs`; D → shop → F: review (pairs with and without a gas station) |
| `FLX-03-commute` | home → X → F: `commute_to_flex` twice; L → gas → home: `commute_from_flex` twice; L → X 4 h → home: review "where did this drive go?"; previous gig 170 min before F: review, 190: commute |
| `CAN-01-candidates` | stop in a session within reach of two venues: item listing both; events 10 min each side: none |
| `CAN-02-unmatched` | same with no venue: "unmatched stop during dash" |
| `CAN-03-suppressed` | at home, at a gas answer, near a work label with no event in 3 h: no item |
| `CAN-04-detour` | `between_orders` trip with a venue near the far waypoint: review with it; none, ratio 3: "large detour"; ratio 2.3: evidence; `delivery`: ratio only |
| `CAN-05-long-stop` | 3 h stop near a venue between orders: review; with home on one side and no event within 3 h on the other: none |
| `REV-02-long-drive` | 100 min commute: review; 100 min isolated personal: none |

Inline: `flexBlocks` merging; CLS-11 walk gets `null`; every category under 0.65 has a review.

Property test: on the random-day generator, every drive trip has a category, every other trip
`null`, items and times equal the input's, and `checkTimeline` stays empty.

Critical failure paths: `CLS-14-refuel`'s commute chain (a gas stop must not make a commute
deductible) and `CLS-13-answer` (an answer must win).

Golden: no comparison job yet. When it runs, compare categories per trip with Kirill's labels;
expect differences mainly where Kirill's answers (D-41) change v1's behavior. `CATEGORIES` gains `refuel`.

## 8. Open questions

All four were answered by Kirill on 2026-12-09 and recorded as D-41: Q1 (a), Q2 (b), Q3 (a),
Q4 (a). The "until answered" behavior below is history; RULES.md states the answered rules.

Q1. CLS-01 against SES-03 (asked in issue #73). After a short visit home or a long gap, the
previous session's last delivery can be nearer in time to a trip than the next session's first
pickup. SES-03 then gives the trip the previous session, and CLS-01 ("no order event of the
session has happened before the trip") fails. The trip into the first pickup becomes
`to_pickup` (deductible) instead of a commute. Options: (a) CLS-01 always looks at the session
whose first pickup the chain reaches; SES-03 only feeds "session context" in CLS-09 and
CLS-10; (b) as written: when the previous session is nearer, no CLS-01, and later rules decide.
Recommendation: (a). D-34 says a drive to the first pickup is a commute from anywhere, and
design 0006 lists this exact case as a commute. Until answered, such trips get `unknown` with
the question as the review note. Affects CLS-01, SES-03, OUT-02.

Q2. CAN-04 on Flex trips. CAN-04 spares only `to_pickup` and `delivery`. A detour inside a
Flex block (likely a package drop Google missed) then asks "possible cancelled order?" and keeps
the trip out of the IRS log until answered. Options: (a) as written; (b) `flex` records the
ratio only, like `delivery`. Recommendation: (b): during a block the driver carries packages,
as with an order in hand (D-23 mirrors DoorDash). Until answered, the review stays as written
and its note names the question. Affects CAN-04, OUT-05.

Q3. An answer that matches no trip. A new import can split a trip the user answered (an order
event inside it), so the answer's time range fits no trip. CLS-13 does not say what happens.
Options: (a) the drive trips the old range overlaps go to review, showing the old answer (as
DIST-09 and VEH-03 do); (b) apply the answer to every drive trip it overlaps by at least half;
(c) drop it. Recommendation: (a): nothing changes behind the user's back. Until answered, core
does (a) with the question as the note. Affects CLS-13, REV-05.

Q4. REV-02 against CLS-03. REV-02 sends "a delivery from a stop of unknown type" to review;
CLS-03, rewritten by D-26, says a delivery has "confidence 0.9, no review", whatever its origin.
Options: (a) follow D-26: drop that REV-02 clause; (b) keep it: a delivery trip leaving an
untyped stop (a gas stop, a stop Google made at a light) goes to review. Recommendation: (a):
it is a leftover from before D-26, and (b) holds clear business miles out of the log. Until
answered, such trips stay `delivery` and go to review with the question as the note. Affects
REV-02, CLS-03, OUT-05.

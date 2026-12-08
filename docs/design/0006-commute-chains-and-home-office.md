# 0006 — Commute chains and the home office setting

Issues #24 and #56. Decision D-34. Rules: CLS-05 and FLX-03 (rewritten), OUT-12 (new), CLS-01,
CLS-10, CLS-12, CLS-14, OUT-02, OUT-05, OUT-10, LOC-06, plus a "chain" convention.

## 1. Context

- #24, answered by Kirill 2026-12-05: a drive to the first business stop of a gig from
  anywhere other than home is a commute, for DoorDash and Flex alike. Whether commute is
  personal or business is the user's call with the tax preparer, so commute miles stay
  visible on their own (OUT-10 line 31). A home office setting (option 1) is how the user
  counts them as business.
- #56, requested by Kirill 2026-12-08: after the last delivery, the whole chain until the car
  is home (last delivery → gas → home) is `commute_from_dash`, as CLS-01's chain on the way
  out. Flex follows the same pattern.

What v1 did (from docs/spec/V1_TRACE.md; v1 could not be re-read in this session):

- Rule 4, `commute_to_dash`, any origin within 180 min of the first pickup
  (classifier/rules.py:322-346; tests
  `test_classifier::test_classify_commute_to_dash_intermediate_stop_still_commute`,
  `::test_classify_commute_to_dash_large_pregap_is_personal`). T6.18 fixed v1 counting the
  last trip of home → errand → first pickup as `to_pickup`. So store → first pickup is
  already `commute_to_dash` in CLS-01; #24's premise came from the draft before issue #7.
- Rule 5, `commute_from_dash`, only the trip that ends at home (rules.py:348-358;
  `test_classifier::test_classify_commute_from_dash`).
- Stage 5.65 turned trips next to a commute into `personal` (classifier/graph_repair.py:357-482;
  `test_post_processing::test_resolve_post_dash_unknown_becomes_personal`,
  `::test_cancelled_order_after_commute_from_dash_reclassified_personal`). Now CLS-10.
- No Flex and no home office in v1.

## 2. Goal and non-goals

Goal: commute is a chain both ways, for DoorDash and Flex, built by one mechanism; the user
can count commute as business with one per-year setting.

Non-goals: inferring a home office; splitting a personal detour out of a commute; a day that
ends away from home (existing rules); D-23's stop between gigs (stays review); two Flex
blocks in a row (review, as today).

Money impact:

- DoorDash outbound: none (CLS-01 already said "any origin").
- #56: trips that were `unknown` or `cancelled_order` review become commute. Review items go
  away; deductible miles do not change (review trips never counted).
- Flex: trips that were FLX-03 review become `commute_to_flex` or `commute_from_flex`,
  not deductible, as Kirill answered. Home → errand → block: the first trip moves from
  `personal` (line 32) to commute (line 31).
- Home office: off by default, so nothing changes until the user turns it on. On, the four
  commute categories add to deductible miles for that year.

## 3. Rules

- Convention "chain": the trips between two anchors (home, a stop with a DoorDash order
  event, a Flex block stop). Two uses: CLS-05 and FLX-03.
- CLS-05: every trip of the chain from the last delivery D's stop is `commute_from_dash`
  when the chain ends at home and the trip into home starts within 180 min of D. Stops on
  the way do not matter, long ones included, as in CLS-01.
- CLS-01: wording only (any origin, D-34), plus one clause: a trip on a chain home is
  CLS-05's. Needed because SES-02 can end a session at a short home visit, and the next
  session's pickup then also satisfies CLS-01 for the trip before home.
- CLS-10: unchanged in effect; one sentence notes that a trip preceded by
  `commute_from_dash` now always starts at home. No part became dead.
- FLX-03: (a) into a block and (b) out of it, each as a chain, with `between_gigs` for the
  straight D-23 drive and review for a stop between gigs or an unexplained trip out.
- CLS-12 covers the Flex chains; CLS-14 drops CLS-09 from its commute-chain list.
- OUT-12 (new): the home office setting. OUT-02, OUT-05, OUT-10 and LOC-06 follow it.

The exact statements are in docs/spec/RULES.md.

## 4. Data

- Vault: home office answer per tax year (year, yes or no). Missing means no.
- Working DB: no new fields. Commute trips carry evidence (rule, D or the block, the home
  arrival or chain origin) and confidence 0.9.
- Core: no new category; src/core/golden.ts `CATEGORIES` is unchanged. Reports take the
  setting as an input, so core stays pure.

## 5. Algorithm

Classification gets one helper: for a stop, the chain forward or back to the next anchor.
One linear pass over the timeline finds every chain, so cost is O(trips).

1. Chain home (CLS-05): for each session's last delivery D, walk forward from D's stop to
   the next anchor. If it is home and the trip into home starts at most 180 min after D,
   mark every trip of the chain. Otherwise mark nothing.
2. Into a block (FLX-03 a): straight from a delivery stop → `between_gigs`. Else walk back
   from F to the origin anchor. A gig there that ended under 180 min before arrival at F →
   the trip into F is review. Otherwise the trip into F and every chain trip starting within
   180 min before arrival are `commute_to_flex`.
3. Out of a block (FLX-03 b): straight to a pickup stop → `between_gigs`. Else walk forward
   from L. Home, with the trip into home starting within 180 min of leaving L → all
   `commute_from_flex`. Otherwise the trip out of L is review (stop between gigs if the next
   gig starts within 180 min, else "where did this drive go?").
4. Reports: OUT-02 adds the commute categories for years with the setting on.

Only categories of existing trips change; the timeline is untouched (SEG-01).

Why 180 min on the trip's start, not the arrival: it is SES-03's window, which today's
CLS-05 already reads to find its session. So the trip into home keeps today's limit, and
nothing that is a commute today stops being one. A direct Flex trip home starts when the
block ends, and the direct trip into F always counts, so those stay commute too.

Why line 31 shows 0 with the setting on: under Rev. Rul. 99-7 these trips are not commuting
once home is the principal place of business. Each mile sits on one line; the row says how
many of line 30's miles came from commute categories, so it stays traceable (OUT-06).

## 6. Edge cases

- Store → first pickup: `commute_to_dash` (CLS-01, unchanged).
- Last delivery → gas → home: both `commute_from_dash`; no `refuel` (CLS-14, D-33).
  Supersedes the edge case in design 0005 that left the first trip in review.
- Last delivery → registry venue (no order) → home: commute, not `cancelled_order`. Mirrors
  CLS-01 (home → venue → first pickup is commute); the user can still answer the trip.
- Dinner on the way, trip home starting 150 min after D: all commute. Starting at 200 min:
  nothing is CLS-05's; D → dinner is CLS-09 review, dinner → home CLS-08 or CLS-09, as today.
- Last delivery → home (short) → next session: SES-02 ends the session at home; the trip
  before home is `commute_from_dash`, home → pickup `commute_to_dash`.
- Last delivery → X → next session's pickup, no home: CLS-05 does not apply; D → X stays
  CLS-09 review, X → pickup CLS-01.
- No arrival home that day (sleeps elsewhere): existing rules, out of scope.
- Last delivery → Flex block: `between_gigs`; with a stop between and under 180 min: review.
- Home → errand → Flex: both `commute_to_flex`. Store → Flex with no gig in the last
  180 min: `commute_to_flex` (was review).
- Block → gas → home: both `commute_from_flex`. Block → X (4 h) → home: trip out of L
  is review, as today.
- Home office on and a long personal stop in a chain: the whole chain counts as business.
  That follows Kirill's "the four categories count as business"; the tax preparer decides.

## 7. Test plan

- Main path: `commute-chain-home-via-gas`: D → gas (unanswered) → home. Both trips
  `commute_from_dash`, evidence CLS-05 and D; no review; deductible miles unchanged.
- Critical failure path: `commute-chain-home-late`: D → dinner → home, trip home starting
  200 min after D. D → dinner `unknown` + review, dinner → home as today.
- CLS-09 and CLS-07 cases that change, one regression fixture each:
  `commute-chain-home-via-gas` (CLS-09 → commute), `commute-chain-home-via-venue`
  (CLS-07 → commute), `commute-chain-home-long-stop` (CLS-09 → commute, dinner inside
  180 min), `commute-chain-home-between-sessions` (CLS-01 or CLS-09 → commute).
- CLS-10 cases kept, pinned so they do not drift: `commute-chain-home-then-errand` (home →
  shop `unknown` becomes `personal`, no review), `commute-chain-home-then-venue` (home →
  venue `cancelled_order` becomes `personal`).
- Unchanged: `commute-chain-no-home`, `commute-from-store-to-first-pickup`.
- Flex: `flex-commute-chain-in` (home → X → F), `flex-commute-from-store`,
  `flex-commute-chain-out` (L → gas → home), `flex-stop-between-gigs` (stays review),
  `flex-out-no-home` (stays review).
- Home office: `home-office-on`: same day off and on. On, deductible miles rise by exactly
  the commute miles, line 31 is 0, the log lists those trips with the OUT-05 purposes; no
  category or review item changes.
- Invariant test (SEG-01) runs on every fixture.
- Golden impact: deductible miles unchanged (no setting in golden runs). Category agreement
  should improve where Kirill labeled chain trips as commute.

## 8. Open questions

None. #24 was answered 2026-12-05; #56 is Kirill's request of 2026-12-08.

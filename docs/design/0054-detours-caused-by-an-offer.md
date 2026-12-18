# 0054. Detours caused by an order offer

Issue #253 (feature). From Kirill's answer on #205 (2026-12-18, recorded in D-73 (3)): an offer
text often causes a detour. He turns the other way to get the order, or, on a highway, passes the
exit while accepting, leaves at the next one and comes back. He would like such CAN-04 detour
questions to close on their own when the app can recognize this. Builds on designs 0015
(classification, CAN-04), 0018 (offers, EVT-08), 0050 (CAN-07) and 0053 (offer split of a part).
Rules: CAN-04, CAN-06, EVT-08, REV-03.

**Status: waiting for Kirill (section 8).** RULES.md is not changed by this note. The wording in
section 3 goes into RULES.md in the implementation PR, after Kirill answers.

## 1. Context

### What asks today

CAN-04 (src/core/classify.ts, pass 7, lines 640-680) tests every drive trip without a user answer.
A detour is a straight line of at least 100 m, a distance over 2.0 x the line and over 1000 m more.
Then:

- These only record the ratio: `to_pickup`, `delivery`, `flex`, `commute_accepted` (D-73), a
  confident CLS-08 `personal` trip (REV-04) and a CAN-07 `personal` trip (line 659).
- Every other category looks for registry venues near the waypoint farthest from the straight
  line. A venue found: review "Possible cancelled order?". None and ratio over 2.5: review
  "Large detour". Otherwise the ratio is recorded only.

A note on `to_pickup`: RULES.md says "linked to its order", but CLS-02 makes every trip into a
pickup stop `to_pickup`, so "ends at a pickup but not linked" does not exist as a case.

So these trips can still get a CAN-04 review:

| Category (rule) | Where it is | Can an offer explain it? |
| --- | --- | --- |
| `commute_to_dash` (CLS-01), trip into the first pickup | EVT-08 b found no offer point: the track is too sparse (EVT-02 would ask), the split would change a review item, or the trip was in review already | Yes, the main case: the offer came during this drive |
| `commute_to_dash` (CLS-01), trip to a stop on the way after the offer point | CLS-15 leaves it a commute with the offer as evidence | Only if the text came during this trip |
| `between_orders` (CLS-04) | After a delivery, ending at a stop that is not the next pickup (a stop on the way) | Yes: the next order's offer came on the way |
| `between_gigs` (FLX-03 or CLS-14), Flex block to a DoorDash pickup | Straight drive into a pickup | Yes, same as above |
| `unknown` FLX-03, CLS-09; `cancelled_order` CLS-07; `personal` CLS-06; `refuel` CLS-14 | Already asked by their own rule, or a refuel drive | Only CAN-04's item could close; their own items stay |
| `commute_from_dash` (CLS-05), `personal` CLS-10, `commute_to_flex`, `commute_from_flex` | The drive ends at home or at a Flex block | No: it does not lead to an offered pickup |

Trips with an order in hand are `delivery` and already only record the ratio.

### v1

v1 had no texts. Its detour analysis (CAN-04; v1 detour.py:46-389, cited in design 0015 section 1;
LEGACY_MAP T6.4, T6.8, T6.92) skipped only linked `to_pickup` and `delivery` trips. Nothing to port.
The v1 repository was not reachable from this session, so these references come from design 0015.

## 2. Goal and non-goals

Goal: a CAN-04 detour that a matched offer clearly caused does not ask. The trip records the ratio
and names the offer as the reason, as D-73 already does for `commute_accepted`.

Non-goals:

- No change of category, distance or split. The trip keeps what CLS gave it.
- Unmatched offers never close a question (D-45 (3); see section 3, "Is this consistent with D-45?").
- Other rules' items stay: CLS-07, CLS-09, FLX-03, CAN-07, REV-02.
- CAN-07's window detour test (D-72 (4), (8)) is unchanged.
- A missed offer point (EVT-08 b gave none) still makes no `commute_accepted` part.
- No new evidence of cancel texts on CAN-04 items (CAN-06 lists CAN-01, CAN-07, CLS-07 only).

## 3. Rules

### The test ("caused by the offer")

A trip that CAN-04 would send to review only records the ratio when one matched offer explains it.
All four must hold:

1. **A matched offer during the drive.** An offer paired with order X by EVT-08 (a), with text
   time T from 60 s before the trip's start to the trip's end. (60 s is EVT-03's edge window.)
2. **The drive leads to that order.** The chain the trip is on (Conventions) ends at the stop
   holding X's pickup. This is the trip into that stop, or a trip to a stop on the way before it.
3. **The turn comes after the text.** The waypoint farthest from the straight line (the one CAN-04
   already finds) exists, and its time lies from T to 15 min after T.
4. **No sign of a cancelled order.** No `cancel` or `removed` text (CAN-06) lies from the trip's
   start to 60 min after its end (CAN-06's 60 min window).

When several matched offers pass, the earliest one is named.

Why the farthest point: on a detour the farthest point from the straight line is where the car
turned back. If it comes after the text, the car went off after the offer. If it comes before, the
detour was already under way, and the offer does not explain it.

### Geometry, by case

- **Turn the other way.** The car drives away from the store. Text at T. The car turns around soon
  after and drives to the store. The farthest point is the turnaround, a minute or two after T.
- **Highway exit.** The car is on the highway near the store's exit at T. It passes the exit while
  accepting, drives to the next exit, turns and comes back. The farthest point is the next exit,
  a few minutes after T (the 15 min allows a long rural gap between exits).
- **Dashcam track** (fixes every second or so): the farthest fix is the real turnaround, with an
  exact time. The test is reliable.
- **Sparse Timeline points** (minutes apart): the farthest recorded point may miss the real
  turnaround. If the farthest recorded point is before T, the test fails and CAN-04 asks as today.
  With no waypoint at all, nothing passes. Sparse data can only keep a question, never close a
  wrong one.

Starting values, to check on golden data: 15 min (turn after the text), 60 s (edge window).

### A venue near the turnaround

At a highway exit a restaurant near the turnaround is common, and today it makes CAN-04 ask
"Possible cancelled order?". Proposed: the offer wins, and the venues are listed in the evidence.
A cancelled order usually leaves a cancel text, which condition 4 catches. This is Q2.

### What the trip gets

Proposed (Q1, option a): the trip records the ratio with no review item, like `commute_accepted`
today. The reason is an evidence line, shown under the trip's "Why" in the day view. Category,
confidence and miles do not change.

### Is this consistent with D-45?

- **Matched offers: not decided yet, so Kirill decides.** D-45 (3) says texts never create review
  items. Closing one is not creating one, but D-45 lists exactly what a paired offer may do
  (split a trip, set `commute_accepted`), and closing a review is new. It is also visible: a
  `between_orders` or `between_gigs` trip with no open item enters the IRS log and the business
  figure (OUT-02, OUT-05), so the log gains miles. D-73 (3) called this "a separate feature".
  So the feature needs Kirill's yes (Q1), even though he asked for it.
- **Unmatched offers, and stacked offers with an order in hand: not allowed by D-45.** D-45 (3)
  makes them information only: they never change a category or add miles. Closing a review on a
  business trip adds its miles to the log, so they cannot close anything. This is also right on
  the facts: a declined offer does not turn the car, and an accepted offer that has no delivered
  order may be a cancelled order, which is what CAN-04's question is for. Not proposed and not
  asked; reopening D-45 is not recommended.

### Proposed wording (goes into RULES.md after Kirill answers)

**CAN-04**, appended:

> Explained by an offer (design 0054; D-xx): a trip this rule would send to review only records the
> ratio when a paired offer (EVT-08 a) explains the detour: its text time T lies from 60 s before
> the trip's start to the trip's end; the chain the trip is on (Conventions) ends at the stop
> holding that offer's pickup; the waypoint farthest from the straight line exists and its time
> lies from T to 15 min after T; and no `cancel` or `removed` text (CAN-06) lies from the trip's
> start to 60 min after its end. The earliest such offer is named. Evidence: CAN-04 with the ratio,
> the text's time and store, the order, how far the farthest point lies off the line and how many
> minutes after T it came, and the venues near that point, which do not make a review here.
> Unpaired offers never explain a detour (CAN-06). 15 min and 60 s are starting values, checked on
> golden data.

**CAN-06**, after "never splits a trip, changes a category or adds miles":

> and never explains a CAN-04 detour (only a paired offer does, design 0054)

**EVT-08 (a)**, after "the offer time is used":

> A paired offer can also explain a detour on the drive it turned (CAN-04, design 0054).

**REV-03**, appended:

> A detour a paired offer explains is not reviewed (CAN-04, design 0054).

If Kirill picks Q1 (b), CAN-04 also says: "the trip's row in the day view reads 'Detour after the
order offer at <time>, <store>'". If Q2 (b), "and no candidate venue lies near that point" joins
the conditions, and the evidence clause on venues is dropped.

LEGACY_MAP.md: no change (v1 had no texts).

## 4. Data

- `ClassifyInput.offers: readonly Offer[]` (src/core/classify.ts): the paired offers from
  `pairOffers`, already computed in src/core/pipeline.ts line 119. Passed through, nothing stored.
- No new type, no vault field, no answer kind, no setting.
- Q1 (b) only: the day view reads the CAN-04 evidence to show the row line; no new field either.

## 5. Algorithm

In pass 7, inside CAN-04's branch that would ask (after `far` and `farM` are found, before the
venue review):

1. Find the paired offers with T in [trip start - 60 s, trip end]. Offers are sorted by time, so
   a binary search finds them.
2. Keep those whose order's pickup stop is the end of the trip's chain (`pickupStop`, chains
   already built in classify).
3. Keep those with the farthest waypoint's time in [T, T + 15 min]. Waypoints keep their time
   (Timeline points and dashcam fixes are both timed points).
4. Drop all if a `cancel` or `removed` text in `info` lies in [trip start, trip end + 60 min].
5. If one is left: push the CAN-04 evidence line ("ratio recorded only: explained by the offer
   ..."), no review. Otherwise ask as today.

Cost: O(log offers) per detour trip, plus the waypoint pass CAN-04 already does. src/core stays
pure. No timeline change, so stop, trip, stop holds as before.

## 6. Edge cases

- **Text at the origin stop, more than 60 s before departure.** The driver knew the store before
  leaving. Not explained; CAN-04 asks as today.
- **Detour before the text** (farthest point before T): not explained.
- **Turnaround more than 15 min after T:** not explained (a long drive the other way is not a
  missed exit).
- **Unmatched offer during the drive** (declined, or accepted and cancelled): never explains.
- **A declined offer and then a matched one in the same drive:** the matched one can explain;
  only cancel and removed texts block.
- **Cancel text within 60 min after the drive:** not explained, the question stays.
- **Offer point placed (EVT-08 b) on the trip into the first pickup:** that part is already
  `commute_accepted` (D-73). The part before it ends at T, so its farthest point cannot come after
  T: it keeps asking, as it should (that detour came before the offer).
- **A stored category answer** on the trip: CAN-04 skips answered trips, as today.
- **Old REV-06 bulk approvals** of CAN-04 items are CLS-13 answers and still apply.
- **Two sessions' offers in one long drive:** only an offer whose pickup ends the trip's chain counts.

## 7. Test plan

Synthetic fixtures (tests/fixtures/synthetic/, no real data):

- `CAN-04-offer-highway-exit.json` (main path, sparse Timeline). A commute into the first pickup.
  Timeline points around T are 7 min apart, so EVT-08 b places no offer point. The farthest point
  (the next exit) comes 4 min after T, and a registry venue lies near it. Expected:
  `commute_to_dash`, no CAN-04 item, evidence names the offer and the venue.
- `CAN-04-offer-turnaround.json` (main path, dashcam). A `between_orders` drive away from the next
  store. The offer comes, the car turns 1 min later and ends at a stop on the way before the
  pickup. Expected: `between_orders`, no CAN-04 item, the trip appears in the IRS log.
- `CAN-04-offer-before-detour.json` (critical failure). Same shape, but the farthest point comes
  before T. Expected: the CAN-04 review stays.
- Variants in the test file, built from the fixtures: the offer unpaired (review stays); a cancel
  text 30 min after the drive (review stays); the turnaround 20 min after T (review stays).
- Invariant: categories and distances equal those without the offers (only CAN-04 items differ).

Golden impact (expected): fewer CAN-04 items; no category or distance changes; drive total
unchanged. Deductible miles may grow by the `between_orders` and `between_gigs` trips that leave
review. The PR lists each closed item so Kirill can check it on his data.

## 8. Open questions

Questions for Kirill (needs-decision on #253). Written plainly; he answers in Russian in chat.

**Q1. When the app sees that an offer caused a detour, what should the trip get?**

- (a) The question disappears. The trip's "Why" says which offer explained it and how soon after
  the text the car turned. Same as drives after an accepted offer today (D-73).
- (b) As (a), plus a visible line on the trip's row in the day view: "Detour after the order offer
  at 14:05, <store>". The IRS log stays as it is (its columns are fixed).
- (c) The question stays, with the explanation shown and a one-tap "Yes, the offer" answer.

Recommendation: (a). It is one mechanism with D-73, nothing new to read, and the reason is still
one tap away under "Why". (c) keeps the work Kirill asked to remove.

**Q2. A restaurant near the turnaround point (common at highway exits). Today the app asks
"Possible cancelled order?". When an offer explains the turn, which wins?**

- (a) The offer: no question; the restaurant is listed under "Why". A cancel text in or within an
  hour after the drive still keeps the question.
- (b) The restaurant: the question stays whenever a restaurant is near the turnaround.

Recommendation: (a). With (b) most highway-exit cases would still ask, which is the case Kirill
named. The cost of (a): a rare cancelled order with no cancel text is missed. On a between-orders
trip that changes nothing (it is business either way); on a drive to the first pickup those miles
stay commute (not deductible) instead of a cancelled order (deductible).

Not asked (settled by D-45 (3)): offers not matched to a delivered order never close a question.

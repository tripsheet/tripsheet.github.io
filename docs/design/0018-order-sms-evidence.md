# 0018 — Order-offer texts as evidence on the drive to the first pickup

Issue #99. Decision D-45. Decisions read: D-12, D-23, D-26, D-34, D-35, D-39, D-41. Builds on
designs 0006 (commute chains), 0013 (events, sessions) and 0015 (classification). Rules:
SRC-09, EVT-08, CLS-15, CAN-06, OUT-13 (new); Conventions (chain), SRC-03, CLS-10, OUT-02,
OUT-05, OUT-10, LOC-06 (one clause each). Kirill answered every question on 2026-12-09
(section 8).

## 1. Context

When restaurants are close to home, a driver often gets the first order right after starting
to dash, before moving or within a short distance. Today the whole drive from home to the
first pickup is `commute_to_dash` (CLS-01, D-34 (1)), non-deductible unless the home office
setting is on (OUT-12).

DoorDash texts the driver "New Order: Go to <store>" when it offers an order. Two facts shape
this design:

- **A text is an offer, not an acceptance.** Many offers are declined, and not every order
  gets a text. Only a text that pairs with a delivered order dates that order's offer;
  acceptance follows within about a minute.
- **Stacked offers name the wrong store.** With an order already in hand, the text reads
  "... and N other stores", and the named store is usually the order in hand. Which new store
  is offered is unknown, so such texts never pair (Kirill, 2026-12-09). With no order in hand,
  "... and N other stores" is one offer with pickups at several stores, and the named store is
  one of them, so the text pairs like an unstacked one (Kirill, 2026-12-09, issue #136). A
  session's first offer can read so.

DoorDash also texts cancellations ("your order from <store> was canceled") and removals
("We removed it from your app"). The export never lists such orders (CAN rules).

Tax side. Pub. 463 ch. 4 and Rev. Rul. 99-7: a drive from home to the first work stop in the
same metro area is commuting, unless home is the principal place of business. Nothing in them
says an accepted app order changes that. So the part after the offer gets its own category,
non-deductible by default, which the user counts with a per-year switch once the tax
preparer agrees (D-45).

What v1 did: nothing. v1 never read SMS; its commute rule is Rule 4, `commute_to_dash` within
180 min of the first pickup, any origin (classifier/rules.py:322-346; tests
`test_classifier::test_classify_commute_to_dash_intermediate_stop_still_commute`,
`::test_classify_commute_to_dash_large_pregap_is_personal`; via docs/spec/V1_TRACE.md:72, as v1
could not be re-read in this session). LEGACY_MAP.md is unchanged: no v1 stage is covered.

## 2. Goal and non-goals

Goal: read DoorDash's texts, pair offers with delivered orders, split the drive
CLS-01 takes into a session's first pickup at the paired offer, give the part after it
`commute_accepted`, mark the point on the map, and show cancel texts as evidence on
cancelled-order reviews. Without a paired offer, D-34 stays exactly as it is.

Non-goals:
- Amazon Flex (no texts), and any chain CLS-01 does not take (CLS-12, CLS-14, FLX-03 decide).
- Mid-session offers: between orders the drive is already business.
- Review items from texts. Texts never add a review item, anywhere (D-45 (3)).
- iPhone archives, other messengers, push notifications.
- Golden data with texts (a follow-up: golden weeks get their file in the private repository).

## 3. Rules

Exact statements in docs/spec/RULES.md. In short:

- **SRC-09** (new): read the `.sms` file; keep DoorDash's offer (with a stacked flag), cancel
  and "removed" texts as small records; drop every other message (counted).
- **SRC-03** (clause): an order also keeps `ORDER_CREATED_TIME` when parsable.
- **EVT-08** (new): (a) pair unstacked offers, and stacked ones with no order in hand, with orders; (b) after sessions, split the trip
  CLS-01 takes at the earliest paired offer of a session, and define the effective point T';
  (c) the offer point is inert for every other rule; (d) the map marker.
- **Conventions** (chain): an offer point is not a stop on the way; a chain whose only inner
  stops are offer points is straight.
- **CLS-15** (new): the trip CLS-01 assigns into the first pickup that starts at or after T'
  is `commute_accepted`; every other trip stays as CLS-01 says.
- **CLS-10** (clause): `commute_accepted` counts as `commute_to_dash`.
- **CAN-06** (new): unpaired offers, stacked offers with an order in hand, cancel and removed texts are information, at
  most evidence on an existing CAN-01 or CLS-07 review.
- **OUT-13** (new): the per-year switch that counts `commute_accepted` as business.
- **OUT-02, OUT-05, OUT-10, LOC-06** (clauses): count it once, its log purpose, its Part V line,
  and the destination name of a split commute row.

## 4. Data

Source format: the file shape is the contract (the exporting app is not named). Details and
an invented example are in SOURCES.md:

- One JSON object `{ "listSms": [ ... ], "size": 0 }`, extension `.sms`.
- Each message: `adress` (sic, sender number), `body`, `name`, `read`, `serviceCenter`
  (sometimes missing), `time` (epoch ms, UTC), `type` (1 received, 2 sent). Only `adress`,
  `body`, `time` and `type` are read.

Templates (SRC-09), matched by the fixed text around the variable parts:

| Template | Example (invented) | Kept |
| --- | --- | --- |
| `offer` | "New Order: Go to Pizza Place" | time, store |
| `offer`, stacked | "New Order: Go to Pizza Place and 1 other store" | time, store, others (n) |
| `cancel` | "Alex, your order from Pizza Place was canceled. ..." (several wordings) | time, store; never the name |
| `removed` | "You didn't confirm this delivery in time. We removed it from your app. ..." | time |
| everything else | ready for pickup (holds a customer name), heading-away warning, tips, ID reminders, address changes, shopping tips | dropped, counted |

Core (pure, `src/core/sms.ts`, new):

```ts
export type TextKind = 'offer' | 'cancel' | 'removed';
export interface DoorDashText {
  kind: TextKind;
  time: number;                 // epoch ms UTC
  store: string | null;         // offer, cancel; untrusted text (CLAUDE.md rule 7)
  others: number;               // offer: n of "and n other store(s)"; 0 = unstacked
  origin: { fileId: string; index: number };   // SRC-05
}
export function readSmsFile(text: string, fileId: string):
  { texts: DoorDashText[]; counts: { otherSender: number; sent: number; unused: number }; error?: string };
export interface Offer { order: string; text: DoorDashText; confidence: number; evidence: Evidence[] }
export function pairOffers(orders: readonly Order[], texts: readonly DoorDashText[]):
  { offers: Offer[]; info: DoorDashText[] };        // info: unpaired, stacked in hand, cancel, removed
export function placeOffers(items: readonly Item[], sessions: readonly Session[],
  blocks: readonly FlexBlock[], offers: readonly Offer[], ctx: DistCtx): Item[];
// Stop gets `offer: Offer | null`; a stop that is an offer point has `offerPoint: true`.
// Trip gets `offerAt: number | null` (T', set on the trip into P that starts at T').
// Order (doordash.ts) gets `created: number | null` (SRC-03).
// 'commute_accepted' joins CATEGORIES (src/core/golden.ts).
```

Constants (starting values, checked on golden data): `OFFER_WINDOW_MS` = 90 min,
`CANCEL_EVIDENCE_MS` = 60 min, `RESEND_MS` = 2 min.

Storage:
- Raw sources: the file as imported when every message is from DoorDash's sender (the normal
  case: the user exports only that conversation, D-12). Otherwise a copy holding only
  DoorDash's messages, and the import says how many were dropped. The file id is the SHA-256
  of the original bytes, so importing the same file again is recognized (SRC-07);
  `origin.index` is the message's index in the stored `listSms` (equal to the original when
  nothing was dropped).
- Working DB: offer points (stops), `offer` on stops, `offerAt` on trips, the info list.
- Vault: the OUT-13 answer per tax year.

Privacy. Some DoorDash texts hold customer names or addresses. Bodies are never shown,
logged, sent to a map service or given to the AI assistant; only the kept fields are.

## 5. Algorithm

1. **Read (SRC-09).** Parse the JSON in the worker. A file without a `listSms` array of such
   messages is rejected with a clear message (as SRC-01). DoorDash's sender is the sender at
   least half of whose received messages match a template; no number is hard-coded. Drop
   sent messages and other senders. Match each body against the templates; keep the record,
   count the rest. Collapse identical `(kind, time, store)` records across files; an offer of
   the same store within 2 min of a kept one is a resend and is dropped.
2. **Pair offers (EVT-08 a).** Unstacked offers, and stacked offers with no order in hand at
   their time (EVT-04: picked up, not yet delivered), in time order. Candidates: orders of the
   same store (case and punctuation ignored; equal to `STORE_NAME` or to its part before a
   final " (...)": a comparison, never a key, VEN-05) whose pickup lies 0 to 90 min after the
   text and whose `created` is not after it (not tested when null: an offer cannot precede the
   order). The text takes the unpaired candidate with the earliest pickup. Confidence 0.9.
   Stacked offers with an order in hand never pair. O(texts · log orders), plus O(orders) per
   stacked text for the in-hand test.
3. **Place (EVT-08 b).** A new step after `buildSessions` and before `classify` (pipeline.ts
   step 8b). Sessions never read offer points, so no step feeds an earlier one. Per session:
   T = the earliest paired offer among its orders; P = its first pickup stop. Only the chain
   CLS-01 takes counts: the chain into P whose origin anchor is not a Flex block stop, its
   trips outside every block and starting at most 180 min before the pickup. T must lie on
   that chain (from the start of its origin stop to the arrival at P). Then T' is:
   - T on a stop of the chain (the origin or a stop on the way): the departure from it;
   - T inside a drive trip, built from a dashcam run, with a fix within 60 s: the trip splits
     at T (`splitTrip`) with a zero-length offer point at that fix; T' = T;
   - T inside another drive trip: within 60 s of its start, its start; within 60 s of its end,
     as on the stop after (so P gives no T'); otherwise the trip splits at T by EVT-02's
     interpolation, T' = T, but only when EVT-02 raises no review there (bracketing waypoints
     at most 5 min apart, inside the waypoints, at least 2 of them). With a review trigger,
     no split and no T';
   - T inside a walk or other trip: as on the stop after it;
   - a trip with a user answer (CLS-13, DIST-09, SEG-12, VEH-03): no split, no T'.
   `measureTrip` measures each part (DIST-05), so they add up. No T' means the offer is
   evidence only and CLS-01 holds. T' is the offer, and acceptance follows within about a
   minute; the evidence says so. SEG-01 holds by construction: the same zero-length stop
   insertion as EVT-02. O(sessions · log items).
4. **Inert point (EVT-08 c).** An offer point holds no order event and is never a home stop,
   an anchor or a stop on the way (Conventions). CAN-01 to CAN-05 never test it; CLS-14 reads
   its N past it.
5. **Classify (CLS-15).** Applied to the trips CLS-01 assigns in the first-match order: the trip
   into P that starts at or after T' is `commute_accepted`, confidence 0.9, evidence CLS-15,
   the text's time and store, and the order. Every other trip stays `commute_to_dash`; those
   starting at or after T' (a stop on the way after the offer) carry the offer as evidence. A
   trip spanning T' cannot occur (step 3 splits or gives no T'). No review item.
6. **Information (CAN-06).** Each unpaired offer, stacked offer with an order in hand, cancel text and removed text is
   listed on its day. A cancel or removed text is shown as evidence on an existing CAN-01 or
   CLS-07 item whose stop or trip overlaps the 60 min before it. Nothing else changes.
7. **Reports.** `commute_accepted` is commute: Part V line 31 with its own subtotal. With
   OUT-13 on for a year, or when OUT-12 counts it, it is business: OUT-02 counts it once, line
   30, the row says how many of line 30's miles came from commute categories, and the log
   purpose is "Drive to DoorDash pickup after an accepted offer". A log row for a trip ending
   at an offer point is named by its chain's destination, the store at P (LOC-06).
8. **Map (EVT-08 d).** A marker at the offer point or at the stop holding T: "Order offered
   6:02 PM, <store> (text message)", store as text. Information texts with a store get a
   hollow marker at the car's position then (same position helper, no split).

## 6. Edge cases

- **Offer before the car leaves** (T on the home stop): T' = the departure; no split; the
  trip into P is `commute_accepted` (with an errand on the way, only errand → P).
- **Offer after arrival at P**, or after the pickup tap: no T'; D-34 holds; the marker shows.
- **Offer within 60 s of a Google trip's start**: T' = the trip's start (whole trip).
- **Offer within 60 s of a Google trip's end at P**: no T'.
- **Sparse Google trip** (EVT-02 would review): no split; evidence only.
- **Home → errand → P, offer during home → errand**: split; home → point and point → errand
  stay `commute_to_dash` (the latter with the offer as evidence); errand → P is
  `commute_accepted`.
- **Offer at the errand stop**: T' = departure from it; home → errand `commute_to_dash`,
  errand → P `commute_accepted`. Its chain still has a stop on the way (OUT-12 b).
- **Home → gas → P, offer before gas**: gas trip stays `commute_to_dash`; gas → P
  `commute_accepted`; no `refuel` (CLS-14, D-33).
- **Flex block → P, offer mid-trip**: no split; the trip stays `between_gigs` (FLX-03 b, D-23).
- **Home office on**: home → point → P is a straight chain from the office home, so both parts
  count (OUT-12 a), as the whole trip did before; counted once.
- **Offer point within 150 m of home**: not a home stop; sessions, SES-02, CLS-06 unchanged.
- **Stacked offer, order in hand**: information only, never paired.
- **Stacked offer, no order in hand** (a session's first offer for two stores): pairs with the
  named store's order like an unstacked offer (issue #136).
- **Declined offer of the same store just before an accepted one**: it is the earlier text, so
  it takes the order; T is early by the gap. The 2 min resend rule and `created` limit this;
  checked on golden data.
- **Order without a text**: no T; D-34 as today.
- **Offer that precedes `ORDER_CREATED_TIME`**: not a candidate.
- **Order outside the location data** (D-39): on no stop; nothing is split.
- **Recomputation after a split**: an old answer on the whole trip matches neither part;
  CLS-13's reading sends both to review showing the old answer (an answer review, not a text
  review).

## 7. Test plan

Synthetic fixtures in tests/fixtures/synthetic/, invented senders, stores and times.

- Main path, `CLS-15-offer-mid-trip`: home → P, paired offer 3 min after departure inside a
  dashcam run. Two trips with an offer point at the fix; parts add up to the whole (DIST-05);
  `commute_to_dash` then `commute_accepted`; deductible miles unchanged with OUT-13 off and up
  by exactly the second part with it on.
- Critical failure path, `SRC-09-sms-file`: a `.sms` file with an offer, a stacked offer, two
  cancel wordings, a removed text, a ready-for-pickup text with a customer name, an address
  change, a sent message and a message from a second sender. Output: exactly the five kept
  records; no field holds a customer name, address or other body text; the counts match; the
  stored copy has no second-sender message. A file of another shape is rejected.
- Pairing: `EVT-08-pair-window` (pickup 90 min after pairs, 91 does not),
  `EVT-08-created-after-text`, `EVT-08-stacked-in-hand`, `EVT-08-stacked-first-offer`,
  `EVT-08-two-store-first-offer` (the main path with a two-store first offer), `EVT-08-resend`,
  `EVT-08-declined-offer` (information only).
- Placement: `CLS-15-offer-at-home`, `CLS-15-offer-after-arrival`, `CLS-15-offer-on-errand`,
  `CLS-15-offer-before-errand` (no review item), `EVT-08-google-edge-60s` (60 s vs 61 s),
  `EVT-08-sparse-no-split`, `EVT-08-answered-trip`, `EVT-08-flex-between-gigs` (block → P,
  offer mid-trip: one trip, `between_gigs`).
- Reports: `OUT-12-home-office-with-offer` (straight chain through the point counts, once),
  `OUT-13-switch-year` (by the trip's start, OUT-08; line 31 off, line 30 on),
  `LOC-06-split-commute-row` (named by the store at P).
- `CAN-06-cancel-evidence`: a cancel text after a CLS-07 trip to that store: the item shows it;
  no new item, no category change.
- No fixture's review queue grows when its texts are added.
- SEG-01 invariant test on every fixture.
- Golden impact: none until a golden week has its `.sms` file. Then sessions with a mid-trip
  offer gain one stop and one trip; drive total and deductible miles (OUT-13 off) unchanged;
  miles move from `commute_to_dash` to `commute_accepted`. The 90 min window and name matching
  are checked there.

## 8. Answered questions

1. *Answered by Kirill 2026-12-09: option (b).* Split; the part after the offer is
   `commute_accepted`, its own subtotal, non-deductible by default; one switch per tax year,
   default off, counts it as business once the preparer agrees (OUT-13). Rejected: (a) count
   it as `to_pickup` by default; (c) no split.
2. *Answered by Kirill's file 2026-12-09.* The shape is in section 4 and SOURCES.md; the app
   is not named, so the shape is the contract.
3. *Answered by Kirill 2026-12-09.* Texts never create review items. Every text is matched
   against orders; unmatched texts are information only, at most evidence on an existing
   CAN-01 or CLS-07 review.
4. *Answered by Kirill 2026-12-09.* He exports only DoorDash's conversation, so the file is
   stored as imported (D-12 holds). Messages from any other sender are still dropped before
   storage.
5. *Answered by Kirill 2026-12-09.* A stacked offer ("... and N other stores") names the order
   already in hand, so it never pairs; information only. Amended by Kirill 2026-12-09 (issue
   #136): with no order in hand the text is one offer for several stores and pairs like an
   unstacked one.

No question is open. Starting values (90 min, 60 min, 2 min, the name comparison) are checked
on golden data.

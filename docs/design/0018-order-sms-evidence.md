# 0018 — Order-offer texts as evidence on the drive to the first pickup

Issue #99. Decisions read: D-12, D-26, D-34, D-35, D-39, D-41. Builds on designs 0006
(commute chains), 0013 (events, sessions) and 0015 (classification). Rules: SRC-09, EVT-08,
CLS-15, CAN-06, OUT-13 (new); SRC-03, OUT-02 (one clause each). Kirill answered all four
questions on 2026-12-09 (section 8); Q2 was answered by his file.

## 1. Context

Kirill's restaurants are close to home. An order usually arrives right after he starts
dashing, often before he moves or within a few hundred meters. Today the whole drive from
home to the first pickup is `commute_to_dash` (CLS-01, D-34 (1)), non-deductible unless the
home office setting is on (OUT-12).

DoorDash texts him "New Order: Go to <store>" when it offers an order. Kirill exports only
DoorDash's conversation from his phone. His file shows two things that shape this design:

- **A text is an offer, not an acceptance.** Many texts are offers he declined, and not every
  order gets a text. Only a text that pairs with a delivered order dates that order's offer;
  he accepts within about a minute of it.
- **Cancellations are texted.** DoorDash sends "your order from <store> was canceled" and
  "We removed it from your app". The export never lists such orders (SOURCES.md, CAN rules).

Tax side. Pub. 463 ch. 4 and Rev. Rul. 99-7: a drive from home to the first work stop in the
same metro area is commuting, unless home is the principal place of business. Nothing in
them says an accepted app order changes that. So the part after the offer gets its own
category, non-deductible by default, which the user counts with a per-year switch once the
tax preparer agrees (Q1).

What v1 did: nothing. v1 never read SMS; its commute rule is Rule 4, `commute_to_dash` within
180 min of the first pickup, any origin (classifier/rules.py:322-346; tests
`test_classifier::test_classify_commute_to_dash_intermediate_stop_still_commute`,
`::test_classify_commute_to_dash_large_pregap_is_personal`; via docs/spec/V1_TRACE.md:72, as v1
could not be re-read in this session). LEGACY_MAP.md is unchanged: no v1 stage is covered.

## 2. Goal and non-goals

Goal: read DoorDash's texts, pair offers with delivered orders, split the drive to a
session's first pickup at the paired offer, give the part after it `commute_accepted`, show
the point on the map, and use cancel texts as evidence for cancelled-order reviews. Without
a paired offer, D-34 stays exactly as it is.

Non-goals:
- Amazon Flex (no texts).
- Mid-session offers. Between orders the drive is already business, so no split.
- New review items from texts. Texts never add questions and never add miles by themselves.
- iPhone archives, other messengers, push notifications.
- Golden data with texts (a follow-up: golden weeks get their file in the private repository).

## 3. Rules

Exact statements in docs/spec/RULES.md. In short:

- **SRC-09** (new): read the `.sms` file; keep DoorDash's offer, cancel and "removed" texts as
  small records; drop every other message (counted).
- **SRC-03** (one clause): an order also keeps `ORDER_CREATED_TIME` when parsable.
- **EVT-08** (new): (a) pair offers with orders; (b) after sessions, split the drive to a
  session's first pickup at its earliest paired offer; (c) the split point is inert for every
  other rule; (d) the map marker.
- **CLS-15** (new): of CLS-01's trips, those before the offer stay `commute_to_dash`; the trip
  into the first pickup after it is `commute_accepted`; a stop on the way after the offer goes
  to review.
- **CAN-06** (new): unpaired offers and cancel texts are information, at most evidence on an
  existing CAN-01 or CLS-07 review.
- **OUT-13** (new): the per-year switch that counts `commute_accepted` as business.
- **OUT-02** (one clause): adds `commute_accepted` for a year with OUT-13 on.

D-34 is not reopened: CLS-01 is unchanged where no offer applies, and `commute_accepted` is a
commute category for OUT-12.

## 4. Data

Source format (from Kirill's file; the exporting app is not named, so the shape is the
contract). Details and an invented example are in SOURCES.md:

- One JSON object `{ "listSms": [ ... ], "size": 0 }`, extension `.sms`, file name like
  `Mon, Jan 5, 2026, 18.30.00.sms` (invented).
- Each message: `adress` (sic, the sender number), `body`, `name`, `read`, `serviceCenter`
  (often missing), `time` (epoch ms, UTC), `type` (1 received, 2 sent). Only `adress`, `body`,
  `time` and `type` are read.

Templates (SRC-09), matched by fixed text around the variable parts:

| Template | Example (invented) | Kept |
| --- | --- | --- |
| `offer` | "New Order: Go to Pizza Place" / "... Go to Pizza Place and 1 other store" | time, store, others (n) |
| `cancel` | "Alex, your order from Pizza Place was canceled. ..." (three wordings) | time, store; the name is dropped |
| `removed` | "You didn't confirm this delivery in time. We removed it from your app. ..." | time |
| everything else | ready for pickup (holds a customer name), heading-away warning, tips, ID reminders, address changes, shopping tips | dropped, counted |

Core (pure, `src/core/sms.ts`, new):

```ts
export type TextKind = 'offer' | 'cancel' | 'removed';
export interface DoorDashText {
  kind: TextKind;
  time: number;                 // epoch ms UTC
  store: string | null;         // offer, cancel; untrusted text (CLAUDE.md rule 7)
  others: number;               // offer: "and n other store(s)"; else 0
  origin: { fileId: string; index: number };   // SRC-05: index in listSms
}
export function readSmsFile(text: string, fileId: string):
  { texts: DoorDashText[]; counts: { otherSender: number; sent: number; unused: number }; error?: string };
export interface Offer { orders: string[]; text: DoorDashText; confidence: number; evidence: Evidence[] }
export function pairOffers(orders: readonly Order[], texts: readonly DoorDashText[]):
  { offers: Offer[]; unpaired: DoorDashText[] };
export function placeOffers(items: readonly Item[], sessions: readonly Session[],
  offers: readonly Offer[], ctx: DistCtx): Item[];
// Stop gets `offer: Offer | null` (null on every stop without one).
// Order (doordash.ts) gets `created: number | null` (SRC-03).
// Category: 'commute_accepted' joins CATEGORIES (src/core/golden.ts).
```

Constants (starting values, checked on golden data): `OFFER_WINDOW_MS` = 90 min (every paired
text in Kirill's file lay inside it), `CANCEL_EVIDENCE_MS` = 60 min, `RESEND_MS` = 2 min.

Storage:
- Raw sources: the file as imported (D-12 holds, Q4). Safety reading: when the file holds
  messages from any sender other than DoorDash's, only DoorDash's messages are stored and the
  import says how many were dropped.
- Working DB: offer points (stops), `offer` on stops, unpaired texts (info list).
- Vault: the OUT-13 answer per tax year.

Privacy. Customer names and addresses appear in some DoorDash texts. Bodies are never shown,
logged, sent to a map service or given to the AI assistant; only the kept fields are.

## 5. Algorithm

1. **Read (SRC-09).** Parse the JSON in the worker. A file without a `listSms` array of such
   messages is rejected with a clear message (as SRC-01). DoorDash's sender is the sender at
   least half of whose received messages match a template (no number is hard-coded). Drop
   sent messages and other senders. Match each body against the templates; keep the record,
   count the rest. Collapse identical `(kind, time, store)` across files; an offer of the same
   store within 2 min of a kept one is a resend and is dropped.
2. **Pair offers (EVT-08 a).** Offers in time order. An offer's candidates are orders whose
   pickup lies 0 to 90 min after the text and whose `created` is not after the text (an offer
   cannot precede the order; skipped when `created` is null). The named store pairs with the
   unpaired candidate of the same store (case and punctuation ignored; equal to `STORE_NAME`
   or to its part before a final " (...)": a comparison, never a key, VEN-05) with the
   earliest pickup. "And n other stores" then pairs with up to n more unpaired candidates of
   any store, earliest pickup first. Confidence 0.9 for the named store, 0.7 for the others.
   O(texts · log orders).
3. **Place (EVT-08 b).** A new step after `buildSessions` and before `classify` (pipeline.ts
   step 8b). Sessions never read offer points, so no step feeds an earlier one. Per session:
   T = the earliest paired offer among its orders; P = its first pickup stop. Use T only when
   it lies before the arrival at P and not before the start of the origin stop of the chain
   into P (Conventions). The item holding T:
   - a stop: record `offer` on it, no split;
   - a drive trip of that chain: split at T with `splitTrip` into two trips and a zero-length
     offer point, at the dashcam fix within 60 s (as EVT-07), else by EVT-02's interpolation
     with its review triggers. For a trip not built from a dashcam run, T within 60 s of its
     start counts as on the stop before, within 60 s of its end as on the stop after
     (EVT-03's window). `measureTrip` measures each part (DIST-05), so they add up;
   - a walk or other trip: as on the stop after it;
   - a trip with a user answer (CLS-13, DIST-09, SEG-12, VEH-03): no split, evidence only.
   T is the offer, and acceptance follows within about a minute, so up to a minute of driving
   counts after acceptance that was strictly before it. The evidence says so.
   SEG-01 holds by construction: the same zero-length stop insertion as EVT-02.
4. **Inert point (EVT-08 c).** An offer point holds no order event; it is never a home stop,
   an anchor or a stop on the way. A chain passes through it, and a chain whose only inner
   stops are offer points is straight (OUT-12). CAN-01 to CAN-05 never test it; CLS-14 reads
   its N past it.
5. **Classify (CLS-15).** Right after CLS-01 marks its chain: trips ending at or before T keep
   `commute_to_dash`. The trip into P starting at or after T is `commute_accepted`,
   confidence 0.9, evidence CLS-15 plus the text's time and store and the order. Any other
   chain trip starting at or after T is `unknown` + review: "DoorDash offered you an order
   from <store> at 6:02 PM, and you stopped here before the pickup. Business or personal?".
6. **Information (CAN-06).** Each unpaired offer ("offer not taken, or cancelled"), cancel text
   and removed text is listed on its day. A cancel or removed text attaches as evidence to an
   existing CAN-01 or CLS-07 item whose stop or trip overlaps the 60 min before the text. An
   unpaired offer of the same store as a cancel text, at most 90 min before it, is shown with
   it. Nothing else changes.
7. **Reports (OUT-13).** Off: `commute_accepted` is commute (Part V line 31) with its own
   subtotal. On for a year: its trips count in OUT-02 and the IRS log. With the home office
   on, OUT-12 already counts it when straight.
8. **Map (EVT-08 d).** A marker at the offer point or at the stop holding it: "Order offered
   6:02 PM, <store> (text message)", store as text. Unpaired texts with a store get a hollow
   marker at the car's position then (same position helper, no split).

## 6. Edge cases

- **Offer before the car leaves** (T on the home stop): no split; the whole trip into P is
  `commute_accepted`.
- **Offer after arrival at P**, or after the pickup tap: no effect; the marker still shows.
- **Offer within 60 s of a Google trip's start**: as on the stop before (whole trip).
- **Home → errand → P, offer during home → errand**: home → point stays commute; point →
  errand goes to review; errand → P is `commute_accepted`.
- **Offer at the errand stop**: home → errand commute; errand → P `commute_accepted`. The
  errand stop is not an anchor, so its chain still has a stop on the way (OUT-12 b).
- **Home → gas → P, offer before gas**: gas trip to review; no `refuel` (CLS-14, D-33).
- **Home office on**: home → point and point → P are both commute trips of a straight chain
  from the office home, so both count (OUT-12 a), as the whole trip did before.
- **Offer point within 150 m of home**: not a home stop; sessions, SES-02 and CLS-06 do not
  change.
- **Stacked offer**: the named store pairs first; the others pair by pickup order. The
  session's earliest paired offer is T, whichever order it is.
- **Declined offers**: they pair with no order, so they are unpaired information. A declined
  offer of the same store just before an accepted one can take its order only if it is the
  earlier text; the 2 min resend rule and `created` limit this. Whether such misses matter is
  checked on golden data.
- **Order without a text**: no T; D-34 as today.
- **Offer that precedes `ORDER_CREATED_TIME`**: not a candidate (a wrong match).
- **Order outside the location data** (D-39): on no stop; nothing is split.
- **Text during a Flex block**: unpaired, information; CLS-12 already reviews dashing then.
- **Recomputation after a split**: an old answer on the whole trip matches neither part;
  CLS-13's reading sends both to review showing the old answer.

## 7. Test plan

Synthetic fixtures in tests/fixtures/synthetic/, invented senders, stores and times.

- Main path, `CLS-15-offer-mid-trip`: home → P, paired offer 3 min after departure inside a
  dashcam run. Two trips with an offer point at the fix; parts add up to the whole (DIST-05);
  `commute_to_dash` then `commute_accepted`; deductible miles unchanged with OUT-13 off and up
  by exactly the second part with it on.
- Critical failure path, `SRC-09-sms-file`: a `.sms` file with an offer, a stacked offer, two
  cancel wordings, a removed text, a ready-for-pickup text with a customer name, an address
  change, a sent message and a message from a second sender. Output: exactly the five kept
  records; no field holds a customer name, address or other body text; the counts match. A
  file of another shape is rejected.
- Pairing, one each: `EVT-08-pair-window` (pickup 90 min after pairs, 91 does not),
  `EVT-08-created-after-text` (not a candidate), `EVT-08-stacked` (named store first, then by
  pickup), `EVT-08-resend`, `EVT-08-declined-offer` (unpaired, information only).
- Placement and classes: `CLS-15-offer-at-home`, `CLS-15-offer-after-arrival`,
  `CLS-15-stop-after-offer` (review), `EVT-08-google-edge-60s`, `EVT-08-answered-trip`,
  `OUT-12-home-office-with-offer` (straight chain through the point counts),
  `OUT-13-switch-year` (counts by the trip's start, OUT-08).
- `CAN-06-cancel-evidence`: a cancel text after a CLS-07 trip to that store: the item shows it;
  no new item, no category change.
- SEG-01 invariant test on every fixture.
- Golden impact: none until a golden week has its `.sms` file. Then about a third of session
  starts gain an offer point (one extra stop and trip each when mid-trip); drive total and
  deductible miles (OUT-13 off) unchanged; miles move from `commute_to_dash` to
  `commute_accepted`. The 90 min window and name matching are checked there: unpaired offers
  with a same-store order nearby may be misses (stacked orders, name differences).

## 8. Answered questions

1. *Answered by Kirill 2026-12-09: option (b).* Split; the part after the offer is
   `commute_accepted`, its own subtotal, non-deductible by default; one switch per tax year,
   default off, counts it as business once the preparer agrees (OUT-13). Rejected: (a) count
   it as `to_pickup` by default; (c) no split.
2. *Answered by Kirill's file 2026-12-09.* The shape is in section 4 and SOURCES.md; the app
   is not named, so the shape is the contract. Templates: offer, three cancel wordings,
   removed, and several unused ones.
3. *Answered by Kirill 2026-12-09.* No review item per text. Every text is matched against
   orders; unmatched texts are information only, at most evidence on an existing CAN-01 or
   CLS-07 review.
4. *Answered by Kirill 2026-12-09.* He exports only DoorDash's conversation, so the file is
   stored as imported (D-12 holds). Messages from any other sender are still dropped before
   storage. The earlier extract-only design is dropped.

No question is open. Starting values (90 min, 60 min, 2 min, the name comparison) are checked
on golden data.

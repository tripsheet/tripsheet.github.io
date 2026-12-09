# 0018 — Accepted-order texts as evidence on the drive to the first pickup

Issue #99 (`needs-decision`). Decisions read: D-12, D-26, D-34, D-35, D-39, D-41. Builds on
designs 0006 (commute chains), 0013 (events, sessions) and 0015 (classification).
Proposed rules, all *Open* until Kirill answers: SRC-09, EVT-08, CLS-15, CAN-06.
Four questions for Kirill (section 8). Nothing here is built before Q1, Q2 and Q4 are answered.

## 1. Context

Kirill's restaurants are close to home. An order usually arrives right after he starts
dashing, often before he moves or within a few hundred meters. Today the whole drive from
home to the first pickup is `commute_to_dash` (CLS-01, D-34 (1)), non-deductible unless the
home office setting is on (OUT-12).

DoorDash often texts him when an order is assigned ("new order from <store>"). His SMS
archive could date that moment. It may also show orders accepted and then cancelled, which
the DoorDash export never lists (SOURCES.md, CAN rules).

Tax side. Pub. 463 ch. 4 and Rev. Rul. 99-7: a drive from home to the first work stop in the
same metro area is commuting, unless home is the principal place of business. The IRS has no
guidance that an accepted app order turns the road into a work location. Whether it does is
for Kirill's tax preparer. The app records the evidence and keeps both parts visible.

What v1 did: nothing. v1 never read SMS; its commute rule is Rule 4, `commute_to_dash` within
180 min of the first pickup, any origin (classifier/rules.py:322-346; tests
`test_classifier::test_classify_commute_to_dash_intermediate_stop_still_commute`,
`::test_classify_commute_to_dash_large_pregap_is_personal`; via docs/spec/V1_TRACE.md:72, as v1
could not be re-read in this session). LEGACY_MAP.md is unchanged: no v1 stage is covered.

## 2. Goal and non-goals

Goal: read DoorDash's order texts from the archive, keep nothing else, tie each text to its
order, split the drive to a session's first pickup at the accepted moment, and show the
point on the map. Without a text, D-34 stays exactly as it is.

Non-goals:
- Amazon Flex (no texts).
- Mid-session texts. A text while driving between orders changes nothing (the drive is
  already business), so it makes no split.
- Deciding the tax position (Q1 is Kirill's and his preparer's).
- iPhone archives, other messengers, push notifications.
- Golden data with texts (a follow-up once the importer exists).

## 3. Rules

Draft statements are in docs/spec/RULES.md, marked *Open* (issue #99). In short:

- **SRC-09** (new): read the archive; keep only DoorDash-sender texts that match a known
  order template, as `{ time, store, template, origin }`. Everything else is dropped in the
  browser before storage and only counted.
- **EVT-08** (new): (a) pair a text with its order by store and a 0 to 90 min window before
  the pickup; (b) after sessions are built, split the drive to the session's first pickup
  at the earliest paired text, at the car's position then; (c) the split point is inert for
  every other rule; (d) the map marker.
- **CLS-15** (new): of CLS-01's trips, those before the text stay `commute_to_dash`; the trip
  into the first pickup after it is `to_pickup` or a new `commute_accepted` (Q1); a stop on
  the way after accepting goes to review.
- **CAN-06** (new): a text paired with no order is a possible accepted-then-cancelled order
  (Q3).

Unchanged: CLS-01 and OUT-12 when no text applies; D-34 is not reopened, only refined by an
evidence case (Q1 decides whether it counts).

## 4. Data

Source format. The exporting app and the exact JSON shape are **unknown** (Q2). Kirill's
phone is Android; the likely candidates:

- "SMS Backup & Restore" (SyncTech): XML by default, each message with `address` (sender),
  `date` (epoch ms, UTC), `date_sent`, `type` (1 = received) and `body`. Check whether its
  JSON option has the same fields.
- Other Android backup apps ("Super Backup", "SMS Export" style apps): JSON or CSV with
  their own field names.
- Not candidates: Google Messages has no export; Google Takeout has no SMS (only Google
  Voice). iPhone has no native export; tools that read an iTunes backup make CSV or PDF.

The importer is written against the shape of Kirill's actual file, from a fake sample he
describes (Q2). Any other shape is rejected with a clear message (as SRC-01).
The synthetic fixture copies the shape with invented senders, texts and times.

Core (pure, `src/core/sms.ts`, new):

```ts
export interface OrderText {
  time: number;                 // epoch ms UTC, the phone's receive time
  store: string;                // from the template, untrusted text (CLAUDE.md rule 7)
  template: 'assigned';         // more ids only if Q2 shows other order texts
  origin: { fileId: string; index: number };   // SRC-05
}
export function readSmsArchive(text: string, fileId: string):
  { texts: OrderText[]; counts: { other: number; unknownTemplate: number }; error?: string };
export interface Accepted { order: string; text: OrderText; confidence: number; evidence: Evidence[] }
export function pairTexts(orders: readonly Order[], texts: readonly OrderText[]):
  { accepted: Accepted[]; unpaired: OrderText[] };
export function placeAccepted(items: readonly Item[], sessions: readonly Session[],
  accepted: readonly Accepted[], ctx: DistCtx): Item[];
// Stop gets `accepted: Accepted | null` (null on every stop without a text).
```

Constants: `SMS_SENDERS` and `SMS_TEMPLATES` (filled from Q2), `TEXT_WINDOW_MS` = 90 min,
`RESEND_MS` = 2 min. Starting values, checked on Kirill's data.

Storage:
- Raw sources: only the extract (`OrderText[]` plus the archive's SHA-256 as `fileId`), never
  the archive itself (Q4). This departs from D-12's "raw sources as they are", for privacy.
- Working DB: accepted points (stops), `Accepted` on stops, unpaired texts (info list).
- Vault: nothing, or one switch per tax year if Q1 picks (b).
- If Q1 picks (b): `commute_accepted` joins `CATEGORIES` (src/core/golden.ts).

Privacy. The archive holds all of Kirill's personal messages. The file is read in the worker,
each message is tested (sender in `SMS_SENDERS` and body matches a template), and only the
four fields above survive. Bodies are never stored, logged, shown, sent to a map service or
given to the AI assistant. A fake sample for Q2 goes to the private chat, never to GitHub.

## 5. Algorithm

1. **Read (SRC-09).** Parse the file in the worker. For each received message: sender listed
   and body matches a template → keep `{ time, store }`. DoorDash sender, no template → count
   only (a warning "N DoorDash texts in an unknown format" shows a template change). Anything
   else → count as `other`. Collapse identical `(time, store)` across archives; a second text
   of the same store within 2 min of a kept one is a resend and is dropped.
2. **Time.** Use the receive time (`date`): the same phone clock as Timeline. A format with
   only local time strings is read in the user's time zone (Conventions); a time in the
   repeated DST hour is kept with confidence 0.5 and review. A text is usually a few seconds
   after the real acceptance, so the business part can only be understated.
3. **Pair (EVT-08 a).** Texts in time order. Candidates: orders whose store equals the text's
   store (case and punctuation ignored; equal to `STORE_NAME` or to its part before a final
   " (...)": a comparison, never a key, VEN-05) and whose pickup lies 0 to 90 min after the
   text. Each text takes the unpaired candidate with the earliest pickup. Confidence 0.9;
   0.5 with review when the candidates belong to two different sessions.
   O(texts · log orders).
4. **Place (EVT-08 b).** A new step after `buildSessions` and before `classify` (pipeline.ts
   step 8b). Sessions never read accepted points (they are not homes or order events), so no
   step feeds an earlier one. Per session: T = the earliest paired text among its orders; P =
   its first pickup stop. Use T only when it lies before the arrival at P and not before the
   start of the origin stop of the chain into P (Conventions). Find the item holding T:
   - a stop: record `accepted` on it, no split;
   - a drive trip of that chain: split at T with `splitTrip` into two trips and a zero-length
     accepted point. Position: the dashcam fix within 60 s (as EVT-07), else EVT-02's
     interpolation with its review triggers. For a trip not built from a dashcam run, T within
     60 s of its start counts as on the stop before, within 60 s of its end as on the stop
     after (EVT-03's window: Google's departure time is no more exact). Each part is measured
     by `measureTrip` (DIST-05), so the two parts add up to the whole;
   - a walk or other trip: as on the stop after it;
   - a trip with a user answer (CLS-13, DIST-09, SEG-12, VEH-03): no split; the text is
     evidence only (answers always win).
   SEG-01 holds by construction: the split is the same zero-length stop insertion EVT-02
   uses. O(sessions · log items).
5. **Inert point (EVT-08 c).** An accepted point holds no order event; it is never a home
   stop, an anchor or a stop on the way. A chain passes through it, and a chain whose only
   inner stops are accepted points is straight (OUT-12). CAN-01 to CAN-05 never test it;
   CLS-14 reads its N past it.
6. **Classify (CLS-15).** Right after CLS-01 marks its chain: trips ending at or before T keep
   `commute_to_dash`. The trip into P that starts at or after T is `to_pickup` (Q1 a) or
   `commute_accepted` (Q1 b); confidence 0.9; evidence CLS-15, the text's time and store, the
   order. Any other chain trip starting at or after T is `unknown` + review: "You accepted an
   order from <store> at 6:02 PM, then stopped here before the pickup. Business or
   personal?". Without T, nothing changes.
7. **Unpaired (CAN-06).** Each unpaired text is listed on its day (Q3).
8. **Map (EVT-08 d).** The day view marks T at the accepted point or at the stop holding it:
   "Order accepted 6:02 PM, <store> (text message)", store as text. Unpaired texts get a
   hollow marker at the car's position then (same position helper, no split).

## 6. Edge cases

- **Text before the car leaves** (T on the home stop): no split; the whole trip into P is
  CLS-15's (`to_pickup` or `commute_accepted`).
- **Text after arrival at P**, or after the pickup tap: no effect; D-34 stays; the marker
  still shows.
- **Text within 60 s of a Google trip's start**: as on the stop before (whole trip).
- **Home → errand → P, text during home → errand**: home → point stays commute; point →
  errand goes to review (stop after accepting); errand → P is CLS-15's.
- **Text at the errand stop**: home → errand commute; errand → P CLS-15's. The errand stop
  does not become an anchor, so home → errand is still part of a chain with a stop (OUT-12 b).
- **Home → gas → P, text before gas**: gas trip to review, as any stop after accepting; no
  `refuel` (CLS-14 needs business on both sides, D-33).
- **Home office on**: home → point is a straight commute from the office home and counts as
  before (OUT-12 a); the part after T counts too. With the setting on, the split moves no
  miles; off, it moves the part after T to `to_pickup` (Q1 a) or keeps it visible (Q1 b).
- **Accepted point within 150 m of home**: still not a home stop, so sessions, CLS-06 and
  SES-02 do not change. The commute part is those few meters.
- **Stacked orders**: the earliest paired text of the session is T, whichever order it is.
- **Two texts for one order** (resend): the second within 2 min is dropped; a later one is
  unpaired and shows under CAN-06.
- **Text for an order outside the location data** (D-39): the order is on no stop, so no
  session stop holds it; nothing is split.
- **Text during a Flex block**: unpaired, CAN-06 info; CLS-12 already reviews dashing during
  a block.
- **Short visit home mid-day** (SES-02 ends the session): the next session's text works the
  same way.
- **Recomputation after the split**: an old category answer on the whole trip no longer
  matches either part; CLS-13's reading sends both to review showing the old answer.

## 7. Test plan

Synthetic fixtures in tests/fixtures/synthetic/, invented senders, stores and times.

- Main path, `CLS-15-accepted-mid-trip`: home → P, text 3 min after departure inside a dashcam
  run. Two trips with an accepted point at the fix; parts add up to the whole (DIST-05);
  first `commute_to_dash`, second CLS-15's; evidence names the text.
- Critical failure path, `SRC-09-privacy-filter`: an archive with personal texts, a friend's
  text containing "DoorDash" and "new order", a DoorDash-sender text in an unknown format and
  two real-template texts. Output has exactly two `OrderText`, no field holds any body text,
  counts are `other` 2 and `unknownTemplate` 1. A file of an unknown shape is rejected.
- Boundaries and edges, one each: `CLS-15-accepted-at-home` (no split, whole trip),
  `CLS-15-accepted-after-arrival` (no effect), `CLS-15-stop-after-accept` (review),
  `EVT-08-google-edge-60s` (60 s vs 61 s after departure), `EVT-08-answered-trip` (no split),
  `EVT-08-pair-window` (pickup 90 min after the text pairs, 91 min does not),
  `EVT-08-resend`, `CAN-06-unpaired-text`, `OUT-12-home-office-with-accepted` (the straight
  chain through the point still counts).
- SEG-01 invariant test on every fixture.
- Golden impact: none until a golden week has its text extract (private repository). Then:
  one extra stop and trip per session with a mid-trip text; drive total unchanged; deductible
  miles rise by the after-T parts only under Q1 (a).

## 8. Open questions

Each goes into issue #99 as written here. Until answered, nothing is built (the rules are *Open*).

**Q1. Should the drive after an accepted order count as business?** Affects CLS-15, OUT-02,
OUT-05, OUT-10, and Part V lines 30 and 31.
- (a) Split; the part after the text is `to_pickup`, deductible, with a log note "business
  from an accepted order; a position to confirm with your tax preparer".
- (b) Split; the part after the text is a new category `commute_accepted`: shown on its own
  (map, day view, a separate subtotal), non-deductible by default like commute (line 31).
  One switch per tax year, default off, counts it as business once the preparer agrees.
- (c) No split. The text only shows on the map and as evidence; D-34 stays.

Recommendation: **(b)**. Pub. 463 and Rev. Rul. 99-7 treat the drive from home to the first
work stop as commuting, and nothing in them says an accepted app order changes that. A tax
tool should not take that position by default: if the IRS disagrees, the cost is a
disallowed deduction plus penalties, while a missed deduction can still be claimed once the
preparer says yes. (b) keeps the evidence ready, shows the miles and takes one tap to count
them. It follows D-34's own pattern (commute visible, the user and preparer decide). Its cost
is one new category and one switch.

**Q2. Which app exported your texts, and what does one DoorDash text look like?** Affects
SRC-09. Please tell us the app's name and send privately (in chat, never on GitHub) one
DoorDash message entry from the file with the text replaced by invented words, keeping the
field names and the date format. Also: which DoorDash texts exist besides "new order from
<store>" (for example "order cancelled" or "order reassigned")? A cancel text would be direct
evidence for Q3. No recommendation: this is a fact only Kirill has.

**Q3. A text with no matching order (likely accepted, then cancelled): what should happen?**
Affects CAN-06, CAN-01, CLS-07.
- (a) Information only: listed on its day and marked on the map; when a "possible cancelled
  order" review item lies within 60 min after it, that item shows the text as evidence.
- (b) A review item for each such text ("Was this order cancelled? Did you drive to it?").
- (c) Ignore it.

Recommendation: **(a)**. The drive to a cancelled pickup is already in review (CLS-07, CAN-01),
and the text makes that review easier to answer. A separate item for every text would add
questions where the car may not have moved at all.

**Q4. Keep only the DoorDash extract, not the archive file?** Affects SRC-09 and D-12 (raw
sources are normally kept as imported).
- (a) Keep only the extracted DoorDash texts (time, store); the file itself is never stored.
  If DoorDash changes its wording later, you import the archive again.
- (b) Keep the whole archive in the browser like other sources.

Recommendation: **(a)**. The archive holds all of your personal messages; the app needs a few
fields from a few of them.

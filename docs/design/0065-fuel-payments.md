# 0065. Card fuel payments as evidence for gas station stops

Issue #25 (spec). Rules: SRC-13 and SRC-14 (new), LOC-07 (new), LOC-04 (b) pending, STO-01, SRC-07,
STO-09 (readings). Builds on designs 0005 (gas stations), 0018 (texts: a filtered stored copy),
0062 (gas station suggestions). Decisions read: D-12, D-33, D-45, D-49, D-53, D-65, D-72, D-84.
Questions for Kirill: section 8. All examples here are invented.

## 1. Context

A short stop at a gas station is suggested from a learned station or an OpenStreetMap fuel element
(LOC-04 b) and needs the user's answer (D-33 (2)). Kirill asked whether his card payments can prove
the stop, and later whether a payment can reveal a stop Google missed (issue comments, 2026-12-08).

His exports were checked in chat; nothing was stored. Two files are useful:

- **A card statement** (American Express activity CSV). It says a fuel purchase happened on a date.
  No time. The `Category` column picks every fuel row with no false positive; merchant names do not
  (one chain shows as a bare "STORE"). The date is the purchase date, but can be one day off for a
  late-evening purchase.
- **Google Pay activity** (Google My Activity, Takeout, HTML). One entry per contactless tap from the
  phone: exact time, a map link with the place for about 83% of entries, an estimated amount. No
  merchant, no category. At the pump the amount is a round pre-authorization, not the charge.

Together they matched 7 of 8 fuel rows of one month: a tap on the statement's date with a
pre-authorization amount. 6 of the 7 fell inside a Google visit of 3 to 22 min, 40 to 180 m from the
tap. 1 tap was at a known station where Google had no visit at all.

A third file, Google Wallet `Transactions.json`, holds no fuel purchases and is not used.

v1 had no card or payment source (docs/spec/V1_TRACE.md, CLS-14 row; v1's repository could not be
opened from this session, so no v1 code or test is cited).

## 2. Goal and non-goals

Goal: a stop where the user paid for fuel gets that payment as evidence, with confidence, in the
existing "Gas station?" question. A paid-for stop Google missed is not lost.

Non-goals: fuel costs; other banks' formats (no sample yet); geocoding statement addresses; the
taps of what looks like the DoorDash card (a separate issue, see 6); typing a stop without an
answer (unless Kirill decides otherwise, Q1).

Why both files. The statement alone has no time and gives only a town, and in town every day has
many short stops, so it cannot pick a stop. A tap alone could be a snack. Paired, they say "fuel,
here, at this minute". A pair also needs a tap from the user's own phone, so a fuel row from the
other person's card that the user did not tap is never evidence.

## 3. Rules

- **SRC-13 (new)**: reading the card statement; only fuel rows are kept.
- **SRC-14 (new)**: reading Google Pay activity; times, amounts, places; which taps are kept is Q5.
- **LOC-07 (new)**: pairing a fuel row with a tap, and the tap with a stop. Confidence and evidence.
  Unpaired taps: Q3. Taps inside a drive: Q2.
- **LOC-04 (b)**: LOC-07 becomes a source of the suggestion. How (raise confidence or type the
  stop) is Q1; written as pending.
- **SRC-07, STO-09, STO-01**: the two new kinds merge, supersede and store like DoorDash and texts.
- **SRC-10**: recognition of the two files; waits for Q4 (one picker or separate ones).

The statements are in docs/spec/RULES.md.

## 4. Data

Raw sources (vault), two new kinds, each a filtered copy (as texts, D-45). The original file is
never stored; its SHA-256 is still the file id, so a re-import is recognized (STO-01).

- `card`: a CSV of the fuel rows only, with columns `Date`, `Description`, `Amount`, `Reference`,
  `Category`. Street address, ZIP, extended details and every other row are dropped.
- `gpay`: a small JSON copy, one record per kept tap: time (UTC ms), amount in cents, position or
  null, and whether the attempt failed.

Core types (src/core, pure):

- `FuelRow { date (local YYYY-MM-DD), cents, merchant (untrusted text, at most 80 chars), reference | null, origin }`
- `Tap { time, cents, position | null, failed, origin }`

Working DB: one new pipeline output, `fuelPayments`: for each stop with a paired tap, the LOC-07
confidence and evidence; for each paired tap inside a drive, the trip and the tap. `PIPELINE_VERSION`
goes up. The queue reads this output the way it reads `gasStops` (design 0062).

Vault answers: none new for Q1 (a). Q2 (a) reuses the `gas` kind keyed to the tap's time and
position, with a `tap` mark in the answer (not the key), as "No stop here" marks a `kept` answer.

## 5. Algorithm

Parsing (once per file, linear):

1. Statement: keep rows whose `Category` is `Transportation-Fuel` and whose amount is above zero.
   Credits and payments are negative and dropped.
2. Google Pay: keep entries "Used Google Pay to attempt contactless payment ... at a place" that
   have an amount (Q5 may narrow this). Entries naming an enriched merchant ("Used Google Pay in
   ...") are dropped. The time's zone label is taken literally: `EST` is UTC-5 all year. That label
   stays `EST` in summer, which is why the time then reads one hour behind local. Never shift it by
   the user's DST rules.

Matching, in the pipeline after classification (LOC-07):

3. A tap is **at a stop** when its time lies from 2 min before the stop's start to 2 min after its
   end, and its position (when it has one) is within 250 m of the stop (SEG-14).
4. A tap **pairs** with a fuel row when its local date (user's time zone) is the row's date or one
   day either side, and its amount is whole dollars (a pre-authorization) or equals the row's.
   A tap at a stop holding an order event never pairs: that is a DoorDash pickup.
5. A paired stop is a candidate when it is not home, has no order event within 2 min, and lasts 3
   to 30 min (LOC-04 (b)'s 15 min is too short: one real fuel visit lasted 22 min).
6. Confidence 0.9 when the tap has a position and the row's paired taps lie at this one stop;
   else 0.75 (no position, or the row's taps lie at several stops). Starting values for golden data.
7. Evidence: "LOC-07: you paid at TIME (Google Pay, about $N, M m from the stop); fuel purchase
   at MERCHANT on DATE (card statement)". The merchant is shown as text.

Each fuel row is checked against the taps of three local dates; a month holds tens of rows and
a few hundred taps, so the cost is negligible.

A tap inside a drive (no stop within 2 min) adds no stop by itself: the timeline is built once, from
the facts and the answers, and never repaired. What happens to it is Q2.

## 6. Edge cases

- **Failed tap then a retry** at the same pump: two taps, one stop; step 6 counts stops, not taps.
- **Late-evening purchase**: the statement date is a day off; the one-day window covers it.
- **Summer time**: in July an `EST` 10:40 PM tap is 11:40 PM local, and an 11:30 PM one is
  00:30 local the next day. Step 4 takes the local date from the UTC instant, so it is right.
- **In-store purchase at a station** (no tap): no pair, no evidence. Not a failure.
- **Tap with no place** (about 17%): pairs by time alone, at 0.75; cannot place a missed stop.
- **Two statements** (two cards, two accounts): fuel rows from all of them count the same; the user
  has one car (D-59 default).
- **Overlapping exports**: Google Pay held exactly 2000 entries (about six months), so the user
  exports again every few months. Taps collapse by time to the second, amount, position and failed
  flag; statement rows by `Reference`, else by date, amount and description (SRC-07). A file that
  adds nothing is removed after an import (STO-09).
- **History cutoff** (STO-13): rows and taps before the cutoff are cut at import, as DoorDash.
- **Dashcam time**: the camera's standstill already makes the stop, so step 3 just finds it. A paired
  tap inside a camera-built drive (the car was moving) raises no question; the trip gets an evidence
  line only.
- **Frequent round taps** (for example $51.00 several a day): likely the DoorDash card. At a pickup
  stop they never pair (step 4). Checking them against DoorDash orders is its own issue.
- **Same pre-authorization at the same place across months**: not used. After one "gas station"
  answer the place is a learned station (LOC-04 a), which covers it.

## 7. Test plan

Main path (tests/core/fuel.test.ts): a 6-min stop with a tap 80 m away and a fuel row on the same
date gets LOC-07 at 0.9 with both lines of evidence; the stop's "Gas station?" item shows it.

Critical failure path: a fuel row with no tap, and a tap with no fuel row, give nothing; a tap at a
stop holding a pickup never pairs.

Parsers (tests/core/card.test.ts, tests/core/gpay.test.ts): fuel filter, negative amounts, quoted
multi-line fields; `EST` in summer and winter, comma decimal with a no-break space before `$`, the
narrow no-break space before `AM`/`PM`, no-place entry, failed entry, enriched-merchant entry;
merging two overlapping exports.

Synthetic fixtures (tests/fixtures/synthetic/): `SRC-13-card-statement.csv`,
`SRC-14-gpay-activity.html`, `SRC-14-gpay-overlap.html`, `LOC-07-fuel-pair.json`,
`LOC-07-ambiguous.json`, `LOC-07-tap-in-drive.json` (expected result written after Q2).

Golden impact: none. No category or distance changes without an answer, and the golden runs carry
no payment files.

## 8. Open questions

Q1. A fuel payment matched to a stop (statement row plus a tap at the stop): may it set the gas
station type by itself?
- (a) No. It is a third source of the "Gas station?" suggestion, at 0.9 (above a learned station's
  0.85), shown as evidence; the user still answers, one tap or in bulk.
- (b) Yes. The stop becomes a gas station with the payment as evidence; the row shows it and the
  user can undo it. This changes D-33 (2).
- Recommendation: (a). D-33 waits for golden data before any automatic typing, and bulk approve
  already makes the answer cheap.

Q2. A paired tap at a moment when Google (and no dashcam) shows the car driving, so no stop exists.
- (a) The drive gets a question: "You paid for fuel here at TIME. Add a gas station stop?" Yes adds a
  zero-length gas station stop at the tap's place, splitting the drive as an order inside a trip does
  (EVT-02); the drive into it can then be `refuel` (CLS-14). No closes it.
- (b) Only an evidence line on the drive; no question, no stop.
- (c) Add the stop without asking, as a suggestion still to confirm.
- Recommendation: (a). The stop changes miles only through the user's answer, and the timeline is
  built with it in one pass.

Q3. Google Pay without a statement.
- (a) Only together: a tap counts only when paired with a statement fuel row.
- (b) Also alone, when the tap is at a learned station or within 100 m of an OpenStreetMap fuel
  element, at a lower confidence (0.8).
- (c) Also alone anywhere, from a round amount.
- Recommendation: (a) for now. A tap alone can be a snack, and with (a) a payment always means fuel.
  Revisit after a few months of both files. Phase 1 then needs both parsers; a statement alone
  gives no evidence (no time, only a town).

Q4. Importing the files.
- (a) The existing "Import files", recognized by content like every other source.
- (b) Separate pickers for the statement and for Google Pay.
- Recommendation: (a), as D-65 and STO-10 do for every file.

Q5. What is kept from Google Pay. The file holds every contactless tap with its place, more
sensitive than the statement.
- (a) Every tap that has an amount (time, amount, place, failed flag). Simple; import order does
  not matter.
- (b) Only taps with a whole-dollar amount (pre-authorizations). Needs no other file and drops
  most ordinary purchases; a contactless purchase inside the station, with cents, is lost.
- (c) Only taps that pair with a statement already imported. Smallest, but importing Google Pay
  before the statement loses the taps until it is imported again.
- Recommendation: (b). It keeps what pairing uses and needs no other file; the Timeline already
  stores far more location history than (a) would add, but amounts of ordinary purchases are not
  needed.

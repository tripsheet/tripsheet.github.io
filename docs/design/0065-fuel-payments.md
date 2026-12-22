# 0065. Card fuel payments as evidence for gas station stops

Issue #25 (spec). Rules: SRC-13, SRC-14, LOC-07 (new); LOC-04 (b), SRC-10, SRC-07, STO-01, STO-09,
STO-10 (changed). Builds on designs 0005 (gas stations), 0018 (texts: a filtered stored copy),
0062 (gas station suggestions). Decisions read: D-12, D-33, D-45, D-49, D-53, D-65, D-72, D-84.
New: D-87, Kirill's answers of 2026-12-22 (section 8). Uses #299's findings (D-88).
Examples are invented.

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

Goal: every stop where the user paid for fuel shows a **fuel mark**, as DoorDash events are shown,
pickup stops included. A marked stop that could be a gas station gets the payment as evidence in
the "Gas station?" question. A paid-for stop Google missed is offered as a question.

The mark changes no stop type and no category. Only the user's answer does (D-33 (2), D-87).

Non-goals: fuel costs; other banks' formats (no sample yet); geocoding statement addresses; order
payment taps as evidence of store visits (D-88); Google Pay exports in other languages; finding
missed refuels from the miles between marks (Kirill refuels every 300 to 500 miles; a possible
follow-up, not designed here).

## 3. Rules

- **SRC-13 (new)**: reading the card statement; only fuel rows are kept.
- **SRC-14 (new)**: reading Google Pay activity; only whole-dollar taps are kept (Q5 b).
- **LOC-07 (new)**: fuel taps, pairing with fuel rows, marks, the evidence for LOC-04, and the
  question for a tap inside a drive.
- **LOC-04 (b)**: LOC-07 is a third source of the suggestion.
- **SRC-10, STO-10**: the two files are recognized by content on "Import files" (Q4 a).
- **SRC-07, STO-09, STO-01**: the two new kinds merge, supersede and store like DoorDash and texts.

The statements are in docs/spec/RULES.md.

## 4. Data

Raw sources (vault), two new kinds, each a filtered copy (as texts, D-45). The original file is
never stored; its SHA-256 is still the file id, so a re-import is recognized (STO-01).

- `card`: a CSV of the fuel rows only, with columns `Date`, `Description`, `Amount`, `Reference`,
  `Category`. Street address, ZIP, extended details and every other row are dropped.
- `gpay`: a small JSON copy, one record per whole-dollar tap: time (UTC ms), amount in cents,
  position or null, and whether the attempt failed.

Core types (src/core, pure):

- `FuelRow { date (local YYYY-MM-DD), cents, merchant (untrusted text, at most 80 chars), reference | null, origin }`
- `Tap { time, cents, position | null, failed, origin }`

Working DB: one new pipeline output, `fuelPayments`: the fuel taps, each with where it lies (stop or
drive), its pairing, confidence and evidence. `PIPELINE_VERSION` goes up. The day view draws the
marks from it; the queue reads it the way it reads `gasStops` (design 0062).

Vault answers: no new kind. "Add a gas station stop" is a `gas` answer keyed to the tap's time
(start = end) and position, with a `tap` mark in the answer, not the key (as "No stop here" marks a
`kept` answer). "No" is a `kept` answer with rule LOC-07.

## 5. Algorithm

Parsing (once per file, linear):

1. Statement: keep rows whose `Category` is `Transportation-Fuel` and whose amount is above zero.
2. Google Pay: keep contactless taps "at a place" whose amount is whole dollars. The zone label is
   taken literally: `EST` is UTC-5 all year (the export says `EST` in summer too, which is why the
   time then reads one hour behind local). Never shift it by the user's DST rules.

Matching, in the pipeline (LOC-07):

3. **Order payments** (#299, SOURCES.md). Most frequent round taps pay for shop-and-pay orders,
   and the amount is set by the store chain. A tap is an order payment when a DoorDash pickup
   confirmation lies from 1 min before it to 5 min after it (the order window: 97% of the order
   taps at a pickup stop fell in it, median 34 s before), or when its amount is a **store amount**:
   at least 5 of its taps lie in the order window and they are at least half of its taps. The second
   test drops the user's own purchases at such a chain. Order payments are never fuel (D-88).
4. A tap is **at a stop** when its time lies from 2 min before the stop's start to 2 min after its
   end, and its position (when it has one) is within 250 m of the stop (SEG-14).
5. **Pairing** is one row to one payment, only where there is no choice. Fuel taps within 2 min and
   250 m are one payment. A row pairs with the only payment of its date (user's time zone), or, when
   its date has none, with the only unclaimed one a day either side. Several candidates, or two rows
   claiming one payment, pair nothing, and the evidence says so. The amount never breaks a tie: a
   pre-authorization can be below the charge.
6. **Fuel tap**: any tap that is not an order payment, at a pickup stop too. A refuel at the
   station where the user picks up is kept when it is outside the order window.
7. **Mark**: every fuel tap gets a mark in the day view, on the stop that holds it, else at its own
   position: "F<n> Fuel payment <time>, about $N (Google Pay)", plus "fuel at <merchant> on <date>
   (card statement)" when paired. The merchant is shown as text.
8. **Confidence**: paired, with a position, and every tap of the payment at this one stop: 0.9.
   Paired otherwise: 0.75. Unpaired: 0.7. Starting values for golden data.
9. **Suggestion**: a stop with a fuel tap that is not home, has no order event within 2 min and lasts
   3 to 30 min gets "Gas station?" with LOC-07 as a source (LOC-04 b). LOC-04 (b)'s 15 min is too
   short for this source: one real fuel visit lasted 22 min.
10. **Tap inside a drive**: a fuel tap with a position, inside a drive trip not built from a dashcam
   run, with no stop within 2 min, puts a question on the trip: "You paid for fuel here at TIME.
   Add a gas station stop?" Yes saves the `gas` answer with the `tap` mark. On the next run,
   segmentation reads it and builds the drive as trip, zero-length gas station stop at the tap's
   place and time, trip, as an order inside a trip does (EVT-02), and DIST-05 measures each part.
   So the timeline is built once, never repaired. The drive into the stop can then be `refuel`
   (CLS-14). Inside a dashcam drive the car was moving: an evidence line only.

Never automatic: no step types a stop or changes a category. Each fuel row looks at the taps of three
local dates; a month holds tens of rows and a few hundred taps, so the cost is negligible.

## 6. Edge cases

- **Failed tap then a retry** at the same pump: two taps, one payment (step 5).
- **Two payments and one statement row** on a date (the other was not by this card, or was not fuel):
  neither is paired; a false "card statement" line would feed a bulk-approvable suggestion.
- **Late-evening purchase**: the statement date is a day off; the one-day window covers it.
- **Summer time**: in July an `EST` 10:40 PM tap is 11:40 PM local, and an 11:30 PM one is
  00:30 local the next day. Step 5 takes the local date from the UTC instant, so it is right.
- **In-store purchase with cents**: not kept (Q5 b); a paired statement row then has no tap and
  gives nothing.
- **Tap with no place** (about 17%): marks and pairs by time alone; never adds a stop.
- **Two statements** (two cards, two accounts): fuel rows from all of them count the same; the user
  has one car (D-59 default).
- **Overlapping exports**: Google Pay held exactly 2000 entries (about six months), so the user
  exports again every few months. Taps collapse by time to the second, amount, position and failed
  flag; statement rows by `Reference`, else by date, amount and description (SRC-07). A file that
  adds nothing is removed after an import (STO-09).
- **History cutoff** (STO-13): rows and taps before the cutoff are cut at import, as DoorDash.
- **On the month checked for #299** step 3 keeps all 8 fuel purchases, 2 of them at a pickup stop,
  and 9 other round taps that match no fuel row. Those 9 get marks too (Q3 c); a question there is
  answered "Not a gas station", and nothing changes meanwhile.
- **A pump tap 1 to 2 min before a pickup at a gas station** (seen 3 times): it is in the order
  window, so it is an order payment and gets no mark. Safe side: a missing mark changes nothing.
- **A pre-authorization equal to a store amount**: lost the same way, for the same reason.
- **Russian (or other) export**: the wording, date order and clock differ; it is refused with a
  message asking for the English export (SRC-14).

## 7. Test plan

Main path (tests/core/fuel.test.ts): a 6-min stop with a tap 80 m away and a fuel row on the same
date gets a mark and LOC-07 at 0.9 in its "Gas station?" item; categories unchanged.

Critical failure paths: a tap 30 s before a pickup confirmation gives no mark; a tap of a store
amount away from any pickup gives no mark; a tap at a pickup stop 10 min before its confirmation
gives a mark and no question.

Missed stop: a fuel tap inside a Google drive raises the question; with a `gas` answer with `tap`,
the drive becomes trip, stop, trip with distances adding up (DIST-05); inside a dashcam drive,
nothing but the evidence line.

Parsers (tests/core/card.test.ts, tests/core/gpay.test.ts): fuel filter, negative amounts, quoted
multi-line fields; `EST` in summer and winter, comma decimal with a no-break space before `$`, the
narrow no-break space before `AM`/`PM`, cents dropped, no-place entry, failed entry,
enriched-merchant entry; a non-English export refused; merging two overlapping exports; SRC-10
recognition of both.

Synthetic fixtures (tests/fixtures/synthetic/): `SRC-13-card-statement.csv`,
`SRC-14-gpay-activity.html`, `SRC-14-gpay-overlap.html`, `LOC-07-fuel-pair.json`,
`LOC-07-order-payment.json`, `LOC-07-pickup-station.json`, `LOC-07-tap-in-drive.json`.

Golden impact: none. No category or distance changes without an answer, and the golden runs carry
no payment files.

## 8. Questions answered

Kirill, 2026-12-22 (D-87; issue #25):

- Q1: a payment never reclassifies by itself; reclassification is always a question. Plus a fuel
  mark on every stop with a fuel payment, pickup stops included, changing nothing.
- Q2 (a): a paid-for moment inside a drive asks "Add a gas station stop?"; yes splits the drive.
- Q3 (c): round-amount taps count alone, anywhere: marks and questions, nothing automatic.
- Q4 (a): the existing "Import files", recognized by content.
- Q5 (b): only whole-dollar taps are kept.

Kirill, 2026-12-22 (D-88; issue #299): order payment taps are not a source of their own. Step 3
uses #299's findings only to keep them out of the fuel marks. Nothing is left open.

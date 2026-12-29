# 0050. Unexplained stops during a DoorDash session

Issue #203 (feature). Kirill's answers: chat 2026-12-12 (#151, design 0035 Q1 b), chat
2026-12-13 (three comments on #203) and chat 2026-12-18 (Q1 to Q5, section 8), recorded as D-72.
Builds on designs 0015 (classification), 0027 (`kept` answers, REV-08), 0033 5.4 (one item on
several rows), 0035 (IRS log), 0045 (answers on day-view rows, D-67) and 0048 (a marked `kept`
answer). Rules: CAN-07 (new), CAN-01, CAN-02, CAN-04, CAN-05, CAN-06, SES-02, CLS (order and
`personal`), LOC-04, LOC-06, OUT-02, OUT-05, REV-05, REV-06, REV-08, STO-02.

## 1. Context

During a dash, Google often records a stop where DoorDash has no event: a waiting spot, a stop
for gas, a cancelled order, or a personal errand. Before this design:

- The trip into it was `between_orders` (CLS-04) or, with an order in hand, `delivery` (CLS-03).
  It had no review item, so it was in the IRS log as "Stop during DoorDash deliveries"
  (src/core/log.ts before af9aa9e, the placeholder of design 0035 Q1 b).
- The stop itself might carry CAN-01 ("possible cancelled order") or CAN-02 ("unmatched stop").
  Their only answer was "Leave as computed" (REV-08, D-52 (1)).
- No answer said what the stop was, and nothing read such an answer.

Kirill (2026-12-12): a stop during a dash must have a meaning, or it is not a stop at all; the
user says what it was. Kirill (2026-12-13), settled:

1. It can be a cancelled order, refueling, or a personal stop.
2. Personal, short: the whole span from the last DoorDash event before the stop to the first one
   after it, stop included, is under 1 hour. The stop is ignored: the trips on both sides stay
   business and the log shows them as one trip to the next point. Extra miles count as measured.
3. Personal, long: the span is 1 hour or more, or the drive needed a significant detour by
   CAN-04's values (more than 2.0 x the straight line and more than 1000 m longer). The dash
   session is split in two at the stop, and the trips between the two parts are personal.
4. Cancelled order and refueling reuse CLS-07's category and CLS-14's gas station answer.

Kirill (2026-12-18) took every recommendation of section 8: only long windows are asked (Q1 b);
a fourth answer "Waiting for the next order" (Q2 b); an order in hand works as D-26's detour home
(Q3 c); one-tap only, "DoorDash store" for an unknown store (Q4 a); a line under 100 m counts as
100 m in the window's detour test (Q5 b).

What v1 did (v1 was not readable from this session; docs/spec/V1_TRACE.md:105-108 is the
reference). CAN-01 and CAN-02 are v1's cancelled-order candidates (classifier/stops.py:463-501,
the unmatched branch at :487; tests `test_classifier::test_cancelled_order_inference_isolated_store_unchanged`,
`test_post_processing::test_bracketed_inferred_cancelled_stop_cleared_in_stage4`). CAN-04 is
classifier/detour.py (:46, :71, :255-389; `test_detour::test_analyze_leg_high_ratio_small_absolute_extra_not_flagged`).
v1 had no "personal stop during a dash" answer and never split a session on one; its corrections
were `user_override` flags, replaced by STO-02. v1's T6.8 (round trip with a near-zero straight
line, LEGACY_MAP.md:107) is the loop of Q5.

## 2. Goal and non-goals

Goal: such a stop gets one question, "What was this stop?", when the answer can change miles
(a long window). Its trips stay out of the IRS log until it is answered. A short window is
passed through with no question. The answer is stored in the vault, survives recomputation, and
decides the trips' categories, the session and the log rows, with the rule and numbers shown as
evidence.

Non-goals:

- Amazon Flex blocks: "Amazon Flex customer" stays (settled 2026-12-12).
- The LOC-06 reverse geocoder.
- The IRS log layout, CSV columns and PDF printing (#151, #202).
- A direct-route correction of a short personal stop's miles (Kirill, point 3).
- A free-text note on the answer (Q4 a). Placing a store by hand is #231.

## 3. Rules

**CAN-07 (new). Unexplained stop during a dash.**

(a) Which stops. A stop S that is not an offer point (EVT-08), has no order event inside it or
within 2 min of it, is not at a home (LOC-01) or a labeled place (LOC-03), is not a stop of a Flex
block (FLX-03), and whose drive trip in has the computed category `delivery` or `between_orders`
(before CLS-13 answers, before CLS-14 and before CAN-07's own (e)), or whose "Personal stop"
answer broke the session there (e).

(b) Window. A is the last stop before S holding an order event (within 2 min, as anchors), B the
first one after S. The span runs from A's last order event to B's first. The window trips are the
drive trips between A and B. The path is the sum of their distances; the line is the straight line
between A and B (SEG-14 positions). Detour: CAN-04's values with the line taken as at least
100 m (Q5 b): path more than 2.0 x max(line, 100 m) and more than max(line, 100 m) + 1000 m, so a
loop out and back with a path over 1.1 km is a detour. Short: span under 60 min and no detour.
Long: otherwise, and also when a window trip has no distance (the path is unknown, so no detour can
be ruled out; the stop is asked and the evidence says the distance is unknown).

(c) Item. One review item, keyed to S's start, end and position, asks "What was this stop?" only
when S is unanswered, its window is long, and it is not passed by (f). It sits on S and on every
window trip (one item, design 0033 5.4), so the window trips stay out of the IRS log and the
business figure (D-27, OUT-02). Evidence: the span with both events, path, line and ratio, what
"Personal stop" would do here (short or long, with the miles), and CAN-01's candidate venues when
there are any. No default; never approved in bulk (REV-06). An unanswered short window is passed
through as in (e), with the evidence "no answer needed: under 1 h and no detour" (Q1 b); its row
still offers the answers. Every stop in (a) carries CAN-07 evidence, asked or not.

(d) Answers, one per stop. Saving one deletes the stop's others in the same transaction.

| Answer | Stored as (existing kinds) | Effect |
| --- | --- | --- |
| Cancelled order | CLS-13 category answer `cancelled_order` on the trip into S | That trip is `cancelled_order` (business, OUT-02); the others keep their categories |
| Refueling | LOC-04 (d) gas station answer on S, with no place id | CLS-14 makes the trip into S `refuel`; the station is learned by position (LOC-04 a) |
| Waiting for the next order | REV-08 `kept` answer with rule CAN-07 and `waiting: true` at S's key | S is passed through, whatever the span (Q2 b) |
| Personal stop | REV-08 `kept` answer with rule CAN-07 at S's key | Short or long, by (b), as (e) says |

The two `kept` answers share one key and replace each other (as design 0048's `noStop`). Offered
in this order: Cancelled order, Refueling, Waiting for the next order, Personal stop.

(e) Passed through or split. Passed through (`Stop.personal = 'short'`): the trips keep their
computed categories and stay business; the log joins them into one row (LOC-06, OUT-05). Long
personal: the session ends at S's arrival as at a visit home (SES-02), and every window trip is
`personal`, confidence 0.9, evidence CAN-07 with the span, path, line and ratio. A CLS-13 answer
on a window trip still wins. Checked after CLS-13 and before CLS-14, CLS-12 and CLS-01 to
CLS-10. CAN-04 on those trips only records the ratio. An answer applies to the stop it matches
(REV-08's match) while that stop holds no order event; otherwise it does nothing and stays listed
with Undo. A long "Personal stop" whose stop did not break the session (the orders changed since)
is asked again rather than guessed.

(f) Order in hand at S's arrival (Q3 c, as D-26's detour home, CLS-03). A window that is long by
time alone is passed through with no item. A window with a detour is asked. Any answer there
keeps the trips `delivery` with no split: "Personal stop" and "Waiting" pass S through, and
"Refueling" leaves the trip in `delivery` (CLS-14 needs no order in hand).

**CAN-01, CAN-02 (changed).** They do not apply to a stop in CAN-07 (a), answered or not: one
question per stop. They stay for other stops in a session.

**CAN-04 (reading).** A trip made `personal` by CAN-07 (e) only records the ratio. The 100 m
floor of Q5 is CAN-07's alone; CAN-04's own per-trip test is unchanged.

**CAN-05 (reading).** A stop in CAN-07 (a) gets CAN-07's evidence or item, not CAN-05's.

**CAN-06 (reading).** A `cancel` or `removed` text is evidence on an open CAN-07 item too.

**SES-02 (clause added).** A long personal stop (CAN-07 e) breaks the orders at its arrival, as a
visit home does, with no order in hand.

**CLS order and table (reading).** CAN-07 (e) is checked after CLS-13 and before CLS-14.
`personal` also means "a trip in the window of a long personal stop".

**LOC-04 (readings).** (a) a "Refueling" answer has no Google place id, so the station is learned
by position only. (e) CAN-07 offers the gas station answer itself, so a stop in CAN-07 (a) gets no
separate combined item.

**LOC-06 (changed).** See 5.3. "Stop during DoorDash deliveries" is gone.

**OUT-05 (changed).** A row can hold several trips joined through passed-through stops (5.3). The
log's trip count counts rows; miles still equal the report's business miles.

**REV-05, REV-06, REV-08, STO-02 (readings).** The four CAN-07 offers above; CAN-07 is excluded
from bulk approve; a `kept` answer with rule CAN-07 is no "Leave as computed": classify reads it,
and REV-08's last step never closes a CAN-07 item (an item still open means the answer did
nothing); STO-02 gains the `waiting` mark, part of the answer, not of the key.

## 4. Data

Core:

- `Stop.personal: 'short' | 'long' | null`, set by classify: `short` for every stop passed
  through (answered or not), `long` for a long personal stop, null elsewhere. Evidence line on the
  stop, for example "CAN-07: no answer needed: under 1 h and no detour; 42 min from the delivery
  at ... to the pickup at ...; 3.1 mi for a straight line of 2.0 mi (ratio 1.55, no detour by
  CAN-04's values): ignored in the IRS log, trips stay business".
- `KEPT_RULES` (src/core/pipeline.ts) gains `CAN-07`; `KeptAnswer` gains `waiting?: true`.
  CAN-01 and CAN-02 stay in `KEPT_RULES`, so old answers stay valid in the vault.
- `ClassifyInput` gains `kept` (the CAN-07 answers) and `breaks`; `buildSessions` takes the
  breaks; `Session.endedBy` gains `personal`.
- `LogRow` gains `joined: number[]` (seqs of the later trips in the row; [] for a plain row).
  `Named` loses `unnamed` and gains `flex_customer`.
- `PIPELINE_VERSION` 19.

Worker: `WorkDayDetail` gains `stopAnswerRows`: per stop with CAN-07 evidence, its four offers and
the stored answers it follows, each with Undo (pattern of design 0048's `noStopRows`).

Vault: no new kind. The `kept` shape check accepts rule CAN-07, and `waiting: true` only on
CAN-07 with a position. No migration.

## 5. Algorithm

### 5.1 Pipeline

1. Build the sessions without breaks and finish the drives on them: offer points (EVT-08), then
   the accepted road distances (DIST-09). On these drives `personalBreaks` computes the window of
   every stop with the shape of (a). A stop answered "Personal stop" (not "Waiting"), with no gas
   station answer and no cancelled-order answer on its trip in, whose trip in lies inside a
   session, with a long window and no order in hand: its arrival is a break. With a break, build
   the sessions again and finish the drives again on them.
2. Classify as before. Then find the stops in (a); their windows are those of step 1.
3. Per stop: a gas station or cancelled-order answer explains it (no item). "Waiting": passed.
   "Personal stop": order in hand, passed; short, passed; long and broken, `long`; long and not
   broken, asked again. No answer: short, passed; order in hand and no detour, passed; otherwise
   asked.
4. For a `long` stop, after CLS-13, each window trip with no CLS-13 answer is `personal`.
5. Stop reviews: CAN-01, CAN-02 and CAN-05 skip stops in (a). Each asked stop gets the item on
   itself and on its window trips. Every stop in (a) gets its CAN-07 evidence.
6. REV-08's last step leaves CAN-07 items alone.

Which distances decide (issue #455): those after the road answers, because an accepted road distance
is the trip's distance (DIST-09) and the path is the sum of the trips' distances (b). They are those
of the run without splits, which is the run that shows the question. A split can add an offer
point that cuts a drive; a road distance accepted on such a part does not take the split back,
unless it also fits the whole drive by DIST-09's 2 min and 200 m: then it is that drive's distance
and the window is decided on it. The evidence of a split shows the figures from before it. Before #455
the split used the distances before the road answers, and the question and the button those after.

Cost: one window per stop in (a); each window walks the items between two order events once.
Over a year that is linear in the items.

The stop → trip → stop sequence is never touched: no stop or trip is added, removed or moved.
Joining is done only in the log, on rows.

### 5.2 Review page and day view (REV-05, D-67)

- The queue keeps one CAN-07 item per key and puts it on the stop's row. The window trips' rows
  say "Answer it on row N", as before.
- Offers, in order: "Cancelled order", "Refueling", "Waiting for the next order", "Personal stop".
  The evidence says what "Personal stop" does here, in plain words and miles (OUT-14). Labels are
  our text; place names in the evidence are rendered as text (rule 7).
- Every stop with CAN-07 evidence shows its stored answer with Undo: "Personal stop: ignored in
  the IRS log", "Personal stop: dash split here", "Waiting for the next order: ignored in the IRS
  log", "Refueling", "Cancelled order". With no open item, the row offers the four answers under
  "What was this stop?" (a short window, Q1 b).
- "Your answers" lists the `kept` CAN-07 answers as "Personal stop" or "Waiting for the next
  order", and a gas answer as "Refueling".

### 5.3 The log (LOC-06, OUT-05)

1. Naming skips forward past offer points and passed-through stops, recording the first skipped
   stop in `via`.
2. A row whose trip ends at a passed-through stop is joined with the row of the next drive trip,
   when that trip is also a row of the same year. Repeat while the end is such a stop. The joined
   row has the first trip's seq, date and week, and the last trip's destination, category, clause
   and purpose ("one trip to the next point"). Miles are the sum of unrounded miles.
3. Destination order, first match wins, on the stop E after the skips: `refuel` → "Gas station";
   pickup → store; delivery → "DoorDash customer"; `cancelled_order` → the nearest venue's store,
   else "DoorDash store" (Q4 a); home → "Home"; labeled place → the label; `flex` → "Amazon Flex
   customer"; otherwise the category's generic name, never a later stop's: a `delivery` trip is
   "DoorDash customer", any other "DoorDash store" (a pickup whose order names no store stays
   "DoorDash store"). Skipping forward happens only past offer points and short personal stops.
4. Totals: miles are the sum of the report's refs, equal to its business miles. The trip count
   and the weekly counts count rows, so a joined row counts once. Categories are the report's own
   figures, so a joined row's first part still counts under its own category there.

## 6. Edge cases

- Two unexplained stops in one long window: two items, same window. A long personal answer on one
  ends the session there, so the other is no longer in a session and is not asked. Two stops in a
  short window: both passed through, and the three trips are one row.
- Passed-through stop, but the next trip is still in review: no join yet; the row is named by the
  next point. It joins when that item closes.
- A join across New Year: each year's log holds its own trips; no join, named by the next point.
- The window changes after an import (a new order event, better distances), or a road distance is
  accepted or undone after a "Personal stop" answer: short and long are recomputed, and when the
  answer would now do something else than when it was given, the stop asks again (CAN-07 h, D-118,
  design 0082). The answer itself never changes (D-47). A long "Personal stop" that no longer breaks
  the session is asked again.
- The stop moves more than 2 min or 200 m: the answer no longer matches, the item comes back, the
  old answer stays listed with Undo (REV-08).
- Old CAN-01 or CAN-02 "Leave as computed" answers on such stops now resolve nothing. They stay
  listed with Undo.
- Order in hand at arrival (Q3 c): see CAN-07 (f).
- A waiting spot between orders: "Waiting for the next order" (Q2 b), business whatever the span.
- A and B under 100 m apart: the line counts as 100 m, so a loop with a path over 1.1 km is a
  detour and the window is long (Q5 b).

## 7. Test plan

Fixture tests/fixtures/synthetic/CAN-07-unexplained-stop.json, days `short`, `long-time`,
`long-detour`, `in-hand`, `in-hand-detour`, `two-stops`, `two-stops-short`, `foot with a venue`,
`foot, no venue`, `loop`; tests in tests/core/can07.test.ts, log joins in tests/core/log.test.ts
(including New Year), answers in tests/worker/queue-can07.test.ts, tests/worker/days.test.ts and
tests/storage/vaultFile.test.ts.

Main path: `long-time` with no answer: the item is on S and both trips, held at 0.5, out of the
log. `short` with no answer: no item, `Stop.personal` is `short`, both trips business, one log
row named by the next point, miles the sum, `joined` set; log miles equal the report's business
miles.

Critical failure path: `long-time` and `long-detour` with "Personal stop": two sessions, both
trips `personal` with CAN-07 evidence, no row; a CLS-13 answer on one trip still wins. The answer
with its start moved 3 min: the item comes back, no break.

Also: "Waiting" on a long window and on a detour (no split, passed); "Cancelled order" with and
without a registry venue (store, "DoorDash store"); "Refueling" (`refuel`, "Gas station");
saving one answer removes the others, and "Personal stop" and "Waiting" replace each other;
`in-hand` long by time passed with no item, "Personal stop" there changes nothing;
`in-hand-detour` asked, and a "Personal stop" answer keeps `delivery` with no split; `loop` is a
detour; `two-stops`, `two-stops-short`; SEG-01 invariant holds in every case; CAN-01 and CAN-02
do not fire on these stops and still fire on a stop reached on foot; no row reads "Stop during
DoorDash deliveries"; vault shape check accepts `kept` CAN-07 and `waiting` only there.

Golden impact (no answers in golden runs): categories and distances do not change. CAN-01 and
CAN-02 items on these stops become CAN-07 items on long windows only, and those windows' trips
leave the business figure until answered. Short windows and in-hand windows with no detour stay
business with no item. Log rows join through passed-through stops, so the log's trip count
drops; its miles do not.

## 8. Open questions

None. Answered 2026-12-18 (Kirill, chat; comment on #203), every recommendation taken:

| Q | Question | Answer |
| --- | --- | --- |
| Q1 | Ask about every unexplained stop, or only when the answer can change miles? | (b) Only long windows; a short one is passed through with no question, and its row still offers the answers. |
| Q2 | A fourth answer, "Waiting for the next order"? | (b) Yes: the trips stay business and the stop is passed through, whatever the span. |
| Q3 | A personal stop with an order in hand, long window (D-26)? | (c) As D-26's detour home: the trips stay `delivery`; asked only on a detour; time alone does not matter. |
| Q4 | Free-text comment; a cancelled order with no known store? | (a) One-tap only; the log says "DoorDash store" (#231 places a store by hand). |
| Q5 | A loop out and back (line under 100 m)? | (b) In the window's detour test a line under 100 m counts as 100 m; CAN-04's own test is unchanged. |

# 0050. Unexplained stops during a DoorDash session

Issue #203 (feature). Kirill's answers: chat 2026-12-12 (#151, design 0035 Q1 b) and chat
2026-12-13 (three comments on #203), recorded as D-72. Builds on designs 0015 (classification),
0027 (`kept` answers, REV-08), 0033 5.4 (one item on several rows), 0035 (IRS log), 0045 (answers
on day-view rows, D-67) and 0048 (a marked `kept` answer). Rules: CAN-07 (new), CAN-01, CAN-02,
CAN-04, CAN-05, SES-02, CLS (order and `personal`), LOC-04, LOC-06, OUT-02, OUT-05, REV-05,
REV-06, REV-08, STO-02.

## 1. Context

During a dash, Google often records a stop where DoorDash has no event: a waiting spot, a stop
for gas, a cancelled order, or a personal errand. Today:

- The trip into it is `between_orders` (CLS-04) or, with an order in hand, `delivery` (CLS-03).
  It has no review item, so it is in the IRS log as "Stop during DoorDash deliveries"
  (src/core/log.ts:50, :69), the placeholder of design 0035 Q1 (b).
- The stop itself may carry CAN-01 ("possible cancelled order") or CAN-02 ("unmatched stop")
  (src/core/classify.ts:558-563). Their only answer is "Leave as computed" (REV-08, D-52 (1)),
  and a stop item holds no trip out of the log (`clearDrive`, src/core/report.ts:15).
- No answer says what the stop was, and nothing reads such an answer.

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

What v1 did (v1 was not readable from this session; docs/spec/V1_TRACE.md:105-108 is the
reference). CAN-01 and CAN-02 are v1's cancelled-order candidates (classifier/stops.py:463-501,
the unmatched branch at :487; tests `test_classifier::test_cancelled_order_inference_isolated_store_unchanged`,
`test_post_processing::test_bracketed_inferred_cancelled_stop_cleared_in_stage4`). CAN-04 is
classifier/detour.py (:46, :71, :255-389; `test_detour::test_analyze_leg_high_ratio_small_absolute_extra_not_flagged`).
v1 had no "personal stop during a dash" answer and never split a session on one; its corrections
were `user_override` flags, replaced by STO-02. v1's T6.8 (round trip with a near-zero straight
line, LEGACY_MAP.md:107) bears on Q5.

## 2. Goal and non-goals

Goal: such a stop gets one question, "What was this stop?". Its trips stay out of the IRS log
until it is answered. The answer is stored in the vault, survives recomputation, and decides the
trips' categories, the session and the log rows, with the rule and numbers shown as evidence.

Non-goals:

- Amazon Flex blocks: "Amazon Flex customer" stays (settled 2026-12-12).
- The LOC-06 reverse geocoder.
- The IRS log layout, CSV columns and PDF printing (#151, #202).
- A direct-route correction of a short personal stop's miles (Kirill, point 3).

## 3. Rules

**CAN-07 (new). Unexplained stop during a dash.**

(a) Which stops. A stop S that is not an offer point (EVT-08), has no order event inside it or
within 2 min of it, is not at a home (LOC-01) or a labeled place (LOC-03), is not a stop of a Flex
block (FLX-03), and whose drive trip in has the computed category `delivery` or `between_orders`
(before CLS-13 answers and before CAN-07's own (e)).

(b) Window. A is the last stop before S holding an order event (within 2 min, as anchors), B the
first one after S. The span runs from A's last order event to B's first. The window trips are the
drive trips between A and B. The path is the sum of their distances; the line is the straight line
between A and B (SEG-14 positions). Detour: line at least 100 m, path more than 2.0 x line and
more than line + 1000 m (CAN-04's values). Short: span under 60 min and no detour. Long:
otherwise.

(c) Item. While S is unexplained (no answer of (d)), one review item, keyed to S's start, end
and position, asks "What was this stop?". It sits on S and on every window trip (one item,
design 0033 5.4), so the window trips stay out of the IRS log and the business figure (D-27,
OUT-02). Evidence: the span with both events, path, line and ratio, what "Personal stop" would
do here (short or long, with the miles), and CAN-01's candidate venues when there are any. No
default; never approved in bulk (REV-06).

(d) Answers, one per stop. Saving one deletes the stop's other two in the same transaction.

| Answer | Stored as (existing kinds) | Effect |
| --- | --- | --- |
| Cancelled order | CLS-13 category answer `cancelled_order` on the trip into S | That trip is `cancelled_order` (business, OUT-02); the others keep their categories |
| Refueling | LOC-04 (d) gas station answer on S | CLS-14 makes the trip into S `refuel`; the station is learned (LOC-04 a) |
| Personal stop | REV-08 `kept` answer with rule CAN-07 at S's key | Short or long, by (b), as (e) says |

(e) Personal stop. Short: S is passed through. Its trips keep their computed categories and stay
business; the log joins them into one row (LOC-06, OUT-05). Long: the session ends at S's arrival
as at a visit home (SES-02), and every window trip is `personal`, confidence 0.9, evidence CAN-07
with the span, path, line and ratio. A CLS-13 answer on a window trip still wins. Checked before
CLS-14, CLS-12 and CLS-01 to CLS-10. CAN-04 on those trips only records the ratio. The answer
applies to the stop it matches (REV-08's match) while that stop holds no order event; otherwise it
does nothing and stays listed with Undo (REV-08).

(f) Order in hand at S's arrival (Q3, open). A short window is passed through (the same under
every option). A long one keeps its item open with the note "waiting for Kirill's decision on a
personal stop with an order in hand", whatever the answer.

(g) A and B under 100 m apart with a path over 1.1 km (Q5, open). A "Personal stop" answer keeps
the item open with the note "waiting for Kirill's decision on a loop out and back".

**CAN-01, CAN-02 (changed).** They do not apply to a stop in CAN-07 (a), answered or not: one
question per stop. They stay for other stops in a session.

**CAN-05 (reading).** A stop in CAN-07 (a) gets CAN-07's item, not CAN-05's.

**CAN-04 (reading).** A trip made `personal` by CAN-07 (e) only records the ratio.

**SES-02 (clause added).** A long personal stop (CAN-07 e) breaks the orders at its arrival, as a
visit home does, with no order in hand (Q3).

**CLS order and table (reading).** CAN-07 (e) is checked after CLS-13 and before CLS-14.
`personal` also means "a trip in the window of a long personal stop".

**LOC-04 (e) (reading).** CAN-07 offers the gas station answer itself, so a stop in CAN-07 (a)
gets no separate combined item.

**LOC-06 (changed).** See 5.3. "Stop during DoorDash deliveries" is gone.

**OUT-05 (changed).** A row can hold several trips joined through short personal stops (5.3).

**REV-05, REV-06, REV-08, STO-02 (readings).** The CAN-07 offers above; CAN-07 is excluded from
bulk approve; a `kept` answer with rule CAN-07 means "Personal stop" and changes miles, so it is
read by CAN-07 and SES-02 as well as by the last step; no new answer kind.

## 4. Data

Core:

- `Stop.personal: 'short' | 'long' | null`, set by classify from CAN-07 (e); null elsewhere.
  Evidence line on the stop, for example "CAN-07: personal stop by your answer; 42 min from the
  delivery at 12:10 to the pickup at 12:52 (under 1 h); 3.1 mi for a straight line of 2.0 mi
  (ratio 1.55, no detour by CAN-04's values): ignored in the IRS log, trips stay business".
- `KEPT_RULES` (src/core/pipeline.ts:32) gains `CAN-07`. CAN-01 and CAN-02 stay in it, so old
  answers stay valid in the vault.
- `LogRow` gains `joined: number[]` (seqs of the later trips in the row; [] for a plain row).
  `Named` loses `unnamed` and gains `flex_customer`.
- `PIPELINE_VERSION` goes up.

Worker: `WorkDayDetail` gains `stopAnswerRows` (seq of a stop to its stored CAN-07 answer and
Undo), on the pattern of `noStopRows` (design 0048).

Vault: nothing new. The three answers are existing kinds with their existing keys. The shape
check of `kept` accepts rule CAN-07 with a position. No migration.

## 5. Algorithm

### 5.1 Pipeline

1. Before sessions: match the `kept` CAN-07 answers to stops. For each matched stop with no order
   event and no order in hand at arrival, compute the window (b). Long ones become SES-02 breaks.
2. Classify as today. After CLS-13, a window trip of a long personal stop is `personal` (e).
3. Stop reviews (pass 8): for each stop in CAN-07 (a) not explained by a gas station answer, a
   `cancelled_order` answer on its trip in, or a matching CAN-07 answer, add the item to the stop
   and to the window trips. CAN-01, CAN-02 and CAN-05 skip these stops.
4. Set `Stop.personal` and the evidence on answered stops.

Cost: one window per stop in (a); each window walks the items between two order events once.
Over a year that is linear in the items.

The stop → trip → stop sequence is never touched: no stop or trip is added, removed or moved.
Joining is done only in the log, on rows.

### 5.2 Review page and day view (REV-05, D-67)

- The queue keeps one CAN-07 item per key and puts it on the stop's row (not the first trip's).
  The window trips' rows say "Answer it on row N", as today.
- Offers, in order: "Cancelled order", "Refueling", "Personal stop". The question and the evidence
  say what "Personal stop" does here, in plain words and miles (OUT-14). Labels are our text; place
  names in the evidence are rendered as text (rule 7).
- After an answer, the stop's row shows it with Undo: "Personal stop: ignored in the IRS log" or
  "Personal stop: dash split here", "Refueling", "Cancelled order". The trip's category control
  also shows a cancelled-order answer, as today.
- "Your answers" lists a `kept` CAN-07 answer as "Personal stop".

### 5.3 The log (LOC-06, OUT-05)

1. Naming skips forward past offer points and short personal stops, recording the first skipped
   stop in `via` (one mechanism, as for offer points today).
2. A row whose trip ends at a short personal stop is joined with the row of the next drive trip,
   when that trip is also a row of the same year. Repeat while the end is such a stop. The joined
   row has the first trip's seq, date and week, and the last trip's destination, category, clause
   and purpose ("one trip to the next point"). Miles are the sum of unrounded miles.
3. Destination order, first match wins, on the stop E after the skips: `refuel` → "Gas station";
   pickup → store; delivery → "DoorDash customer"; `cancelled_order` → the nearest venue's store,
   else "DoorDash store" (Q4); home → "Home"; labeled place → the label; `flex` → "Amazon Flex
   customer"; otherwise skip E as in step 1 and go on. Only a `delivery` trip into a stop
   answered "Refueling" reaches this (CLS-14 needs no order in hand): it reads as a delivery with
   a gas stop on the way. CAN-07 (c) holds every other such trip; a test checks it.
4. Totals: unchanged. The total is still the sum of the report's refs; weeks sum rows; categories
   are the report's own figures, so a joined row's first part still counts under its own category
   there.

## 6. Edge cases

- Two unexplained stops in one window: two items, same window. A long personal answer on one ends
  the session there, so the other is no longer in a session and is not asked. A short one leaves
  the other asked; when both are short personal, the three trips are one row.
- Short personal, but the next trip is still in review: no join yet; the row is named by the next
  point. It joins when that item closes.
- A join across New Year: each year's log holds its own trips; no join, named by the next point.
- The window changes after an import (a new order event, better distances): short and long are
  recomputed; the evidence shows the numbers used. The answer itself never changes (D-47).
- The stop moves more than 2 min or 200 m: the answer no longer matches, the item comes back, the
  old answer stays listed with Undo (REV-08).
- Old CAN-01 or CAN-02 "Leave as computed" answers on such stops now resolve nothing; the stop is
  asked again with CAN-07. They stay listed with Undo.
- Refueling with an order in hand on the trip in: CLS-14 does not apply, the trip keeps
  `delivery`, and the log names it by the next point (5.3 step 3).
- A waiting spot between orders: today only "Personal stop" fits (Q2).
- A and B under 100 m apart (a loop out and back): CAN-04 sees no detour (Q5). Until Q5 is
  answered, a personal answer there with a path over 1.1 km keeps the item open with the note.

## 7. Test plan

Synthetic, in-test items as tests/report.test.ts builds them, plus one fixture file
tests/fixtures/synthetic/CAN-07-unexplained-stop.json with these days:

- `short`: delivery D1 12:00 at A, stop S 12:10-12:20, pickup P2 12:40 at B; 40 min, ratio 1.3.
- `long-time`: the same with P2 at 13:15 (75 min).
- `long-detour`: 40 min, path 6 km, line 1 km.
- `in-hand`: P1 before S, D1 after S, 75 min.
- `two-stops`: S1 and S2 between D1 and P2.
- `new-year`: S at 23:55 on Dec 31.

Main path: `short` with no answer: the item is on S and both trips; neither trip is in the log
or the business figure; both are in `inReview`. With "Personal stop": no item, categories
unchanged, `Stop.personal` is `short`, one log row with P2's store, purpose "Drive to DoorDash
pickup", miles the sum, `joined` set; log total equals the report's business miles.

Critical failure path: `long-time` and `long-detour` with "Personal stop": two sessions, both
trips `personal` with CAN-07 evidence, no row; a CLS-13 answer on one trip still wins. The answer
with its start moved 3 min: the item comes back.

Also: "Cancelled order" with and without a registry venue (store, "DoorDash store"); "Refueling"
(`refuel`, "Gas station", station learned); saving one answer removes the other two; `in-hand`
long keeps the item with Q3's note, short is passed; `two-stops`; `new-year`; SEG-01 invariant
holds in every case; CAN-01 and CAN-02 do not fire on these stops and still fire on a stop
reached on foot; no row's destination is "Stop during DoorDash deliveries"; vault shape check
accepts `kept` CAN-07.

Golden impact (no answers in golden runs): categories and distances do not change. CAN-01 and
CAN-02 items on these stops become CAN-07 items, and their window trips leave the business figure
until answered. A scout run should count, per golden week: CAN-07 items, how many are short with
no detour (Q1), with an order in hand (Q3), and with A and B under 100 m apart (Q5).

## 8. Open questions

Until answered, the implementation follows the interim column; PRs say `Refs #203`.

| Q | Question | Options | Recommendation | Interim |
| --- | --- | --- | --- | --- |
| Q1 | Ask about every unexplained stop, or only when the answer can change miles? | (a) Every one (the issue's wording). (b) Only long windows; a short one is passed through with no question (evidence CAN-07, "no answer, under 1 h, no detour"), and its row still offers the three answers. | (b): in a short window every answer keeps the miles business, so the question only renames rows; Kirill's "or it is not a stop at all" fits; far fewer items. | (a) |
| Q2 | A waiting spot between orders: is there a fourth answer? | (a) No; the user answers "Personal stop" (a wait of 1 h or more then makes the window personal). (b) "Waiting for the next order": the trips stay business and the stop is passed through, whatever the span. | (b): driving between orders while working is business, and today such trips are `between_orders` up to 180 min (CLS-04). | (a) |
| Q3 | A personal stop with an order in hand, long window: D-26 says every drive with an order in hand is business. | (a) D-26 wins: always passed through. (b) Kirill's split wins: the window is personal. (c) As D-26's detour home: the trips stay `delivery` and go to review only when there is a CAN-04 detour; time alone does not matter. | (c): the same rule as a detour home with an order in hand (CLS-03). | item stays open with the note |
| Q4 | Free-text comment, and the destination of a cancelled order at a place with no known store. | (a) One-tap only; destination "DoorDash store" (the geocoder later adds the city; placing the store by hand, #231, gives its name). (b) One-tap plus an optional note shown in the app only. (c) The note names the store in the log (text only, CSV-neutralized). | (a): every answer already says what the stop was; no log text depends on typed text. | (a) |
| Q5 | CAN-04's detour test needs a straight line of at least 100 m. A loop out and back to the same spot is then never a detour. | (a) As CAN-04: no detour; only the 1 h decides. (b) A line under 100 m counts as 100 m, so a path over 1.1 km is a detour. | (b): otherwise a 10 km personal loop in 45 min stays business. | a personal answer on such a window (path over 1.1 km) keeps the item open with the note |

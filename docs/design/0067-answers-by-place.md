# 0067. Answers about Google drives next to the camera's record

Issue #404 (spec). Rules: SEG-12, SEG-13 (b) and (d), REV-07 (b) and (c), REV-05; new rule SEG-17.
Decisions reviewed: D-90 to D-102. Builds on designs 0007 and 0019.

**Status: accepted** (Kirill, 2026-12-23, D-103): option (a) for all six questions of section 8.
RULES.md and the code change with the four steps of section 6 (#406 to #409).

## 1. Context

The user can say about a Google drive "my car", "a taxi" or "another vehicle" (SEG-12). The rules
for what such an answer does have grown with every bug: each fix described one more layout of two
overlapping drives, and the next layout became the next bug (#375 led to #385, #367 to #397, #368
to #400, #401 and #402). SEG-12 and SEG-13 now have about 2,500 words each.

Two things cause this:

- **The rules are written per pair of drives.** Whether the two overlap, reach a recorded drive,
  open a silence or cross the edge of the record gives far more combinations than can be listed.
- **The same situation has different outcomes.** A taxi answer alone makes the car's move wait
  (D-97). Add an own-car answer that contradicts it, and the move counts (D-99). A recorded drive
  under two answers that differ is a taxi in D-93 and the car's in D-92.

Real data (#395): 9,169 Google drives, none overlapping. With no saved answers SEG-12 asks about 8
drives, 6 mi in all. So the rules here should be short and safe, not exact in every layout.

v1 had no such answers (design 0019, section 1), so LEGACY_MAP.md does not change.

## 2. Goal and non-goals

Goal: decide by **place**, not by pair of drives. The camera cuts time into five kinds of place; in
each place the answers give one of four results. One table replaces the exceptions.

Non-goals: how a silence's drive is measured and joined when no answer is involved (SEG-13 a, c, e
and most of d); which drives SEG-12 asks about first; category and vehicle answers (REV-07 a,
VEH-03); #338, #340, #341, #342; the meaning of P0 to P2.

## 3. The principles

1. **The camera says whether the car moved. An answer says whether a Google drive was the car.**
2. **Sharing time.** Two drives share time when they overlap by more than 2 min. A drive has a say in
   a place when it covers more than 2 min of it, or more than half of the place or of the drive, whichever
   is shorter. Of two answered drives
   that overlap by less, the later starts where the earlier ends and both answers apply.
3. **Answers that differ about drives that share time settle nothing.** Neither applies, both are
   asked about, and what they cover counts no miles until they agree. A recorded drive that only one
   of the two reaches is the exception: it follows that one's answer, by principle 5.
4. **A drive with no answer waits where it shares time with a taxi drive**, and is asked about. This
   never makes a recorded drive wait. ("Taxi" here means "a taxi" or "another vehicle".)
5. **A recorded drive follows the taxi answers when they cover half of it or more, together.**
   Otherwise it is the car's. "A taxi" against "another vehicle" never makes it wait: both mean that it
   was not the car, and the app only asks which.
6. **Miles count once.** An own-car drive and every move it reaches, by any length, are one trip.
   Overlapping drives with the same answer are one trip. (As now: #304, #348.) Where the move waits or
   is a taxi, the own-car drive has only its time and distance outside the move. The 2 min of
   principle 2 only decide whether an answer has a say, never how miles are measured.
7. **Nothing is dropped silently (D-47).** Each answer that is not applied, and each drive with no
   answer that does not count because of an answer, has one item: on its waiting trip, else on the
   nearest stop, never on a trip that counts, except REV-07's own item on a recorded drive. One
   exception, from D-100: a taxi answer that own-car answers outweigh on a recorded drive is named in
   that trip's evidence, with no item.

### The table

| Place | No answer | My car | Taxi or other | Answers differ |
| --- | --- | --- | --- | --- |
| **Recorded drive** | the car's | the car's | half or more: taxi, REV-07 item. Less: the car's, REV-07 item unless own-car answers cover more | **waits** if both drives reach it |
| **Recorded standing** | stop, asked | the drive counts, REV-07 item | taxi trip | stop, both asked |
| **Silence, the car did not move** | stop, asked from 0.5 mi | the drive counts | stop | stop, both asked |
| **Silence, the car moved** (the move) | the car's, SEG-13 | the car's | **waits**, asked | **waits**, both asked |
| **Outside the record** | Google's drive; at the edge it waits, asked | the car's | taxi trip | waits, both asked |

"Waits" means: the trip is visible, counts in no total and has a question (as SEG-12 a now).

### Notes on the cells

- **The move** is decided once per way: the whole silence, or with Google stops in it the way
  to the first stop and the way from the last one (D-102).
- An undisputed answer about the move itself (both ends within 2 min) settles it.
- A move whose only recorded neighbors are drives that are a taxi is part of that taxi trip
  (SEG-13 c, as now). REV-07 already asks about it.
- Where another Google drive in the silence is the car's and shares no time with the taxi drive, Google's
  drives are kept and nothing waits (D-102, as now).
- Recorded standing under a drive that reaches a recorded drive stays a stop, as now. Only the
  standing between the last (or first) recorded drive and the edge of the record belongs to a drive that goes on
  past that edge, as now (SEG-12 a).
- "Outside the record" is one place: a drive with no answer that shares time with a taxi there waits with all
  its time outside the record, as D-96 does now. A taxi drive inside the record does not make that time wait.
- Drives with no answer that continue into a recorded drive still extend it over an open silence (SEG-13 b),
  unless they wait by principle 4 or answers in that silence differ (Q5). A taxi drive extends only a
  recorded drive that is a taxi.

### Proposed rule text

**SEG-17, answers about Google drives next to the camera's record:** the seven principles, the table and
the notes above. SEG-12 keeps when the app asks and how an answer finds its drive. SEG-13 keeps its
geometry and refers to SEG-17 for "the car's", "taxi" and "waits". REV-07 (b) and (c) keep the item
and its facts, and refer to SEG-17 for when a taxi answer applies.

## 4. Decisions D-90 to D-102 under the principles

| Decision | About | Under the principles |
| --- | --- | --- |
| D-90 | answers differ, car standing | Follows (3). **Narrowed** to more than 2 min, as Kirill decided in #351. |
| D-91 | the same at the edge | Follows (3) outside recorded drives. **Changes** "inside it the camera's record stays as it is" for a recorded drive that the taxi drive reaches (Q1, Q6). |
| D-92 | the same outside the record | Follows (3). **Changes** its reading "a recorded drive stays the car's" in the same way (Q1, Q6). |
| D-93 | both reach a recorded drive | Follows (3). No miles, as now; **shown** as waiting, not as a taxi (Q1). |
| D-94 | no answer beside a taxi, silence, no move | Follows (4). **Changes** the reading that other drives in the silence still count next to answers that differ (Q5). |
| D-95 | taxi over the smaller part of a recorded drive | Follows (5). **Extended** to drives inside the record; a drive covered exactly half becomes a taxi (Q4). |
| D-96 | no answer beside a taxi, no record | Follows (4), except 2 min or less (Q3). |
| D-97 | taxi over a move between two recorded drives | Follows (table). |
| D-98 | taxi over drive and standing, own car over the standing | Follows (3 and its exception). **Narrowed** to more than 2 min (Q3). |
| D-99 | taxi and own car over a move | **Changes**: the move waits instead of counting in review (Q1). The same for Kirill's answer A in #350. |
| D-100 | the larger answer decides | Follows (5). **Changes** where the taxi answers are the larger side but cover less than half: the drive stays the car's, with an item (Q4). |
| D-101 | 2 min or less is no overlap | Follows (2). **Changes** its reading that time shared off a recorded drive counts at any length (Q3). |
| D-102 | taxi over a move beside the car's recorded drive | Follows (table), now also between two stops (Q2). |

## 5. The open bugs

| Bug | Result |
| --- | --- |
| #350 answers differ inside a move | Settled by the table: the move waits, both asked (Q1). |
| #351 two true answers that share seconds | Settled by (2), as Kirill decided. |
| #356 no question under an answered edge drive | Settled by (7). In its second case the taxi answer already applies on today's code (since D-96). |
| #400 taxi over a move between two stops | Settled by the table (Q2). |
| #401 seconds of a taxi hold a move | Settled by (2) (Q3). The taxi answer is then only named in evidence, as own-car answers outweigh it (7). |
| #402 the items say the move counts, but it waits | Settled: the move waits, and the text says so (Q1). |
| #352 a drive with miles and no time | Not settled by a principle, and the cause is not known. Re-run both days after step 3 of section 6; if the fault is still there, the issue stays open. |

## 6. Code and plan

What goes away in src/core/segment.ts, about 1,750 lines today:

- `outsideDisputes` and its five sets (`onRun`, `bothOnRun`, `where`, `standing`, `moves`), its loop
  for third drives, and the second search for answers that differ inside each range;
- `toldOf`, `outweighed`, `clashes`, `partsOf`, `covered`, `ownOver` and `used`;
- `disputedMove`, `taxiMove`, `holds` and `takes` in `stitch`, and the cut parts of an opened silence
  (`cut`, `cutOffParts`);
- two of the four texts of `disputeReview`.

What must survive: the own-car stretch that takes in a moved silence (#304, #306) and the joining of
drives with the same answer (#348), which keep miles from counting twice (6).

What replaces it: one pure function that takes the places, the Google drives and the answers and gives
each place its result, and each drive "applies", "differs" or "waits". The builder reads the result and
decides nothing about answers itself. No stored data changes; answers stay as they are.

Four PRs. Each updates RULES.md and its tests, and keeps the timeline valid (SEG-01):

1. **Drives.** Principles 2 to 4 and 6 for standing, silences without a move and time outside the record.
   Closes #351.
2. **Recorded drives.** Principle 5 and "waits".
3. **Moves.** The table's row for the move. Closes #350, #400, #401, #402; re-checks #352.
4. **Items and text.** Principle 7 in one place; SEG-12, SEG-13 and REV-07 shortened. Closes #356.

The steps are #406, #407, #408 and #409, in this order.

## 7. What changes, and how it was checked

**Method.** A throwaway script (not committed) applied the table, with the recommended options, to
every synthetic case with a drive answer in the SEG-12 and REV-07 camera fixtures, and to the open
bugs. It compared the result with today's code every half minute. It models places, not the whole
builder (traffic halts and joins over standing are simplified), so the PRs must confirm each case.

**Result.** 234 existing cases: 171 the same, 63 different in some part.

- In 27, car miles are left out, or more of them, until the user answers. Most are Q1, Q5 and Q6.
- In 10, more car time counts somewhere: overlaps of 2 min or less (Q3) and recorded drives a taxi answer
  covers less than half of (Q4). The latter have an item, which keeps them out of the IRS log until it
  is closed (OUT-05).
- In 26, no car miles are involved: a trip waits instead of being a taxi, or the like.

About ten differences are only the script's simplifications (standing next to an edge, a traffic halt, the last
minute or two of a drive). The changes of rules are in the next table.

**Closed bugs.**

| Bugs | Under the principles |
| --- | --- |
| #306, #344, #348, #361, #368, #376, #377, #382, #383 | Same result. |
| #304 | Same, except a 2 min silence with a 300 m move under a taxi drive: it waits (Q2). A taxi drive over standing that reaches 4 min into a silence becomes a visible taxi trip; today the answer is dropped without an item. No car miles. |
| #345, #349 | Same where the car stood. A move under answers that differ waits (Q1); drives that share 2 min both apply (Q3). In one #349 case a recorded drive that only the taxi drive reaches becomes a taxi with an item (Q6). |
| #355 | Same, except a recorded drive that only the taxi drive reaches: a taxi with an item, not the car's (Q6). |
| #358 | The longer drive and the shorter one with a different answer share time, so both are asked about; before, both applied. A recorded drive that both reach waits; one that only the own-car drive reaches stays the car's. |
| #360 | Same, except one case where the own-car drive also covers a taxi drive over standing: its time in the silence no longer counts (3). |
| #364, #366, #367, #397 | The recorded drive still counts no miles where both drives reach it; it waits instead of being a taxi (Q1). In one #364 case the own-car time in a silence no longer counts either (3). In one #366 case two taxi answers cover more than half together: a taxi, not the car's (Q4). |
| #346, #385 | Another drive in the same silence, answered "my car" or not answered, waits with the answers that differ (Q5). In two #385 cases a recorded drive that only the taxi drive reaches becomes a taxi with an item (Q6). |
| #370, #386 | A taxi answer over less than half of a recorded drive leaves it the car's, with an item (Q4). In one #370 case a drive with no answer shares 2 min with a taxi and counts (Q3). |
| #373 | Same, except the last 5 min of a silence, which stay a stop instead of a taxi. |
| #375, #384, #393 | The recorded drive and the standing: same miles. The move waits instead of counting (Q1); in two #384 cases the drives share 2 min and both apply (Q3). |

**Full dataset with no saved answers: no miles change.** Every change here needs a taxi
answer; with none, the table's first column and its notes describe what the app does today. This is reasoned,
not measured.
The PRs confirm it with the golden comparison and a total for the full dataset before and after.

**Answers saved in Kirill's browser** are not visible here. A result can change there only near a drive
he answered as a taxi or another vehicle.

**Tests.** One table test: each cell of section 3 once, plus the 2 min and half limits on both sides,
and an own-car drive that reaches a move by 2 min (one trip, principle 6).
The existing cases stay; those named above get new expected values, each with its question's number.
Critical failure path: miles never count twice, and no answer disappears without an item, checked over
all fixture cases.

### Edge cases

- **The answer to a waiting move can itself differ from the taxi answer** when a Google drive of the same
  length lies there. Then both are asked about, and changing or undoing one settles it. The text
  must name the other answer, so that this does not look like the same question twice.
- **A third drive.** Any drive whose answer differs from another's is in principle 3 by itself; nothing
  spreads from pair to pair.
- **"A taxi" against "another vehicle"** differ too. No miles are at stake, but the answers are asked about.

## 8. Questions (answered by Kirill 2026-12-23: option (a) each)

Each question can be answered on its own; section 3 already holds option (a).

**Q1. Answers differ and the camera shows the car moved. What counts meanwhile?**
- **(a) Recommended:** nothing. The move, or a recorded drive that both drives reach, waits until the
  answers agree. One rule everywhere. Changes D-99, the answer to #350 and readings of D-91 and D-92; in
  D-93 the drive is shown as waiting instead of as a taxi.
- (b) Both count as the car's, in review. Also one rule, but it changes D-93, and miles that may
  be a taxi's count.
- (c) As now: a move counts, a recorded drive counts nothing. Keeps every decision and one exception.

**Q2 (#400). A taxi answer covers a move, and the camera saw the car standing before and after it.**
- **(a) Recommended:** the move waits, as next to a recorded drive (D-97, D-102).
- (b) As now: it counts as the car's, and the item also names the taxi answer.

**Q3 (#401). Is 2 min or less never an overlap, everywhere?** Today it holds for recorded drives (D-101)
and is decided for two answers (#351).
- **(a) Recommended:** yes, also for a taxi that reaches a move by minutes, for a drive with no
  answer beside a taxi (D-94, D-96), and where the car stood (D-98). In #401 the move then counts and the
  taxi answer is only named in the evidence. A silence of 2 min or less can still hold a move, when
  the taxi drive covers more than half of it.
- (b) Only for two answers and for moves; a drive with no answer waits at any overlap.
- (c) No: a move and a drive with no answer wait at any overlap, as now.

**Q4. When does a taxi answer decide a recorded drive?** Today a taxi drive inside the record that covers
3 of 10 min makes the whole drive a taxi, but one that goes on outside the record does not (D-95).
- **(a) Recommended:** when the taxi answers cover half or more, everywhere. Otherwise the drive is
  the car's, with an item, and stays out of the IRS log until the item is closed. No item when own-car
  answers cover more of it (D-100).
- (b) As now, with the two different limits.

**Q5. The camera was off and the car did not move. Two answers in that silence differ, and there is a third
drive there, answered "my car" or not answered.**
- **(a) Recommended:** the whole silence stays a stop until the two agree; the third drive counts after
  that, and the items say so.
- (b) As now: the third drive counts, and the silence is cut into parts around the other two.

**Q6. Two answers differ, at least one of the two drives goes past the edge of the camera's record or lies
outside it, and only the taxi drive reaches a recorded drive and covers half of it or more.** Which answer decides the recorded drive meanwhile?
- **(a) Recommended:** the taxi answer, with its item, as already when they differ over standing (D-98). No miles
  until the user settles it.
- (b) As now (D-91, D-92): the recorded drive stays the car's and its miles count.

# 0076. Fewer questions before the year's log is final

Issue #488. Builds on designs 0057, 0072, 0073. Decisions touched: D-110, D-107 (7), D-52 (1), D-67 (1), D-32.

**Status: answered 2026-12-28 (D-113).** Q1: none of the options; distances come from a road map instead (design 0077, #503). Q2: (b), by date as now.

## 1. Context

Counts are from the full private dataset, with no saved answers. The issue has the table per rule.

| | All years | 2026 |
| --- | ---: | ---: |
| Questions | 2,335 | 1,673 |
| Drives kept out of the IRS log | 1,519 of 13,800 | 1,083 of 9,914 |

Two bulk answers exist today. In 2026 they close 1,419 questions (85%):

- "Accept N suggested answers": 611.
- "Keep the app's distance" (D-110): 808, all DIST-04 with too few route points.

A second run with those answers left exactly 254 questions and 259 drives out of the log, and opened no new question. The 254:

- Distance: 153 on 137 drives (DIST-04 59, DIST-08 37, DIST-06 25, DIST-07 21, SEG-13 11). Each needs its own road check today.
- Other: CAN-07 52, SEG-03 27, SEG-12 8, CAN-05 6, CLS-09 5, CLS-07 2, SEG-06 1.

v1 has no counterpart: it approved items one by one.

## 2. Goal and non-goals

- Goal: fewer questions, and the ones that matter first.
- Not here: hiding a doubtful case, raising confidence without evidence, automatic or bulk road checks (D-22, D-81).

## 3. How good are the doubted distances?

Checked against the dashcam: runs with no dashcam or with parts of it cut out, compared with the same drives fully recorded (start and end within 3 min). Error = (app - truth) / truth.

| Distance | Drives | Median error | Over +5% | Over +20% |
| --- | ---: | ---: | ---: | ---: |
| DIST-07, dashcam missing for part of the drive | 328 | -1 to -2% | 9 | 0 |
| SEG-13, dashcam silent, Timeline points used | 308 | -6 to -8% | 10 | 2 |
| DIST-06, straight line | 10 | all too short | 0 | 0 |
| DIST-08, under 2 mph | 5 | all too short | 0 | 0 |
| DIST-04, too few points (already D-110) | 172 | -17% | 10 | 5 |
| DIST-04, doubtful ratio | 7 | too few to say | - | 1 |
| For scale: accepted today with no question | 2,099 | -6% | 193 | 68 |

What this does not prove:

- The cuts were 12 and 30 minutes. The real DIST-07 questions miss 5 to 109 minutes, and 8 of the 21 miss more than 40. Long gaps are less well tested.
- Matching start and end within 30 s keeps fewer drives: DIST-07 184 drives, 9 over +5%, none over +20%; SEG-13 76, 3 and 2; DIST-04 with too few points 28, 2 and 1; accepted with no question 512, 13 and 4. The doubted distances stay mostly too short, but no longer do better than the accepted ones.
- The three cut runs reuse the same drives, so the samples are not independent.
- DIST-08 has 5 drives and DIST-06 has 10. Their case rests mostly on the rules: a straight line between the right two places cannot be too long, and DIST-08 asks because the distance is probably too short.
- For too few points, design 0057 matched drives more strictly and found none over +5%. This looser check found 10 of 172. "Almost never too long" in today's button text is too strong.

## 4. Proposals

### Q1. One answer for more distance questions

Extend D-110's button to a drive when every open distance question on it is one of: DIST-04 with too few points, DIST-06, DIST-07, DIST-08, SEG-13. Never with a doubtful DIST-04 ratio.

- Closes 106 questions on 90 drives in 2026 (DIST-08 37, DIST-06 25, DIST-07 21, DIST-04 12, SEG-13 11); 116 on 98 in all years.
- 83 of the 90 drives have no other question and leave review. 50 of them are business and enter the 2026 log, so the deduction goes up a little.
- All 21 DIST-07 drives are personal or commute, so the long camera gaps, the least tested, hardly touch the deduction.
- All 25 DIST-06 questions are about straight lines. A DIST-06 distance pieced together from Timeline points could be too long, so it is not included.
- No drive's distance changes. Confidence stays as computed.

Options:

- **(a) Extend the one answer. Recommended.** One mechanism. The user sees the count and miles first, has one Undo, and can still check any drive by road.
- (b) DIST-07 and SEG-13 stand with no question (32 questions); the rest use the one answer. They measure about as well as what is accepted silently now, the comparison D-79 used; which is better depends on how strictly drives are matched. And nobody would look at the long gaps, which are the least tested.
- (c) As now: one road check for each drive.

### Q2. Questions that hold a drive out of the log come first

The Review page shows two groups: questions that keep a drive out of the IRS log, by miles, largest first; then the rest, by date.

After Q1 (a), 148 questions remain in 2026:

- 124 hold a drive out: CAN-07 52, DIST-04 47, SEG-03 17, CLS-09 5, CLS-07 2, SEG-06 1.
- 24 hold none: SEG-03 10, SEG-12 8, CAN-05 6. Unanswered, they add no miles and block nothing. An answer can still add a drive to the log or take one out (a CAN-05 "Personal stop"), and the page says so.

It removes no question and changes no total. "Miles" are the miles of the drives held out, never what a road check might add, which D-32 forbids ranking by. Still, the longest drives would tend to get their road checks first.

Options: **(a) do it, recommended**; (b) as now, all by date; (c) two groups, each by date, which stays furthest from D-32.

## 5. Left to Kirill, or not reopened

- **CAN-07 (52):** 49 different places, so one answer per place saves only 3. A card or Google Pay fuel payment sits on 5, and D-87 says a payment never decides. Passing short stops as business would add miles without evidence.
- **DIST-04 with a doubtful ratio (47):** the check does not support keeping them. Road check, as now.
- **SEG-03, SEG-06:** only the user knows who drove. **SEG-12, CAN-05, CLS-07, CLS-09:** only he knows what happened.
- The assistant (D-86) can already suggest answers where a question has any.
- **EVT-02 (382):** 336 sit between two business drives, so the guessed place changes no business total. **DIST-04 with too few points:** the same button closes them. Hiding either was rejected (D-107, D-110).
- **SEG-07 (200):** only 38 sit between drives of the same kind. The stop does matter, so it must not be hidden.

## 6. Result and limits

With both current bulk answers and Q1 (a), 1,525 of 1,673 questions in 2026 close, and 148 remain.

- Kirill's real list is shorter: the dataset has none of his saved answers.
- The run had one assumed car and no vehicle periods, Flex marks or gas-station lookups, so VEH, FLX and LOC questions are not counted. The data stops before the end of the year.

## 7. How Q1 (a) would work

**Data.** A `kept` answer closes one question by its rule. Today only DIST-04 may carry `meters`. `KEPT_RULES` and the vault file check gain DIST-06, DIST-07, DIST-08 and SEG-13, always with `meters` and without `position`. One row per question, so a drive with two has two rows. An old answer thus never closes a kind of question the user had not seen. No migration; an older app refuses a newer file. `PIPELINE_VERSION` goes up.

**Steps.**

1. `lowDistance` returns all the drive's distance questions when each is in the list above (DIST-06 only when the distance is the straight line), else none. A stale road answer still blocks it.
2. The worker offers a row for each and refuses values no drive offers now.
3. `applyKeptDistances` stays the last step. It matches per rule and closes a question only while the distance reads the same. Its evidence gives that question's own reason, not always "too few points".
4. `isKept` must skip the four new rules, as it skips DIST-04, or it would close them without comparing the distance. `offersOf` (src/worker/queue.ts) must give them no offer, as for DIST-04, or "Accept N suggested answers" would include them. The other places that name DIST-04 alone follow: `low`, `closedLow`, `unused` and the save check in queue.ts, and `isKeptLow` in src/app/itemText.ts.
5. A new answer replaces older ones of the same rule only; otherwise a second save would reopen the drive's other question.
6. Counts and miles on the button, in the confirmation and in "Your answers" are per drive, never twice. The text says: usually too short, sometimes too long.

**Rules and decisions.** DIST-04, 06, 07, 08, SEG-13, REV-05, REV-06, REV-08, STO-02, STO-04. A new decision changes D-110 ("another distance question is never included") and with it the wording of D-107 (7), D-52 (1) and D-67 (1), which made these items wait for a road check.

**Edge cases.**

- Two distance questions, one of them a doubtful ratio: no offer.
- New files change the distance: the question stays open and names the old one (D-47).
- New files add another distance question: the old answer closes only its own; the drive asks again.
- SEG-03 or SEG-06 still open: it asks whether there was a drive, so it stays. DIST-06 comes after "Yes".
- A road answer wins (DIST-09). Undoing it brings the kept distance back.
- The rule filter shows one of two questions: only that one is saved, and the drive stays out of the log.

**Tests.** Main path: a drive with DIST-07 and DIST-08 is out of the log; one answer puts it in with the same miles; Undo takes it out. Failure path: a doubtful ratio, or a changed distance, stays open and a save is refused. Also each new rule alone, never in "Accept N suggested answers"; two saves in a row; the vault file check, with the new forms added to `STO-04-stored-forms.json`. Synthetic fixtures: the existing `DIST-07-partly-covered` and `DIST-08-slow-trip`; two questions on one drive are built inline, as in road.test.ts. Golden: no change, since golden runs hold no answers. Full dataset: 106 questions close in 2026, no row changes miles or category.

**Q2 (a)** needs no pipeline change. The worker uses the log's own test (`clearDrive`, waiting drives included) to say which drives a question holds, and sums their miles once each. Test: both groups, the order, and a CAN-07 question over several drives.

**Follow-up issues, one per accepted proposal:** "One answer for more distance questions" (Q1); "Review page: questions that hold a drive out come first" (Q2).

## 8. Open questions

1. Q1: (a), (b) or (c)? Recommended: (a).
2. Q2: (a), (b) or (c)? Recommended: (a).

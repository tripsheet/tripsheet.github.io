# 0010 — Dashcam importer and clock correction

Issue #68 (refs #50). Decisions D-09, D-19. Rules: SRC-06 (a) to (f), SRC-08, DIST-10
(applied per clock period), SRC-05 (dashcam origin sentence added). No open question (section 8).

## 1. Context

Read 70mai GPS files (docs/spec/SOURCES.md, Dashcam GPS) into fixes with corrected UTC
times. The camera has two wrong clocks: `epoch` (seconds, hours off UTC) and the video clip
name. Both can be reset by a power loss and can drift. SRC-06 corrects them against Google
Timeline, day by day (D-19: dashcam time is corrected to Timeline's, never the reverse).

What v1 did: nothing. v1 had no dashcam; docs/spec/V1_TRACE.md:24 and :26 mark SRC-06 and
SRC-08 as NEW with no v1 code or tests. So no LEGACY_MAP row changes. The only real input
so far is Kirill's first sample (two consecutive files, D-09), described in SOURCES.md.

Downstream, not here: runs (SEG-11), dashcam time (SEG-12), the runs that SRC-07 scores
Timeline conflicts with, and distances (DIST-07) all read this note's clock periods. They
are #69 and later.

## 2. Goal and non-goals

Goal: one pure function reads one file (SRC-06 a, b); a second one combines all files with
the Timeline points into clock periods, each with its offset, status, evidence and fixes
(SRC-06 c to f, DIST-10). A third pure function answers SRC-08's reminder.

Non-goals: runs and stops (#69); vault storage (phase 3): answers come in as a plain array,
like `StretchAnswer` in design 0008; the import screen and the review item's UI; decoding
`f5`–`f9`.

Money impact: none directly. But every dashcam trip's time comes from here, and a wrong
offset would attach orders to the wrong drives. So an unsure period is not used at all
until the user confirms it (SRC-06 e, DIST-07 f).

## 3. Rules

Exact statements are in docs/spec/RULES.md.

- SRC-05 (added): dashcam origin = file id plus line number (`$V02` = line 1). A fix kept
  once by (f) keeps the origin of the copy placed first.
- SRC-06: as written, plus one clarifying sentence naming the details settled in section 5
  (window of (b), the recording stream, days in recording order, where the split goes,
  fine-offset anchors, what an answer holds). No behavior change.
- DIST-10: scope sentence. It runs on each clock period's fixes; votes from fixes it drops
  are discarded.
- SRC-08: inputs sentence (now as epoch ms, the user's time zone; a file covers its first to
  its last fix).

## 4. Data

All in core (`src/core/dashcam.ts`). Times are epoch ms UTC. `epoch` is the camera clock in
seconds, as written in the file.

```ts
interface DashcamOrigin { fileId: string; line: number }              // SRC-05
type DashcamWarningCode =
  | 'DC_NOT_V02'      // file rejected
  | 'DC_BAD_LINES'    // lines skipped by (a), with the count and the first line number
  | 'DC_NO_FIXES';    // file read, no A fix
interface DashcamWarning { code: DashcamWarningCode; text: string; count?: number; origin?: DashcamOrigin }

interface RawFix extends LatLng { epoch: number; clip: number; origin: DashcamOrigin }
// clip: the clip start from the video file name, seconds, read as if UTC (a clock value)

interface DashcamFile {
  fileId: string;
  fixes: RawFix[];      // A fixes kept by (b), line order
  glitches: RawFix[];   // dropped by (b), for the audit trail
  noFixLines: number;   // `V` lines (normal while the GPS starts)
  warnings: DashcamWarning[];
}
type DashcamParse = { ok: true; file: DashcamFile } | { ok: false; warning: DashcamWarning };

interface Fix extends TimedPoint { epoch: number; origin: DashcamOrigin }
// time: corrected ms in a usable period; the clock value (epoch × 1000) otherwise

interface FixKey { epoch: number; lat: number; lng: number }
interface OffsetBin { offsetMs: number; votes: number }
interface DayOffset { atEpoch: number; offsetMs: number; votes: number }
interface ClockPeriod {
  key: FixKey;                         // first fix, SRC-06 (e)
  firstEpoch: number; lastEpoch: number;
  start: number; end: number;          // time of first and last fix
  fixes: Fix[]; droppedFixes: Fix[];   // epoch order; DIST-10 split
  votes: number;
  top: OffsetBin | null; runnerUp: OffsetBin | null;  // runnerUp: best bin not adjacent to top
  winningBinMs: number | null;
  dayOffsets: DayOffset[];             // fine offsets, (d)
  status: 'settled' | 'answer' | 'review';
  reasons: ('no-winner' | 'dropped-fixes')[];   // why review; kept after an answer
  proposalMs: number | null;           // offered in the review item
  confidence: number;                  // 0.95 settled, 1 answer, 0 review
}
interface FileSummary {
  fileId: string; read: number; glitches: number; duplicates: number;
  first: number | null; last: number | null;   // its first and last fix in usable periods
}
interface ClockAnswer extends FixKey { offsetMs: number | null }   // null: confirm computed
interface DashcamFacts { periods: ClockPeriod[]; files: FileSummary[] }

function parseDashcam(fileId: string, text: string): DashcamParse;
function mergeDashcam(files: readonly DashcamFile[],
                      timelinePoints: readonly TimedPoint[],   // kept points of all Timeline files
                      answers: readonly ClockAnswer[]): DashcamFacts;

interface RetentionCheck { remind: boolean; newestFix: number | null; daysWithoutDashcam: string[] }
function checkDashcamRetention(facts: DashcamFacts, activities: readonly Activity[],
                               nowMs: number, timeZone: string): RetentionCheck;   // SRC-08
```

- `fileId` is the SHA-256 of the bytes, computed outside core, as for the other sources.
- Working DB: the facts. Vault (phase 3): answers, keyed to the period's first fix. Raw
  sources: the files.
- A period is usable when its status is `settled` or `answer`. Downstream rules read only
  usable periods; the others stay in the output so the review item can show them.
- Warning text is plain English and never HTML (CLAUDE.md rule 7).

Text, not a stream. Core takes the whole file text. A 63 MB ASCII file is a one-byte string
of the same size in the worker (`File.text()`), and the parser walks it with `indexOf('\n')`,
never `split`, so no array of 700 000 strings exists at once. A streaming parser would save
only the text: every later step, (b)'s hour window, (f) across files and the vote split,
needs all fixes at once anyway. The fixes (objects, roughly 100 to 150 bytes each) are the
real memory cost; if a phone runs short on golden data, they move to typed arrays inside
dashcam.ts without changing any rule.

## 5. Algorithm

### Parse one file (SRC-06 a, b)

1. First line, without a leading BOM or trailing CR: must be exactly `$V02`, else reject
   with `DC_NOT_V02` ("This is not a 70mai GPS file"). Empty text: the same.
2. Each later line, number `n`: drop a trailing CR; blank lines are skipped silently. Split
   on commas. `V` in field 2 with 13 fields: count in `noFixLines`. Otherwise the line is
   read only if it has 13 fields, field 2 is `A`, `epoch` is digits only (a safe integer),
   `lat` and `lng` are finite decimals within ±90 and ±180, and the video name holds
   `YYYYMMDD-HHMMSS` with a valid date and time. Anything else counts as bad; one
   `DC_BAD_LINES` warning per file gives the count and the first bad line.
3. Glitch filter (b). For each fix, `d = epoch − clip` (seconds). Fixes are taken in line
   order, in blocks of 60. A block's median is the lower median of `d` over the 3 600 fixes
   centered on the block (1 770 before it, the block, 1 770 after), clipped to the file; a
   file under 3 600 fixes uses all of them. A fix whose `d` is more than 600 s from its
   block's median goes to `glitches`.
4. No fix read: `DC_NO_FIXES` (still `ok: true`).

"Surrounding hour" is read as an hour of fixes (one per second), in recording order, not as
an hour of either clock: both clocks can jump, line order cannot. Blocks keep the cost at
about 60 steps per fix with quickselect (0.04 billion for a full file), not 3 600.

### Combine files (SRC-06 c to f, DIST-10)

1. Recording stream (f). Order the files by the `epoch` of their first kept fix, longer
   first on a tie (a copy of the growing file is a prefix of the newer copy), then file id.
   Append each file's fixes in line order, skipping a fix whose key (`epoch`, `lat`, `lng`)
   was already given by an earlier-placed file. (f) acts only across files: every line of
   one file is its own fix, even with a repeated key. Glitches of earlier-placed files count
   as given for this test, so the copy placed first decides about every shared fix. Skipped
   fixes count as that file's `duplicates`. The camera's files continue each other, so the
   stream is one recording, and a clock period may continue into the next file (step 4):
   the newest file does not need its own 100 votes.

   Why (f) after (b): the 1% trigger is per file, and line order inside a file is the only
   order neither clock can break. The longer copy has the fuller hour window, so it decides.

2. Days. A day is a maximal run of consecutive stream fixes of one file with the same UTC
   date of `epoch`. After a clock reset that repeats dates, the same date is two days.

3. Votes (c). The previous fix is the one before it in the stream (glitches are already
   gone; across a file boundary, the last fix of the file before). A fix is moving when
   `0 < Δepoch ≤ 5` s and the haversine speed is over 10 m/s. Every 20th moving fix of the
   stream votes. Timeline points are indexed by cell (`floor(lat × 1000)`,
   `floor(lng × 1000)`), each cell's times sorted; a voter looks up its own cell only and
   takes every point within ±12 h of `epoch × 1000`. Each match is one vote,
   `diff = point time − epoch × 1000`, binned to `round(diff / 15 min)`.

4. Periods. A qualifying day has at least 20 votes and a clear top bin: at least 5 times its
   best bin not adjacent to it (the factor of the win test, step 5). A day with no Timeline of
   its own still collects votes from other passes of the same roads within 12 h; they spread
   over many bins, and without this test their top bin is chance and starts false periods
   (measured, section 9). The stream is split in two passes.
   - Without votes. A new period starts at every backward `epoch` step between
     consecutive fixes: copies are already deduplicated, so a clock that goes back was
     reset. It also starts at a file boundary where the later file's first fix is not
     within 10 min after the earlier file's last fix, unless both files have a qualifying
     day (then the vote pass below can see a reset there). These are the resets votes
     cannot see: a side with no Timeline, or a jump of over 12 h, out of the vote window.
     10 min: consecutive files continue each other with a short gap (two minutes in the
     sample; SOURCES.md), 10 min still allows a short power cycle, and a jump under 10 min is
     less than one 15 min bin, which the vote test would call drift anyway.
   - With votes, inside each piece. Each qualifying day's top bin; walking these days in
     stream order, a top bin more than one bin away from the previous such day's is a
     reset. The split goes at the longest forward `epoch` step between the last voting fix
     of the earlier day and the first voting fix of the later day (earliest on a tie).
     Keeping each qualifying day's votes on one side means each side's top bin stays as
     measured. A reset is usually a power loss, so the camera was off: a pause or a jump.

   A piece cut off without votes has no winner, so it goes to review with the neighbor's
   offset as the proposal (step 6), as SRC-06 (e) says for no Timeline overlap.

5. Each period, on its own:
   - fixes sorted by `epoch` (stable), then DIST-10 on them. A constant offset leaves time
     steps and order unchanged, so this equals DIST-10 in corrected-time order. Votes cast
     by fixes DIST-10 dropped are discarded.
   - Bins: top, and the best bin not adjacent to it. A tie for top picks the lower offset.
     The top wins with at least 100 votes and at least 5 × the runner-up.
   - Fine offsets (d), only with a winner. Days in order; the reference is the winning bin.
     A day with at least 20 votes whose unrounded `diff` is within ±15 min of the reference
     gets a `DayOffset`: the lower median of those diffs, anchored at the lower median
     `epoch` of those voters. It becomes the reference. If no day qualifies, the period
     has one anchor from all its votes within ±15 min of the winning bin.
   - Offset at `epoch`: linear between neighboring anchors, constant before the first and
     after the last. `time = epoch × 1000 + offset`, rounded to ms.

6. Status (e), first that applies:
   - an answer whose key is one of the period's fixes (kept or DIST-10 dropped): `answer`,
     confidence 1. `offsetMs` sets a constant offset; `null` means "keep the computed
     offsets" (drift included) and is ignored when the period has no winner. So when the
     user confirms a neighbor's proposal, the UI stores that proposal as `offsetMs`. Two
     answers in one period: the one whose key comes first.
   - a winner, and every file that gave the period fixes dropped at most 1% of its read
     fixes in (b): `settled`, confidence 0.95.
   - otherwise `review`, confidence 0, reasons `no-winner` and/or `dropped-fixes`.

   `proposalMs`: the period's own computed offset (its first anchor) when it has a winner;
   else the offset of the nearest usable period in the stream at its end facing this one
   (the earlier on a tie); else null. Fixes of a `review` period keep their clock time and
   are not used (DIST-07 f, SEG-11, SEG-12).

The review item (REV-05) asks "Is the dashcam clock offset for this period right?", shows
the period's dates, its votes and the proposal, and lets the user confirm or type an
offset. The answer is keyed to the period's first fix; a later import that splits the
period sends the part without that fix back to review, as SRC-06 (e) says.

Why the stop → trip → stop invariant is safe: this note builds no stops or trips. It gives
each usable period fixes in time order, which is what SEG-11 needs to build runs once.

Cost: parse is linear plus the block medians. Votes: one hash lookup and a binary search
per voter. The duplicate test is a hash set of keys holding only the fixes of files whose
`epoch` range overlaps another file's; other files skip the test and add nothing to it.

Numbers, all starting values to check on golden data: 3 600-fix window in blocks of 60,
600 s glitch limit, 1% trigger, 5 s and 10 m/s for moving, every 20th, 0.001° cell, ±12 h,
15 min bins, 20 votes a day, 100 votes and 5× to win, 10 min file-boundary gap,
confidence 0.95.

### SRC-08: retention reminder

`checkDashcamRetention` takes `nowMs` from the UI (core reads no clock) and the user's time
zone. It reads usable periods only (settled or answer): a review period's times are raw
clock values. `newestFix` is the latest fix time of a usable period. `remind` is true when
`nowMs − newestFix > 30 days` (false with no usable fix). A file covers the time from its
first to its last fix in usable periods.
`daysWithoutDashcam`: the local dates of Timeline activities with mode
`IN_PASSENGER_VEHICLE` that start between the first and the newest fix and overlap no file's
cover; sorted, each once. Information only, no review.

## 6. Edge cases

- First line `$V01`, a CSV, or an empty file: rejected. Only `$V02`: `DC_NO_FIXES`.
- `V` lines while the GPS starts: counted, no warning.
- A glitch dated years ahead: far from its block's median, dropped and counted.
- Exactly 1% dropped: not a review (the rule says more than 1%).
- A clock reset that changes `d` by over 10 min: up to 59 fixes in the block that straddles
  it can be judged by the other side's median and dropped. They are counted, so a big
  effect would show as `dropped-fixes`. If one side has under half an hour of fixes, it can
  be dropped whole; same signal.
- Power loss, clock restarts at the same `epoch` values: dates repeat, but days follow the
  stream, and the backward step starts a new period. Within one file, two lines with the
  same `epoch` and position are two fixes; across files, the same key is collapsed by (f)
  (a car parked across a reset that lands in another file: accepted).
- Clock set back years across a file boundary: that file sorts first, and the boundary to
  the older file is a forward jump of years. If both files have a qualifying day, the votes
  split there; if not, the 10 min boundary rule does, and the side without votes goes to
  review.
- A reset at a file boundary where the newer side has no Timeline: split by the boundary
  rule; that side goes to review with the older side's offset proposed.
- Any backward clock step, even one second, starts a period; a tiny one without votes goes
  to review. None in the sample (section 9).
- Not caught: a forward clock jump inside one file where one side has no qualifying day.
  Without votes it looks like an ordinary pause. None in the sample, and catching it by
  pause length would send dozens of ordinary stretches to review (section 9).
- No Timeline overlap at all: no votes, `review`, proposal from the nearest usable period.
- A period with 100 votes spread over days with under 20 each: one anchor from all votes.
- Another pass of the same road within 12 h votes for a wrong bin: these votes spread over
  many bins, and the 5× test keeps them from winning.
- A fix at 0°, 0°: a valid `A` line; DIST-10 drops it when isolated, DIST-07 b drops the
  jump from distance.
- Two copies of the growing file, imported in either order: the same stream.

## 7. Test plan

Fixtures need thousands of fixes, so most are small scenario JSON files that a test helper
(`tests/helpers/dashcamScenario.ts`) expands into dashcam text and Timeline points: a car
driving straight lines at 15 m/s, one fix per second, Timeline points every few seconds on
the same path, with given clock offsets. All in tests/fixtures/synthetic/, invented places.

- `SRC-06-rejected.txt` (`$V01` then one line): `DC_NOT_V02`. Inline: empty text; `$V02`
  only gives `DC_NO_FIXES`.
- `SRC-06-lines.txt`: three good `A` lines, a `V` line, a 12-field line, a decimal `epoch`,
  `lat` 95, a video name without a date, a blank line: 3 fixes, `noFixLines` 1, one
  `DC_BAD_LINES` with count 4 and the first bad line's number; origins are line numbers.
- Main path, `SRC-06-known-offset.json`: `epoch` 8 h behind, video clock 5 h behind, two
  days of driving. One period, winning bin +8 h, `settled`, every fix time within 1 s of
  the scenario's truth.
- `SRC-06-glitch.json`: one hour of driving, 3 fixes dated two years ahead: dropped,
  `glitches` 3, still `settled`. Variant with 2% glitches: `review`, `dropped-fixes`,
  proposal = the computed offset; an answer with `offsetMs: null` makes it `answer` with
  the same times.
- `SRC-06-reset.json`: two days at +8 h, a 10 h pause, two days at +3 h. Two periods split
  in that pause, each `settled`, keys = their first fixes.
- `SRC-06-reset-no-votes.json`: day 1 at +8 h with Timeline; a second file, 5 h later on
  the clock, at +3 h with no Timeline: two periods, the second `review` with day 1's
  offset proposed. Variant: the second file's clock set 7 years back: it sorts first, still
  two periods, the old-clock one in review.
- `SRC-06-reset-repeat.json`: the clock restarts at `epoch` values already used, at other
  places: two periods, no fix collapsed.
- `SRC-06-drift.json`: +8 h on day 1, +8 h 4 min on day 3, no driving with votes on day 2:
  a fix on day 2 gets the linear value; fixes before day 1's anchor keep day 1's offset.
- Critical failure path, `SRC-06-few-votes.json`: a period with 60 votes after a settled
  one: `review`, `no-winner`, fixes kept with clock times, proposal = the settled period's
  last offset. With a matching `ClockAnswer`: `answer`, times = `epoch` + the answer.
  Without Timeline points at all: every period `review`, proposal null.
- `SRC-06-growing-copy.json`: copy A is the first 60% of copy B. `[A, B]` and `[B, A]` give
  the same periods; every fix once, origins from B, A's `duplicates` = its read count.
  Plus two continuing files: one period across both.
- `DIST-10-dashcam.json`: a fix 2 km off the line: in `droppedFixes` with its origin; its
  vote, if any, discarded.
- Win boundary (inline votes): top 100 vs runner-up 20 wins; vs 21 does not; 99 vs 0 does
  not. Day with 19 votes gives no reset. A day with 20 votes against 5 in a bin not
  adjacent to its top gives no reset; against 4 it does; votes spread evenly over five bins
  give none.
- `SRC-08-retention.json`: newest usable fix 31 days before `nowMs`: remind; 30 days: not;
  a later fix in a review period changes nothing. A drive
  on a day in a gap between two files is listed; a drive before the first fix is not.

Golden: p01 and p02 have no dashcam, so no change. On Kirill's sample files (private
fixtures repository) check: one period per file pair with offset +8 h and no review, a few
dozen glitches per file, the share of 20th fixes that vote, and the starting values above.

## 8. Open questions

None for Kirill. SRC-06 and SRC-08 fix the behavior. This note settles reading details:
the window of (b), the recording stream across files, days in stream order, the split
point and the splits votes cannot make (backward steps, gapped file boundaries), fine-offset
anchors, and that confirming a proposal keeps the computed drift.

## 9. Measured on the sample (issue #78)

Kirill's two consecutive files (private fixtures repository, about 1.4 million fixes, 86 UTC
days of `epoch`) against his Timeline export. Counts only.

- Before the clear-top-bin test of step 4: three periods. 71 days had at least 20 votes; 70 of
  them had a top bin at least 5.1 times their best non-adjacent bin, all at +8 h. One day had
  28 votes with a four-way tie of 4 votes at +9 h and later bins: Timeline has no point in
  that day's span, so all its votes came from other passes. Its top bin counted as a reset on
  both sides, and the day (7 350 fixes, 11 h) went to review. With the test: one period, +8 h,
  settled, 3 422 votes, top bin 2 140 against 81, 64 fine offsets, no review.
- Point 1, forward jumps inside a file: none. Of the forward pauses within one file (386 over
  10 min, 202 over 1 h, 133 over 6 h, 13 over 12 h), every one with at least 20 votes on both
  sides whose top bins differ by more than one bin touches a no-Timeline stretch like the day
  above; elsewhere the bin stays. `epoch` minus the video clock shifts by more than 60 s at one
  pause only, by under 3 min (the video clock; the fine offsets around it stay within ±10 s).
  Sending a stretch with no qualifying day after a pause over a set limit to review would have
  sent 63 stretches (over 6 h) or 130 (over 1 h) to review for no jump. Kept as is.
- Point 2, backward `epoch` steps: none in either file (after the glitch filter: 46 and 12
  glitches), and no repeated `epoch`. Kept as is.
- Point 3, days cut at the file boundary: one boundary, 119 s between the files. Its UTC day
  is split 15 / 25 votes (12 / 18 within 15 min of the bin), so the first half gets no fine
  offset. Fine offsets of the halves and of the whole day differ by at most 8 s (0, -8 and
  -3 s from +8 h), within the day-to-day spread of the neighboring days (-10 to +8 s). Kept as
  is: per-file days throughout.
- Margin: the lowest clear day scored 5.1 against the factor 5. A real reset day that also
  collects other passes' votes and scores just under 5 is skipped: if it is the only voting
  day after the reset, its fixes keep the old offset and stay settled. Watch the lowest
  score on new dashcam data; if a real day falls below 5, send a day with at least 20 votes
  that fails the test only narrowly to review instead of skipping it.

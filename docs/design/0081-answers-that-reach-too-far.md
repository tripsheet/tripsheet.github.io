# 0081. Answers that reach too far: absorbed drives, vehicles, parts and the other car

Issue #487, points 2, 10, 12, 15 and 16. Rules: SEG-18, SEG-05, VEH-03 (a), DIST-09, LOC-08. Builds on designs 0074 and 0080.

**Status: accepted** (Kirill asked for the issue on 2026-12-29; none of it changes a decision).

## Context

Five leftovers of merged PRs, known only from invented data. In each, an answer reached something the user was not asked about.

## Decision

- **Point 12 (SEG-18, SEG-05).** On a detour on foot with a short drive absorbed on it, "Yes" made the whole missing way a drive, and the next drive
  still carried the absorbed meters: counted twice, up to 500 m. The whole way holds them, as the drive of a dashcam silence does (issue #307), so
  "Yes" takes them off the stops between, and the question names the net addition. Where "Yes" is only about the movement itself, the absorbed drive
  lies outside it and is still counted. The meters are taken off in `finish`, once the shares of split drives are known, and never more than the way itself, and not while the way waits for a file answer (SRC-07) and counts nowhere.
- **Point 2 (VEH-03 a).** "The later answer wins, but gives way to an earlier one inside it" was applied against the best answer so far. With three
  partly overlapping answers the result depended on the one in the middle. Now an answer that gives way to any earlier one is out, and the latest of the
  rest wins, which is what the rule says. A deleted vehicle is asked about exactly when its answer would win, so the reply decides that drive.
- **Point 15 (DIST-09).** A road distance is matched by the test CLS-13 uses (`answerMatches`): one that starts or ends at an offer inside the
  drive is about a part. Once the split is gone it asks as any answer that no longer fits.
- **Point 10 (LOC-08).** Undo of a waiting "None of these" leaves the waiting "No" on stops of another vehicle.
- **Point 16 (DIST-09, SEG-05).** A road distance accepted before "Yes" kept the absorbed meters, and one accepted after it lacked them once the "Yes"
  was undone. The answer now stores the carry it was accepted with (`carry`). Whether the meters moved since is told by comparing the carry as it is
  without the road map and without a road distance on the drive before: the map alone never changes an accepted distance (design 0079), and that road
  distance has its own correction (issue #507). If they moved, the accepted distance changes by the real carry now less the stored one, so meters the
  drive before holds by the map are not added again. It also holds when another "Yes" on the way takes the carry over. An answer
  saved before this has no `carry` and stays as it was: Kirill has only test answers so far, so nothing is converted.

## Not changed

- Point 3 (two walks beside a taxi) is the accepted limit of design 0074, section 7: too low, never too high.
- Points 6, 7, 8, 9, 11, 13 and 14 change no miles. They stay in the issue.

- When the only later drive waits for a file answer, the question subtracts the absorbed meters though "Yes" adds the whole way. The miles are right.
- `roadReaches` knows only paired offers. If an offer loses its order later, the carry can be left out for a road distance that no longer applies: too low.

## Consequences

- Only results with such answers change. The private dataset holds no saved answers, so it cannot show them.

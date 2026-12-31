# 0086. Detours of the road map around a guessed stop

Issue #565. Rules: DIST-12, DIST-04, REV-06. Decision: D-128 (Kirill, 2026-12-30). Builds on designs 0077 and 0079.

**Status: accepted.**

## Context

EVT-02 places a stop between two recorded points by guess, and the point can lie on no road. The road map measures the drives around it from the nearest road,
and the roads found on the two sides can be far apart by road. One such drive had over 20 times Google's distance and asked nothing.

The map is not always the one that is wrong: Google's share of a longer drive can be far too short, and then the recorded points show the detour.

## Decision

1. **A detour:** the map's way is at least 3 times the distance without the map and at least 0.25 mi longer (Kirill's limit).
2. **Do the recorded points show it?** Measure the path through the known places: the recorded points and the drive's stops, but not a stop placed by guess. The
   points show the detour when that path is nearer to the map's way than to the distance without the map, by ratio (path / without > map / path).
3. **Shown:** the map's distance stays, no question.
4. **Not shown:** the drive keeps the distance without the map and asks (rule DIST-12). "Keep D" is the suggested answer. A road check settles it too,
   and is the only answer where DIST-08, or DIST-04 with the ratio in doubt, asks as well. Where DIST-04 asks only for too few points, "Keep D" closes both, never in bulk.
5. **The other drive at its guessed stop** keeps the distance without the map too, without a question: both sides start from the same wrong place.

The stops are marked in one pass before the drives are measured, because the drive before a guessed stop is measured first and SEG-05 hands meters on from it.

## Details

- No guessed stop at either end: 1 to 4 hold too. The real data has no such drive that the points do not show.
- A stop moved to its store's center (VEN-03) is no guess.
- A drive of unknown route falls back as well, but DIST-06 already asks about its distance: one question, not two. A drive that waits for SEG-12 or SRC-07 asks that first.
- SEG-18's missing way is left out: it has no recorded points of its own, and DIST-06 asks about it.
- EVT-08 decides without the map, so this question stops no split; both parts carry it, it is shown once, and one answer keeps both.
- The answer is a `kept` DIST-04 answer whose `closes` names DIST-12: the distance without the map was kept although the map finds a detour. One given before the map
  has no `closes`, so it never closes a question the user did not see.

## Not chosen

- **Always Google's distance next to a guessed stop.** It would lose real miles on 4 of the 13 drives at the limit in 2026.
- **At least half of the map's way as the test.** One real drive lies almost exactly at half. With the ratio test the nearest drives on the two sides are well apart.
- **Counting the legs to a guessed stop as recorded.** The guess would then support itself.

## Measured

Full real dataset, all years: 21 drives lose the map's distance, 10 of them ask. In 2026: 19 and 9; the 4 drives whose points show the detour keep the map's distance.
Without a map nothing changes.

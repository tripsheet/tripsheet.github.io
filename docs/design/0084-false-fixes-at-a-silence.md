# 0084. False dashcam fixes next to a silence

Issue #563. Rules: DIST-10 (new part), DIST-08 (too fast), SEG-13. Decision: D-125 (Kirill, 2026-12-30). Builds on designs 0010 and 0014.

**Status: accepted.**

## Context

When the camera wakes up or is about to go silent, it can record a few fixes kilometers from the car. The step across the silence takes minutes, so it looks slow, and
DIST-10's tests, which need two fast steps, miss it. The false fix became a run, a stop or an end of a silence that the car "moved across".

## Decision

- **Drop at import, in DIST-10**, so every later rule sees clean fixes and nothing is repaired afterwards.
- **The place decides, not the speed alone.** A short group of fixes cut off from the rest by an impossible jump is trusted only when it is where the camera
  reliably saw the car before or after. With no impossible jump, the car must be back at its old place, by a step over 25 m/s.
- **A drive over 80 mph asks (DIST-08).** The same question, answers and road map check as a drive that is too slow. A drive measured by the dashcam
  alone has no road check and no "keep the distance", so its question has no answer about the distance yet (asked in issue #563; no real drive is left with it).
- **An offer's split never adds that question** (D-45): otherwise EVT-08 gives the split up, and an accepted part of a commute loses its category.

## Not chosen

- **A speed test alone.** One real false fix has over 2 minutes to the next good one, about 31 m/s.
- **Asking Google's points which side is right.** They are minutes apart, and votes for the clock offset are cast before that.
- **A lower speed than 25 m/s for the way back.** It would also take a quick real trip out and back.

## Measured

Full real dataset: about 80 fixes more are dropped, all in short groups next to a silence or inside a chain of jumps. Every changed row is one of those, or a drive that now
asks because it is too fast (2 drives, with the road map).

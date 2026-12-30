# 0083. A drive that came back to its own start or end

Issue #558. Rules: SEG-11 (new clause d), CAN-07 (new part i), LOC-06. Decision: D-124 (Kirill, 2026-12-30). Builds on designs 0007 and 0050.

**Status: accepted.**

## Context

A customer called while the driver was on the way to the next store, so he went back, handed the order over and drove to the store again. The car stood at both
places for about a minute. SEG-11 ends a run only at a pause of 3 min (1 min at a Google visit or an order event), so the app showed one drive with three times the miles.

## Decision

- **Split only where the camera saw the car stand at the drive's own start or end** (SEG-11 d). Those two places are stops already (an end
  of the camera's record in the middle of a drive does not count), so a standstill there after being away means that the car was there twice. The total miles do not change.
- **Built once.** `findRuns` cuts the run, so stops, distances and orders follow as for any other stop; nothing is repaired later. A halt of 3 to 5 min there is no traffic halt.
- **CAN-07 asks as for any unexplained stop.** The question says that the car came back. "Waiting for the next order" becomes "Waiting for an order, or went back for one", one
  text everywhere, stored as before, so no saved answer changes.
- **The IRS log keeps the drives apart.** It joins drives at a passed-through stop (D-72 (3)), which would bring the tripled row back. The same holds for stops long enough to need no split (a 6 min
  handover, or one with a Google visit): the log never makes a row that is at one place twice. The destination is the name of the stop with an order at that place.

## Not chosen

- **Any standstill before driving back the same way.** On the real dataset it also caught traffic lights.
- **Splitting where the road is covered twice, without a standstill.** About 20 drives turn around on the way (a missed turn, an order offer). There is no stop to show, and inventing one would put a false record in a tax document. CAN-04 covers large detours.
- **Drives without the camera.** Timeline points are a minute or more apart.

## Measured

Full real dataset, about 2,550 recorded drives: the clause splits one drive, the reported one, into three.

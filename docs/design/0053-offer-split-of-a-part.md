# 0053. An offer inside a drive that is part of a longer Google activity

Issue #252 (spec). Found in the golden check of #205. Kirill, 2026-12-18: this drive should split at
the text like any other first offer. Builds on designs 0014 (trip distances, DIST-05) and 0018
(offers, EVT-08). Rules: EVT-08 b, DIST-05, CLS-15.

## Problem

EVT-08 b places offers after the timeline is final. Final trips are plain `Trip`s: the DIST-05
parent (`WTrip.whole`, the trip before its first split) is gone. When the trip holding the offer is
itself a part (an earlier EVT-02, EVT-07 or SEG-07 split) or had an edge cut off (SEG-15), its
Google activity reaches outside it. Re-measuring the two new parts with the trip as the parent finds
no activity whole inside it, so DIST-05 has no trusted total, both parts fall back to DIST-03's
padded path and the split is dropped as "changes the distance". `placeOffers` therefore skipped
such trips up front, and the drive stayed `commute_to_dash` (with its CAN-04 detour review).

## Decision

The trip holding the offer is the parent of its own split. Its distance is already measured and
trusted (a trip in review is never split). When that distance is a share of Google's
(`distance.source === 'activity'`), the share, less what SEG-05 carried into it, is the parent's
trusted total (`whole.total`), and DIST-05 divides it by path fraction along the trip's own
waypoints between its stops, the same formula as any first split. The parts add up to the trip
exactly, so the 1 m check passes and no mile moves between days or categories except from
`commute_to_dash` to `commute_accepted`, which CLS-10 counts the same way.

Any other distance (DIST-07 dashcam, DIST-11 raw positions, a DIST-03/DIST-04 padded path) is
already measured per part over its own time and needs no total; those trips only lose the old skip.
The existing guards stay: no split of a trip in review, no split that adds or drops a review item,
no split whose parts differ from the whole by more than 1 m.

A parent with its own total is not re-measured by DIST-11 raw positions: positions did not measure it
before, and measuring its parts by them would break the sum and drop the split.

The new parent's path runs from its start stop straight to its first waypoint, where the original parent
placed positions by time outside its standing ranges, so the miles on each side of the offer point can
differ slightly from an ideal re-split of the original parent; the total never changes.

Rejected: rebuilding the original parent from the activity (its standing ranges and earlier
split points are not in the final items; that would be a second pipeline), and keeping the
skip (Kirill's answer).

## Change

- `WTrip.whole.total` (src/core/segment.ts): an optional trusted total.
- `fromActivities` (src/core/distance.ts): a parent with `total` is trusted and uses it; evidence
  DIST-05 "this drive's share of Google's distance before the offer split it". `measureTrip` skips
  DIST-11 for such a parent.
- `placeOffers` (src/core/sms.ts): the skip is gone; a trip whose activity reaches outside it and
  whose distance came from Google's share gets `whole` with `total` before `splitTrip`.
- RULES.md: EVT-08 b readings and DIST-05 readings.

## Tests

Synthetic case `EVT-08-offer-in-trimmed-drive`: the Google drive starts 15 min before the car
leaves home (SEG-15 trims it), the offer comes mid-drive. It splits; categories
`commute_to_dash, commute_accepted, delivery`; the parts add up to the trip; no review item
changes. `EVT-08-offer-in-split-drive`: the second part of a drive that SEG-07 split at a labeled
place splits at the offer the same way. Golden check (expected on p01): one more offer point and trip, drive total and deductible
miles unchanged.

# 0087. Drives in another vehicle, found by the odometer

Issue #567. Rules: VEH-09, REV-05, AI-01. Builds on designs 0040 and 0033 (VEH-03).

**Status: accepted.** The issue settles the behavior; no open questions.

## Context

VEH-09 asks when the app counts over 1.03 of the odometer miles, but the user must then search weeks of drives. In the real case he left his car at a place, drove a loop
in another vehicle, came back to the same place and drove home. The loop's miles were close to the excess.

Goal: name such round trips, with one tap to say "another vehicle". Nothing changes without that tap. VEH-03, "explained" and OUT-09 stay as they are.

## Decision

1. **When:** the interval is in review because it counts more than the odometer shows: ratio above 1.03, or an odometer that did not move.
2. **Excess** = counted miles - usual ratio x odometer miles. The usual ratio is the median over the vehicle's other intervals with at least 100 odometer miles, no gap and
   a ratio in the band. With fewer than 3 of them nothing is named.
3. **A round trip:** items in a row, from a drive to a drive.
   - Every trip in it is a drive the interval counts, or a walk.
   - The stops before and after it are at most 150 m apart (where the car stood, `carAt`), and both last longer than zero.
   - No stop inside it has an order event.
   - No drive in it has a dashcam part (the camera is in the user's own car, and REV-07 (c) would question the answer), a VEH-03 answer, or the user's word that it was
     his own car (`saidOwnCar`).
4. **It fits** when its miles differ from the excess by at most the tolerance: 2 mi or 1% of the odometer miles, whichever is larger. An excess within the tolerance names
   nothing, or any short drive would fit.
5. **Every one that fits is named,** the closest first, then the earliest. They may overlap: going out from home and from the place where the car stood gives two readings of
   one day. The user picks.
6. **Answers:** one button for each round trip, then "I checked, both are right". None is suggested, so none is approved in bulk (REV-06).
7. With no fitting round trip the item is exactly as today.

## Words

> The app counts M mi in CAR from A to B, but its odometer went up only O mi. One round trip comes to about the extra miles. If it was in another vehicle, choose it below, and
> its miles are not counted. If not, check the readings. "I checked, both are right" changes only the odometer-adjusted figure.

With several: "3 round trips each come to about the extra miles. If one of them was in another vehicle, choose it below, ...". The rest is the same.

Button: "Another vehicle: Mar 3, 2026, 10:15 - 12:40 (4 drives, 35.2 mi)". The buttons are the list, so a long one is not shown twice on a phone.
Today's text says that the answer changes only the adjusted figure; that is not true of these buttons.

"Why" adds the usual ratio and its number of intervals, the excess, and how far each round trip is from it.

## Details

- **Where:** `intervalReviews` (src/core/report.ts) finds the round trips and puts them on `Review.odometer`. The counted drives and their miles come from `iv.drive.trips`
  (`seq` 0 or more), so they are the ones the ratio used. From each first drive the search stops once the miles pass the excess plus the tolerance. Nothing new is stored.
- **Stored answer:** VEH-03 (a) `{start, end, vehicle: 'other'}`. The range comes from `questionRange` (src/core/vehicles.ts), which also holds a drive of no duration at the edge.
- **Changing the mind before the next run:** each button removes the stored `other` answers of the other named ranges (`Offer.remove`); "both are right" removes those of all
  named ranges, and its words then say that those miles count again. Only `other`: an answer the user gave for his own car on the same drive stays, and a button over such a drive says that it keeps its answer.
- **After the run** the drives leave the interval. If it still counts too much, the question comes back with what is left.
- **Links:** `stops` holds each round trip's first drive, each drive once; none for a day hidden by the history cutoff. "Check the readings" and "See the drives" stay.
- **Assistant (AI-01):** for VEH-09 it gets only the `odometerIntervals` answers and its fixed question, as today. It sees no rows for this question, so it could not choose between round trips.

## Limits

- It shows only when the whole interval is above 1.03. A short taxi ride or loop in a long interval stays hidden.
- Two loops in one interval are not found when only their sum fits.
- Without a road map the usual ratio mixes Timeline and dashcam periods, so it says less.

## Tests

- Core: a loop from a place away from home is named, and so is the overlapping one from home, closest first. Not named: an order event inside, a dashcam part, an own-car
  answer, ends over 150 m apart, a miss over the tolerance, fewer than 3 usual intervals, an excess within the tolerance. An odometer that did not move names its round trip.
- Worker: the button stores the answer, and after a run the interval is in band and the miles are out of the totals. A second choice before the run leaves one answer.
  An own-car answer on one drive is not removed. Two round trips with one first drive show their own words when saved.
- Assistant: the question is still asked, and its text is the same with and without round trips.
- Golden: no totals change, since nothing is answered by itself.

## Not chosen

- **Excess against exactly 1.00.** The app usually counts a little under the odometer, so the excess would look too small.
- **A tolerance of 0.5%** found the right round trip in 4 of 25 simulated cases; **1.5% or 2%** in all 25, but named twice as many.
- **Naming only the closest 3.** The right one was then named in 17 of the 25 cases, and in 7 only wrong ones were.

## Measured

Full real dataset of 2026, with the road map: 46 intervals, 1 above 1.03. The usual ratio of that car is about 0.98, and most in-band intervals lie within 0.01 of the median.
The confirmed case: 2 round trips named, the confirmed one first, off by under 1 mi; a tolerance of 2% would add a wrong one. Without the map that interval is in band and nothing asks.

Simulation: each round trip of each in-band interval was taken as another vehicle's; 25 cases came out above 1.03. The right one is named in 23, only wrong ones in 1, and none in 1.
The median number named is 3, at most 8.

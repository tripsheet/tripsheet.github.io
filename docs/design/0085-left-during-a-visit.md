# 0085. The car left during a Google visit

Issue #566. Rules: SEG-19 (new), EVT-02, DIST-04, REV-08. Decision: D-127. Builds on designs 0011, 0013, 0071 and 0074.

**Status: accepted** (Kirill's answers of 2026-12-30 in #566 and of 2026-12-31 in #572).

## 1. Context

Google can show one long visit while the car drove away, and the app builds one stop from it. Two forms on real data: the visit ends too late, after the car has
reached the customer; and a delivery round trip lies inside a visit to the store, so the pickup and the delivery of one order hang on one stop, with no question.

## 2. Decision

- **Points alone never build a drive.** Single far points during long stays are common noise (D-54). A second, independent record must agree: the delivery of an order
  picked up during that visit, or a walk that Google itself starts away from the visit at its end.
- **Where both agree, the drive is built and the visit is cut** (SEG-19), before anything else reads the visit. Nothing is repaired later: the drive is one more
  candidate of SEG-02, and EVT-02 puts the customer's stop into it as into any drive.
- **Order times alone build nothing.** One of Kirill's orders was closed by support hours after a problem, while he was at home. Where no points show a drive, the stop asks.
- **The question offers both cases,** and says that no miles are added.

## 3. How a drive is found

1. In a Google range outside the camera's record, take each run of points more than 500 m from the visit (SEG-05's limit for a movement that counts).
2. The driver was last there at the last point before the run or the last pickup before it, whichever is later. From there to the first far point must be faster than a walk (3 mph).
3. The second record: a delivery of an order picked up by then, no more than 1 min outside the time the points leave for it at 25 mph; or no point back and a typed movement other than a drive that Google starts over 500 m away, less than 1 min from the visit's end.
4. The drive starts at the first far point less the straight line at 25 mph, and at least 61 s before the delivery (EVT-03 would take a nearer one back to the store); never before step 2's moment.
5. It ends the same way after the last far point, the last delivery and any stay Google shows elsewhere inside the visit; or at the visit's end when what Google shows next is away from it.
6. No drive where a Google activity covers that time, or where no time is left for a leg.

**The customer's place** (EVT-02). Such a drive often starts and ends at the store. A delivery just before the first far point or just after the last would be interpolated back towards
the store, with 0 miles. It takes the nearest far point instead: never farther than a place where the car was recorded.

**Distance.** The path through the points, as for SEG-03's drives. With fewer than 6 route points it asks as DIST-04 does, so the one answer for many drives covers it.

## 4. The question

"An order was picked up at 12:10 and delivered at 12:20, both at this stop, and the app found no drive in between. Did you drive to the customer?"

- "No, I did not drive then (the customer was here, or the order was closed later)"
- "Yes, a drive is missing (no miles are added)"

Both close the item (REV-08, `missing: true` for the second). Never approved in bulk. Every stop asks, the camera's too, so nothing is silent. The stop keeps its confidence: it is not in doubt.

## 5. Measured on the full dataset (counts only)

The 30 stops of 2026 with the pickup and the delivery of one order:

| Outcome | Stops |
| --- | --- |
| Drive built | 20 |
| Question | 10 |
| Explained without a question | 0 |

5 more such stops in 2025: 2 built, 3 ask. The reported case is a drive from the store to the walk, and SEG-18 no longer asks there.
In all 45 more drives (+37 miles), 46 more DIST-04 questions, 9 more EVT-02, 13 SEG-19, 2 fewer SEG-03.

Left as they are: 6 stops of 2026 with a step of over 1 km at over 10 mph and no second record, 1 of them in the camera's time. A brief far point there cannot be told from position noise.

## 6. Not chosen

- **Build a round trip from the order times and guess its length.** Kirill's order that support closed shows why not.
- **Move the end of a visit whenever its last points are away.** 60 visits have such points; before a Google drive that drive's own way already covers them.
- **Raw positions** (D-69): they still build nothing.

## 7. After "Yes, a drive is missing"

Kirill, 2026-12-31 (#572): leave it as it is. The answer adds no miles, and the driver is not asked to place the customer on the map. With no record of a drive the stop is only
marked: its evidence says that the order was picked up and delivered at this one stop.

## 8. Tests

tests/core/left-visit.test.ts: both forms, a walk's pace, no points, a lone far point, a delivery beside the points. tests/worker/queue.test.ts: both answers.

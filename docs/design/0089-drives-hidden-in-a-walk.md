# 0089. Drives hidden in a Google walk

Issue #597. Rule: SEG-20 (new), DIST-04. Decision: D-138. Builds on designs 0011, 0074 and 0085.

**Status: accepted** (Kirill, 2027-01-01).

## 1. Context

Google can record a drive, hours on foot and another drive as one walk. SEG-18 then asks one question about the whole walk, and "Yes" adds only the line from where the car
was left to where it was next.

## 2. Decision

- The walk is cut where the candidates of SEG-02 are made, as SEG-19 does with a visit. Nothing is repaired later.
- A run of steps at 12 km/h or faster, 1 km or more between its ends, is a drive. It counts at once (D-138), with confidence 0.7 and its evidence.
- No second record is needed, unlike SEG-19. During a visit a far point is common noise; here a point that jumps away and fast back leaves no distance between the run's ends,
  and a single far point with a slow way back is left out by its own test.
- The drive is not joined with a Google drive next to it: Google's distance for that one would stand for both, and the hidden miles would be lost.

## 3. Three limits that real data asked for

- **Google's own ends of a walk** can lie over 1 km from a point 2 s away. Two walks had that and made false drives, so an end less than a minute from a point is not used.
- **Where the second drive starts.** The last point on foot can be far from the car. All points since the first drive are at a walk's pace, so the car stood where that drive
  ended, and the second one starts there, without running through that last point. This counts the fewer miles of the two readings. Beyond 1 mile the drive keeps its own start and SEG-18 asks.
- **Another Google record in the same time** owns the points, so nothing is cut there.

## 4. Measured on the full dataset (counts only)

One walk of 91 is cut: 2 more drives, 2 more DIST-04 questions (without a road map), 1 fewer SEG-03 question. No other row changes.

## 5. Left as it is

Short drives under 1 km, a drive out and back with no slow step between (its ends are close together), walks without points that show the speed (SEG-18), and the hole that remains if the driver rode in another car: "Which car was this?" on the row corrects it (VEH-03).

## 6. Tests

tests/core/hidden-drives.test.ts.

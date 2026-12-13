# 0038. "Not my car" on a drive trip in the day view

Issue #196. Builds on designs 0026 (day view), 0033 (VEH-03 a answers) and 0036 (answers in the
day view). Decisions read: D-47, D-59, D-60. Rules: VEH-01, VEH-03, REV-07.

## 1. Context

VEH-03 (a) answers (`tripVehicles`, design 0033) exist and apply also under VEH-01's one car
(D-60), but the only way to give one is a review item. With one car no vehicle item ever appears,
so a taxi ride cannot be marked except where SEG-12 asks. Design 0033 left "a Change vehicle
control in the day view" out of scope; Kirill asked for it on 2026-12-12 (#196).

What exists: `assignVehicles` matches answers (src/core/vehicles.ts), REV-07 (c) checks a "no car"
or other answer over a dashcam run, `applyAnswer` stores answers and extends periods for a named
vehicle (src/worker/queue.ts), and the day view already sends answers (`send`, src/app/WorkDays.tsx).

## 2. Goal and non-goals

Goal: on every drive trip in the day view, "Not my car?" offers no car (`taxi`) and other, plus each
vehicle unless VEH-01's one car applies; the answer the trip follows is shown with Undo.

Non-goals: no core rule change, no new answer kind, no new request, reports (#150), the queue.

## 3. Rules

- VEH-03, new reading (design 0038): "The day view offers a per-trip answer on every drive trip
  (as VEH-03 reads it, not awaiting SEG-12): no car, other, and each vehicle unless VEH-01's
  one car applies; the range is the trip's start to end. It shows the answer that applies to the trip with
  Undo, which removes that stored answer (for every drive in its range)."

No decision changes.

## 4. Data

`WorkDayDetail` gains

```ts
/** VEH-03 (a) (design 0038): seq of a drive trip to its answers and the stored answer it follows. */
vehicleRows: Record<number, { offers: Offer[]; answer: { stored: StoredAnswer; text: string } | null }>;
```

The offers' builders (`vehicleOffer`, `noCarOffer`, `otherOffer`) move from `offersOf` into
src/worker/days.ts, next to `flexOffers`, so the queue and the day view use the same labels and
values. The core exports `answerAt(valid, t)`, the latest valid answer containing `t`, which
`assignVehicles` uses for matching and `readWorkDay` uses to find the answer a trip follows.

## 5. Algorithm

`readWorkDay`: vehicles = `vehiclesOf(stored)` (the assumed car when none); valid answers = those
naming `taxi`, `other` or an existing vehicle, in save order. For each trip with `isVehicleTrip`
and `awaiting === null`: offers = vehicles + no car + other, range = the trip;
the vehicles are offered unless `onlyCar` applies (one vehicle
with in-use periods can be named: VEH-04 runs then); answer = `answerAt(valid, trip.start)` with its key and a text ("no car", "another vehicle" or the
vehicle's name).

Day view: under the trip row, "Your answer: <text>" (with its range when it is not the trip's own)
and Undo (remove by key); a `details` "Not my car?" with the offers. A tap sends one `answer`
request; the full recompute follows (STO-03).

## 6. Edge cases

- One car (VEH-01): only no car and other; a vehicle answer would change nothing. One vehicle
  with in-use periods is offered, since VEH-04 may make its drives `taxi` or ask.
- An answer naming a deleted vehicle is not shown here; its VEH-03 item in the queue has Undo.
- An answer wider than the trip (a day block, a bulk "no car"): shown with its range; Undo
  removes it for all its drives. A range that differs from the trip's own shows its date and times.
- A trip made `taxi` by VEH-04 (no vehicle in use): offered too; "No car" makes it certain.
- A "no car" answer over a dashcam run: applies; REV-07 (c) raises its item (core, unchanged).

## 7. Test plan

- Core: under one car, a "no car" answer over a dashcam run is `taxi` with a REV-07 item.
- Worker: with no vehicle entered, `readWorkDay` offers no car and other on the drive; the answer
  sent through `applyAnswer` makes it `taxi` out of the totals; after another recompute it is
  still `taxi` and `vehicleRows` shows the answer; Undo brings back the drive. With two vehicles
  the offers list them first.

Golden impact: none (no answers in golden runs).

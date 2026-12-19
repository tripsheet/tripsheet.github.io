# 0055. Place a store on the map by hand

Issue #231 (feature, phase 4; Kirill accepted the proposal on 2026-12-17, docs/ROADMAP.md:82).
Builds on designs 0012 (registry, VEN-07), 0020 (answer keys), 0023 and 0024 (store places and
sites, D-51), 0027 (review answers), 0045 (answers in the day view), 0052 (saved answers on day
rows). Rules: VEN-07, VEN-03, VEN-04, EVT-02, DIST-05, REV-05, STO-02.

Status: the save path and the screens can be built now. Four questions (section 8) wait for
Kirill; the core steps they touch are marked **[waits for Qn]**. The PR uses `Refs #231`.

## 1. Context

A pickup inside a Google drive splits the trip at an interpolated position (EVT-02,
`evt02Stop`, src/core/segment-events.ts:245-252). VEN-03 moves that stop to the store's center
only when the store has one site with 3 or more observations, or was placed by hand
(`learnedCenter`, src/core/venues.ts:195-208; applied in `finish`, src/core/segment.ts:1121-1143).
With fewer pickups the stop stays where interpolation put it, often near the previous store,
and the trip between them shows 0.0 mi. The EVT-02 item asks "Where did it happen?" but offers
only "Leave as computed" (src/worker/queue.ts:144-152).

What exists already:

- Core: `ManualVenue { store, position }` (venues.ts:36); a placed store is one point, radius
  0, and wins over learned places (venues.ts:96-121); `BuildInput.venues` (segment.ts:195);
  `PipelineAnswers.venues` (pipeline.ts:24).
- Vault: answer kind `venues`, keyed by the store alone, so moving replaces (vault.ts:254);
  shape check in src/storage/vaultFile.ts:92; it is exported, imported and restored.
- Missing: the worker refuses to write it (`WRITTEN`, queue.ts:19), `describe` has no text for
  it (src/app/ItemAnswers.tsx:15-45), and no screen offers it.

v1: manual store placement is T6.83 (`classifier/location.py:262-306`, test
`test_location::test_reposition_known_store_sets_center_and_locks`, docs/spec/V1_TRACE.md:99);
the locked store measured branch mismatch against its own center
(`test_update_store_locked_mismatch_measured_against_locked_center`, design 0012 section 6).
v1 placed stores in a plaza and store map editor, dropped with plazas (D-01, LEGACY_MAP.md:137).
v1 was not readable from this session; V1_TRACE.md and design 0012 are the references.

Found while reading, and it matters here: for a Google drive with a trusted total, DIST-05
divides the total by the time position along the parent's path (`pathFraction`,
src/core/distance.ts:78-108). The split stop's position is not used, so moving the stop changes
the two parts' miles only through DIST-03's straight-line floor. Placing a store would often
fix the map and not the 0.0 mi. Design 0023 (section 7) assumed the opposite. See Q4.

## 2. Goal and non-goals

Goal: from an EVT-02 review item, and from such a stop's row in the day view, the user puts the
store on the map. The pin is saved as a `venues` answer; the full recompute moves the store's
interpolated pickup stops there and measures again.

Acceptance criteria:

1. A stop qualifies when its position is interpolated (EVT-02) and its pickups name exactly
   one store, with a non-empty name. Its row offers "Place <store> on the map".
2. Its EVT-02 item on the Review page links to that row with the map already in pick mode.
3. Pick mode: a pin on the day map, moved by dragging or tapping; Save and Cancel.
4. Save writes one `venues` row and recomputes. The store's interpolated pickup stops on every
   date move to the pin (VEN-03); distances follow (DIST).
5. A placed store shows on its moved stops' rows as "<store>: placed by hand" with Move and
   Undo, and on the Review page under Your answers with Undo.
6. A store name never reaches HTML: React text only; the map shows no file text.

Non-goals: searching or geocoding a store (phase 4 with the shared client #261, and venue
lookup); typing coordinates; a preview of the miles before saving; counting the stops a save
will move; placing a store from a real (non-interpolated) stop (Q2); stores with no pickup;
showing the store's learned places on the map.

What stays untouched: EVT-02's split and interpolation, EVT-06, SEG-05 (they read the
interpolated position, before the registry, design 0013); VEN-01 learning; the answer table
and its keys; no vault migration; no new CSP host.

## 3. Rules

- **VEN-07** (changed): adds the screens and the save path, below. Q3 may change what a placed
  store does to the learned places and to VEN-04.
- **REV-05** (reading added): an EVT-02 item on a qualifying stop also offers placing the store;
  a placed store is shown with Undo on the rows of the stops it moved and on the Review page.
- **STO-02** (reading added): the worker writes `venues` only for a store that some current
  stop's pickup names.
- **EVT-02**, **VEN-03** (Q1): whether placing closes the EVT-02 item.
- **DIST-05** (Q4): whether the share follows a store-center position.
- **VEN-04** (Q3).

RULES.md marks the Q1, Q3 and Q4 parts *Open*; LEGACY_MAP.md T6.83 points here.

## 4. Data

No new core type. No vault change: `venues` exists (STO-02, design 0020).

Worker protocol (src/worker/protocol.ts):

- `QueueItem.place: string | null`: the store, on an EVT-02 item whose stop qualifies; else
  null. Only the Review page reads it, for its link.
- `WorkDayDetail.placeRows: Record<number, { store: string; placed: StoredAnswer | null }>`:
  per qualifying stop seq, the store and its stored `venues` row if any (Move and Undo).
- Saving uses the existing `answer` message with `put: [{ kind: 'venues', value: { store,
  position } }]`, the `computedAt` stale check included.

Pick mode lives only in the screen state of the day view, like Flex marking
(src/app/WorkDays.tsx:107-108).

## 5. Algorithm

Worker:

1. Add `venues` to `WRITTEN` (queue.ts:19), so the Review page's Your answers lists it too.
2. In `applyAnswer`, after the shape check: refuse a store that no pickup on a current stop
   names (order id to store, as `stores` is built, src/worker/days.ts:415), and a store longer
   than 200 characters. Refusal writes nothing, as today.
3. `placeRows`: for each stop of the day with `position.source === 'interpolated'` whose pickups
   name exactly one non-empty store, the store and its stored `venues` row (key = store).
4. `QueueItem.place`: the same test on the carrier stop of an EVT-02 item.

Screens:

1. Day view row (WorkDayList.tsx). Not placed: button "Place <store> on the map". Placed (the
   row has `placed`): "<store>: placed by hand" with Move and Undo. Undo removes the row with
   no confirmation, like every other Undo (REV-05).
2. Place or Move selects the row and starts pick mode. The pin starts at the stop's position,
   which is already the placed point when the store is placed.
3. MapView gets one optional prop, `pick: { at, onMove }`. In pick mode it shows a draggable
   MapLibre `Marker` with no label; a tap on the map moves the pin instead of selecting a row;
   the map fits the selected row and the pin.
4. Under the map: "Placing <store>. Drag the pin or tap the map where the store is. Every
   guessed pickup stop of <store>, on any date, moves here." Buttons Save and Cancel.
5. Save sends the `venues` answer, then leaves pick mode; "Recomputing..." shows as for other
   answers. Cancel, a day change or a new recompute leaves pick mode.
6. If the map failed to load, Place shows the map's own warning; nothing else is offered.
7. Review page: an item with `place` shows the link "Place <store> on the map" to
   `#days/<day>/<seq>/place`. The day view reads the `/place` suffix, selects the row and starts
   pick mode, as if Place were tapped.
8. `describe` gets the case `venues`: "Store placed by hand: <store>".

Core:

1. **[waits for Q1]** When VEN-03 moves a stop to a placed store, its EVT-02 item leaves. The
   stop and its EVT-02 events take 0.7 (EVT-02's undoubted value), with evidence "VEN-07:
   placed by hand by your answer; the EVT-02 question is answered".
2. **[waits for Q3]** `buildRegistry` for a placed store (venues.ts:96-121).
3. **[waits for Q4]** `pathFraction` adds each VEN-03-moved split stop as a vertex of the
   parent's path at its event time; `finish` passes them on the parent (`whole`).
4. Bump `PIPELINE_VERSION` with any core change.

Cost: steps 3-4 of the worker scan one day; step 2 reads the work items once per save.

## 6. Edge cases

- Two stores on one interpolated stop: not offered. VEN-03 would not move it while both have
  a center (design 0013), so a placement would change nothing there.
- A delivery-only EVT-02 stop, an offer point (EVT-08) or an empty store name: not offered.
- EVT-07 splits sit at the car's own fix (SEG-14 a) and VEN-03 never moves them: not
  offered (Q2).
- A store with several sites: VEN-03 gives no center today; a placed store gives one, so its
  stops on every date move, including ones near another branch (Q3).
- A prior "Leave as computed" on the EVT-02 item: the item key's position follows the moved
  stop (segment.ts:1142), so an answer 200 m away no longer matches and the item comes back.
  The old answer stays listed with Undo (REV-08). Under Q1 (a) the item is closed anyway.
- Moving the stop can make DIST-03's floor apply, and a padded path with few points can raise a
  DIST-04 item. These follow the existing rules.
- Undo of the placement: the stops go back to interpolation or the learned center; Q1's
  closed items come back.
- A vault imported with a `venues` row works with no screen action; Undo is on the Review page.
- History removal (STO-13) keeps answers, so a placed store stays.

## 7. Test plan

Fixture: tests/fixtures/synthetic/VEN-07-placed-store.json, built from the `2 visits` case of
EVT-02-venue-center.

- Main path (core): with `venues: [{ store: 'Taco', at }]`, the split stop sits at the pin with
  evidence VEN-07; SEG-01 holds; with no venue the stop is interpolated as today.
- Regression (miles): for a Google drive with a trusted total and for a DIST-03 case, the two
  parts' miles before and after placement, and that their sum stays Google's total under Q4 (a)
  or (b).
- [Q1] the EVT-02 item leaves and comes back on Undo. [Q3] a two-site store placed by hand:
  VEN-04 items and venue matching per Kirill's answer.
- Worker (tests/worker/queue.test.ts): a `venues` save is stored and recomputed, and a second
  save of the same store replaces the first. Failure path: an unknown store, a bad position or
  a stale `computedAt` is refused, and nothing is written.
- Worker: `placeRows` and `QueueItem.place` on a qualifying stop; null on a two-store stop and
  on an EVT-07 stop.
- App: the `#days/<day>/<seq>/place` hash parse (a small pure helper, tests/app).
- By hand on a phone (`npm run preview`): drag, tap, Save, Move, Undo, Cancel.

Golden impact: golden runs have no answers, so none from placing. Q4 (a) moves miles between
the two parts of a drive split at a learned center on golden data, while each drive's total
stays the same. Any business-mile change there is reported in the PR.

## 8. Open questions (questions for Kirill)

Q1. After placing, what happens to the EVT-02 item "Where did it happen?"
(a) It is answered and closed for every stop placing moved; Undo brings it back.
(b) It stays open; the user also taps "Leave as computed".
Recommendation: (a). Placing is the answer to that question. Built regardless: everything
except core step 1.

Q2. Where is placing offered?
(a) Only on interpolated pickup stops (EVT-02) and their items. Not on EVT-07 items, whose stop
is the dashcam's own fix while moving (D-19, D-35), and not on real stops.
(b) Also on EVT-07 items: the stop would move off the camera's track.
(c) Also on every pickup stop with a store name, real ones included.
Recommendation: (a). The EVT-07 item's question then stays as is, with "Leave as computed".
Built regardless: everything; (b) or (c) only widen the stop test in worker steps 3-4.

Q3. A placed store and its learned places (VEN-07, VEN-04; D-51 kept VEN-07 unchanged).
Today the placed point replaces all the store's learned places. Every real pickup stop more
than 350 m from it then asks "A different branch?" (VEN-04), and stops at the other places are
no longer "at the store" (CLS-07, CAN-01, CAN-05, CAN-07, and the IRS log's store name, LOC-06).
For a store with two branches, one tap could add many review items and drop names from the log.
(a) Keep today's rule.
(b) The placed point is added to the store's places and is its center for VEN-03; learned
places stay for matching; VEN-04's "different branch?" item goes away (D-51: nothing asked).
Recommendation: (b). Built regardless: everything except core step 2; until answered, today's
rule (a) applies.

Q4. Should the miles split follow the stop's position?
For a Google drive with a trusted total, the split goes by time along the path, not by the
stop's position. So placing a store often leaves the 0.0 mi trip as it is.
(a) When VEN-03 moved a split stop to a store center, learned or placed, the split goes through
that position. The drive's total stays Google's; golden data changes where learned centers apply.
(b) The same, only for stores placed by hand; golden data does not change.
(c) No change: placing fixes the map, and miles change only when the straight-line floor applies.
Recommendation: (a). One rule for every known store position, and it is what design 0023
expected. Built regardless: everything except core step 3.

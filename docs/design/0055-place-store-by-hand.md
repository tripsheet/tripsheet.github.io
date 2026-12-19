# 0055. Place a store on the map by hand

Issue #231 (feature, phase 4; Kirill accepted the proposal on 2026-12-17, docs/ROADMAP.md:82).
Builds on designs 0012 (registry, VEN-07), 0020 (answer keys), 0023 and 0024 (store places and
sites, D-51), 0027 (review answers), 0045 (answers in the day view), 0052 (saved answers on day
rows). Rules: VEN-07, VEN-03, VEN-04, EVT-02, DIST-05, REV-05, STO-02.

Status: Kirill answered Q1 to Q4 on 2026-12-19, every recommendation (D-77; section 8). The
save path and the screens are built; the core steps C1 to C4 (section 5) are left. The PR then
uses `Closes #231`.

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
fix the map and not the 0.0 mi. Design 0023 (section 7) assumed the opposite. Q4 a fixes this.
A drive with no trusted total is different: each part already takes its padded path through
the stop's position (DIST-03, DIST-04), so placing changes its miles today.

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
will move; placing a store from a real (non-interpolated) stop or an EVT-07 item (Q2 a); stores with no pickup;
showing the store's learned places on the map.

What stays untouched: EVT-02's split and interpolation, EVT-06, SEG-05 (they read the
interpolated position, before the registry, design 0013); VEN-01 learning; the answer table
and its keys; no vault migration; no new CSP host.

## 3. Rules

- **VEN-07** (changed, D-77): the placed point is one more venue of the store; learned places
  stay for matching; it is the store's center for VEN-03 even with several sites. Placing
  answers the EVT-02 question of every stop it moved. Offered only on interpolated pickup stops.
- **VEN-03** (changed): a placed store always has a center; a moved stop is a vertex of its
  parent drive's path (DIST-05).
- **VEN-04** (changed): no pickup stop is ever flagged; the placed-store check is gone. Old
  `kept` VEN-04 answers stay valid and close nothing.
- **DIST-05** (changed): the share runs along the parent's path through each split stop VEN-03
  moved, learned center or placed. The parts add up to Google's total unless DIST-03 raises one.
- **EVT-02** (changed): the item of a stop moved to a placed store is answered.
- **REV-05** (reading): an EVT-02 item on a qualifying stop links to placing; placing closes it;
  a placed store shows with Undo on the moved stops' rows and the Review page.
- **REV-08** (note): VEN-04 stays in the list for old answers only.
- **STO-02** (reading): the worker writes `venues` only for a store that some current stop's
  pickup names.

## 4. Data

No vault change: `venues` exists (STO-02, design 0020).

Core:

- `Registry.reviews` goes away: VEN-04 was its only source. `KEPT_RULES` keeps `VEN-04`, so a
  vault with an old VEN-04 `kept` answer still imports (src/storage/vaultFile.ts:96).
- A manual `Venue` keeps `place: 0, site: 0`; for a manual venue these mean nothing, and site
  counts read learned venues only (comment on the type).
- `WTrip.whole.via?: { time: number; p: LatLng }[]` (src/core/segment.ts:220): the split stops
  VEN-03 moved, in time order. Mutated in place like `standing`, so every piece sees it.

Worker protocol (src/worker/protocol.ts, built):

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

Core (left to build):

**C1. Registry, Q3 b** (src/core/venues.ts).

1. `buildRegistry` (venues.ts:96-121): delete the `if (pinned) { ... continue; }` block and the
   `atRealStop` list (VEN-04 only). Every store, placed or not, runs the learned path (dashcam
   wins, pins, places, sites). After it, a placed store pushes its manual venue: center = the
   pin, radius 0, `source: 'manual'`, `folded: []`, confidence 1, evidence
   `VEN-07: placed by hand; the center for EVT-02 stops; <n> learned places kept for matching`.
2. Remove `reviews` from `Registry` and its readers: src/core/pipeline.ts:135,
   src/core/history.ts:287, src/worker/days.ts:198.
3. `siteCount` and `mainPlace` read learned venues only.
4. `learnedCenter`: a manual venue of the store, wherever it is in the list, returns its point
   with evidence VEN-07 "placed by hand"; else the learned rule as today.
5. `venuesNear` is unchanged: the pin's 350 m circle plus every learned place's circle.

**C2. Answer the EVT-02 item, Q1 a** (src/core/segment.ts, VEN-03 loop in `finish`, 1121-1143).

1. Add the "has m sites" note only for a store with no center (`n > 1 && !c`), so a placed
   two-site store does not say "stays interpolated".
2. After moving the stop: if the store has a manual venue, drop the stop's `EVT-02` reviews; set
   the confidence of its events attached by EVT-02 to 0.7 (EVT-02's undoubted value, export
   `INTERPOLATED_CONFIDENCE` from src/core/segment-events.ts:28) and push VEN-07 evidence on
   them; push stop evidence `VEN-07: placed by hand by your answer; the EVT-02 question is
   answered`; raise the stop's confidence to 0.7 when no review of another rule is left on it.
3. A learned center keeps today's behavior: the item stays and its key names the new position.

**C3. Share along the moved position, Q4 a** (src/core/segment.ts, src/core/distance.ts).

1. In the same loop, for every moved stop (learned or placed): if the trips on both sides
   share one `whole` object, add `{ time: s.start, p: c.value }` to `whole.via` with a helper
   `addVia` next to `addStanding` (src/core/segment-google.ts:159). Use the item index, not
   the `stops` list, to find the neighbors.
2. `pathFraction` (distance.ts:78-108): merge `w.via` into the vertices by time (a via at the
   same time as a waypoint goes after it). Divide by time only when there is no via and fewer
   than 2 waypoints, or the path is under 1 m. Everything else, standing included, stays.
3. Only the parent's call (distance.ts:275) sees vias. DIST-06's per-activity call
   (distance.ts:341) builds its own whole and stays unchanged.
4. The share evidence (distance.ts:280) adds `along the path through <k> stop(s) moved to a
   store center (VEN-03)` when the parent has vias.
5. DIST-03 still checks each part; no other change. With no trusted total nothing changes:
   the padded path already runs through the stop.

**C4.** Bump `PIPELINE_VERSION` 20 to 21 (src/core/pipeline.ts:21): stored results drop
`registry.reviews` and the miles change.

Cost: C1 to C3 add one pass over a store's observations and one vertex per moved stop.
Worker steps 3-4 scan one day; step 2 reads the work items once per save.

## 6. Edge cases

- Two stores on one interpolated stop: not offered. VEN-03 would not move it while both have
  a center (design 0013), so a placement would change nothing there.
- A delivery-only EVT-02 stop, an offer point (EVT-08) or an empty store name: not offered.
- EVT-07 splits sit at the car's own fix (SEG-14 a) and VEN-03 never moves them: not
  offered (Q2).
- A store with several sites: VEN-03 gives no center; a placed store gives one, so its
  stops on every date move, including ones near another branch (D-77 (3)). Real stops at the
  other branch stay at the store through their learned place, and nothing is asked.
- A prior "Leave as computed" on the EVT-02 item: the item key's position follows the moved
  stop (segment.ts:1142), so an answer 200 m away no longer matches and the item comes back.
  The old answer stays listed with Undo (REV-08). The item is closed by placing anyway (C2).
- Moving the stop can make DIST-03's floor apply, and a padded path with few points can raise a
  DIST-04 item. These follow the existing rules.
- Undo of the placement: the stops go back to interpolation or the learned center; the
  closed items come back.
- A split stop that is the stop of two EVT-02 events of one store shares one vertex.
- The pin far off Google's path (the VEN-07 fixture: 3 km away): the share through it stays
  under the straight line, so DIST-03 still pads each part. That is the existing floor.
- A stop VEN-03 moved with no split on one side (not a split stop) never happens: VEN-03 only
  moves interpolated stops, which are all splits.
- An old VEN-04 `kept` answer: imports, closes nothing, listed on the Review page with Undo.
- A vault imported with a `venues` row works with no screen action; Undo is on the Review page.
- History removal (STO-13) keeps answers, so a placed store stays.

## 7. Test plan

Built: tests/core/placedStore.test.ts (stop at the pin; parts with the floor), worker save and
refusal tests (tests/worker/placeStore.test.ts), the hash parse (tests/app/dayHash.test.ts).

Left, for C1 to C4:

- C1, tests/core/venues.test.ts "manual venues": in VEN-04-manual-branch.json every case now
  expects 0 reviews (rename the fixture to VEN-07-placed-and-learned.json). Add: a real stop
  500 m from the pin forms a learned place and `venuesNear` names the store there; a two-site
  store with a pin gives `learnedCenter` = the pin; `siteCount` ignores the pin.
- C1, tests/core/pipeline.test.ts:220 (a kept answer closes a VEN-04 item): delete it; there is
  no such item now.
- C2, placedStore.test.ts: add a case to VEN-07-placed-store.json with sparse points (more
  than 5 min around the pickup), so EVT-02 asks. Main path: with the pin the item is gone, the
  stop and its event take 0.7 with VEN-07 evidence. Failure path: with no venue (Undo) the item
  is back. A learned center (the 3-visit case) keeps its item.
- C3, new fixture tests/fixtures/synthetic/DIST-05-moved-split-stop.json, test in
  tests/core/distance.test.ts. A drive with a trusted total passes the store; few waypoints
  near the pickup, so the time position lies far from the store. Main path, learned center
  (3 visits, one site) and placed store: each part's miles equal the path fractions through the
  store (hand-computed in the fixture), they add up to Google's total, the evidence names the
  moved stop, no DIST-03. Failure path: a 2-visit store (no center): shares by time, as today.
  SEG-01 holds in each.
- placedStore.test.ts miles test: fix its comment (Q4 is decided); its numbers should stay,
  since the pin lies off Google's path and DIST-03 still pads both parts. If they move,
  explain it in the PR.
- Existing pins that may move under C3: tests/core/events.test.ts and distance.test.ts cases
  on EVT-02-venue-center and VEN-03-center. Update only with a stated reason per number.
- By hand on a phone (`npm run preview`): place a store, check the item leaves and the trip
  miles change; Undo brings both back.

Golden impact: golden runs have no answers, so C1 and C2 change nothing there (VEN-04 items
came only from placed stores). C3 moves miles between the two parts of every drive split at a
learned center. Each drive's total stays Google's, except where a part's DIST-03 status
changes; expect fewer DIST-03 pads and DIST-04 items. Business miles change only where the two
parts get different categories. The PR reports: trips whose miles changed, DIST-03 and DIST-04
counts before and after, and the business-mile change.

## 8. Decisions (Kirill, 2026-12-19, D-77)

Recorded on issue #231. Every recommendation was accepted.

- Q1 a: placing answers and closes the EVT-02 item of every stop it moved; Undo brings it
  back (C2).
- Q2 a: placing is offered only on interpolated pickup stops (EVT-02) and their items; not on
  EVT-07 items, not on real stops (built).
- Q3 b: the placed point joins the store's places and is its center for VEN-03; learned places
  stay for matching; no VEN-04 "a different branch?" item (C1). Amends D-51.
- Q4 a: whenever VEN-03 moved a split stop to a store center, learned or placed, a trusted
  Google total is divided along the path through that position; each drive's total stays
  Google's unless DIST-03 raises a part (C3). Drives with no trusted total already measure
  each part through the stop.

No open questions remain.

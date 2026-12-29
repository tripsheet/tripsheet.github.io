# Roadmap

Six phases. A phase ends only when its gate passes. Status is updated by the coordinator.

## Phase 0 — Setup

- [x] Repository scaffold: Vite, React, TypeScript, Vitest; CI; Pages deploy; labels; bug gate
- [x] CLAUDE.md, subagents, workflow, decisions, architecture
- [x] Repository settings by Kirill: Pages source, branch ruleset for `main`, auto-merge, review secret
- [x] First green CI run and first Pages deploy

**Gate:** CI green on `main`, `main` protected, the placeholder page is live. Passed 2026-12-05.

## Phase 1 — Specification

- [x] First draft of docs/spec/SOURCES.md, RULES.md and LEGACY_MAP.md from v1 (CLAUDE.md, engine stages)
- [x] Architect verifies every rule against v1 code and tests; maps all remaining v1 task numbers
      (docs/spec/V1_TRACE.md, issue #7)
- [x] Private fixtures repository with fresh exports plus v1's results
- [x] Golden dataset format and the first draft period (docs/design/0002-golden-datasets.md, issue #8)
- [x] Day review screen to check golden periods on a map (D-30, issue #35), built ahead of phase 3
- [x] First golden period checked by Kirill in that screen (issue #8)
- [x] Second golden period, a week inside v1's import, checked by Kirill (D-28, issue #8)
- [x] Dashcam format documented from the first sample (D-09): SRC-06, SRC-08, DIST-07

**Gate:** Kirill approves the spec and the open questions in docs/DECISIONS.md. Passed 2026-12-08 (D-36,
issue #63): synthetic fixtures moved to phase 2 and the v1 vault import to phase 3.

## Phase 2 — Core

- [x] Parsers: Timeline, DoorDash, dashcam
- [x] Synthetic fixtures for each rule family, written with each rule's code (from phase 1)
- [x] Segmentation into stop → trip → stop with the invariant tested
- [x] Event attachment, sessions, classification, distances
- [x] Golden comparison against v1 with every difference explained

**Gate:** all differences from v1 on golden datasets are explained as fixes or agreed changes. Passed
2026-12-10 (issue #74): `npm run golden` passes on p01 (v2) and p02 (v2 and v1) with no unexplained
difference; the starting values were checked in design 0016 and RULES.md.

## Phase 3 — App

- [x] Storage: SQLite on OPFS, vault, export and import
- [x] ~~Vault import of v1's data~~ dropped (D-50): instead, v2's learned store centers are checked
      against v1's on golden data (issue #145)
- [x] Import screen, day view with map, review queue, report and export
- [x] Amazon Flex bulk marking (D-09)
- [x] PWA install and offline use

Order of the remaining work (agreed with Kirill 2026-12-12, updated the same day after #77, #180, #179,
#149, #191, #193 and #150 were merged): what changes the figures first, then the outputs built on them, then
what does not change the figures.

1. #152 Amazon Flex bulk marking (without it Flex drives are not business miles)
2. #120 DoorDash order texts in the app (uses #149's per-year setting)
3. #196 "not my car" from the day view
4. #50 the GPS outlier filter checked on golden data (leftover from phase 2; affects miles)
5. #133 contradicted answers in review, then #169 dashcam clock periods in review
6. #151 IRS mileage log, CSV and PDF (built on #150)
7. #198 odometer intervals in review and the "explained" answer
8. #178 removing old history
9. #153 PWA install and offline use

Until #19 (phase 4), trips whose distance or existence is in doubt stay in review (D-52), so they are not in
the IRS log during the gate's full-cycle check.

**Gate:** Kirill runs the full cycle on his own data in the browser. Passed 2026-12-17: all nine tasks above
are merged, and Kirill ran the full cycle on his phone. His findings are filed as #228 (missed home stops, P1),
#229 and #230 (P2) and #231 (placing a store by hand, moved to phase 4); #203, #205 and #212 stayed open and
were closed by PRs #248, #254 and #255 on 2026-12-18. #257 (Undo of gap and file-choice answers on day-view
rows, design 0066) is a phase 3 follow-up that does not block phase 4.

## Phase 4 — Maps and AI

Started 2026-12-19 (Kirill).

- [x] Shared external-service client with rate limits and cache (#261)
- [x] Road distance on request (#19; design 0004, D-32)
- [x] Placing a store on the map by hand from review and the day view (#231, VEN-07, D-77)
- [x] City and neighborhood names in the IRS log from Nominatim (#276, LOC-06)
- [x] Gas station suggestions from OpenStreetMap fuel features (#277, LOC-04 c)
- [x] Candidate venues for unexplained stops; venue lookup (#278, VEN-06, D-85)
- [x] In-app assistant (#279, D-06, D-86): chat bubble with copy and paste (design 0064; #292, #293, #294, #295). The route
      with the user's own API key is not part of this phase: it comes after copy and paste has been used for a while (D-86 (5))
- [x] Card fuel payments as evidence for gas station stops (#25, LOC-07, D-87)
- [x] Missed refuels from the miles between known ones (#303, LOC-08, D-112; design 0075)
- [x] Gap trips are routed only on request, never automatically (#280, DIST-06, D-81; Kirill 2026-12-21)

**Gate:** external requests are cached and stay within the services' policies. Passed 2026-12-27, checked in the code
against the limits in docs/ARCHITECTURE.md (External services): Nominatim, Overpass and OSRM are called only through the
shared client, one request at a time and at least 1 s apart, in one tab; their answers are cached in the vault; Overpass
has its daily budget; road distance is asked only by a button; OpenStreetMap is credited on every screen where its data
shows and in the printed log (the CSV carries no credit). Map tiles stay the agreed exception (D-14). The services'
policy pages were not read again for this check.

## Phase 5 — Polish

Started 2026-12-27 (Kirill). In this order:

- [x] Fewer questions: measured and decided (#488, #495; D-114)
- [x] Distances from a downloaded road map for drives without the camera (#503)
- [x] From here on, user data is preserved with migrations (#489)
- [x] Security audit of the whole app after the assistant (#490): no P0 or P1; three small findings
      about the assistant's text (#497, #498, #499)
- [x] The assistant's text sends no straight-line distance, the app never asks about a stay at home (Kirill 2026-12-28),
      and the panel names the store distances (#497, #498, #499)
- [ ] Final mileage log for the tax year (#491); needs exports that hold all of December, so not before 2027-01-01

**Finish:** the mileage log for the year is ready.

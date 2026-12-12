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

- [ ] Storage: SQLite on OPFS, vault, export and import
- [ ] ~~Vault import of v1's data~~ dropped (D-50): instead, v2's learned store centers are checked
      against v1's on golden data (issue #145)
- [ ] Import screen, day view with map, review queue, report and export
- [ ] Amazon Flex bulk marking (D-09)
- [ ] PWA install and offline use

Order of the remaining work (agreed with Kirill 2026-12-12): dependencies first, then what the full-cycle
check needs, then what does not change the figures.

1. #77 one shared UTC date-time check (small leftover from phase 2)
2. #180 import summary: the dates Timeline raw positions cover
3. #179 raw sources stored compressed, before years of dashcam data are loaded
4. #149 vehicles, odometer readings and per-year settings (reports depend on it)
5. #120 DoorDash order texts in the app (needs #149's per-year setting)
6. #152 Amazon Flex bulk marking
7. #133 contradicted answers in review, then #169 dashcam clock periods in review
8. #50 the GPS outlier filter checked on golden data (leftover from phase 2; affects miles)
9. #193 one assumed car when no vehicle is entered (Kirill, 2026-12-12: before the reports)
10. #150 report screen
11. #151 IRS mileage log, CSV and PDF (built on #150)
12. #198 odometer intervals in review and the "explained" answer (split from #150)
13. #178 removing old history
14. #153 PWA install and offline use

Until #19 (phase 4), trips whose distance or existence is in doubt stay in review (D-52), so they are not in
the IRS log during the gate's full-cycle check.

**Gate:** Kirill runs the full cycle on his own data in the browser.

## Phase 4 — Maps and AI

- [ ] Shared external-service client with rate limits and cache
- [ ] Road distance on request (#19; design 0004, D-32), deferred here: it needs the shared client
- [ ] Card fuel payments as evidence for gas station stops (#25), deferred here by Kirill (outside #23 and D-33)
- [ ] Candidate venues for unexplained stops; venue lookup
- [ ] Assistant tools, chat window, subscription bridge, BYOK adapter (D-06)

**Gate:** external requests are cached and stay within the services' policies.

## Phase 5 — Polish

- [ ] Maximum automation; Kirill labels the remainder
- [ ] Final mileage log for the tax year
- [ ] From here on, user data is preserved with migrations

**Finish:** the mileage log for the year is ready.

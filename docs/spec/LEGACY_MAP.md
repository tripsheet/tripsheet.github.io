# Legacy map: v1 → Tripsheet

Where each part of v1 (`kshilimanov-design/gtldd-parse`) went. "Dropped" means the Tripsheet design
makes the step unnecessary; the reason is given. Rule IDs refer to docs/spec/RULES.md.

## Import stages

v1's `run_import` in classifier/engine.py runs 30 numbered stages. Fourteen of them repair stops and legs
created by earlier stages; in Tripsheet the stop → trip → stop sequence is built correctly once (SEG-01).

| v1 stage | What it did | Tripsheet |
| --- | --- | --- |
| 1 | Load DoorDash events, drop duplicates | SRC-03, SRC-04 |
| 2 | Stream Google segments, bucket raw points | SRC-01, SRC-11 (streaming read at import), SEG-02 |
| 2.5 | Seed store locations from pickups inside visits | VEN-01 |
| 2.75 | Load place labels from earlier sessions | LOC-03 (vault) |
| 3 | Detect home | LOC-01 |
| 4 | Create stops from visits, cancelled-order candidates | SEG-02, SEG-10, CAN-01 to CAN-03; CAN-07 asks what an unexplained stop during a dash was (design 0050) |
| 5 | Process activities: waypoints, splits at order events, distances, classification | SEG-02, EVT-02, DIST-01 to DIST-05, CLS |
| 5.2 | Lost movement from gaps in raw points | SEG-06 |
| 5.3 | Merge stops joined by a zero-displacement leg | SEG-04 |
| 5.5 | Merge restaurant stops joined by a short walk ("A + B" names) | SEG-05, EVT-01 |
| 5.6 | Remove short non-vehicle legs during a dash | SEG-05 |
| 5.61 | Remove same-place walks with no order activity nearby | SEG-05 |
| 5.62 | Move a stop/leg boundary onto an order event stranded just outside the stop | EVT-03; inside a dashcam run EVT-07 (attach without moving the boundary) |
| 5.63 | Create a stop for an order event with no stop | EVT-02 (a pickup of a registry venue takes the venue's center); inside a dashcam run EVT-07 (a pickup tapped just after leaving goes to the stop before, else a stop at the car's fix) |
| 5.64 | Merge adjacent same-place stops across a data gap (T6.96) | SEG-04 |
| 5.65 | Resolve legs bracketed by commute legs | CLS-10 |
| 5.67 | Type stops as customer from linked delivery legs | SEG-10 |
| 5.68 | Pickup confirmed after arrival → `to_pickup` | CLS-02 (EVT-05 merged into it) |
| 5.685 | Repair legs that collided onto the same pair of stops | Dropped: impossible under SEG-01 |
| 5.69 | Repair adjacent stops with no connecting leg | The repair pass is dropped (SEG-01), but its choice lives on: within 800 m merge (SEG-04), farther or known to be two places (venue + customer, two venues, raw points; D-44) gets a gap trip rebuilt from raw points when they exist (SEG-03); between touching stops the trip takes its time from them (SEG-16, as v1 trimmed both stops) |
| 5.695 | Reconcile small gaps between a stop and a leg (T6.30) | Dropped: impossible under SEG-01; the raw-point trip window is SEG-03 |
| 5.7 | Remove outlier store observations, correct interpolated stops | VEN-03 (no outliers: far pickups form a place of their own, VEN-01, D-51) |
| 6 | Detect regular places | LOC-02 |
| 6.1 | Split a fused round-trip leg | SEG-08 |
| 6.2 | Cluster stores into plazas | Dropped (D-01); candidate venue lists, VEN-06 |
| 6.3 | Put plaza membership on stops | Dropped (D-01) |
| 6.35 | Merge adjacent stops with overlapping times (T6.20) | Dropped: impossible under SEG-01 |
| 6.4 | Find a stationary dwell hidden inside a leg | SEG-07 |
| 6.45 | Re-resolve long ambiguous dwell stops once home is known | CAN-05 (a home stop between a long stop and the nearest order event makes it isolated) |
| 6.5 | Suggest gas stations | LOC-04; confirmed ones feed CLS-14 (`refuel`) |

## Classification rules

| v1 | What it did | Tripsheet |
| --- | --- | --- |
| Rule 1 | `to_pickup` | CLS-02 |
| Rules 2, 2b | `delivery` from a restaurant, and customer → customer with an order in hand | CLS-03 |
| Rules 3, 3b | `between_orders` | CLS-04 (Rule 3 extended only added the 180-min boundary case; dropped) |
| Rule 4 | `commute_to_dash` | CLS-01 |
| Rule 5 | `commute_from_dash` | CLS-05 |
| Rule 6 | Mid-dash trip home: `personal` + review | CLS-06 |
| Delivery to home address | `delivery` + review when a delivery happens at home | CLS-06 (exception) |
| Regular-place proximity block | Already removed from v1 as dead code | Dropped: CLS-08 covers it |
| Rule 7 and bracket auto-approve | `cancelled_order` | CLS-07 |
| Rule 8 | Isolated `personal` | CLS-08 |
| Rules 9, 10 | `unknown` | CLS-09 |

## Backlog items of v1

Every item of v1's hist/BACKLOG_STATUS.md, plus T6.91 to T6.99, which appear only in v1's code, tests
and (T6.99) CLAUDE.md (BACKLOG_STATUS.md ends at T6.90).

| v1 item | What it was | Tripsheet |
| --- | --- | --- |
| T0.1, T0.2, T0.3 | v1 housekeeping: fixture rename, ignore the notes folder, split the engine file | Not applicable: v1 repository tooling |
| T1.1 | Incremental re-import: dedup, import boundaries, growing caches | Not applicable: the working DB is rebuilt from all raw sources (D-12, STO-03); a re-imported file is stored once (STO-01); overlapping files are SRC-07; stored files that newer imports supersede are removed (STO-09) |
| T1.1a | Order events deduplicated by type, time and store | SRC-04 |
| T1.1b | Segments straddling the previous import's end were dropped | Not applicable: no import boundary, full rebuild (D-12); overlaps are SRC-07 |
| T1.1c | Wider radius for applying a place label; crash checkpoint for imports | LOC-03 (label radius); the checkpoint is not applicable (disposable working DB, D-12) |
| T1.2 | A store seeded from an interpolated position jumped silently to the first real one | VEN-02, VEN-03 |
| T1.3 | Routing cache thread safety | Not applicable: one shared client with rate limiter and cache in one tab (NET-01, NET-02, NET-04; design 0055) |
| T1.4 | An order event beats home proximity when typing a short stop | SEG-10 (home stays under 2 h with an order event are typed by the event), CLS-06 |
| T1.5 | Pickup/delivery pairing shown on a stop | EVT-04 |
| T2.1 | "Near a known store" for cancelled orders uses the store's learned radius plus a buffer | CLS-07, store match distance (RULES.md, Conventions) |
| T2.2 | Errand stop (for example gas) with an order in hand | CLS-03 |
| T2.3 | Trips before the first pickup: commute, or personal after a long wait | CLS-01 |
| T2.4 | Cancelled-order auto-approve window 30 to 15 min | CLS-07 |
| T2.5 | A merged stop kept the later arrival instead of the earlier one | SEG-04 |
| T2.5b | Stop/trip alternation broken: overlapping stops, trips chained with no stop | SEG-01 |
| T2.6 | Lost movement detection; merge stops joined by a near-zero drive | SEG-06, SEG-04 |
| T3.1 | Split distance by path fraction | DIST-05 |
| T3.2, T3.3 | Manual stop insertion and mode change classified without session context | Not applicable: an answer triggers a full recomputation with full context (D-12, CLS-13) |
| T3.4 | Applying a place label must not retype stops that have orders | SEG-10 |
| T3.5 | Removing a short walk must keep the timeline connected through user-locked stops | Dropped: no removal passes (SEG-01); answers are keyed to source facts (CLS-13) |
| T3.6, T3.7, T3.8 | API input checks, SQLite foreign keys, one import at a time | T3.6, T3.7 not applicable: v1 Flask/SQLite server. T3.8: STO-10 (one import action at a time; the worker runs requests one after another) |
| T4.1 | CSV export in local time; unclassified drives included and marked | OUT-05, OUT-08 (design 0035: local dates; trips in review are left out and counted next to the log, D-27) |
| T4.2 | PDF export over a date range | OUT-01, OUT-05 (design 0035: a tax year, printed to PDF by the browser, D-62) |
| T4.3, T4.4 | Timeline pagination; caching store lookups during import | Not applicable: v1 server performance |
| T4.5 | Warn when one CSV row yields duplicate events | EVT-04, SRC-05 |
| T4.6 | Coordinates without the degree sign | SRC-02 |
| T4.7 | Movement with no mode, ending where an order event happened: review | SEG-09 |
| T4.8 | Reject rows where delivery is not after pickup | SRC-03 |
| T4.9 | Google-only import; warn on empty files | SRC-01, SRC-03 (warnings on empty files), shown at import by SRC-10 |
| T4.10 | Timestamps ending in "Z" | SRC-01 |
| T4.11, T4.11a | Unlock and reprocess one stop or leg; remember the last import paths | Dropped: the working DB is rebuilt from sources and vault answers (D-12) |
| T4.11b, T4.11b1, T4.11b2, T4.11c | Windowed re-run of the engine, neighborhood rebuild, "unlock and reprocess" button | Dropped: the working DB is rebuilt from sources and vault answers (D-12) |
| T4.12 | Back-to-back stops at different places with no trip between them | SEG-03 |
| T6.1 | A walk near home with no orders merges into the home stop | SEG-05 |
| T6.2 | Detour fields and padded points went stale after a stop was repointed | Dropped: trips are built once, nothing is repointed (SEG-01) |
| T6.3 | Unnamed stops with overlapping times needed a distance check to merge | Dropped: overlaps are impossible under SEG-01 |
| T6.4 | Minimum extra distance for detours | CAN-04 |
| T6.5 | Small gaps between stops with no activity lost real miles | SEG-03 (raw points first, then DIST-06) |
| T6.6 | A stacked pickup logged just after leaving was missing from the stop | EVT-03, EVT-07 |
| T6.7 | Stop typed customer with no order behind it | SEG-10 |
| T6.8 | Round trip with a near-zero straight line: look for a landmark at the far point | SEG-08, CAN-04 |
| T6.9 | Round-trip distance check left out the stop-to-first-point segments | DIST-02 |
| T6.10 | Auto-absorb trivial pass-through stops made by collision repair | Dropped: SEG-01 |
| T6.11, T6.12 | Zero-gap restaurant/customer pairs: rebuild the trip from raw points, not a straight line | SEG-03 (raw points first, then DIST-06) |
| T6.13 | Keep raw points available to later stages | SEG-02 |
| T6.14, T6.14a, T6.14b | Plaza detection and learned plaza radius | Dropped (D-01) |
| T6.14c | Prefer the plaza when a visit is ambiguous between stores | VEN-06 |
| T6.14d | Manual plaza review screen | Dropped (D-01) |
| T6.15 | Zero-gap repair should use raw points before a straight line | SEG-03 (raw points first, then DIST-06) |
| T6.16 | Synthesized pass-through stops never checked for order events | SEG-10, EVT-01 |
| T6.17 | One stop with pickups from two stores kept only one name | EVT-01 |
| T6.18 | Last trip of home, errand, first pickup counted as to_pickup | CLS-01 |
| T6.19 | Place-label banner shown on a stop that has orders | SEG-10 |
| T6.20 | Merge overlapping adjacent stops | Dropped: SEG-01 |
| T6.21 | Review notes in meters instead of miles | REV-05 |
| T6.22 | Substitution note quoted the parent trip's totals after a split | DIST-04, DIST-05 |
| T6.23, T6.99 | When a substituted distance needs review | DIST-04 |
| T6.24 | Review queue: show neighboring stops and trips | Not applicable: v1 review UI (REV-05 shows the evidence) |
| T6.25 | "Drive over 90 min" review had no note | REV-02, REV-05 |
| T6.26 | "Drive over 90 min" review overrode a confident personal trip | REV-02 |
| T6.27 | A stationary dwell hidden inside one activity | SEG-07 |
| T6.28, T6.29 | Gas station stop type and learning | LOC-04, CLS-14 |
| T6.30 | Small-gap reconciliation | Dropped: SEG-01; the raw-point trip window it added is SEG-03 |
| T6.31 | Continuity audit of every stop/trip boundary | SEG-01 (invariant test) |
| T6.32 | Small gaps between an existing stop and trip | Dropped: SEG-01 |
| T6.33 | A real trip that leaves a place and comes back to it | SEG-04 (a real drive keeps two stops at one place apart) |
| T6.34 | Lost movement found inside a stop's own time window | SEG-06 |
| T6.35 | A stop's departure stretched by a walk-removal pass | Dropped: SEG-01 |
| T6.36 | Combined "A + B" names stored as a fake store | Dropped: no combined names (EVT-01) |
| T6.37 | The same store renamed by DoorDash looked like two stores | VEN-05: the two names stay two venues (v1 only showed a hint) |
| T6.38, T6.38a, T6.38b, T6.38c, T6.38d | Plaza and store map editor; plaza and store merges | Dropped (D-01); manual store placement is VEN-07 |
| T6.39 | Idea: merge "virtual brand" listings into the real kitchen (never decided) | Dropped: never decided in v1; VEN-06 lists candidates instead |
| T6.40 | Plaza links to labeled places had no effect | Dropped (D-01) |
| T6.41 | Stop named after a store by proximity alone, with no order | SEG-10, VEN-06 |
| T6.42 | Name stops from nearby stores outside a dash too; cancelled-order flag only during a dash | VEN-06, CAN-01 |
| T6.43, T6.48 | Open issues of "apply a label to nearby stops" | LOC-03: labels apply on every recomputation, no bulk endpoint |
| T6.44 | Review context on the map; fix a neighbor in place | REV-05, CLS-13 (design 0045: review items and category answers on their day-view row, next to the map; D-67) |
| T6.45 | Reprocess sweep and import window disagreed, making duplicate trips | Dropped: no partial reprocessing (D-12, STO-03) |
| T6.46 | Import crash safety: duplicates on retry, lost trips | Not applicable: disposable working DB rebuilt from sources (D-12) |
| T6.47 | Weekly summary bucketed by UTC date | OUT-08 |
| T6.49 | Manual stop insertion swallowed errors and dropped a trip from the miles | Not applicable: v1 server path; answers trigger recomputation (D-12) |
| T6.50 | API type check on stop insertion | Not applicable: v1 Flask API |
| T6.51 | Merge stages deleted a trip the user had locked | Dropped: answers are keyed to source facts and survive recomputation (CLS-13) |
| T6.52 | v1 docs sync | Not applicable: v1 documentation |
| T6.53 | A short drive absorbed into a stop keeps its distance (carried to the next drive trip) | SEG-05 |
| T6.54 | Separate database for expensive data | Vault (D-12), its own file with migrations (STO-04, design 0020) |
| T6.55 | Crash checkpoint for the visit stage | Not applicable: disposable working DB (D-12) |
| T6.56 | Crash while writing a store-mismatch note | Not applicable: v1 code bug |
| T6.57 | A trip between two sessions took its context from the later one | SES-03 |
| T6.58 | Merge stages repointed a user-locked trip | Dropped: SEG-01, CLS-13 |
| T6.59 | Outlier test could delete every real observation of a store | VEN-01 (no observation is dropped, D-51) |
| T6.60 | Invalid category via the API dropped a trip from the totals | Not applicable: v1 Flask API |
| T6.61, T6.62 | Changing a trip's mode left detour and distance fields stale | Not applicable: an answer triggers a full recomputation (D-12); CLS-11 |
| T6.63 | Deductible categories defined in five places | OUT-02 |
| T6.64 | Drive total and weekly table used different filters | OUT-01, OUT-06 |
| T6.65 | Exports counted trips still in review as final, with no marker | OUT-05 (*Open*, issue #7) |
| T6.66 | Misleading code comment on an unreachable rule branch | Not applicable: v1 code comment |
| T6.67 | Cancelled-order check treated missing times as a short stop | CLS-07 (stops always have times under SEG-01) |
| T6.68 | Interpolated venue stops move to the learned store center | VEN-03 |
| T6.69 | Follow-up pass used clock order instead of neighbors in the chain | CLS-10 (SEG-01 makes neighbors unambiguous) |
| T6.70 | "Insert stop here" from a detour could pick the wrong store | VEN-06, CAN-04 |
| T6.71 | Home not found on sparse data; the user's home label ignored | LOC-01 |
| T6.72 | Reprocess was not transactional | Dropped: no partial reprocessing (D-12); the whole working DB is replaced in one transaction (STO-03) |
| T6.73 | Unknown segment types silently dropped; a missing time crashed the import | SRC-01, SRC-02 |
| T6.74 | Round-trip fix needs 2+ points; slow-average drives go to review | DIST-02, DIST-08 |
| T6.75 | Identical same-store pickups at the same instant collide in dedup | SRC-04 (whole order rows, so stacked orders stay two) |
| T6.76 | Doc-sync bundle | Not applicable: v1 documentation |
| T6.77 | Two different store-match radius formulas | Store match distance (RULES.md, Conventions); VEN-04, CLS-07 |
| T6.78 | Store radius ceiling | VEN-01 (places by 300 m grouping replace the ceiling, D-51) |
| T6.79 | Round-trip check and trip splitting used different anchor points | DIST-02, DIST-05 |
| T6.80 | Manually inserted stops skipped detour analysis | Not applicable: an answer triggers a full recomputation (D-12) |
| T6.81 | Missing user-lock guard in one update | Dropped: answers win by CLS-13 |
| T6.82 | Work/home suppression of cancelled orders keyed to the session, not to nearby orders | CAN-03 |
| T6.83 | Manual store placement | VEN-07; placing from the day view and review, design 0055 |
| T6.84 | A home visit splits the session | SES-02 |
| T6.85 | Always fold in honest observations | VEN-01 |
| T6.86 | Review screen Save and Approve buttons | Not applicable: v1 review UI (REV-05, REV-06) |
| T6.87 | Naming a merged overlapping visit by distance to each store | VEN-06 |
| T6.88 | Distance shorter than the straight line | DIST-03 |
| T6.89 | Store-mismatch: never for real visits, only beyond half a mile for interpolated stops | VEN-04; the check against a placed store is gone too (D-77, design 0055) |
| T6.90 | One order event claimed by two trips | EVT-01, EVT-04 |
| T6.91 | Strict matching of events to stop time windows | EVT-01 |
| T6.92 | Detour analysis skips only `to_pickup` and `delivery` trips linked to their order | CAN-04 |
| T6.93 | Learned store center for interpolated pickup stops | EVT-02, VEN-03 |
| T6.94 | Boundary nudge onto an event just outside a stop | EVT-03 |
| T6.95 | Order events with no stop at all | EVT-02, EVT-07 |
| T6.96 | Merge same-place stops across a data gap | SEG-04 |
| T6.97 | Continuity audit of the stop and leg chain | SEG-01 |
| T6.98 | Same-place merge distance | SEG-04 |
| T7.1 | Persistent routing cache, budget, rebuild a trip's route on request | DIST-06, DIST-09; cache and budget: NET-03, NET-04 (design 0055) |
| T7.2 | Explicit stage table in the import function | Not applicable: v1 code structure (no repair stages, SEG-01) |
| T7.3 | Plaza clustering with DBSCAN | Dropped (D-01) |
| T7.4 | Threshold report script | Replaced by the golden runner (`npm run golden`) and its threshold procedure: thresholds are judged on golden datasets (D-11; design 0016) |
| T7.5 | Don't overwrite earlier exports (skipped in v1) | Not applicable: v1 server export |
| T7.6 | Test-coverage exemption for money logic | Not applicable: project rule (CLAUDE.md, Engineering discipline) |
| T8.1 | Several vehicles (also in the Concepts table) | VEH-01 to VEH-04, OUT-10 |
| T8.2 | Odometer readings and reconciliation (also in the Concepts table) | VEH-05 to VEH-09, OUT-03 |
| T8.3 | Threshold sensitivity analysis script | Replaced by the threshold procedure of design 0016: each candidate value is run against the golden periods and the differences counted (D-11) |

Count: 150 items of BACKLOG_STATUS.md, all mapped (to a rule, dropped with a reason, or not
applicable), plus T6.91 to T6.99 from v1's code, tests and CLAUDE.md.

## Concepts

| v1 | Tripsheet |
| --- | --- |
| Plazas, plaza stops, combined "A + B" store names | Dropped (D-01): candidate venue lists (VEN-06) and stops with many events (EVT-01) |
| `user_override` columns on many tables | Answers in the vault keyed to source facts (CLS-13, REV-05) |
| `vehicles` table (T8.1) | Vehicles in the vault (VEH-01), plus ownership and Part V answers |
| `vehicle_ranges` table (T8.1) | In-use periods in local dates with an overlap default (VEH-02); trip vehicle by VEH-03, no-vehicle time by VEH-04 |
| `legs.vehicle_id` manual override (T8.1) | Vault answer keyed to a time range (VEH-03 a), so it survives recomputation |
| `odometer_readings` table (T8.2) | Readings in the vault (VEH-05) with a monotonic check (VEH-06); `excluded` becomes the "explained" answer of VEH-09 |
| Odometer reconciliation (T8.2) | VEH-09, per vehicle (v1 summed every vehicle's legs in the window) |
| Per-vehicle summary, "Unassigned" and "Ambiguous" buckets (T8.1) | OUT-10 rows and the "Unassigned" line (VEH-03 d, VEH-04) |
| Odometer CSV import and export (T8.2) | Dropped: the vault export round-trips readings (STO-05, STO-06) |
| Repairing stops and legs after the fact | The SEG-01 invariant |
| Geocoding cache, store locations, place labels, persistent DB | Vault (D-12); geocoding: `service_cache` of the shared client, Nominatim names keep only city and neighborhood (LOC-06, NET-04, design 0061) |
| Flask API and import progress over SSE | Messages between the worker and the UI; the import screen's progress per file (STO-10, design 0025) |
| Streaming JSON parsing (ijson) | SRC-11: the worker streams a Timeline export once at import and stores a compact copy (design 0028) |

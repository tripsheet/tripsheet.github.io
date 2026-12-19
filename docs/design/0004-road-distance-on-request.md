# 0004 — Road distance on request

Issue #19. Rules: DIST-09 (settled here). Builds on D-10, D-12, D-19, D-22. Roadmap: needs the
phase 3 trip view and vault and the phase 4 shared client (section 9).

## 1. Context

Timeline undercounts: on real data it adds up to about 0.85 of the odometer (DIST-07). Where the
dashcam recorded a trip, its track wins (D-19). Elsewhere the trip keeps Google's distance or a
DIST-02/03 substitute. D-22 lets the user ask a routing service for the trip's length on real
roads through its recorded points, one trip at a time, and accept it into the primary figure.

What v1 did: OSRM routed lost movement between two points, with a persistent cache and a request
budget (V1_TRACE.md:114: classifier/gps_cleanup.py:160-180, osrm.py, config.py:57; test
`test_osrm::test_budget_exhausted_skips_network_call`). Backlog item T7.1 asked to rebuild a
trip's route on request (LEGACY_MAP.md:196); v1 never built it, so there are no v1 tests for
it. v1 never routed through a trip's own points.

## 2. Goal and non-goals

Goal: on one drive trip, one button press gives a road distance through the trip's points (or
through its dashcam gaps). The view shows it next to the current distance and draws it. The
user can accept or undo. An accepted distance survives recomputation while the trip still
matches.

Non-goals: bulk routing or a "route all" button (policy, D-22); routing trips fully covered by
the dashcam (D-19); a second provider (section 5.8); changing DIST-06; showing the source of a
distance in the IRS log (D-27 fixes its columns; the evidence is in the app).

## 3. Rules

Changed: DIST-09 (Draft dropped, behavior settled, DIST-08 added to the items it resolves, a
clause for the VEH-09 dashcam share). No other rule changes. Request parameters and thinning
numbers live only in this note. The full statement is in RULES.md; this note explains it.

## 4. Data

**Route request** (core builds it, pure). The pieces to route, and one coordinate list: for each
piece its two anchors with the thinned points between them. Plus the timestamps, radiuses and
the anchor positions in the list.

- Whole trip (no dashcam run): one piece, start stop → end stop.
- Partly covered trip (DIST-07 d): one piece per gap, from the stop or fix before the gap to the
  fix or stop after it.

An anchor is listed once. When two gaps share a fix (the only fix between them), the first
piece ends at it and the second starts at it, both by its index.

**Vault, route cache** (expensive data, D-12; not dropped on recompute):

| Field | Value |
| --- | --- |
| key | SHA-256 hex of `service + " " + path and query` |
| service | `osrm-demo` |
| request | the path and query sent (what left the browser) |
| fetched at | UTC, set by the storage layer |
| response | the part of OSRM's answer core reads: `code`; per matching `confidence`, `distance`, `geometry` (polyline6), leg distances; per tracepoint `matchings_index` and `waypoint_index`, or null |

Only successful answers (`code: Ok`) are cached. Core interprets the stored response again on
every recompute, so a later fix to the interpretation needs no new request.

**Vault, road distance answer**:

| Field | Value |
| --- | --- |
| id | vault id |
| trip start, trip end | UTC |
| start stop, end stop | positions |
| pieces | time ranges of the routed gaps; empty for a whole trip |
| cache key | the route it came from |
| accepted meters | the distance the user accepted |
| replaced | the distance shown as current at that moment and its rule IDs |

At most one answer per trip: accepting deletes every answer whose time range overlaps the
trip's (5.5).

**Working DB**: the trip's distance, confidence and evidence as today; a stale answer becomes a
review item. Nothing new.

## 5. Algorithm

### 5.1 Which trips get the button

A drive trip (SEG-09, not taxi or other) that DIST-07 c does not cover. A partly covered trip
(DIST-07 d) routes only its gaps. A fully covered trip has no button (D-19).

### 5.2 Endpoint: `/match`, not `/route` with via points

`/route` must pass through every via point. One noisy phone point on the wrong side of a divided
road or on a parallel street adds a U-turn loop, so the distance grows by an error nobody drove.
For a tax figure that is the wrong direction to fail.

`/match` (map matching) is built for this input: it weighs each point by a radius, drops outliers
(null tracepoints), and reports a confidence per matching. It fails visibly (a split or a null
anchor) instead of inventing a loop.

Request: `GET /match/v1/driving/{lng,lat;...}` with `timestamps`, `radiuses`, `gaps=ignore`
(Timeline points are about a minute apart; the default `split` would cut at every 60 s gap),
`tidy=false` (we thin ourselves), `overview=full`, `geometries=polyline6`, `steps=false`,
`annotations=false`.

- Coordinates rounded to 5 decimals (about 1 m), `lng,lat` order.
- Timestamps in seconds since the first coordinate, not epoch seconds: OSRM uses only the
  differences, and the server does not learn the date. A start stop takes the trip's start
  time, an end stop the trip's end time, a fix its corrected time (SRC-06), a Timeline point its
  own time. They must strictly increase after rounding to whole seconds; one rule applied in
  list order ensures it: a point whose rounded timestamp is not greater than the last kept
  timestamp is dropped; an anchor whose rounded timestamp is not greater than the last kept
  timestamp gets the last kept timestamp plus 1 s. Anchors are never dropped.
- Radiuses: 100 m for stops (a stop position can be a building center or a parking lot), 50 m
  for Timeline points, 25 m for dashcam fixes.

### 5.3 Thinning

Limit: 100 coordinates per request (`osrm-routed`'s default `--max-matching-size`; the demo
server publishes no limit). At about 20 characters per coordinate plus timestamps and radiuses,
100 coordinates make a URL of about 3.5 KB, under the 8 KB GET limit reported for the demo
server's CDN.

1. Anchors are always kept, each counted once (section 4). Budget for other points = 100 −
   anchors. If there are 100 anchors or more, the button says "Too many gaps to route" and sends
   nothing.
2. Spacing s = max(100 m, total waypoint path of all pieces / budget). A piece's waypoint path
   runs from its first anchor through its points in time order; the segment from the anchor to
   the first point counts.
3. Walk each piece from its first anchor and keep a point when its path distance from the last
   kept point or anchor is at least s.

This keeps at most the budget, drops parked jitter, and spaces points evenly along the path. A
piece with no points between its anchors is matched on the two anchors alone, which amounts to
the shortest road route; the view says "no recorded points in this part".

### 5.4 Reading the answer

For each piece: its routed meters are the sum of the leg distances from its first anchor to its
last anchor. A piece is good when both anchors are matched (non-null) and in the same matching.
Points dropped inside a piece are fine and are counted.

Legs between pieces (across dashcam-covered parts) are ignored, and so is a split there.

- All pieces good: for a whole trip, the routed distance is its piece. For a partly covered
  trip it is the DIST-07 d distance with each gap's waypoint path replaced by its routed piece;
  the track and the straight stop-to-fix connectors where there is no gap stay as DIST-07 d
  has them. Either way, never less than the straight line between the two stops.
- A piece not good: no routed distance. The view says "The routing service could not follow
  this trip on roads" and draws what was matched. Nothing changes.
- `NoMatch`, `NoSegment`, `TooBig`, network error, HTTP 429 or 5xx, timeout: the error in plain
  words, nothing changes, nothing cached.

Shown: current distance and its rule IDs, routed distance, difference (miles and percent),
the matcher's lowest confidence among the pieces, "N of M points ignored", and the route on the
map (matched geometry for the pieces, dashcam track for covered parts).

### 5.5 Accept, undo

Accept writes the answer record. On recompute the trip's distance is the accepted meters,
confidence 1, evidence: DIST-09, the answer id, service, fetched time, matcher confidence,
points sent and ignored, and the replaced distance with its rules. These review items on the
trip resolve: DIST-04, DIST-06, DIST-07 d, DIST-08 (all say "the distance may be wrong").
DIST-08 resolves even if the accepted distance still averages under 2 mph: the user has seen the
route and confirmed the distance. Others stay: SEG-12, VEH-03, category, REV-02.

Accepting also deletes every other answer whose time range overlaps the trip's, so at most one
answer covers any stretch of time and a stale answer stops raising its review item once the user
routes again and accepts.

In VEH-09's dashcam share, a trip with an accepted answer counts only its DIST-07 b track part;
the routed pieces are not dashcam miles.

Undo deletes the answer. The cache entry stays, so pressing the button again costs no request.
The resolved items come back on recompute.

### 5.6 Matching an answer after recompute

Pure, in core. An answer applies to the drive trip whose start and end are each within 2 min of
the answer's, whose stops are each within 200 m of the answer's, and whose pieces are the same
in number with each boundary within 2 min. With SEG-01 (no overlaps) two trips can match only
if both are under 4 min; then the one whose start is closest wins.

- Exactly one match: applied.
- The trip is now fully covered by the dashcam: not applied, no review (D-19). The evidence says
  "an earlier accepted road distance is not used: the dashcam covers this trip".
- No match: drive trips overlapping the answer's time range that DIST-07 c covers get no review,
  only the evidence line above (a later dashcam file usually moves the boundaries by more than
  2 min, SEG-11). If every overlapping drive trip is covered, the answer is deleted. Each other
  overlapping drive trip gets a review item "The road
  distance you accepted earlier no longer fits this trip", with the old routed distance as
  evidence and two answers: "Route again" (the button) and "Keep the current distance" (deletes
  the answer). With no overlapping drive trip, the item is shown on the day.

Size: answers and trips are sorted by time once; matching is linear.

### 5.7 Requests and policy

All requests go through the shared client (src/services): one host, at most 1 request per
second for the whole app, a 20 s timeout, `referrerPolicy` that sends the origin (the policy asks
to identify the app; browsers do not let a page set User-Agent). The button is disabled while a
request is in flight. A cache hit sends nothing. OSRM and OSM attribution is shown with the
route.

### 5.8 CORS and fallback

The sandbox cannot reach the demo server, so nothing below is verified. `osrm-routed` sends
`Access-Control-Allow-Origin: *` since version 4.6, and browser libraries call the demo server
directly, but older reports say it was missing. The OSRM wiki says the current demo server falls
under the terms of FOSSGIS (routing.openstreetmap.de).

The first implementation task checks, from the deployed site and before anything else: that
`/match` is enabled on the demo server (and on the FOSSGIS host, if its terms are the ones that
apply); its maximum matching size; its radius cap; and CORS. It records the results and the
terms in ARCHITECTURE.md and lowers the 100-coordinate limit or the radiuses if needed. If
`/match` is not available, this design comes back for revision; there is no silent fallback to
`/route`.

If the demo server blocks browser calls or goes away, the button shows "Routing service not
available" and nothing else changes. A fallback is a provider with the user's own key
(ARCHITECTURE.md, External services), never a proxy or another way around a policy. Picking that
provider is a separate task, opened only if it happens.

CSP: add the host that check settles on (expected `https://router.project-osrm.org`, possibly
the FOSSGIS host) to `connect-src` in vite.config.ts in the PR that first sends a request.

### 5.9 Privacy

The trip's points leave the browser. Rounding does not help: a track's shape identifies the
roads anyway (DECISIONS.md, Why D-11). So the app sends only one trip (or only its gaps) per
press, relative times instead of dates, and no stop names. The button carries one line: "Sends
this trip's recorded points to the OSRM demo server." Nothing is sent automatically.

## 6. Edge cases

- Trip with no waypoints: matched on its two stops (shortest road route), labeled as such.
- A dashcam gap at the trip's start: the piece runs from the start stop to the first fix.
- Two Timeline points with the same rounded second: the later one is dropped.
- Match splits between pieces of a partly covered trip: fine; only splits inside a piece fail.
- An anchor dropped as an outlier: that piece fails (5.4).
- Routed distance shorter than current: shown and acceptable the same way; the difference is
  negative.
- Trip later split by DIST-05 or reshaped by a new import: stale answer, review (5.6).
- A dashcam file imported later covers the trip fully: answer ignored, no review (D-19), even
  when SEG-11 moves its boundaries so that the answer no longer matches.
- Later covered only partly, after a whole-trip answer: pieces differ, stale, review.
- Pressing again after accept with the same inputs: cache hit, same numbers, no request.

## 7. Test plan

Unit tests in src/core with synthetic fixtures (invented coordinates in open country, no real
places):

- `dist09-thin.json`: 400 points along an invented line; the request has at most 100
  coordinates, keeps both stops, spacing at least 100 m, timestamps relative and increasing.
  A point in the same second as the end stop is dropped and the stop kept; of two points in one
  second the later is dropped.
- `dist09-gaps.json`: a partly covered trip with a gap at the start and one in the middle;
  two pieces with the right anchors; only the gap points are in the request. A second case with
  two adjacent gaps sharing one fix: the fix appears once, both pieces use its index, and the
  anchor count counts it once.
- `dist09-match-ok.json` / `dist09-match-split.json`: stored OSRM responses (invented). Ok gives
  the leg sums plus track length; a split inside a piece gives no distance; a split between
  pieces does not matter; a null anchor fails.
- `dist09-answer-match.json`: answer applied within 2 min and 200 m; a boundary moved by 3 min
  gives the stale review; full dashcam coverage gives no review, also when a later dashcam file
  moves a boundary by more than 2 min; accepting a new answer over a
  stale one deletes it and the review item is gone.
- Distance assembly: a partly covered trip equals DIST-07 d with the gap paths swapped for the
  routed pieces; an accepted trip under 2 mph raises no DIST-08 item; its VEH-09 dashcam share is
  its track part only.

Critical failure path: any failed or partial answer leaves the trip's distance unchanged.

Golden impact: none by rule. Golden datasets hold no user answers of this kind, and nothing is
routed without a press.

## 8. Where the button is offered (D-32)

Kirill chose option B on 2026-12-07 (issue #19). The button is on every eligible trip, and also
inside those trips' review items that already doubt the distance (DIST-04, DIST-06, DIST-07 d,
DIST-08), so the user meets it where the doubt is raised. No new signal: there is no ranked list
of trips that "may be undercounted" and no estimate of which trips would gain, because offering
routing only where it adds miles would tilt the total upward in a way an auditor could question.
Rejected: A (no hint, button on the trip view only) and C (B plus a ranked list by a new
estimate).

## 9. Dependencies and build order

Needed first:

1. Phase 2: Trip with stops, waypoints, dashcam coverage (DIST-07 a), DIST-01–08, the review
   queue model.
2. Phase 3: vault (SQLite on OPFS) with the two records of section 4; the trip view with a map.
3. Phase 4: the shared client with rate limiter and vault cache. If DIST-09 is wanted before
   phase 4, the client is built for it first, as its first user, not as a one-off fetch.

All of DIST-09, its pure src/core parts included (thinning, request, reading the response,
answer matching, distance assembly, the polyline6 decoder), is built in the task that adds the
trip view, so no code waits unused.

## 10. Implementation notes (issue #19, 2026-12-19)

What the build settled or changed. RULES.md DIST-09 has the same readings.

- **Server check (5.8).** From this session, router.project-osrm.org and routing.openstreetmap.de both
  answer `/match` with `Access-Control-Allow-Origin: *`. Both refuse more than 10 coordinates
  ("Too many trace coordinates") and any radius over 40 m, with HTTP 400 `TooBig`. So 5.3's limit is
  10, not 100, and the radiuses are 40 m for stops and Timeline points, 25 m for fixes. A trip with
  more than 4 separate gaps (10 anchors) says "Too many gaps to route in one request". With at most 8
  thinned points the matcher works close to a route through via points, with its outlier handling;
  whether a press may send several requests for one trip is a question for Kirill, not built.
  The host stays router.project-osrm.org (policy `osrm`); its CSP entry is added.
- **Cache (section 4).** The shared client (design 0055) keeps the whole answer text under the same
  key, not the reduced record of section 4.
- **Plans.** Recompute stores each eligible trip's plan (request path, pieces with anchor indices,
  kept meters, track meters, straight line, SEG-05 carry, current distance) in a working DB table
  `road`, keyed by seq, so the page can send a request without the raw points.
- **Accept.** The page sends only the trip's seq. The storage worker reads the plan, looks up the
  cached answer by the plan's key, reads it again with the core reader and stores the answer; the
  page never supplies a distance. A road answer can be removed through the answer screen (Undo,
  "Keep the current distance") but only stored this way. Vault import checks its shape with bounds
  (meters at most 2,000 km, at most 10 points sent).
- **Gaps.** A gap is a DIST-07 d join longer than 60 s (DIST-07 a). Gaps between fixes inside one
  dashcam part stay as DIST-07 measures them (the part's track).
- **Distance.** Routed = max(kept + routed pieces, straight line) + SEG-05 carry. An accepted distance
  has source `road`, confidence 1, and records its DIST-07 b track meters (`track`) for VEH-09.
- **Obsolete answers.** An answer whose every overlapping drive trip the dashcam covers is deleted by
  the recompute that finds it (D-47 (4)).
- **Map.** The view draws every matching's geometry in green, under the tracks.
- **Saved map answers (D-78).** Advanced cleanup has "Clear saved map answers".
- **Order with EVT-08.** Answers are applied after EVT-08's placement, because the day's plans are built from
  the final items: an answer accepted on a part of a split meets that part again. EVT-08 never splits a trip
  that a stored answer matches whole. Waypoints are `timelinePath` points only (Conventions); the track only
  measures.

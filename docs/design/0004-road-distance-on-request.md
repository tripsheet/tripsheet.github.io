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

Changed: DIST-09 (Draft dropped, numbers settled, DIST-08 added to the items it resolves). No
other rule changes. The full statement is in RULES.md; this note explains it.

## 4. Data

**Route request** (core builds it, pure). The pieces to route, and one coordinate list: for each
piece its two anchors with the thinned points between them. Plus the timestamps, radiuses and
the anchor positions in the list.

- Whole trip (no dashcam run): one piece, start stop → end stop.
- Partly covered trip (DIST-07 d): one piece per gap, from the stop or fix before the gap to the
  fix or stop after it.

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
| id, entry order | vault id; sequence number from storage ("latest wins" without a clock in core) |
| trip start, trip end | UTC |
| start stop, end stop | positions |
| pieces | time ranges of the routed gaps; empty for a whole trip |
| cache key | the route it came from |
| accepted meters | the distance the user accepted |
| replaced | the distance shown as current at that moment and its rule IDs |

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
  differences, and the server does not learn the date. Strictly increasing; a point whose
  rounded second does not increase is dropped.
- Radiuses: 100 m for stops (a stop position can be a building center or a parking lot), 50 m
  for Timeline points, 25 m for dashcam fixes.

### 5.3 Thinning

Limit: 100 coordinates per request (`osrm-routed`'s default `--max-matching-size`; the demo
server publishes no limit). At about 20 characters per coordinate plus timestamps and radiuses,
100 coordinates make a URL of about 3.5 KB, under the 8 KB GET limit reported for the demo
server's CDN.

1. Anchors are always kept. Budget for other points = 100 − anchors. If anchors alone exceed
   100 (over 50 gaps), the button says "Too many gaps to route" and sends nothing.
2. Spacing s = max(100 m, total waypoint path of all pieces / budget).
3. Walk each piece in time order and keep a point when its path distance from the last kept point
   (or anchor) is at least s.

This keeps at most the budget, drops parked jitter, and spaces points evenly along the path. A
piece with no points between its anchors is matched on the two anchors alone, which amounts to
the shortest road route; the view says "no recorded points in this part".

### 5.4 Reading the answer

For each piece: its routed meters are the sum of the leg distances from its first anchor to its
last anchor. A piece is good when both anchors are matched (non-null) and in the same matching.
Points dropped inside a piece are fine and are counted.

Legs between pieces (across dashcam-covered parts) are ignored, and so is a split there.

- All pieces good: routed distance = for a whole trip, the piece; for a partly covered trip,
  DIST-07 b track length over the covered parts plus the pieces. Never less than the straight
  line between the two stops (as DIST-07 c, d).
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
trip resolve: DIST-04, DIST-06, DIST-07 d, DIST-08 (all say "the distance may be wrong"). Others
stay: SEG-12, VEH-03, category, REV-02.

Undo deletes the answer. The cache entry stays, so pressing the button again costs no request.
The resolved items come back on recompute.

### 5.6 Matching an answer after recompute

Pure, in core. An answer applies to the drive trip whose start and end are each within 2 min of
the answer's, whose stops are each within 200 m of the answer's, and whose pieces are the same
in number with each boundary within 2 min. With SEG-01 (no overlaps) two trips can match only
if both are under 4 min; then the closest start wins.

- Exactly one match: applied.
- The trip is now fully covered by the dashcam: not applied, no review (D-19). The evidence says
  "an earlier accepted road distance is not used: the dashcam covers this trip".
- No match: each drive trip overlapping the answer's time range gets a review item "The road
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

The sandbox cannot reach the demo server, so CORS is unverified here. `osrm-routed` sends
`Access-Control-Allow-Origin: *` since version 4.6, and browser libraries call the demo server
directly, but older reports say it was missing. The first implementation task checks it from
the deployed site before anything else.

The OSRM wiki says the current demo server falls under the terms of FOSSGIS
(routing.openstreetmap.de); the implementer reads that page and records the limits in
ARCHITECTURE.md.

If the demo server blocks browser calls or goes away, the button shows "Routing service not
available" and nothing else changes. A fallback is a provider with the user's own key
(ARCHITECTURE.md, External services), never a proxy or another way around a policy. Picking that
provider is a separate task, opened only if it happens.

CSP: add `https://router.project-osrm.org` to `connect-src` in vite.config.ts in the PR that
first sends a request.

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
- A dashcam file imported later covers the trip fully: answer ignored, no review (D-19).
- Later covered only partly, after a whole-trip answer: pieces differ, stale, review.
- Pressing again after accept with the same inputs: cache hit, same numbers, no request.

## 7. Test plan

Unit tests in src/core with synthetic fixtures (invented coordinates in open country, no real
places):

- `dist09-thin.json`: 400 points along an invented line; the request has at most 100
  coordinates, keeps both stops, spacing at least 100 m, timestamps relative and increasing.
- `dist09-gaps.json`: a partly covered trip with a gap at the start and one in the middle;
  two pieces with the right anchors; only the gap points are in the request.
- `dist09-match-ok.json` / `dist09-match-split.json`: stored OSRM responses (invented). Ok gives
  the leg sums plus track length; a split inside a piece gives no distance; a split between
  pieces does not matter; a null anchor fails.
- `dist09-answer-match.json`: answer applied within 2 min and 200 m; a boundary moved by 3 min
  gives the stale review; full dashcam coverage gives no review.

Critical failure path: any failed or partial answer leaves the trip's distance unchanged.

Golden impact: none by rule. Golden datasets hold no user answers of this kind, and nothing is
routed without a press.

## 8. Open questions

**Q1. Should the app point the user to trips that would likely gain from routing?** The issue
leaves it open. The answer changes only which trips show a hint; the button, the request and the
acceptance stay the same either way.

- A. No hint. The button is on every eligible trip; the user picks.
- B. Put the button inside the review items that already doubt a trip's distance (DIST-04,
  DIST-06, DIST-07 d, DIST-08), plus on every eligible trip as in A. No new signal.
- C. B plus a ranked list "may be undercounted", by a new estimate (for example the largest jump
  between consecutive points, or Google's distance against the point path).

Recommendation: B. It uses only doubts the rules already raise, adds no heuristic to explain,
and keeps one press per trip. C invites routing only the trips that gain, which tilts the total
upward in a way an auditor could question.

Until Kirill answers, build A; B and C add to it without changing anything else.

## 9. Dependencies and build order

Needed first:

1. Phase 2: Trip with stops, waypoints, dashcam coverage (DIST-07 a), DIST-01–08, the review
   queue model.
2. Phase 3: vault (SQLite on OPFS) with the two records of section 4; the trip view with a map.
3. Phase 4: the shared client with rate limiter and vault cache. If DIST-09 is wanted before
   phase 4, the client is built for it first, as its first user, not as a one-off fetch.

Pure src/core pieces that can be built now, on plain arrays of `{ lat, lng, time }` with no Trip
type: thinning (5.3), request building (5.2), reading a stored response into per-piece meters
(5.4), the polyline6 decoder for the map. Answer matching (5.6) and distance assembly wait for
the phase 2 Trip type. Building them early is optional: nothing uses them until the trip view
exists.

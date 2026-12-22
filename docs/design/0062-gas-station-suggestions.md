# 0062. Gas station suggestions and the OpenStreetMap lookup

Issue #277 (feature). Rules: LOC-04 (readings added), REV-08 (one reading). Builds on designs 0005
(gas stations), 0050 (unexplained stops) and 0055 (shared service client). Decisions read: D-22,
D-33, D-72. New: D-84.

## 1. Context

The issue says learned stations already fire. They did not: `learnStations` and `stationAt`
existed, but nothing called them, and no "Gas station?" item was ever raised (design 0015 left
LOC-04 b and e to their own issue). So this task builds the suggestion with both sources, its
answers (d) and the merge with CAN-01 and CAN-02 (e), and adds the tile lookup (c).

### 1.1 How many tiles (measured)

The full pipeline ran on the raw exports in the private fixtures (about 18 months) with no answers.

| | Count |
| --- | --- |
| Candidate stops (LOC-04 b, before any source) | 385 |
| Of them passed through by CAN-07 with no question | 118 |
| Of them with an open CAN-07 item | 58 |
| Of the 385, never approved in bulk because the answer could add miles or CAN-07 is open (section 5) | 116 |
| Distinct 0.1 degree tiles | 31 |

31 queries fit the 100 a day budget in one visit, and later imports add a tile only for a new area.
How many of the 385 lie near a fuel element is not known: overpass-api.de cannot be reached from the
development session, so the live answer, its size and its CORS header are unchecked until the
deployed app asks.

## 2. Goal and non-goals

Goal: a short stop near a learned station or an OSM fuel element is suggested, with evidence, and
confirmed one by one or in bulk. Non-goals: typing a stop without an answer; marking any stop by
hand (still only CAN-07's "Refueling"); tuning the window, the 100 m or the confidences.

## 3. Where it is computed

When the queue is read, not in the pipeline. A suggestion changes no category, distance or total, so
a tile that arrives should not cost a full recompute (about a minute on a phone).

- `src/core/gas.ts`: `gasStops` (candidates, independent of answers) and `suggestGas` (the sources).
- A run stores `gasStops` as an output of the working DB, with the Google visit's place id;
  `PIPELINE_VERSION` 25.
- `src/worker/gas.ts`: applied answers, fresh cached tiles and candidates give the suggestions and
  the list of tiles still waiting. `buildQueue` turns them into items, so the day view shows them too.
- `src/services/overpass.ts`: the tile's request path and the answer reader. `src/app/FuelLookup.tsx`
  runs the loop on the Review page.

Rejected: the cache as a pipeline input (a recompute per lookup, and the recorded vault inputs of
STO-16 would have to cover the cache).

## 4. Data

No schema change. "Not a gas station" is a `kept` answer with rule `LOC-04`: its key (start and end
within 2 min, position within 200 m) is exactly what LOC-04 (d) asks for. Answers are read as applied
only (STO-16 e); a saved one shows as "not applied yet" on its item.

## 5. Edge cases

- Station across a tile edge: the box is widened by 0.002 degrees, a constant, so the request still
  tells no more than the tile.
- Over budget, offline, HTTP error: the loop stops, the page says how many map areas wait and why;
  learned stations still suggest. Reopening the page or Try again goes on.
- Tile older than 180 days: not read (NET-04); it waits and is asked again.
- Stop already explained (Personal, Waiting, Cancelled order, CAN-01/02 left as computed): no
  suggestion, so a bulk approve can never replace such an answer.
- OSM names are untrusted: cleaned, at most 80 characters, shown as text.

- Miles: most answers only rename a drive that is already deductible. Between a dash and a Flex
  block (D-33), or where the drive in is in review, a "gas station" answer adds miles. REV-06 never
  adds miles in bulk from a suspicion, so `gasMayAddMiles` leaves those out of bulk approve.
- Source gone while an answer waits (saved map answers cleared, tile expired): the item stays with
  the answer, so "Leave as computed" cannot be approved over it.

## 6. Tests

tests/core/gas.test.ts (window, events, both sources); tests/worker/gas.test.ts (fake transport:
suggestion from OSM, tile over budget, cached and expired tile, unfinished query; answers, bulk,
combined items, CAN-07). Golden impact: none; no category or distance changes.

## 7. Question answered

A short stop during a dash is passed through with no question (D-72 (6)), yet LOC-04 (b) would
suggest a gas station there. Kirill, 2026-12-22: suggest it (D-84).

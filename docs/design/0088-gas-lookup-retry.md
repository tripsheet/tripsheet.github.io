# 0088. The gas station lookup tries again by itself

Issue #585 (feature). Decision: D-132. Rules: LOC-04 (c), NET-02 (wording). Changes design 0062, section 5.

## Problem

Overpass is a shared free server and often answers "too busy" (HTTP 504 or 429) for a few seconds. One such
answer ended the whole lookup until the user pressed Try again.

## Design

The loop in `src/app/fuelTiles.ts` changes; the shared client still never retries.

- Temporary (429, 5xx, timeout, no connection): up to three tries, 15 s and then 30 s apart. The server itself
  asks for at least 10 s.
- Still failing: the tile is skipped for this visit, like a tile with a bad answer, and the next one is asked.
- Three skipped tiles in a row: the service is down, so the loop stops. Every try counts toward the daily limit of 100
  requests; without this stop 31 tiles would use 93 of them.
- The daily limit, being offline or another 4xx: stops at once, as before.
- The pause is outside the client's lane, so "places around this stop" (VEN-06) is not held up by it. Leaving the page
  ends it.

Rejected: retries inside the client (they would apply to every service), and a second Overpass server (one more host
that sees the user's areas).

No category, distance or total changes. Test: tests/worker/gas.test.ts, with fake answers and a fake pause.

# 0061. City and neighborhood names from Nominatim

Issue #276 (feature). Rules: LOC-06 (readings added), NET-01 and NET-04 (one policy field
added). Builds on designs 0035 (IRS log) and 0055 (shared service client). Decisions read:
D-10, D-12, D-27, D-78. No open question for Kirill (section 8).

## 1. Context

D-27 and LOC-06 say a delivery row of the IRS log reads "DoorDash customer, <city>,
<neighborhood>" and a refuel row "Gas station, <city>", from reverse geocoding through
Nominatim, cached in the vault by position rounded to about 100 m, keeping only the city and
neighborhood. Design 0035 left the geocoder as a follow-up (0035, section 8, last paragraph), so
today every such row shows only "DoorDash customer" or "Gas station" (src/core/log.ts:76, :78).

The shared client exists (design 0055, src/services/client.ts). It caches the whole answer text,
keyed by service and path (NET-04, client.ts:208). A Nominatim answer holds a street address, so
it must not be cached as it is. Nothing calls Nominatim yet, so no such row exists.

v1 had a geocoding cache in its persistent database (docs/spec/LEGACY_MAP.md:223); the v1 copy
in the private fixtures has it empty, so v1 never ran it on Kirill's data. The v1 repository
could not be opened from this session; nothing in this note depends on v1 behavior.

### 1.1 How many lookups (measured)

The full pipeline (`runPipeline`, then `buildReport` and `buildLog` as the worker does,
src/worker/report.ts:51) ran on every raw export in the private fixtures, with no answers and
the assumed car. Only aggregate counts are reported. With no answers, trips in review are not rows, so an upper bound (every delivery
or refuel drive trip, in review or not) is given too.

| | 2025 log | 2026 log | Both | Upper bound |
| --- | --- | --- | --- | --- |
| Rows to name (customer or gas) | 1,651 | 4,395 | 6,046 | 6,494 |
| Distinct ~100 m cells | 1,427 | 3,380 | 4,437 | 4,691 |
| Days with such rows | 123 | 313 | 436 | 436 |
| New cells per day: median / 90% / max | 12 / 18 / 23 | 10 / 18 / 33 | 10 / 17 / 27 | 10 / 18 / 29 |

No gas rows appear without answers (CLS-14 needs the user's "Refueling"); they are a few per week
and mostly fall in cells already known. Rounding saves about a quarter of the lookups.

### 1.2 Against Nominatim's policy

- 1 request per second, single thread: the client's one lane (NET-02) does it.
- Identify the app: the page origin goes as Referer (NET-01).
- Cache results, never repeat a query: cached forever (NET-04); a cell is asked once.
- No periodic bulk geocoding, no systematic grid queries: lookups run only when the user opens
  the log, only for real stop positions; nothing on a timer, on import or in the background.
- First opening of a year: about 3,400 lookups, about 56 minutes at 1 per second. That is a
  one-time bulk task, which the policy allows when small, single-threaded, rate-limited and
  cached; all four hold, and it never repeats unless the user clears saved map answers (D-78).
- Daily growth: about 10 new cells per work day (at most about 30), so 10 to 30 seconds. Opening
  the log once a week costs about 1 to 2 minutes of lookups.
- Limit: the policy counts all users together, and each browser holds only its own share. At
  Tripsheet's few users that is within policy (design 0055, 5.1). If that changes, the fallback
  is a provider with the user's own key (docs/ARCHITECTURE.md, External services).

Verdict: within policy. The policy page could not be fetched from this session; the points above
are the ones docs/ARCHITECTURE.md already records.

## 2. Goal and non-goals

Goal: the log view, its print and its CSV show the city and neighborhood once known, filled from
Nominatim while the log is open, without ever waiting on the network.

Non-goals: no street address kept or shown (D-27); no change to which trips are rows, to miles or
to categories; no other geocoding; other LOC-06 naming rules stay as they are.

## 3. Rules

**LOC-06**: the sentence "Until the geocoder exists (follow-up), no city or neighborhood is
added." is replaced by readings (design 0061):

(a) The position is the stop E that names the row (after skipping, as above; a joined row's
last trip). It is rounded to a cell: latitude and longitude each to 0.001 degree (about 111 m
north-south, 75 to 100 m east-west in the contiguous US). Only the cell center is sent, and the
request path, so the cache key (NET-04), is the cell.

(b) The request is `/reverse?format=jsonv2&lat=<lat>&lon=<lon>&zoom=14&addressdetails=1&accept-language=en`,
both numbers with exactly 3 decimals. Zoom 14 is neighborhood level, so the answer names no
street.

(c) Kept from the answer's `address`: city = the first non-empty of `city`, `town`, `village`,
`hamlet`; neighborhood = the first non-empty of `neighbourhood`, `quarter`, `suburb`, dropped
when it equals the city (ignoring case). Runs of white space and control characters become one
space; each name is trimmed and cut to 80 characters. An answer with `error` (no place there)
keeps both empty and is cached like any answer. Anything else is a bad answer (NET-05), not
cached. No other field is stored.

(d) Names: "DoorDash customer, <city>, <neighborhood>", or "DoorDash customer, <city>" with no
neighborhood; "Gas station, <city>". With no city, the generic name stays.

(e) When: only while the IRS log view is open; never from import, a recompute or the workers.
The page asks for each distinct cell of the shown rows in row order (oldest first), one at a
time through the shared client: a cached cell answers at once, a new one at most 1 per second.
Rows update as names arrive. Leaving the view stops the lookups. The view, the print and the
CSV use the names known at that moment; nothing waits.

(f) Failures: offline sends nothing, and cached names still fill in. A bad answer leaves that
row generic. Any other failure (network, timeout, HTTP status, storage) stops the lookups for
this visit; a line shows the failure's fixed message and "Try again". Rows without a name keep
the generic one.

(g) The view and its print say "Place names © OpenStreetMap contributors", linked to
https://www.openstreetmap.org/copyright, when at least one row shows a looked-up name. A
progress line, not printed, shows "Place names: N of M looked up" while some are missing.

**NET-01**: the policy also holds the part of an answer the client keeps (NET-04); Nominatim's
keeps the city and neighborhood (LOC-06).

**NET-04**: added: "A policy may keep only part of an answer: the client turns every fetched
answer into that part first, and the caller's check, the cache and the caller see only that
part; the full answer is never stored or returned. A part that cannot be made is a bad answer.
Nominatim keeps only the city and neighborhood (LOC-06, design 0061)."

## 4. Data

- Vault: no schema change. A Nominatim row of `service_cache` holds the path with the rounded
  cell and the kept part, `{"city":"…","neighborhood":"…"}` (either may be null), never the raw
  answer. Not exported, as before (NET-04); "Clear saved map answers" (D-78) clears it.
- Core (src/core/log.ts): `LogRow.at: LatLng | null`, the position of E for `customer` and
  `gas` rows, null for any other; a joined row takes its last trip's. `Place = { city: string |
  null; neighborhood: string | null }` and `withPlace(row, place): string`, the names of 3 (d).
  `destination` keeps the generic name, so totals and core stay as they are.
- Services: `ServicePolicy.keep?: (text: string) => string | null`. One field rather than a
  caller option, so no caller can store a raw Nominatim answer by mistake. src/services/nominatim.ts
  (new) holds `cellOf`, `reversePath`, `keepPlace` (the policy's `keep`) and `readPlace` (the
  check, and the reader of a kept part).
- Working DB: unchanged.

## 5. Algorithm

1. The worker's log page carries `at` on each row (no other change).
2. On the page, the distinct cells of the rows with `at`, in row order, form the list. A map
   from cell to `Place` lives in the view's state and survives a reload of the rows.
3. One loop, started when rows show and stopped when the view closes or the rows change: for
   each cell not yet in the map, await `services.request({ service: 'nominatim', path, valid })`.
   On success, add the place. On `offline` or `bad-answer`, go on. On any other failure, stop
   and show its message with "Try again".
4. Cache hits arrive in bursts; the view updates at most a few times per second.
5. Shown, printed and exported destinations come from `withPlace(row, map.get(cell))`; the CSV
   goes through `logCsv` as now.
6. In the client, after decoding a fetched answer: if the policy has `keep`, replace the text
   with `keep(text)` (a throw or null is a bad answer), then the check, the cache and the
   result as before.

Cost: one worker round trip per cached cell (about 3,400 for a year), a few seconds; one second
per new cell.

## 6. Edge cases

- Two rows in one cell, or two requests in flight for it: one lookup (loop and client dedupe).
- A stop near a cell edge gets the name at the cell center, at most about 70 m off.
- Rounding gives "-0.000" for a tiny negative: written "0.000", so the key is stable.
- City missing but neighborhood present: generic name. Neighborhood equal to city: city only.
- Names with accents or other scripts are kept as text; never HTML (CLAUDE.md rule 7). The
  destination starts with "DoorDash" or "Gas", and `csvCell` still neutralizes every cell.
- A recompute while lookups run: rows reload, known names stay, the loop restarts on the new list.
- Pending answers (STO-16): no rows show, so no lookups, until they are applied.
- HTTP 429 or 403 from Nominatim: the loop stops for this visit; nothing is retried.
- A cached row that fails the check (an older format) is fetched again (NET-04).
- After "Clear saved map answers", the next opening asks every cell again, once.

## 7. Test plan

Synthetic answers only, written inline (an invented town, "Springfield", with an invented road
and house number in the fake answer). Fake fetch, clock and store, as tests/services/client.test.ts.

- tests/services/nominatim.test.ts
  - hit: one request to the expected URL with the rounded cell; the store holds only
    `{"city":"Springfield","neighborhood":"Downtown"}`, and neither the road nor the house number.
  - cache hit: a second position in the same cell sends nothing.
  - failure: HTTP 500 and network: nothing stored; the row name stays "DoorDash customer".
  - `keepPlace`: key order, neighborhood equal to city, `error` answer, junk, control
    characters, the 80 cap. `cellOf`: rounding and -0.
- tests/services/client.test.ts: a policy `keep` result is what the check, the cache and a
  sharing caller see; `null` gives bad-answer and caches nothing.
- tests/core/log.test.ts: `at` on customer and gas rows, the last trip's on a joined row, null
  otherwise; `withPlace` for the four name shapes.
- tests/app/placeNames.test.ts: the loop asks oldest first, once per cell, goes on after
  offline, stops after a network failure, stops when cancelled.
- Golden impact: none (destinations are not compared; no figure changes).

## 8. Open questions

None. LOC-06 and D-27 already settled the names and the source; this note only fixes when and how
they are fetched, inside the policy.

Files the implementation touches: src/services/policies.ts, src/services/client.ts,
src/services/nominatim.ts (new), src/services/index.ts (stale comment), src/core/log.ts,
src/app/Log.tsx, src/app/placeNames.ts (new: the loop), src/app/CleanupPanel.tsx ("Clear saved
map answers" text also names place names), vite.config.ts (`connect-src` adds
https://nominatim.openstreetmap.org), and the tests above.

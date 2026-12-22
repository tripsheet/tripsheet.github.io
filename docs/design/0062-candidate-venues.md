# 0062. Candidate venues for unexplained stops

Issue #278 (feature). Rules: VEN-06 (readings), CAN-07 (d), LOC-06, NET-01, NET-04, STO-02 (proposed
text in section 3; docs/spec/RULES.md changes only after the answers). Builds on designs 0050 (CAN-07),
0055 (shared service client) and 0061 (Nominatim). Decisions read: D-01, D-10, D-12, D-27, D-52, D-67,
D-72, D-77, D-78. Three questions for Kirill (section 8).

## 1. Context

CAN-07 asks "What was this stop?" for a stop in a dash with no order event. The user picks one of
four answers. The only help is one evidence line, "venues near the stop: ...", with every registry
store in match distance (`venuesNear`, src/core/venues.ts; src/core/classify.ts, pass 8). It has no
distances, no order the user can see, and no places outside the DoorDash history.

VEN-06 promises more: registry stores plus map places, ranked, with confidence, never one guess.

v1 grouped stores into plazas (stages 6.2 and 6.3, docs/spec/LEGACY_MAP.md:37-38). D-01 dropped
them for this list. v1 looked up no map places. Its repository could not be opened from this session,
so no v1 code or test is cited.

### 1.1 Measured on the private fixtures

Full pipeline, no answers. Counts only. "Cells" are positions rounded to 0.001 degree (section 3).

| Stops | Count | 0 / 1 / 2+ registry stores | Cells | Per work day, median / max |
| --- | --- | --- | --- | --- |
| CAN-07, open question | 79 | 21 / 6 / 52 | 74 | 1 / 2 |
| CAN-07, all (short windows too) | 229 | 58 / 20 / 151 | 187 | 1 / 3 |
| CAN-05, open | 7 | 0 / 0 / 7 | 4 | 1 / 1 |
| CAN-01 and CAN-02, open | 0 | - | 0 | - |

Per day counts only days with such a stop, cut at 04:00 local time, close to but not exactly the
app's work days.

- An open CAN-07 stop has a median of 3 registry stores, 16 at the 90th percentile, 31 at most.
  19 of the 79 have more than 8, so the list needs a cut.
- In 33 of the 79 the second store is within 50 m of being as near as the first. "The nearest
  store" is often a coin toss.
- 58 of the 79 have a DoorDash store near. A store nearby does not show that an order was cancelled.
- 21 of the 79 have no store at all: only the map can help there.

## 2. Goal and non-goals

Goal: at an unexplained stop the user sees a short ranked list of places, from the registry and, on
request, from OpenStreetMap, and can pick one. Nothing is chosen for him.

Non-goals: Google Places (follow-up); any change to VEN-01 to VEN-05 and VEN-07; new review items;
a pick teaching the registry; gas station suggestions (#277); typed names (D-72, Q4 a).

## 3. Rules (proposed text)

**VEN-06**, readings:

(a) Where. Every stop with CAN-07 evidence, wherever its four answers show: the review item (Review
page and day view) and the day-view row of a short window or an answered stop. Not CAN-01, CAN-02 or
CAN-05: their only answer is "Leave as computed" (D-52), so a pick would have nothing to answer; they
keep their stores as text. LOC-04 (e) has no list of its own: at a CAN-07 stop, "Refueling" is
already one of the answers.

(b) Registry places: stores in the store match distance (Conventions), each once, with the distance
to its nearest matching place and the number of past pickups at its matching places.

(c) Map places: OpenStreetMap features within 200 m of the stop (to the feature's center) with a
`shop` tag, or an `amenity` of `restaurant`, `fast_food`, `cafe`, `food_court`, `ice_cream`, `bar`,
`pub`, `fuel`, `charging_station`, `car_wash`, `pharmacy`, `bank`, `post_office`, `library`,
`hospital`, `clinic`, `doctors` or `dentist`. One with no name is left out, except fuel ("Gas station").
200 m is a starting value.

(d) Confidence: how likely the stop was at this place, never what happened there. Within 50 m 0.5,
100 m 0.4, 200 m 0.3, farther 0.2; plus 0.1 with 3 or more past pickups. Starting values. It feeds no
category and no other confidence.

(e) Ranking: confidence, then distance, then name. A map place with the same name as a registry
store (ignoring case) is dropped; other spellings stay as two lines (VEN-05: names are not parsed).
The first 8 show; "Show all N" opens the rest.

(f) Each line reads: name, distance, "N pickups before" or its map kind, confidence. With no place:
"No known places near this stop."

(g) The map request: `/interpreter?data=` with this query, URL-encoded, at the cell center (LOC-06 a:
0.001 degree, about 100 m). 280 m is 200 m plus the farthest a stop can be from its cell center.

```
[out:json][timeout:25];(
nwr(around:280,LAT,LNG)[shop];
nwr(around:280,LAT,LNG)[amenity~"^(restaurant|...|dentist)$"];
);out center 300;
```

The stop's exact position, time and answer never leave the browser. The page measures distances
from the exact position itself and drops what is over 200 m.

**CAN-07 (d)**, added (depends on Q1): "A place picked from VEN-06's list is saved with the answer. It
implies no answer; an answer without a place stays valid."

**LOC-06**, changed (depends on Q2): "a `cancelled_order` trip: the place the user picked for its stop,
else the nearest registry venue's store, else 'DoorDash store'".

**NET-01, NET-04**, added: "Overpass keeps of each feature only its type and id, `shop` or `amenity`
value, name (else brand) and center, plus the number of features received."

**STO-02**, added (depends on Q1): "`venue` on a CAN-07 answer is part of the answer, not of the key."

## 4. Data

- Core, src/core/candidates.ts (new, pure): `MapPlace = { id: string; kind: string; name: string | null;
  at: LatLng }` (`id` like `node/1`), `Candidate = { name, meters, source: 'registry' | 'map', id:
  string | null, kind: string | null, pickups, confidence }`; `registryCandidates(registry, p)` and
  `rankCandidates(registryOnes, mapPlaces, p)`.
- Worker: a CAN-07 `QueueItem` and each `stopAnswerRows` entry gain `at` (the stop's position) and
  `candidates` (the registry ones).
- Services, src/services/overpass.ts (new): `venuePath(cell)`, `keepFeatures` (the policy's `keep`) and
  `readFeatures` (the check and reader). The kept part is `{"count":N,"places":[MapPlace...]}`.
- Vault, if Q1 is a or b: an optional `venue: { name, id: string | null }` on the three existing
  answer kinds of CAN-07 (`categories`, `gas`, `kept`), with a shape check: name 1 to 200
  characters. `id` is null for a registry store. It goes with its answer on replace and Undo. No new
  kind, no migration.
- Core, same condition: `Stop.picked: { name, id } | null`, set by classify from the answer that
  applies, with the evidence "VEN-06: you picked <name> (<registry, or the OSM id>)". The day row
  shows it, and the log reads it if Q2 is b. `PIPELINE_VERSION` goes up by one.

## 5. Algorithm

1. The worker sends each CAN-07 stop's registry candidates. The page ranks and shows them at once,
   with no network.
2. A lookup (when: Q3) asks the shared client for the stop's cell. A cached cell answers at once.
3. `keepFeatures` reads the answer. Overpass can report a timeout as HTTP 200 with a `remark` and half
   the data: any `remark` is a bad answer and is not cached. Names are cleaned as in LOC-06 (c):
   control characters out, 80 characters at most.
4. The page ranks both sources again and shows one list.
5. With Q1 a: tapping a name marks it, a second tap clears it. The four buttons stay as they are. The
   tapped button saves its answer, with the marked name if there is one.

### 5.1 Overpass budget

The policy stands: 1 request per second, 100 queries and 10 MB a day, cached 180 days (NET-02 to
NET-04). One query per cell.

- Every open question in the data at once: 74 queries, inside one day's budget.
- Every CAN-07 stop, short windows too: 187, two days.
- Ongoing: at most 4 open questions in any week of the data, so a few queries a week.
- 10 MB over 100 queries is 100 KB each. The 300-feature cap is meant to keep a dense area near that;
  real sizes are unmeasured (the session's network blocks the host). NET-03 holds the byte limit
  whatever the sizes are.

### 5.2 Relation to #277

Independent: either can come first. #277 asks per 0.1 degree tile for fuel only; this asks per stop.
They share the daily budget, the `overpass` policy and its one `keep`, so `keepFeatures` keeps what
both need (id, kind, name, center, unnamed fuel included). Whichever first calls Overpass adds
https://overpass-api.de to the CSP.

## 6. Edge cases

- Offline, over budget, or any failure: the registry list and the four answers still work; a line
  shows the client's message and "Try again". Nothing is retried by itself.
- 300 features received: "Many places here; some may be missing."
- A large store's center can be over 200 m from the car: it is missed. The answer needs no name.
- A gas station with a shop: the name does not say whether he refueled. He says it.
- A meal at a DoorDash restaurant, or waiting outside one: same name, different answers.
- An existing answer keeps working without a name. To add one, mark it and tap the answer again; the
  same key replaces it.
- The stop moves and the answer no longer matches (REV-08): the name goes with it.
- "Clear saved map answers" (D-78) clears the lookups; picked names stay, being answers.
- Names from files and the map are React text only (CLAUDE.md, rule 7).
- "Places © OpenStreetMap contributors", linked as in LOC-06 (g), shows under a list with a map
  place, and in the log when a row shows a picked map name.

## 7. Test plan

Synthetic only: tests/fixtures/synthetic/VEN-06-candidates.json (invented stores around an
invented point) and inline Overpass answers.

- tests/core/candidates.test.ts, main path: the bands, the pickup bonus, ties, a same name, the
  200 m cut from the exact position. A stop with no candidates gives an empty list.
- tests/services/overpass.test.ts: the path holds only the rounded cell; only the kept fields are
  stored; unnamed fuel stays, an unnamed shop goes; junk and `remark` are bad answers.
- tests/worker/queue-can07.test.ts: candidates on CAN-07 items and rows, none on CAN-01, CAN-02 or
  CAN-05.
- After the answers, critical failure path: marking a name saves nothing; saving with and without a
  name gives the same category and miles; a replaced or undone answer leaves no name; vault shape
  check; over budget leaves the four answers usable; the log name (Q2).

Golden impact: none. Golden runs have no answers, and candidates change no category or distance.

## 8. Open questions

**Q1. What does tapping a place name do?** The issue says "picking one answers the stop's question".

- (a) It marks the name; he then taps one of the four answers, and both are saved. Two taps.
- (b) One tap also saves an answer: gas station means "Refueling", DoorDash store means "Cancelled
  order"; any other place still asks.
- (c) Nothing: the list is only a reminder, and no name is saved.

Recommended: a. With b, a tap at 58 of the 79 open stops could claim a cancelled order, which is
deductible, when it was lunch or waiting. The four one-tap answers without a name stay in every
option.

**Q2. Should the picked name be in the IRS log for a cancelled order?** (Not needed if Q1 is c.)

- (a) No: the log keeps naming the nearest DoorDash store, or "DoorDash store" (LOC-06 as it is).
- (b) Yes: the picked name wins; without a pick, as today.

Recommended: b. With a, the log can name another store than the one he picked: in 33 of the 79 open
stops two stores are almost equally near. It changes LOC-06, which the issue leaves untouched, and
adds to D-72 (Q4 a). Miles do not change. "Refueling" stays "Gas station, <city>".

**Q3. When does the app ask OpenStreetMap?** Each lookup sends the stop's area, rounded to about 100 m.

- (a) Only on a button at the stop, "Look up places on the map".
- (b) By itself, for the open questions on the screen (as city names in the log do).

Recommended: a. The registry list is there without it, and only stops he cannot recall are sent. With
b, opening the Review page the first time sends about 74 lookups and uses most of a day's budget,
which #277 shares.

**Correct whichever he picks**, so it can be built first: src/core/candidates.ts, src/services/overpass.ts
with the policy's `keep`, the worker's `candidates`, and the ranked registry list shown as plain text
beside the four answers, with VEN-06 (a) to (g) and NET-01, NET-04. That PR uses `Refs #278`, sends
nothing and leaves the CSP alone. What waits: tapping a name and saving it (Q1), the log (Q2), the
lookup itself, its attribution and the CSP host (Q3).

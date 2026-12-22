# Input sources

The formats Tripsheet reads, with the quirks v1 learned the hard way. Verify every detail against the
first fresh export (phase 1) and update this file. Examples here are invented: never paste real values.

## Google Maps Timeline (Android, on-device export)

Kirill's phone is Android, so the source is the Timeline export from the Google Maps app on the phone.
The file is JSON with a top-level `semanticSegments` array; other top-level keys may be present, and v1
reads only this one. A file with an unknown structure (for example from another app version) is rejected
with a clear message instead of being half-parsed (SRC-01).

Each segment has `startTime` and `endTime` (ISO 8601 with a UTC offset) and exactly one of these keys:

| Key | Contents | Used for |
| --- | --- | --- |
| `visit` | Time at a place: `topCandidate.placeLocation.latLng`, `topCandidate.semanticType` (`HOME`, `UNKNOWN`, …), `topCandidate.placeId`, probabilities | Stop candidates, home detection |
| `activity` | Google's reading of a movement: `start.latLng`, `end.latLng`, `distanceMeters`, `topCandidate.type` (`IN_PASSENGER_VEHICLE`, `WALKING`, `CYCLING`, …), probabilities | Trip candidates, distances |
| `timelinePath` | Raw points about a minute apart in fixed two-hour windows: `[{ point, time }]`; times are whole minutes, and about one point in ten shares its minute with a neighbor (issue #50) | Trip waypoints, lost-movement detection |

What is stored (D-53, SRC-11, design 0028): the file is read once as a stream and stored as a
compact copy that keeps `semanticSegments`, with the fields listed above (`timelinePath` points
included) and each segment's original index, from January 1 of the cutoff year on, and the `position`
records of `rawSignals` with accuracy of 50 m or less and their original indexes (D-54, SRC-01, SRC-11).
`userLocationProfile`, the other `rawSignals` records and probabilities are not kept. The file id is the SHA-256 of the
original file, so importing the same export again is recognized. An export can be hundreds of MB
to several GB; it has no size limit of its own.

Coordinates are strings such as `"12.3456789°, -45.6789012°"` with the degree sign U+00B0 (SRC-02,
implemented in src/core/geo.ts).

Known quirks:

- `timelinePath` windows overlap `visit` and `activity` segments. They are a parallel backdrop, not a
  third kind of event.
- For a round trip (start close to end), `distanceMeters` can be the displacement, close to zero,
  instead of the path length; v1 saw it as low as 0.2% of the path (DIST-02).
- `distanceMeters` can also be shorter than the straight line between the trip's own endpoints, which is
  impossible (DIST-03).
- `placeLocation` can be the place's canonical coordinate rather than a fresh GPS fix, so repeated
  visits may report identical coordinates (v1 T6.85).
- Google misses some short stops entirely; order events then fall inside a trip (EVT-02).
- Google cannot tell the user's own car from a taxi; `taxi` is set by the user only.

### Other top-level keys (checked on the first real export, issue #173)

Besides `semanticSegments` the export has `rawSignals` and `userLocationProfile`. Tripsheet keeps
and uses `position` records with accuracy of 50 m or less and drops the rest (D-54, issue #176, design 0029):
they measure distances and never build stops or trips (DIST-11).

`rawSignals` covers only a rolling window of about the last 30 days before the export, while
`semanticSegments` reaches much further back, so raw signals can never help with older days. It is most of the file (about 85% of its size). Each
element has exactly one of these keys:

| Key | Contents | Share of file size |
| --- | --- | --- |
| `position` | `LatLng` (same string format as above), `timestamp`, `accuracyMeters`, `source` (`GPS`, `WIFI`, `WIFI_ONLY`, `CELL`, `UNKNOWN`); `speedMetersPerSecond` and `altitudeMeters` on most records (never on `WIFI_ONLY`) | about 5% |
| `activityRecord` | `timestamp` and `probableActivities`: `[{ type, confidence }]` sorted by confidence, types such as `IN_VEHICLE`, `ON_FOOT`, `STILL`, `TILTING`, `EXITING_VEHICLE`, `UNKNOWN` | about 52% |
| `wifiScan` | `deliveryTime` and, on some records, `devicesRecords` (nearby access points: third-party device identifiers; never stored, D-54) | about 28% |

On the first export `position` records came about every 20 s to 4 min (median 42 s); during drives about
1.7 per minute, against about 0.7 `timelinePath` points per minute. `GPS` records had a median accuracy
of 9 m, `WIFI` and `WIFI_ONLY` 20 m, `CELL` hundreds of meters.

`userLocationProfile` holds `frequentPlaces` and `persona`; nothing reads it.

## DoorDash earnings export (CSV)

Columns: `ORDER_CREATED_TIME`, `ACTUAL_PICKUP_TIME`, `ACTUAL_DELIVERY_TIME`, `STORE_NAME`,
`TOTAL_ITEM_COUNT`, `SUBTOTAL_IN_CENTS`, `ORDER_STATUS`. Check the column set of the fresh export.

- Timestamps are UTC with up to nine fractional digits, for example `2026-01-01 18:00:00.123456789`.
  Convert to the user's time zone only for display and for local dates.
- Only `Order Delivered` rows appear. Cancelled orders are missing from the export, which is why
  cancelled-order inference exists (CAN rules).
- Each row gives two events: a pickup at `ACTUAL_PICKUP_TIME` with the store, and a delivery at
  `ACTUAL_DELIVERY_TIME` without a store (SRC-03).
- `STORE_NAME` is used as-is as the store identifier, for example `Chain Name (01234)`, `Name (City)` or
  `Name`. The text in parentheses is often a city or a street shared by many unrelated restaurants, so it
  is never parsed into a key (VEN-05).
- Rows with a missing or unparsable time, with delivery not after pickup, or with more than 24 h between
  them are skipped with a warning (SRC-03); identical order rows are collapsed (SRC-04).
- The pickup time is when the driver confirms the pickup in the app, so it can come well after arrival at
  the restaurant (CLS-02).

## Dashcam GPS (70mai A810S)

Kirill copies the route data from the camera to the phone over the camera's Wi-Fi. Documented from the
first sample, two consecutive files (D-09). Rules: SRC-06, SRC-08, SEG-11, SEG-12, DIST-07; the track takes priority over Timeline (D-19).

The file (`GPSData000002.txt` and so on) is ASCII text. The first line is the version tag `$V02`; every
other line is one fix, about one per second while the camera runs:

```
epoch,status,lat,lng,f5,f6,f7,f8,f9,video_file,0,0,0
```

| Field | Meaning |
| --- | --- |
| `epoch` | Integer seconds. **Not UTC**: it is offset from UTC by a constant number of hours (see below). |
| `status` | `A` is a valid fix, `V` means no fix. |
| `lat`, `lng` | Decimal degrees. |
| `f5`–`f9` | Not decoded yet; `f7` looks like altitude in meters. Not used. |
| `video_file` | The video clip being recorded, for example `NO20250102-030405-000123F.MP4` (invented). The `YYYYMMDD-HHMMSS` part is the clip start on the camera's own clock. Clips are one minute long. |
| last three | Always `0` in the sample. Not used. |

Known quirks:

- **The two clocks are wrong in different ways.** On the sample unit `epoch` was a constant 8 h behind
  UTC, across the DST change; the video file clock was behind UTC by a different constant number of hours
  (no DST either). Another unit or a camera reset may differ, and a camera clock can run fast or slow, so
  the importer estimates the offset against Timeline, day by day, instead of hard-coding it (SRC-06).
- **Glitches.** A few dozen fixes per file have an `epoch` far from their video file's clock, some dated
  years ahead. They are dropped (SRC-06).
- **Speed is not in the file** (or is in an undecoded field). It is derived from consecutive fixes.
- **Jitter.** At one fix per second a parked car still drifts, usually under a meter per fix, so a
  distance must ignore near-zero speeds (DIST-07).
- **Retention.** The camera starts a new file at about 63 MB (roughly six weeks of driving) and seems to
  keep only the two newest. Older data is lost unless the user copies the files off at least once a
  month (SRC-08). Consecutive files continue each other without overlap, with a short gap
  (119 s between the two sample files).
- The file is large (tens of MB): parse it as a stream in the worker.

Target shape after import: fixes `{ time (UTC), lat, lng, origin }` with `origin` = file plus line
number (SRC-05); speed is computed when needed.

## DoorDash texts (SMS export of DoorDash's conversation)

Design 0018; D-45; rules SRC-09, EVT-08, CAN-06. Documented from the first real file (issue #99).
The exporting Android app is not named, so this shape is the contract; another shape is rejected with
a clear message. The user exports only DoorDash's conversation, and then the file is stored as
imported (D-12). A file that also holds other senders is stored as a copy with only DoorDash's
messages; the file id is the SHA-256 of the original bytes (SRC-09).

The file has the extension `.sms` and a name like `Mon, Jan 5, 2026, 18.30.00.sms` (invented). It is
one JSON object:

```json
{ "listSms": [
    { "adress": "+15550000000", "body": "New Order: Go to Pizza Place and 1 other store",
      "name": "+15550000000", "read": 1, "serviceCenter": "+15550000001",
      "time": 1767655800000, "type": 1 }
  ],
  "size": 0 }
```

(all values invented)

| Field | Meaning |
| --- | --- |
| `adress` | Sender number (spelled this way in the file). The only sender in the sample is DoorDash's. |
| `body` | Message text; apostrophes are JSON-escaped. May hold a customer's first name or address. |
| `name` | Same as `adress` in the sample. Not used. |
| `read` | Integer. Not used. |
| `serviceCenter` | Missing in some messages. Not used. |
| `time` | Integer milliseconds since the Unix epoch, UTC. |
| `type` | 1 received, 2 sent (rare). Only received messages are read. |
| `size` | Top level, 0 in the sample. Not used. |

Texts (examples invented):

- **Offer**: "New Order: Go to Pizza Place". A text is an offer, not an acceptance: many offers are
  declined, and not every order gets a text. The store is usually the brand name, sometimes with a
  number or place, without the export's " (...)" suffix.
- **Stacked offer**: "New Order: Go to Pizza Place and 2 other stores". Sent while an order is in
  hand, the named store is usually that order's, so the new store is unknown and the text never
  pairs. With no order in hand (EVT-04) it is one offer for several stores and pairs like an
  unstacked offer (EVT-08 a, issue #136).
- **Cancel**, several wordings: "Alex, your order from Pizza Place was canceled. You will receive
  proportional pay ...", "Alex, unfortunately your order from Pizza Place was cancelled. You will be
  paid half ...", "... cancelled. Since you weren't assigned for long you won't be paid ...". The
  name is never kept.
- **Removed**: "You didn't confirm this delivery in time. We removed it from your app. ..." No store.
- Not used: "<name>'s order is ready for pickup at <store> ...", "You don't appear to be heading
  towards the order", tips added, alcohol ID reminders, customer address changes, shopping tips.

Never paste a real message, number or time here.

## Card statement (American Express activity CSV)

Design 0065; rules SRC-13, LOC-07. Documented from one real month (issue #25); never paste a real
row here. Other banks are not read until a sample exists.

The header is one line:

```
Date,Description,Amount,Extended Details,Appears On Your Statement As,Address,City/State,Zip Code,Country,Reference,Category
```

An invented fuel row (fields are quoted and `Extended Details` can hold line breaks):

```
01/05/2026,FUEL STOP 0123 SPRINGFIELD,42.17,"Pay at pump
Store 0123",FUEL STOP 0123,1 MAIN ST,"SPRINGFIELD
XX",00000,UNITED STATES,'320260060000000000',Transportation-Fuel
```

| Column | Meaning |
| --- | --- |
| `Date` | Purchase date, MM/DD/YYYY, no time. Can be one day off the local date for a late-evening purchase. |
| `Description` | Merchant text. Unreliable: one chain appears as a bare "STORE"; sometimes a store number or city. |
| `Amount` | Dollars with a dot. Payments and credits are negative. |
| `Address`, `City/State`, `Zip Code` | The station's address for most fuel rows; for some a corporate or processor address. Not kept. |
| `Reference` | Transaction reference; digits 2 to 8 encode a processing date (YYYYDDD) 0 to 3 days after the purchase. Used only to collapse overlapping files. |
| `Category` | `Transportation-Fuel` selects every fuel row, with no false positive in the sample. There is no MCC column. |

- No card number and no holder name; one file covers every card on the account.
- The file holds every purchase, so only fuel rows are stored (SRC-13); the original is not kept.

## Google Pay activity (Google My Activity, Takeout HTML)

Design 0065; rules SRC-14, LOC-07. Documented from one real export (issue #25). A JSON form of
the same export may exist; it is unchecked and not read.

One HTML page, "My Activity History". Each entry is a `div` block with class `outer-cell`, titled
`Google Pay`. Its text, with invented values:

```
Used Google Pay to attempt contactless payment at a place
Mar 4, 2026, 6:05:09 PM EST
Products: Google Pay
Locations: At this place - From your Google Pay transaction
Details: Estimated amount: 75,00 $
```

"this place" is a link `https://www.google.com/maps/search/?api=1&query=12.345678,-45.678901`.

- **Kinds of entry**: "... contactless payment at a place" (almost all), "... contactless payment
  that failed at a place", and a few "Used Google Pay in <merchant>" or "on <app>" for merchants
  Google enriches (fast food, apps; never fuel in the sample).
- **Time**: to the second, with U+202F before `AM`/`PM`. The label was `EST` on every entry, also in
  summer: the time is UTC-5, one hour behind local time under daylight saving.
- **Amount**: "Estimated amount", comma decimal, U+00A0 before `$`. At the pump it is the
  pre-authorization, a round amount that differs by chain (for example $1, $2, $75, $100), not the
  final charge. About 5% of entries have no amount.
- **Place**: about 83% of entries carry the map link; the rest have no `Locations` line.
- **No merchant, no category, no card.** Taps from every card in Google Pay are mixed; the
  frequent round amounts are mostly order payments at pickups (next section).
- **Size limit**: the export held exactly 2000 entries (about six months), so it looks capped. The
  user exports every few months; overlapping exports are merged (SRC-07, SRC-14).
- **Known limit, zone label**: a tap is identified (SRC-07) by the UTC instant computed from its zone label. If a
  later export labeled the same tap with another zone without changing the clock time, the two would not collapse.
- **What is stored** (D-87, SRC-14): only taps with a whole-dollar amount, as time, amount, place and
  failed flag; the original file and every other entry are dropped at import.
- The Google Wallet `Transactions.json` from Takeout holds only enriched merchants and no fuel; it is
  not read.

## Google Pay activity: what the amounts mean

The format is in the section above; the rules are SRC-14 and LOC-07 (#25, design 0065). Measured for #299 on one real export (2,002
entries, about six months) against the DoorDash export, the pipeline's stops and one month of the user's own
card statement. Aggregates only. "The order window" below: a pickup confirmation comes within 5 min after the
tap, or came at most 1 min before it.

- **The frequent round amounts are mostly payments for shop-and-pay orders** (inferred from timing; the
  export names no card). Six whole-dollar amounts ($51, $21, $25, $11, $399, $101) make up 1,373 of the 1,459
  whole-dollar taps in the period both exports cover; 1,141 of them (83%) lie at a stop with a pickup, and 97%
  of those are in the order window (median 34 s before the confirmation). With the times shifted by an hour
  either way, the share in the window falls from 80% to about 14% (the three most frequent amounts, summer
  time), which also confirms that `EST` is UTC-5 in summer.
- **The amount follows the store chain, not the card.** At several chains nearly every tap shows the same
  fixed amount, whatever the basket ($100.01 is one too, so it need not be whole dollars); other stores show
  exact cents. The user's own purchase there shows it as well: in the statement's month all 40 taps of $51
  outside a pickup stop have a purchase at that chain on the statement the same day, while most of the 141 at
  a pickup stop cannot be on it (it has far fewer purchases there). So another card pays for the orders, as
  expected of the DoorDash card. The statement check rests mostly on the $51 chain; four others have 3 to 5
  purchases each. A chain can also mix: at the $11 one about half of the taps show the exact amount.
- **Not a source of its own** (D-88): the taps are not used as evidence of store visits.
- **Telling them from fuel.** All 8 fuel purchases of the statement's month have a whole-dollar tap on their
  date ($1, $2, $70, $75, $100), and none is in the order window, though 2 are at a pickup stop and one misses
  the window by about 1 min. Leaving out the fixed store amounts and the taps in the order window keeps 17 taps
  of that month: these 8 and 9 others. The 9 match no fuel purchase on this statement (fuel paid with another
  card would not show there), and none has one of those five amounts; 8 purchases are too few to make the
  amounts a rule. One case stays open: 3 taps of $100 in other months are 1 to 2 min before a pickup at a gas
  station, either an order payment or fuel.
- **The text is in a language of the user's choice.** The same activity was exported once in English and once
  in Russian: other sentences and labels, day before month, a 24-hour clock, a localized file name. A parser
  that looks for English sentences reads nothing from the second.

## Amazon Flex

There is no export to read. Flex trips come from the user's marks: time ranges marked in bulk as Flex
blocks (FLX rules). The app can suggest blocks from visits to the place the user labeled as the Flex
station.

## Vehicles and odometer readings (entered by the user)

Not a file import: the user types them into the app, and they live in the vault (VEH rules, design
0001).

- Vehicle: name, `owned` or `rented`, optional date placed in service, Part V answers (VEH-01). In-use
  periods as local dates, last day included (VEH-02).
- Odometer reading: vehicle, local date and time, miles as shown on the odometer (one decimal at
  most), source `photo`, `service_record` or `manual`, optional note (VEH-05). The time is stored in
  UTC. Every save runs the monotonic check (VEH-06).

Good moments for a reading: January 1, the day a car is bought, sold, rented or returned, and every
service visit (the invoice prints the odometer). Readings at both ends of a car's year make its total
exact; otherwise the edge is estimated from GPS and flagged (VEH-07).

v1 also had a CSV of readings (`vehicle,reading_time,miles,note,excluded`, keyed by vehicle label;
db.py `export_odometer_readings_csv`). Tripsheet does not read it; the vault export already
round-trips readings.

## Data from v1 (none carried over)

Nothing from v1 is imported into the vault (D-50). Kirill's v1 databases hold no manual corrections
(no rows with `user_override = 1`), and `mileage_persistent.db` (v1 T6.54) is empty. The store
locations v1 learned from pickups are learned again by v2 from DoorDash and GPS data (VEN-01 to
VEN-03), and the few labeled places are labeled again in the app. v1's `mileage.db` stays in the
private fixtures repository, where the golden comparison checks v2's learned store centers against
v1's (issue #145).

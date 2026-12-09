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
| `timelinePath` | Raw points about a minute apart in fixed two-hour windows: `[{ point, time }]` | Trip waypoints, lost-movement detection |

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
  month (SRC-08). Consecutive files continue each other without a gap or overlap.
- The file is large (tens of MB): parse it as a stream in the worker.

Target shape after import: fixes `{ time (UTC), lat, lng, origin }` with `origin` = file plus line
number (SRC-05); speed is computed when needed.

## SMS archive (DoorDash order texts) — *Open*, issue #99

Proposed in design 0018; rules SRC-09, EVT-08, CAN-06. The exporting app and the exact file shape
are not known yet: Kirill exported his texts as JSON from an Android app (design 0018 lists the
likely candidates). The importer is written against the shape of his actual file, from a fake
sample; this section is filled in then. iPhone has no native export.

- The archive holds all of the user's personal messages. Only texts from DoorDash's senders that
  match a known order template are kept, as time, store and template; everything else is
  dropped in the browser before storage and never sent anywhere (SRC-09).
- The text "new order from <store>" is assumed to be sent when an order is assigned, so its
  receive time is taken as the acceptance time; check this on the first real archive.
- Never paste a real message or time here; examples are invented.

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

## Data carried over from v1 (one-time import into the vault)

Kirill's v1 databases hold no manual corrections (no rows with `user_override = 1`), and
`mileage_persistent.db` (v1 T6.54) is empty. What is worth importing from `mileage.db` is the store
locations learned from pickups and three labeled places.

The mapping from those v1 tables to vault records is a phase 3 task (D-36).

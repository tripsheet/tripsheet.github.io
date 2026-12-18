# 0029 — Timeline raw positions

Issue #176 (feature). Decision D-54 (issue #173, option a); D-53 and D-19 unchanged. Decisions
read: D-12, D-19, D-35, D-40, D-43, D-49, D-53, D-54. Rules: DIST-11 (new); Conventions, SRC-01,
SRC-05, SRC-06, SRC-07, SRC-11, SEG-06, DIST-01, DIST-06, DIST-07, DIST-08, DIST-10, STO-01,
STO-03, STO-10 (changed). `PIPELINE_VERSION` 7 → 8. No new dependency, no new host. Open
questions: two for later, not blocking (section 8).

## 1. Context

A Timeline export holds `rawSignals` next to `semanticSegments` (SOURCES.md, "Other top-level
keys"). Its `position` records are the phone's own fixes: time, `LatLng`, `accuracyMeters`,
`source` (`GPS`, `WIFI`, `WIFI_ONLY`, `CELL`, `UNKNOWN`), usually `speedMetersPerSecond`.

Findings on the first real export (#173, aggregates only):

- During drives, 1.7 positions per minute against 0.7 `timelinePath` points.
- Against the dashcam on 559 drives, distance error at p90: 17% for the polyline through
  positions with accuracy ≤ 50 m, 43% for the `timelinePath` polyline, 46% for Google's
  `distanceMeters`.
- Clock offset: the same answer, with a residual of 3 s against 19 s.
- They cover only about the last 31 days before an export.
- Joining positions inside Google visits (parked car) adds about 6 mi/day of jitter (4 mi/day
  when steps within the accuracy are ignored); drives add about 109 mi/day (issue comment).

Kirill chose to keep and use them (D-54) and asked that parked jitter never create trips or
stretch trip ends.

Today (code read on this branch):

- The compact copy keeps only `semanticSegments` (src/core/timelineCompact.ts:84-98,
  `version: 1` at line 309).
- The parser reads path points into `TimelineFile.points`, removes duplicates, then runs DIST-10
  per file (src/core/timeline.ts:150-180).
- SRC-07 hands each point to the file that owns its time (timeline.ts:533-544).
- One list, `facts.points`, feeds both structure and measuring:
  - structure: SEG-03/04 b `pointsMove` (segment-google.ts:292), SEG-06 lost movement (:426-436),
    SEG-08 (:581), SEG-07 and SEG-15 (:612, :683), EVT-02 and SEG-05 piece meters
    (segment-events.ts:204, 275, 291), EVT-08 offer split (sms.ts:202), CAN-04 farthest point
    (classify.ts:478);
  - measuring: every path in distance.ts (lines 124, 214, 269) and the drawn track
    (src/worker/days.ts:169);
  - clock votes: SRC-06 c gets every file's points (pipeline.ts:72-78, dashcam.ts:316-332).
- Re-importing a stored file is "already imported" (src/worker/import.ts:110, 148), so today
  D-53 (1)'s "import the original again" does nothing (noted on #173).

v1: v1 read only `semanticSegments`, streamed with ijson (parser/google_timeline.py:25-95
`stream_segments`, per V1_TRACE.md SRC-01; SOURCES.md: "v1 reads only this one"). It never read
`rawSignals`, so no v1 code or test covers positions. v1's repository could not be opened in this
session; these references come from V1_TRACE.md. No v1 stage or task is covered, so
LEGACY_MAP.md does not change.

## 2. Goal and non-goals

**Goal.** Keep the good raw positions and use them where they measure better: drive distances
(mainly where there is no dashcam), the joins of dashcam trips, the drawn track and the clock votes.
**Positions measure; they never build.** No stop or trip is created, split, moved, merged or
lengthened because of a position. So parked jitter cannot make a trip and cannot stretch a trip's
ends, from any source (Wi-Fi included).

Non-goals:

- `activityRecord`, `wifiScan`, `userLocationProfile`: never kept (D-54).
- Positions in SEG, EVT, CAN or EVT-08 rules, and in DIST-09 routing requests. A later issue may
  revisit any of these on golden data. Revisited for stays in issue #236: kept (D-69).
- Dropping a review because positions now show the route (Q2).
- Reminding the user to export Timeline monthly (Q1).
- Any change to dashcam-covered distances: D-19 holds.

Money impact: miles change only for drives within about 31 days before an export date. Those are
drives measured from Google's activity distance, and the joins and gaps of dashcam trips.

## 3. Rules

Exact text in docs/spec/RULES.md. In short:

- **Conventions (new bullet)**: names the two streams. "Timeline points" (path points,
  waypoints) in SEG, EVT, CAN and EVT-08 rules are `timelinePath` points only. Raw positions never
  build, split, move or extend a stop or trip. DIST rules that measure through Timeline points use
  the Timeline track (DIST-11).
- **SRC-01**: reads `rawSignals[*].position` records into raw positions and skips the rest.
  - Kept: timestamp and `LatLng` parse, `accuracyMeters` finite and ≤ 50.
  - Each keeps its accuracy, source and speed.
  - Records left out raise no warnings.
  - The same position is kept once.
  - Copies of version 1 and 2 are both accepted.
- **SRC-05**: a position's origin is the file id plus its index in the original `rawSignals`.
- **SRC-06 c**: positions vote too, as Timeline raw points.
- **SRC-07**: positions come from the owner of their time, like path points. The clock votes read
  them from every file, each once.
- **SRC-11**:
  - The copy becomes version 2, with `signalIndex` and `rawSignals` (kept positions only, the cutoff
    applied to their timestamp).
  - Re-importing the original of a version-1 copy adds the positions in place. The segments stay
    exactly as stored.
- **SEG-06**: lost movement reads path points only, never positions.
- **DIST-01**: DIST-11 goes before Google's distance when positions cover the drive.
- **DIST-06, DIST-07, DIST-08**: "Timeline points" there means the Timeline track.
- **DIST-10**: raw positions are a third point stream, filtered per file. Dropped positions count in
  a trip's evidence.
- **DIST-11 (new)**:
  - The Timeline track: positions, plus path points with no position within 60 s.
  - A drive with no dashcam part whose parent holds at least 3 positions, with no step over 5 min,
    is measured through the track, not by Google's distance.
- **STO-01**: the version-1 copy upgrade is the one exception to "not stored again" and "never
  edited". It only adds.
- **STO-03**: the record of the sources a working DB was computed from includes each copy's byte
  length, so an upgraded copy makes it stale.
- **STO-10**: a new outcome, "raw positions added", for an upgraded Timeline file.

## 4. Data

No vault migration. The working DB changes only through `PIPELINE_VERSION`.

**Compact copy, version 2** (vault `raw_source.bytes`; UTF-8 JSON, no whitespace):

```json
{"format":"tripsheet-timeline","version":2,"segmentIndex":[...],"semanticSegments":[...],
 "signalIndex":[3,9],"rawSignals":[{"position":{...}},{"position":{...}}]}
```

- `signalIndex[k]` is the original index of `rawSignals[k]`: strictly increasing, safe
  non-negative integers, the same length as `rawSignals`.
- Both keys are always present, possibly empty.
- Each kept element is projected to `{"position": {LatLng, timestamp, accuracyMeters, source,
  speedMetersPerSecond}}`. Leaves are kept as in the original (strings or finite numbers), so the
  copy parses the same; `altitudeMeters` is dropped.
- Only elements the parser would keep are written. They use the same predicate (`readPosition`),
  and the timestamp must not be before the cutoff.
- Copies by version:
  - Version 1: has no positions and stays readable.
  - Full files stored before design 0028: already hold `rawSignals`, and the parser reads it.
  - Any other version: `TL_BAD_COPY`.

Size: about 1,100 positions a day over 31 days, about 150 characters each, is about 5 MB per
export. That is well inside SRC-11's 128 MiB.

**Core types** (src/core/timeline.ts):

```ts
export interface SignalOrigin { readonly fileId: string; readonly signal: number }
export interface RawPosition extends TimedPoint {
  readonly origin: SignalOrigin; readonly accuracy: number;
  readonly source: string | null; readonly speed: number | null;
}
// TimelineFile and TimelineFacts gain:
positions: RawPosition[]; droppedPositions: RawPosition[];
// TimelineFacts only (derived, DIST-11):
track: (PathPoint | RawPosition)[];
```

`CompactResult` (ok) gains `positions: number`. `SourceResult.outcome` gains `'updated'`, with
`positions: number`.

The working DB writes `facts` without `track`: it is derived and would double the stored points.

## 5. Algorithm

**Parse (SRC-01).** After segments:

1. Read the top-level `rawSignals` when it is an array. For a version-2 copy, take indexes from
   `signalIndex`.
2. For each element with a `position` object, `readPosition` keeps it only when all of these hold:
   - `parseTime(timestamp)` is not null;
   - `parseTimelineLatLng(LatLng)` is not null;
   - `accuracyMeters` is a finite number ≤ 50.
3. Remove duplicates by (time, lat, lng), sort by time, run `dropOutliers` (DIST-10) on this stream
   alone.

Cost: linear.

**Compact (SRC-11).**

- `rawSignals` elements are captured like segments: at depth 2 under the top-level key, the last
  repeated key wins, and the 16 Mi-character element limit applies.
- Each element is `JSON.parse`d. It is kept when `readPosition` keeps it and its time is not before
  the cutoff. It is then projected.
- Positions do not count for `TL_ALL_OLD`. A file whose segments are all old has no newer positions
  either, since positions lie within the export's last month.

**Upgrade on re-import (SRC-11, STO-01).** The import reads the file as today. When its SHA-256 is
stored and the stored bytes start with `{"format":"tripsheet-timeline","version":1,`:

1. Build the new text with `upgradeCopy(stored, fresh)`:
   - `segmentIndex` and `semanticSegments` come from the stored copy;
   - `signalIndex` and `rawSignals` come from today's read;
   - both are serialized with the copy's own `stringify`.
   The stored segments are kept, not today's, because today's cutoff may be later and must never cut
   stored data (D-53 (4)).
2. Check it with `parseSource`, as for any import.
3. `UPDATE raw_source SET bytes = ? WHERE sha256 = ?`. The id, name, import time and order stay.
4. Outcome `updated`, with the count of positions.

The import screen shows "Already imported; <n> raw positions added". Every other re-import stays
`already`. STO-03's source record is a list of `sha256:byteLength`, so the upgrade makes the working
DB stale and STO-10 recomputes. A failed recompute is retried at the next start, as for any change
to the sources.

**Merge (SRC-07).** Positions and dropped positions go to the owner of their time with the same
owners as path points. Outside every range, the latest-file-per-minute map for path points is built from
path points only, as before; positions use it first and fall back to a map of their own, so positions never
take a minute from path points and never change which points survive.

**Track (DIST-11)**, `timelineTrack(points, positions)` in src/core/track.ts, two pointers,
O(n + m):

- every kept position;
- plus every path point with no kept position within 60 s of it;
- in time order (ties: position first).

`mergeTimelines` stores the result in `facts.track`.

**Who reads what.**

| Consumer | Reads |
| --- | --- |
| SEG-02 to SEG-08, SEG-15, EVT-02, SEG-05 piece meters, EVT-08, CAN-04 | `facts.points` (unchanged) |
| SRC-06 c votes (pipeline.ts) | every file's `points` and `positions`, deduplicated by (time, lat, lng) |
| DIST-01 to DIST-05 (`fromActivities`, `activityMeters`, `googleMeters`, `pathFraction`) | `facts.points` (unchanged) |
| DIST-07 c, d joins; DIST-07 g; SEG-03 drive distance; DIST-06 `mixed` stretches; DIST-08 density | `facts.track` |
| DIST-11 coverage test | `facts.positions` |
| Drawn track (DIST-07 h, days.ts) | `facts.track` |
| DIST-10 trip evidence (`droppedIn`) | dropped points, dropped positions, dropped fixes |

**Measure (DIST-11)**, in `measureTrip`, just before the `fromActivities` branch (no dashcam part,
not route-unknown, Google activities present):

1. Take the parent `w = t.whole ?? t`. Let `P` be the positions in `[w.start, w.end]`.
2. The parent is covered when `P` has at least 3 positions and no gap over 5 min: not from
   `w.start` to the first, not between consecutive ones, not from the last to `w.end`.
3. If it is covered:
   - distance = `max(pathMeters([A, ...track in [t.start, t.end], B]), line)`;
   - source `points`, confidence 0.8, no review;
   - evidence DIST-11: the counts of positions and path points used, and the path. Google's distance
     after DIST-02 and DIST-03 is added for reference only.
   - Each part of a split parent is measured so on its own range, which leaves out SEG-15's cut
     edges and a SEG-07 dwell.
4. Otherwise, DIST-01 to DIST-05 run unchanged.

Coverage is tested on the parent, so all parts of one drive use the same method.

D-19: a trip with a dashcam part never reaches this branch. Its fixes give the track, and positions
enter only the joins (non-dashcam parts), exactly where path points did before.

**Confidence and evidence.**

- DIST-11 trips: 0.8, the same as Google's activity distance and DIST-07 g, so no new review load.
- DIST-10's evidence counts dropped positions too.
- Positions never raise or lower a structural confidence, since they build nothing.

## 6. Edge cases

- **Parked jitter inside a visit.** No rule that builds stops or trips reads positions, so it cannot
  make a SEG-06 drive, a SEG-03 move, a SEG-07 dwell or a SEG-15 edge. Inside a visit nothing
  measures it, so no miles are added.
- **Jitter at the edges of a drive.** It is measured only inside the trip's time, after SEG-15 has
  cut long standing. Short parked minutes add a little; checked on golden data (section 7).
- **Wi-Fi positions.** They are kept when ≤ 50 m and measure distance, as in #173's 17% figure.
  A Wi-Fi fix far off the road (an access point that moved, a hotspot in the car) is a spike that
  DIST-10 drops (one point, or a burst of 2 to 10). A longer run of bad fixes is not caught; golden
  data checks it.
- **`CELL`, missing accuracy, bad time or coordinate.** Left out silently: thousands of such records
  are normal. The copy does not hold them.
- **A GPS and a Wi-Fi fix within a second.** Both kept. A step under 1 s counts as 1 s (DIST-10).
- **A drive crossing the start of the position window** (about 31 days before export). The first
  position is more than 5 min after the start, so DIST-01 to DIST-05 run as before.
- **A sparse window inside a drive** (a gap over 5 min). The drive is not covered and keeps Google's
  distance; dashcam joins still use the track.
- **Overlapping exports.** Each minute's positions come from one file (SRC-07). Clock votes count a
  position held by two files once.
- **Version-1 copy, re-import after July 1** (later cutoff). The stored segments stay; positions
  come from today's read. Nothing is lost.
- **Re-import of a version-2 copy or of a full pre-0028 file.** `already`.
- **Restore of a backup holding a version-1 copy.** It stays version 1. The user re-imports the
  original to add positions.
- **Backup versus upgrade.** A backup taken before an upgrade counts as complete for the same file,
  because files are compared by `sha256`, not `bytesSha256`; restoring it brings back the version-1
  copy and the user re-imports the original to get positions. (Restore deletes the vault's raw sources
  first, so a version-2 copy in the backup replaces a version-1 copy in the vault; the INSERT OR
  IGNORE case, where the version-1 copy is kept, arises only on a repeated import.)
- **Hand-edited copy** with a bad `signalIndex`, or version 3. `TL_BAD_COPY`; the file is listed as
  rejected (STO-01).
- **STO-09.** A file whose positions own some time is "used" (supersede.ts reads their origins).
  Removal still requires an identical result.

## 7. Test plan

Synthetic fixtures (invented coordinates near `10°, 20°`; MAC-like strings from the documentation
range `00:00:5E:00:53:xx`):

- `SRC-01-raw-positions.json`: one drive activity with 3 path points, and `rawSignals` holding:
  - GPS (9 m) and WIFI (20 m) positions along the drive;
  - one `CELL` (400 m), one with no accuracy, one with a bad timestamp;
  - a duplicate position;
  - an `activityRecord`, and a `wifiScan` with `devicesRecords`.
- `DIST-11-positions-drive.json`: a no-dashcam drive. Its `distanceMeters` is about half the
  positions path, and the positions are dense. The visit after it holds jittering positions (±30 m
  every 40 s for 2 h) and two path points 12 min apart.
- `DIST-11-sparse-positions.json`: the same drive with a 6-min hole in its positions.
- `SRC-11-v1-copy.json`: a version-1 copy of `SRC-01-raw-positions.json`, for the upgrade.

Main path:

- timeline.test: `SRC-01-raw-positions.json` keeps exactly the GPS and WIFI positions, with
  accuracy, source, speed and `signal` origin. The copy parse deep-equals the original parse.
- timelineCompact.test: the glob regression (copy parse equals original parse) now covers
  positions. The copy text holds no `devicesRecords`, `probableActivities` or `altitudeMeters`.
  A position before the cutoff is left out.
- distance.test (regression, miles): `DIST-11-positions-drive.json` measures the positions path,
  not `distanceMeters`. Evidence names DIST-11 and Google's distance. A trip split by an EVT-02
  event: each part is measured on its own track, and the parts add up within the split stop's
  detour.
- dashcam.test: a period that misses 100 votes with path points alone wins once the positions vote
  (SRC-06 c).
- import.test (worker): re-importing the original of `SRC-11-v1-copy.json` gives `updated`:
  - the same `segmentIndex`, positions present;
  - `imported_at` and order unchanged;
  - recompute runs.
  A second re-import gives `already`. With a later cutoff, the stored 2023 segment survives the
  upgrade.

Critical failure path:

- segment.test: **positions never build.** For `DIST-11-positions-drive.json`, the timeline's stops
  and trips (kinds, times, positions, reviews) with positions equal those with
  `positions: []`. Only the drive's distance and evidence differ. No SEG-06 drive appears in the
  visit with jitter.
- distance.test: `DIST-11-sparse-positions.json` keeps Google's distance, the same as without
  positions.
- distance.test (D-19): `DIST-07-covered.json` with positions added has the same distance.
- timeline.test: a version-2 copy whose `signalIndex` is too short, or is decreasing, gives
  `TL_BAD_COPY`; version 3 gives `TL_BAD_COPY`.

Golden impact (private repository): drive miles change only within about 31 days before each golden
export's date. scripts/golden.mjs's copy-equality step now also checks positions. In the PR, report
per golden day:

- drive miles before and after, against the dashcam reference;
- no change in stop and trip counts, which is the "never build" check on real data.

Values to check there:

- the 50 m cut;
- the 60 s merge window;
- coverage: 3 positions and 5 min;
- edge jitter on drives;
- Wi-Fi runs that DIST-10 misses.

### Implementation plan (one implementer, one PR)

| File | Change |
| --- | --- |
| src/core/timeline.ts | `SignalOrigin`, `RawPosition`, `readPosition` (exported; 50 m constant). Parse `rawSignals` (original and version 2); `signalIndex` check; accept versions 1 and 2. Dedupe, DIST-10 on positions. `TimelineFile`/`TimelineFacts` fields; SRC-07 ownership of positions; `facts.track`. Rule comments SRC-01, SRC-05, SRC-07, DIST-10, DIST-11. |
| src/core/track.ts | `timelineTrack(points, positions)` with `TRACK_MERGE_MS = 60_000`. |
| src/core/timelineCompact.ts | Capture `rawSignals` elements; keep by `readPosition` and the cutoff; project; version 2 output; `positions` count; `upgradeCopy(stored, fresh)`. |
| src/core/distance.ts | Track for joins, DIST-07 g, SEG-03, `mixed` stretches and DIST-08. DIST-11 branch before `fromActivities` (`MIN_POSITIONS = 3`, `MAX_POSITION_GAP_MS = 5 min`). `droppedIn` counts dropped positions. |
| src/core/pipeline.ts | Votes read `positions` too; `PIPELINE_VERSION = 8`. |
| src/core/supersede.ts | Positions and dropped positions mark their file used. |
| src/worker/days.ts | `buildTracks` draws through `facts.track`. |
| src/storage/work.ts | Write `facts` without `track`. |
| src/storage/vault.ts | `replaceRawSourceBytes(db, sha256, bytes)`. |
| src/worker/recompute.ts | `vaultSources` and the computed record: `sha256:length(bytes)`. |
| src/worker/import.ts, src/worker/protocol.ts | Upgrade path, outcome `updated` with `positions`. |
| src/app/ImportPanel.tsx | Line "Already imported; <n> raw positions added" (plain text). |
| docs/spec/SOURCES.md | Stored copy now keeps positions ≤ 50 m; parsing done. |
| tests, tests/fixtures/synthetic | As above. |

No change to segment*.ts, sms.ts or classify.ts. That is the point: they keep `facts.points`.

## 8. Questions answered by Kirill (D-57)

Answered in issue #180: Q1 option (c), Q2 option (a).

- **Q1 (answered: c).** Positions cover only the last ~31 days of an export. Should the import screen
  remind the user to export Timeline at least monthly, as SRC-08 does for the dashcam? It is a
  new user-visible reminder, so Kirill decides.
  - (a) No reminder.
  - (b) A reminder when the newest Timeline export is more than 30 days old.
  - (c) Only a line in the import summary showing the dates the positions cover.
  - Recommendation: (c) now (information only, no nagging); (b) if golden data shows the miles gain
    is large.
- **Q2 (answered: a).** A SEG-06 lost-movement drive or a SEG-03 gap drive fully covered by positions
  still carries its DIST-06 review "route unknown", though its distance now runs through the
  positions. Should such coverage close that review?
  - (a) Keep the review, as now: it also asks whether the drive was real.
  - (b) Drop it when covered.
  - Recommendation: (a) until golden data shows how often this happens. Positions must not decide
    that a drive happened (section 2).

# 0008 — Google Timeline importer and overlapping files

Issue #66 (refs #50). Decision D-25. Rules: SRC-01, SRC-05, SRC-07, DIST-10, OUT-01
(changed); SRC-02 (applied, unchanged). No open question (section 8).

## 1. Context

Phase 2 needs the first parser: a Timeline export (docs/spec/SOURCES.md) read into source
facts (visits, activities, path points), each with its origin. Kirill may import several
Timeline files that overlap in time: a later export from the same phone, a phone restored
from a backup, or two phones around a switch. D-25 says how to combine them; SRC-07 leaves
the similarity measure, the "clearly better" margin and how a stretch waits for its answer to
this note.

What v1 did. v1 could not be re-read in this session; references come from
docs/spec/V1_TRACE.md and docs/spec/LEGACY_MAP.md:

- v1 streamed `semanticSegments`, warned on an unknown segment type and on a missing start
  time instead of crashing (parser/google_timeline.py:25-95 `stream_segments`; tests
  `test_parser::test_unrecognized_segment_type_yields_warning`,
  `::test_missing_start_time_yields_warning_not_keyerror`; T6.73). It accepted times ending
  in `Z` (T4.10) and warned on empty files (T4.9).
- Coordinates: parser/google_timeline.py:8-14 `parse_coord` (`test_parser::test_parse_coord_basic`,
  `::test_parse_coord_missing_degree_sign`); v1 aborted the whole import on a bad value,
  Tripsheet skips the item (SRC-02, already in src/core/geo.ts).
- Path points: `test_parser::test_fixture_timeline_path_points_parsed` (SEG-02).
- Overlaps: v1 kept the older import and cut at an import boundary
  (classifier/engine.py:104-178 `_resolve_import_boundary`;
  `test_incremental_import::test_straddling_segment_kept_and_warned`,
  `::test_reimport_same_file_is_noop`). D-25 replaces this with a comparison over shared time.

## 2. Goal and non-goals

Goal: one pure function reads one file into facts with typed warnings; a second one merges
all parsed files into one fact set with no double counting, plus the conflict stretches
that need the user. Every fact names its file, segment and point.

Non-goals: building stops and trips (#69); SEG-09's mode mapping beyond "is it
`IN_PASSENGER_VEHICLE`"; the DoorDash and dashcam importers (#67, #68), which will produce
the two plain inputs defined here; storing answers (vault, phase 3); nested visits
(`hierarchyLevel`): overlaps inside one file pass through for the builder.

Money impact: with one file, none (it is just the parser). With overlapping files, shared
time is counted once. A drive inside a stretch waiting for its answer counts in no total
until answered, as SEG-12 drives already do.

## 3. Rules

Exact statements are in docs/spec/RULES.md.

- SRC-01 (changed): a time that is not ISO 8601 with seconds and an offset (or `Z`), or an
  end before the start, counts as missing: the segment is skipped with a warning. Path points
  with a bad time or coordinate are skipped one by one. The same point (time, lat, lng) in
  overlapping two-hour windows is kept once. Warnings carry codes (section 4).
- SRC-02: unchanged; a visit or activity with a bad or missing location is skipped.
- SRC-05 (changed): Timeline origin is the file id plus the segment index, plus the point
  index inside `timelinePath` for a point.
- DIST-10 (scope sentence): runs on each Timeline file's own points, after duplicates are
  removed, before SRC-07 picks points. So it never mixes two phones' points.
- SRC-07 (changed): the measure, the margin and the waiting, as in section 5.
- OUT-01 (changed): drive trips in a stretch waiting for an SRC-07 answer count in no total.

## 4. Data

All in core (`src/core/timeline.ts`). Times are epoch ms UTC; ranges are `[start, end)`.

```ts
interface Origin { fileId: string; segment: number; point?: number }   // SRC-05
type WarningCode =
  | 'TL_NOT_JSON' | 'TL_NO_SEGMENTS'                 // file rejected
  | 'TL_BAD_TIME' | 'TL_UNKNOWN_KIND' | 'TL_BAD_COORD'  // segment skipped
  | 'TL_BAD_POINT'                                   // one path point skipped
  | 'TL_NO_VISITS';                                  // file read, but no visits or activities
interface ImportWarning { code: WarningCode; text: string; origin?: Origin }

interface Visit {
  start: number; end: number; position: LatLng;
  semanticType: string | null; placeId: string | null;
  origins: Origin[]; cut: boolean;     // cut or joined at a seam (SRC-07)
}
interface Activity {
  start: number; end: number; from: LatLng; to: LatLng;
  distanceMeters: number | null;       // null when missing or cut
  mode: string | null;                 // topCandidate.type as given; SEG-09 maps it
  origins: Origin[]; cut: boolean;
}
interface PathPoint extends TimedPoint { origin: Origin }

interface TimelineFile {
  fileId: string; visits: Visit[]; activities: Activity[];
  points: PathPoint[];          // time order, duplicates removed, kept by DIST-10
  droppedPoints: PathPoint[];   // DIST-10 outliers, for the audit trail
  duplicatePoints: number;      // count removed by SRC-01
  warnings: ImportWarning[];
}
type TimelineParse = { ok: true; file: TimelineFile } | { ok: false; warning: ImportWarning };

// Inputs that #67 and #68 will produce.
interface TimeRange { start: number; end: number }
interface CrossCheck { orderEventTimes: number[]; dashcamRuns: TimeRange[] }
interface StretchAnswer extends TimeRange { fileId: string }   // from the vault

interface ConflictStretch extends TimeRange {
  newerFile: string; olderFiles: string[];
  newerScore: number | null; olderScore: number | null;   // null: no evidence
  units: number;                                          // events + runs scored
  resolution: 'evidence' | 'answer' | 'pending';
  winner: 'newer' | 'older';                              // pending: newer, provisionally
  confidence: number;                                     // 0.8, 1 or 0 (pending)
}
interface TimelineFacts {
  visits: Visit[]; activities: Activity[];
  points: PathPoint[]; droppedPoints: PathPoint[];
  stretches: ConflictStretch[];
}

function parseTimeline(fileId: string, text: string): TimelineParse;
function mergeTimelines(files: readonly TimelineFile[],   // import order, oldest first
                        check: CrossCheck,
                        answers: readonly StretchAnswer[]): TimelineFacts;
```

- `fileId` is the SHA-256 of the file's bytes, computed outside core (like golden.ts).
- Working DB: the merged facts and the stretches with their evidence. Vault: answers, keyed
  to the stretch's time range plus the chosen file id. Raw sources: the files.
- Warning `text` is plain English and never HTML (CLAUDE.md rule 7).

## 5. Algorithm

### Parse one file (SRC-01, SRC-02, SRC-05, DIST-10)

1. `JSON.parse`; failure: reject `TL_NOT_JSON`. No `semanticSegments` array: reject
   `TL_NO_SEGMENTS`.
2. For each segment, index `i`:
   - Times: `^YYYY-MM-DDThh:mm:ss(.f{1,9})?(Z|±hh:mm)$`, components range-checked as
     golden.ts does, fraction cut to ms. Missing, unparsable, or end before start:
     skip, `TL_BAD_TIME`. End equal to start is kept.
   - Kind: the first of `activity`, `visit`, `timelinePath` it carries; none (or not an
     object): skip, `TL_UNKNOWN_KIND`.
   - Visit: `topCandidate.placeLocation.latLng` by SRC-02; bad or missing: skip,
     `TL_BAD_COORD`.
   - Activity: `start.latLng` and `end.latLng` by SRC-02, else skip, `TL_BAD_COORD`.
     `distanceMeters` must be a finite number ≥ 0, else null (no warning).
   - Path: each `{ point, time }` at index `j`; a bad time or coordinate skips that point,
     `TL_BAD_POINT`, origin `{ fileId, segment: i, point: j }`.
3. No visit and no activity read: warning `TL_NO_VISITS` (the file is still returned).
4. Points: sort by time (stable), drop exact duplicates of time, lat and lng (the two-hour
   windows overlap), then `dropOutliers` (DIST-10) on this one stream.

One warning per skipped item; the UI groups them by code. Linear in the file size, plus the
sort of points.

### Merge files (SRC-07)

Files are folded in import order: the result so far ("older side") is merged with the next
file ("newer side"). One file alone comes out unchanged. Each side is read as an owner map:
time ranges, each owned by one file.

1. Minute labels. Time is cut into UTC minutes. A file's label at a minute is what covers
   the minute's midpoint: `drive` (an activity with mode `IN_PASSENGER_VEHICLE`), `stop`
   (a visit, with its position), `other` (any other activity), or `none`. If several cover
   it: drive, then stop, then other. The older side's label is its owner's label.
2. Shared minutes: both labels are not `none`. A minute only one side covers goes to it.
3. Match, both ways: drive matches drive; stop matches stop within 500 m; `other` matches
   `other` and `stop` (walks never count, so a walk Google added or removed is not a conflict).
4. A shared minute agrees when the newer label matches some older label within ±2 min and
   the older label matches some newer label within ±2 min. So boundaries Google moved by up
   to 2 min agree, but a visit or drive that only one side has disagrees in its middle,
   however short. A window in which the other side has no label at all (the edge of its
   coverage) counts as matching, so a boundary Google moved by seconds at the first or last
   shared minute is no conflict. The same tolerance covers short holes inside a file, bounded
   by the 2 min band. Only a strict match (a real label in the window) makes an
   agreed stop, the place where a seam may go.
5. Conflict stretches: each run of disagreeing minutes, extended both ways through shared
   agreeing minutes up to (not including) a minute where both sides are `stop` and agree, or
   to the edge of shared time. Stretches that touch or overlap join.
6. Owner of each stretch, first that applies:
   - an answer whose range overlaps the stretch by at least half of each range, naming the
     newer file or one of the older files: that side, confidence 1 (replaced by RULES.md SRC-07,
     issues #448, #451: an answer decides only its own time);
   - evidence: score both sides; if one is at least 0.3 higher, it wins, confidence 0.8;
   - otherwise pending: the newer file provisionally, confidence 0, one review item.

   After the last fold, an earlier stretch is kept except where a stretch of a later fold covers
   its time (a later conflict decided that time again). A later file that merely agrees with the
   provisional owner supersedes nothing: the question stays until answered. Accepted: where
   file C beats B on evidence, A is not compared with C over that time.
7. Agreeing shared minutes go to the newer file (latest import wins).
8. Seams. Where the owner changes, a seam not already at an agreed stop minute moves,
   through agreeing shared minutes only, to the nearest one (earlier on a tie); it stays put
   if there is none. Moving it only swaps two files that agree there. The seam time is the
   midpoint of that minute, or the start of the minute where the new owner begins. Pieces are
   whole minutes, so each is clipped to its owner's real coverage, and the time this frees goes
   to the side that covers it (the newer file first). So a seam at the edge of shared time sits
   at the real edge of coverage and leaves no hole.
9. Facts. Each owner contributes its visits and activities that overlap its ranges. At a
   seam time `t`, the two segments that contain it are cut at `t`; when both are visits, or
   both activities, the two parts are one segment (left start, right end, other fields from
   the newer of the two files, both origins). Same-kind segments that meet at a seam are also
   one segment when only one of them was cut (the other starts or ends exactly there), and
   visits must then be within 500 m. A cut activity has `distanceMeters` null:
   Google's distance exists only for its whole trip (D-35 (4)). Cut segments get `cut: true`.
10. Points (kept and dropped) come from the owner of their time. In time no file's visits or
    activities cover, from the latest file that has points in that minute. One file per
    minute, so files never interleave and nothing is counted twice.

Scoring a side over a stretch (step 6). Units are the order events inside the stretch and
the dashcam runs that overlap it:

- an order event scores 1 if the side shows `stop` within ±2 min of it, else 0 (the 2 min of
  the chain convention);
- a run scores the share of its minutes inside the stretch where the side shows `drive`
  within ±2 min.

A side's score is the mean over units. No units ("only personal trips differ"): pending.

Waiting for an answer: the pending stretch is data in the output. The timeline has no hole
(SEG-01): it is built from the newer file's facts, and its drive trips count in no total
(OUT-01) until the answer comes. The review item (REV-05) asks "Which file's trips are
correct for this time?" and shows both sides' stops and trips. The answer is stored with
the stretch's range and the chosen file id; recomputation finds it by step 6.

Why the stop → trip → stop invariant holds: seams sit inside a stop both files agree on,
and the two visits there become one; at a seam with no such stop, same-kind parts join and a
visit meeting an activity is an ordinary boundary. No pass repairs it afterwards.

Pipeline order: parse every file; SRC-06 (c) votes on the union of all files' kept points
(exact duplicates once); then runs; then `mergeTimelines` with the runs and order events.

Cost: each fold builds per-minute label arrays over the newer file's whole span (a few bytes
per minute plus one owner reference), then O(minutes × 5) comparisons; owner maps and the
output pieces are range lists. A two-year overlap takes well under a second and some
hundred MB at worst; the arrays are the part to limit to shared runs if golden data needs it.

Numbers, all starting values to check on golden data: 1-minute grid, ±2 min tolerance,
500 m for the same stop, margin 0.3, confidence 0.8 for an evidence win, half-overlap for
matching an answer.

## 6. Edge cases

- Same file imported twice (v1 `test_reimport_same_file_is_noop`): agrees everywhere; one
  copy of every fact, no stretch.
- Later export of the same phone, Google re-segmented: boundaries moved 1 to 2 min, a
  visit's place moved 120 m, a walk added inside a visit: agrees, newer file wins.
- Phone switch mid-day, old phone 08:00 to 13:00, new phone 12:00 to 18:00: 12:00 to 13:00
  compared; seams move into a stop both agree on.
- Segment straddling another file's edge (v1 `test_straddling_segment_kept_and_warned`):
  cut at the seam and joined, never dropped, no warning.
- A 1-minute pickup visit only one side has: disagrees; the stretch is scored. With the
  order event there, that side wins.
- Old phone left at home shows a long visit while the new one drives: drive against stop;
  dashcam runs and events decide; with neither, pending.
- Whole shared time is one drive with no agreed stop: seams stay at the edges; the activity
  is cut, joined, `distanceMeters` null.
- Times ending in `Z` (T4.10) and with nine fraction digits: read. `2026-02-30T...`, a time
  with no offset, or end before start: `TL_BAD_TIME`.
- Identical `placeLocation` on repeated visits (T6.85): kept as given.
- Empty `semanticSegments`: `TL_NO_VISITS`, not rejected (T4.9).
- A path point exactly repeated in two windows: kept once, counted in `duplicatePoints`.

## 7. Test plan

Fixtures in tests/fixtures/synthetic/, invented coordinates and times:

- Main path: `SRC-01-valid-day.json`: visit, drive, visit, walk, visit, two overlapping path
  windows. Facts, origins, no warnings, duplicates removed once.
- `SRC-01-skipped-segments.json`: missing `endTime`, end before start, no offset, unknown
  kind, bad visit coordinate, bad point time. Asserts each code and origin
  (`TL_BAD_TIME` ×3, `TL_UNKNOWN_KIND`, `TL_BAD_COORD`, `TL_BAD_POINT`); the rest is read.
- `SRC-01-rejected.json` (`{ "foo": [] }`): `TL_NO_SEGMENTS`; plus inline text `not json`:
  `TL_NOT_JSON`; `{ "semanticSegments": [] }`: `TL_NO_VISITS`.
- `DIST-10-timeline-path.json`: a spike 2 km off one point; dropped, kept in
  `droppedPoints` with its origin, also after the merge.
- `SRC-07-resegmented-a.json` / `-b.json`: agree; merged visit and activity counts equal one
  file's; sum of `distanceMeters` not doubled; no stretch.
- `SRC-07-phone-switch-a.json` / `-b.json`: partial overlap; seam inside an agreed stop; one
  joined visit with two origins; SEG-01-style check that merged segments do not overlap.
- Critical failure path: `SRC-07-conflict-a.json` / `-b.json`: a personal drive only in one
  file. No evidence: one pending stretch, newer facts, confidence 0. With an order event at
  the other file's stop: resolution `evidence`, that file wins. With a matching answer:
  `answer`, confidence 1.
- Margin boundary (inline): scores 0.75 vs 0.5 is pending; 1.0 vs 0.5 is a win.

Golden: p01 uses one Timeline export, so the merge changes nothing; the parser's counts must
match the draft's source facts. If Kirill's private data holds overlapping exports, count
stretches by resolution and check the 2 min, 500 m and 0.3 values there.

## 8. Open questions

None for Kirill. D-25 settles the behavior and SRC-07 delegates the measure, the margin and
the waiting to this note. The waiting follows the existing precedent (SEG-12, OUT-01): an
unanswered drive counts in no total.

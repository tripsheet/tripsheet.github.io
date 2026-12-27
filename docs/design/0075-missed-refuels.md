# 0075. Missed refuels, from the miles between known ones

Issue #303. Rules: LOC-08 (new); readings in VEH-01, LOC-04, LOC-07, REV-06, REV-08, STO-02. Decision: D-112. Builds on designs 0062 and 0065.

**Status: accepted** (Kirill's three answers of 2026-12-22).

## 1. Context

Fuel payments (LOC-07) and gas station answers (LOC-04) say when a car was refueled. Much more than a tank of driving between two of them means that one
is missing. Almost no driving between them means that one is probably not a refuel.

Private dataset, current pipeline, no saved answers, limit learned as in 5.3:

| Vehicle | Stretches | Median | Limit | Long | Short (under 60 mi) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Prius | 13 | 228 mi | 342 mi | 1 (442 mi) | 1 |
| Altima | 11 | 268 mi | 402 mi | 0 | 2 |
| C-Max | 36 | 406 mi | 609 mi | 6 (624 to 939 mi) | 3 |

A long stretch holds 3 to 9 stops that LOC-04 (b) could suggest. How many are near a gas station is not measured (it needs Overpass).

v1 had no such feature as far as our maps of it show (LEGACY_MAP, V1_TRACE); its repository was not reachable for this note.

## 2. Goal and non-goals

- Goal: ask which stop was the missed refuel, say so when no stop fits, and ask about two refuels too close together.
- Not here: fuel cost or consumption; new sources of candidates; hiding the fuel mark of a denied payment; any change of miles by itself.

## 3. Rules

- **LOC-08 (new):** refuels, stretches, the limit, both questions and the note.
- **VEH-01:** an optional number per vehicle, the most miles between two refuels. **LOC-04, LOC-07:** their "Yes" and "No" also decide what counts as a refuel.
- **REV-06:** never in bulk. **REV-08, STO-02:** what a `kept` LOC-08 answer means, and its mark `unsure`.

## 4. Data

- `Vehicle.refuelMiles?: number` (vault), whole miles from 100 to 2,000, absent when empty. Label: "Most miles between two refuels (optional)". Kirill's
  "range" is one number here: only its upper end decides anything.
- `kept` with rule LOC-08: `{ rule, start, end, unsure?: true }`, no position. Plain, it means "these two refuels are right and none is missing between them";
  with `unsure`, "I don't know". `unsure` is on no other rule.
- `QueueIndex.refuelNotes: { seq, text }[]` for the day view, and on the queue item the links to the listed stops (`stops: { day, seq }[]`).
- Pure logic in src/core/refuels.ts. Nothing is added to the working DB, so `PIPELINE_VERSION` stays.

## 5. Algorithm

Computed when the queue is read, after LOC-04's suggestions, in one pass over the items.

### 5.1 Refuels

1. A refuel is a fuel payment that lies on an item, or a stop with an applied "gas station" answer. An applied "No" takes it away: LOC-04's on the stop, or LOC-07's at the tap.
2. Its vehicle is that of the drive holding it; at a stop, of the nearest drive before it, else the nearest after it. With no known vehicle (taxi, other, unassigned) it is left out.
3. Refuels of one vehicle are one **visit** when they are at the same stop, within 30 min of the one before, or have no counted miles between them. Its time is its first tap, else the stop's arrival.

### 5.2 Stretches

Two visits in a row of one vehicle. Miles are that vehicle's drives between them as VEH-09 counts them (not waiting, distance known). A drive that holds
a refuel is split by time. Refuels before the history cutoff are ignored (STO-13).

### 5.3 Limit

`refuelMiles` when entered. Else 1.5 times the median of the vehicle's stretches of at least 60 mi whose miles are all known, once there are 5 of them. Else none, and nothing is called long.

### 5.4 Long stretch (miles over the limit)

Candidates are the open LOC-04 suggestions strictly inside the stretch, on that vehicle, not refuels themselves.

- **The map is not read yet** for some stop inside: no question yet, only the note, which says that the map is still being checked. Otherwise "None of these"
  could close the stretch before the right stop is listed. An item whose answer is saved but not applied stays.
- **Candidates:** "You drove N miles in NAME between these two refuels, more than usual (up to L). Did you refuel at one of these stops? A refuel between orders counts as business."
  - One button per stop, with date, time, minutes and station: LOC-04's `gas` answer.
  - "None of these": the plain LOC-08 answer, plus LOC-04's "No" for each listed stop.
  - "I don't know": LOC-08 with `unsure`. The stops keep their own LOC-04 questions.
- **No candidate:** no question. The row of the refuel that ends the stretch says: "N mi in NAME since the refuel before, on DATE: a refuel may be missing here.
  No stop in between looks like a gas station."

An entered limit reads "more than the L you entered". After a pick is applied there are two shorter stretches; one that is still too long asks again.

### 5.5 Short stretch (under 60 mi)

"You paid for fuel twice only N miles apart. Was one of them not a refuel?" ("You refueled twice ..." when one is known only from an answer.)

- "Both were refuels": the plain LOC-08 answer. "I don't know": with `unsure`.
- "The first was not", "The second was not": LOC-04's "No" on the stop, or LOC-07's at a tap that no stop holds, for all of that visit.
- Not offered for a visit the user confirmed, nor when one of its taps has neither a stop nor a place. When neither can be offered, there is no question.
- No question while a drive between them still waits for an answer or has no distance or vehicle: the miles are not known yet.

### 5.6 Answers

A LOC-08 answer matches a stretch by both ends within 2 min (REV-08's matcher) and closes its question and its note. An answer not applied yet keeps the item
and shows on it (STO-16 e). Until then, Undo takes back all that the button stored, and another button replaces all of it,
except a picked stop: a stretch can miss two refuels, so a second pick adds to the first, and "I don't know" never withdraws a "gas station" answer. The newest answer shows.

Both questions are held by the queue only, with no work day, as VEH-09's. They change no miles, are never approved in bulk, and are not in the report's count of
open items. The assistant is not told about them: the text would hold several dates and station names.

## 6. Edge cases

| Case | Result |
| --- | --- |
| Payment inside a camera drive, or at a pickup stop | a refuel (LOC-07 d) |
| LOC-07 "No, leave the drive as it is" | no longer a refuel: the user did not stop for gas |
| Two taps at one visit, 40 min apart, car not moved | one visit, no question |
| Two cars in the same weeks | each has its own stretches |
| Fewer than 5 stretches, nothing entered | short questions only |
| A new file adds a payment inside an answered stretch | two new stretches; the old answer matches none and stays listed with Undo |
| A stop with an open CAN-07 question is a candidate | picking it also answers CAN-07 ("Refueling") |
| LOC-08 answer undone after it was applied | the "No" on each stop stays, with its own Undo on its row |
| Vehicle deleted | its drives lose it, so its stretches are gone |

## 7. Test plan

- **Main path** (tests/core/refuels.test.ts, synthetic `sixStretches`): five stretches of 300 mi and one of 700 give a limit of 450 and one long stretch; entered 800 gives none.
- **Critical failure path** (queue test): "None of these" and a pick change no distance; the pick replaces a waiting "None of these" whole, and Undo leaves nothing behind.
- **One each:** the visit rules; a split drive; a denied payment; 4 stretches (no limit); a short stretch with a waiting drive; an unread map tile; the history cutoff.
- **Storage:** a vehicle with and without `refuelMiles` and both LOC-08 answers survive export and import; `unsure` on another rule is refused.
- **Golden and full dataset:** no change in items, categories or miles. The queue gains the questions and notes of the table in section 1.

## 8. Steps by file

1. src/core/refuels.ts; `KEPT_RULES` and `KeptAnswer.unsure` (src/core/pipeline.ts); `Vehicle.refuelMiles` (src/core/vehicles.ts).
2. src/storage/vaultFile.ts: both shapes; src/worker/setup.ts and src/app/Setup.tsx: the field.
3. src/worker/gas.ts: which stops wait for a tile; src/worker/refuels.ts: items, offers, notes, called by src/worker/queue.ts; src/worker/report.ts: leave LOC-08 out of the count.
4. src/app: the words of the answers, the links, the note on the row.

## 9. Open questions

None.

# 0070. The four answers on stops outside CAN-07

Issue #431. Rules: CAN-01, CAN-02, CAN-03, CAN-05, CAN-07 (new part (g)), SES-02, LOC-04, REV-05, REV-06, REV-08, STO-02.
Decision: D-107 (5), which changes D-52 (1) for these three rules.

**Status: accepted** with design 0068 (Q5 a). This note settles what each answer does and how it is stored.

## 1. Context

CAN-01, CAN-02 and CAN-05 ask what CAN-07 asks, but offer only "Leave as computed". They remain where CAN-07 (a) does not apply: a stop
reached on foot, after a drive of another category, at a labeled place, inside a Flex block, with no order stop on one side, or (CAN-05
only) at home or between two dashes. RULES.md traces
CAN-01 and CAN-02 to v1's classifier/stops.py:463-501; v1 was not reachable when this was written, so it was not checked again.

## 2. Goal and non-goals

- Goal: the four answers, each true to its button. A new run changes no miles without an answer about that stop.
- Not here: which stops are asked, the texts and answers of CAN-07's own stops, a question about the drive on both the drive and the stop.

## 3. Rules

CAN-07 (g) holds the behavior; the other rules point to it.

- **Which stops.** The stops CAN-01, CAN-02 or CAN-05 would ask about, found without looking at the answers. Called outside stops here.
- **The item** keeps its rule and key, so a saved "Leave as computed" still closes it. It sits on the stop only: an open one does not take
  the drives around it out of the IRS log, as today. Any of the four answers closes it. None is suggested; no bulk approve.

| Answer | Stored as | Effect |
| --- | --- | --- |
| Cancelled order, a drive leads in | `categories` `cancelled_order` on that drive | CLS-13: that drive is business |
| Cancelled order, no drive leads in | `kept` CAN-07 with `cancelled: true` | none |
| Refueling | `gas` | CLS-14 and CLS-07 read it, as for any gas station answer |
| Waiting for the next order | `kept` CAN-07 with `waiting: true` | none |
| Personal stop | `kept` CAN-07 | splits the dash (below), or none |

**Personal stop splits the dash** when the stop is inside a session, not in a Flex block, no order is in hand on arrival, and its CAN-07 (b)
window exists and is long. Then CAN-07 (e)'s long case applies: the session ends at the arrival and the window's drives become personal,
except those with an answer of their own. In every other case no drive changes.

## 4. Data

- `KeptAnswer` and `StopAnswer`: `cancelled?: true`. Vault shape: only on rule CAN-07, with a position, never with `waiting`. The key does
  not change, so the three `kept` answers replace each other. `cancelled` joins the fields that tell a button's answer apart.
- `Stop.asks?: 'CAN-01' | 'CAN-02' | 'CAN-05'` marks an outside stop, also when its item is closed. The words of the buttons need it.
- `Stop.undoes?: 'split' | 'drive'`: what another answer would take back at an outside stop. The words of the buttons need it.
- `Stop.personal`: `long` when the stop split the dash, else null, so the IRS log never joins rows at it.
- `PIPELINE_VERSION` goes up.

## 5. Algorithm

1. One function, `asksAt(stop)`, says which of the three rules asks, or none. It reads no answers. `personalBreaks` and `classify` both use it.
2. `personalBreaks` runs before the sessions are split. For every outside stop it works out whether "Personal stop" would split there,
   answered or not. The splits are those with that answer and no gas station or cancelled order answer.
   It returns both lists, and says for each split whether it is CAN-07 (a)'s or an outside one.
3. `classify` takes the verdict from step 2 and does not compute it again. The button and the next run therefore cannot disagree.
   The window is the one design 0050 (5.1, issue #455) decides for CAN-07 (a), on the run without splits and with its accepted road distances.
   A stop whose drive in lies inside the session is CAN-07 (a)'s, unless FLX-03 names that drive (out of a Flex block, say). Step 2 does not
   know categories, so it marks such stops and `classify` tells the two apart, the same way before and after the split.
4. A stop that split the dash is no longer inside a session, so its split keeps it an outside stop.
5. The button counts the window drives that have no answer of their own (a cancelled order answer on the drive in goes with the save) and
   are not personal already.
6. Each outside stop gets CAN-07 evidence: its answer and effect, or what "Personal stop" would do, and the venues near it. The day
   view, Undo, the place list and the one-answer rule find stops by that evidence.

Saving any of the four also deletes the stop's old CAN-01, CAN-02 or CAN-05 `kept` answer.

## 6. Texts

Questions (the item starts with its date and time; N is minutes, STORE one or more names joined with "or"):

- CAN-01: "What was this stop? You stopped for N min during a dash near STORE, and your DoorDash data has no order here. It may have been a
  cancelled order. Until you answer, the drives around it stay as they are."
- CAN-02: "What was this stop? You stopped for N min during a dash, and your DoorDash data has no order here. The app knows no store near it.
  Until you answer, the drives around it stay as they are."
- CAN-05: "What was this stop? You stayed N min near STORE, and your DoorDash data has no order here, but it has one within 3 hours before or
  after. Until you answer, the drives around it stay as they are."

| Button | Row text once applied |
| --- | --- |
| "Cancelled order (business)" (a drive leads in) | the same |
| "Cancelled order (no drive changes)" | "Cancelled order: no drive changed" |
| "Refueling (a refuel between orders counts as business)" (a drive leads in) | "Gas station (refueling)" |
| "Refueling (no drive changes)" | "Gas station (refueling)" |
| "Waiting for the next order (no drive changes)" | "Waiting for the next order: no drive changed" |
| "Personal stop (2 drives, 3.1 mi, become personal)" | "Personal stop: dash split here" |
| "Personal stop (no drive changes)" | "Personal stop: no drive changed" |

Once an answer that changed drives is applied, another one takes that change back, so the buttons say that instead of "(no drive changes)":
"(the drives count as before the split again)" after a split, "(the app decides the drive to this stop again)" after a cancelled order or
refueling answer on the drive in.

Before a run applies it, an answer shows its button's words. "Your answers" on the Review page does not know the stop, so there it says
only "Cancelled order", "Waiting for the next order" or "Personal stop" for a `kept` answer, on CAN-07's own stops too.

## 7. Edge cases

- **Parked car P (CAN-07) and a stop S on foot, in one window.** Each keeps its question. "Personal stop" on S splits the dash and makes the
  window's drives personal, also when P was answered "Waiting": S's button said so. P then leaves CAN-07, is not asked by it, and its old
  answer is listed on the Review page. If P split first, S is no longer in a session: it is asked only by CAN-05, and its button says that no
  drive changes.
- **At home.** A visit home with no order in hand has already ended the session (SES-02), so "Personal stop" never splits there.
- **CLS-07 asks about the drive in.** "Yes, cancelled order" there is the same stored answer, so it closes the stop's item too. "No,
  personal" does not. "Personal stop" on the stop leaves the drive's question open.
- **Offer points (EVT-08)** are never outside stops. If one sits on the drive in, the last part of that drive takes the answer, as in CAN-07.
  A split can move the offer points, so the number of drives can differ from the button's; the miles do not.
- **The stop changes sides after an import.** The answers mean the same on both. A "Personal stop" that did nothing because its stop had
  left CAN-07 now applies: it can lower the business miles, never raise them. `cancelled: true` on a stop CAN-07 now covers explains
  nothing: a long window is asked again.
- **First item of the data**: no trip leads in; the four answers are still offered.
- **A gas station stop the user added (LOC-07)** offers no answers, as today.

## 8. Test plan

- Core, fixture `CAN-07-unexplained-stop.json` (days on foot; new days `foot-long`, `foot-parked`, `labeled-long`, `flex-long`) and
  `CAN-05-long-stop.json`: each answer closes the item; only a split changes categories; total miles never change.
- The button's drives and miles equal what the next run turns personal, also with a road distance on a window drive.
- Failure path: order in hand, short window, no window, Flex block, between dashes, home: no split, and the button says so.
- P and S in one window, in both orders of answering.
- Worker: one answer per stop, the old `kept` answer included; never in bulk; Undo; `cancelled` in the vault shape and export.
- App: each button and row text above; one set of buttons while the item is open.
- Golden: no category or mile changes (golden runs carry no answers); the review rules stay, only the texts of the CAN-05 items change.

## 9. Open questions

None.

## Rejected

- Turning these stops into CAN-07 items: old "Leave as computed" answers would close nothing, and open questions would take drives out of the log.
- A category answer when no drive leads in: it would match no drive, and CLS-13 would report it as lost.
- "Cancelled order" on the drive that brought the car: that drive ends at another stop, which has its own question.

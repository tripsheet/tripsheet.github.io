# 0068. Clear questions

Issue #422 (spec). Rules: REV-05, REV-06, REV-08 and every rule in section 4. Decisions read: D-47, D-52, D-63,
D-67, D-72, D-75, D-81, D-85, D-103, D-106.

**Status: accepted** (Kirill, 2026-12-23, D-107): option (a) for all eight questions of section 6. This note changes no
code; each rule and text changes with its own issue (section 7).

## 1. Context

#419 showed a question where "No" could mean several things. This note lists every question the app asks, says
which are confusing, and proposes new texts and answers.

Everything was found by reading the code at `713153d`; the questions were not looked at in the app or on real data.
"Clear" means that the text and the answers fit, not that the question was tested.

## 2. Goal and non-goals

Goal: every question can be answered without guessing what is asked, about when or where, and what each answer does.

Non-goals: code, thresholds, new processing rules; FLX-02 with a block already marked (#419, D-106); the wording of
the "Why" lines; the golden review screen (`#golden`), a tool for checking test data.

## 3. The standard (REV-09)

1. **The answers fit the question.** A yes/no question has a "yes" and a "no".
2. **"No" has one meaning.** Leave, change and remove are separate answers.
3. **Each answer says what happens**, above all when it changes miles or replaces an earlier mark or answer.
4. **Existing marks and answers are taken into account**, waiting ones included, and named.
5. **It names the time, place or range, and what the app assumed.**
6. **Plain words**, no internal terms.
7. **Nothing to answer means no question**: a statement instead.

The numbers in the "Verdict" columns below are the points a question fails.

## 4. Inventory

### 4.1 Review queue: stops

The same item and buttons show on the Review page and on the day-view row. The day view shows the row's time; the
Review page shows none except where the question names it, so most items fail point 5 there (Q1).

| Rule | Current text | Current answers | Verdict |
| --- | --- | --- | --- |
| CAN-01 | "Possible cancelled order? You stopped N min during a dash near STORES with no order event." | "Leave as computed"; "Gas station" when one is near | 1, 3, 6: no yes or no |
| CAN-02 | "Unmatched stop during dash: N min with no order event and no known venue near. What was it?" | same as CAN-01 | 1, 3, 6: cannot be answered |
| CAN-05 | "Possible work or personal? You stayed N min near STORES with no order, and orders came before or after." | "Leave as computed" | 1, 3, 5: neither can be chosen, the assumption is not named |
| CAN-07 | "What was this stop? N min during a dash with no order event, N min between the KIND and the KIND." | "Cancelled order", "Refueling", "Waiting for the next order", "Personal stop"; optional place | 3: only "Why" says what "Personal stop" does to the miles |
| EVT-02 | "An order happened inside a trip and its place is a guess: REASON. Where did it happen?" | "Leave as computed"; "Place STORE on the map" for a pickup of one store | 1 without the map link; 6 |
| EVT-06 | "Two pickups (deliveries) N s apart at stops D apart in a straight line, too far to drive in that time. Is one of them a data error?" | "Leave as computed" | 1, 3, 7 |
| EVT-07 | "An order event was tapped while the car was moving. Where did it happen?" | "Leave as computed" | 1, 5, 7: no place can be given |
| FLX-02 | "Is this a Flex block? A visit to the Flex station is followed by N short stops." (day view: also the suggested range) | "Yes, a Flex block", "No, not a Flex block" | 5 on the Review page only: the range is missing. With a marked block: #419 |
| LOC-01 | "Is this your home? It was found only from visits at night." | "Yes, this is my home", "No, this is not my home" | 3, 5: "this" is shown nowhere; the effect (drives from home become commute) is not named |
| LOC-04 | "Gas station? You stopped here for N min." | "Gas station", "Not a gas station" | 3: nothing says that the drive there can then count as business |
| SEG-05, no later drive | "An absorbed drive of D has no later drive trip to carry into." | none | 6, 7: never closes |
| SEG-05, not counted | "D of Google's distance for a drive absorbed into the stops here is not counted: the app cannot tell whether the car drove it. Did it?" | none | 1, 6, 7: never closes |
| SEG-07 | "The car seems to have stopped during this drive. Was there a stop?" | "Leave as computed", "No stop here" | 1, 5: "yes" is hidden |
| SEG-08 | "A round trip passes a known place. Was there a stop there?" | "Leave as computed" | 1, 5: no "no"; the place is not named |
| SRC-06, overlap | "Two settled dashcam clock periods overlap in time here. Which clock is right?" | "Leave as computed" | 1, 6, 7: the clocks cannot be chosen |

### 4.2 Review queue: drives

| Rule | Current text | Current answers | Verdict |
| --- | --- | --- | --- |
| CLS-03 | "A detour home with an order in hand: D around the home stop against D in a straight line. Is the whole drive business?" | "Keep: delivery", then 13 category names | 1, 3: no yes or no |
| CLS-06 | "Was this a trip home in the middle of a dash? It counts as personal until you say otherwise." | "Keep: personal", then 13 category names | 1 |
| CLS-07 | "Did you drive to STORE for an order that was cancelled? D, no order event for it." | "Keep: cancelled order", then 12 category names | 1, 3 |
| CLS-09, first pickup late | "What was this drive? The first pickup of the dash came more than 3 hours after it started." | 13 category names | 3, 6: names such as "between gigs" or "commute accepted" are internal |
| CLS-09, no context | "What was this drive? An order event lies within 3 hours but nothing explains the trip." | 13 category names | 3, 6 |
| CLS-12 | "Is this drive part of the Flex block? A DoorDash pickup or delivery happened at one end of it." | "Keep: flex", then 13 category names | 1 |
| CLS-13 | "Your earlier answer CATEGORY no longer matches any drive after the last import. Is it still right for this trip (stop)?" | on a drive: 13 category names and "Undo my old answer"; elsewhere Undo only | 1, 5, 6: no plain "yes"; on a stop nothing can be kept |
| CAN-04, store near | "Possible cancelled order? This drive of D went D off the straight line, near STORES." | "Keep: CATEGORY" (none when unknown or cancelled), then 13 category names | 1 |
| CAN-04, large detour | "Large detour: D for a straight line of D, and no venue near the farthest point. What was this drive?" | same | 3, 6 |
| FLX-03, into a block | "Is this drive between two gigs (DoorDash, then Flex) or a commute to the Flex block? It starts within 3 hours of the end of the previous gig." | 13 category names | 3, 6: the two answers are lost in the list |
| FLX-03, out, next gig near | "Is this drive between two gigs (Flex, then DoorDash) or something else? The next gig begins within 3 hours of the Flex block." | 13 category names | 1, 3, 6 |
| FLX-03, out, no home or gig | "Where did this drive go? It leaves the Flex block and does not end at home or at a DoorDash pickup." | 13 category names | 1: asks for a place, offers categories |
| REV-02 | "This drive took N min and no order event happened during it. Was it one drive?" | "Keep: CATEGORY" (none when unknown or cancelled), then 13 category names | 1: the answers are about something else |
| REV-07, category | "You said CATEGORY, but you had an order (N orders) in hand on this drive, which makes it business (D-26). Keep your answer?" | "Keep my answer", "Change to CATEGORY", other categories, Undo | 6; otherwise clear |
| REV-07, taxi or other, 3 texts | "You said this was a taxi (another vehicle), but the camera recorded your car driving then. ... Keep your answer?" | "Keep my answer", the other two drive answers, Undo | 3; where the answer covers less than half, "Keep" changes nothing and the button does not say so |
| REV-07, own car | "You said this was your own car with the camera off, but the camera recorded your car standing then. Keep your answer?" | same | 3 |
| REV-07, vehicle | "You said no car (another vehicle), but the camera recorded these drives. Keep your answer?" | "Keep my answer", each vehicle, no car or other, Undo | 3, 5: which drives is not said |
| SEG-12, edge | "Was this your car with the camera off, a taxi, or another vehicle?" | "My own car, camera off", "A taxi or ride-share", "Another vehicle, or on foot" | 3, otherwise clear |
| SEG-12, over standing | "Google shows a drive over time the camera saw the car standing. Was this your car with the camera off, a taxi, or another vehicle?" | same | 3, otherwise clear |
| SEG-12, over a silence | "The camera saw the car stay put, but Google shows a drive. Did you move in another vehicle?" | same | 1: yes/no with three other answers |
| SEG-12, beside a taxi, 2 texts, and beside answers that disagree | "Google shows this drive at the same time as one you answered as a taxi or another vehicle. Was this your car, a taxi, or another vehicle?" and two longer forms | same | 3, 5: the other drive's time is missing |
| SEG-12, the car's move | "The camera shows your car moved D while it recorded nothing, but you answered this time as a taxi or another vehicle. Was this your car, a taxi, or another vehicle?" | same | 3, 5 |
| SEG-12, answer not applied, 4 reasons | "You said this was X, but ... If the answer below is wrong, change it or undo it here." | the other two drive answers, Undo | 5: the other drives are not named; 1 for "Which one is right?" |
| SEG-03, gap | "The timeline has a gap here. Was there a drive, a stop or nothing?" | none | 1, 7 |
| SEG-03, camera silent, 2 texts | "The car moved (D) ... while the dashcam was silent, but Google shows no drive (for it). Was there a drive?" | none | 1, 7 |
| SEG-06 | "The driver seems to have moved here, but there is no trip. Is this drive real?" | none | 1, 7 |
| SEG-09 | "Google gave no movement type here. Was this a drive?" | none | 1, 7 |
| SEG-13 | "The car moved D while the dashcam was silent. Was the dashcam off for this drive?" | "Road distance" when available | 1: the button answers another question |
| DIST-04 | "(Why Google's distance was rejected), so the app used the path through N points instead: D. That distance is uncertain: REASON. Road distance can check it against the roads. Is D right?" | "Road distance" when available | 1: no "yes" |
| DIST-06, route unknown | "The route of this drive is unknown; its distance is estimated at D (straight lines where there are no Timeline points). Is it right?" | same | 1 |
| DIST-06, silence | "The route of this drive is estimated. Was the dashcam off for this drive?" | same | 1, 5: the distance is missing |
| DIST-07 | "The dashcam is missing for N min of this trip; its distance there comes from Timeline points. Is it right?" | same | 1, 5: the distance is missing |
| DIST-08 | "This drive averages under 2 mph; its distance is probably understated." | same | 5, 7: a statement with no distance |
| DIST-09, stale | "The road distance you accepted earlier no longer fits this trip. Route it again, or keep the current distance?" | "Route again", "Keep the current distance (removes Road distance you accepted, RANGE: X mi)" | 5: the current distance is missing |
| LOC-07 | "You paid for fuel here at TIME. Add a gas station stop?" | "Add a gas station stop", "No" | 3 for "Add": it splits the drive; otherwise clear |
| SRC-07 | "Two Timeline files show different stops and trips here. Which file is right?" | one button per file: name and import date | 3, 5: what each file shows and the range are missing |

Every item whose rule has no answer also shows a line that starts "Nothing to answer yet".

The road-distance result has its own two buttons: "Use the road distance for this trip" and "Keep the current
distance". The second only closes the panel: the review item stays open and the drive stays out of the IRS log (1, 3).

Two controls of the Review page act on these items:

| Control | Current text | Verdict |
| --- | --- | --- |
| Bulk approve (REV-06) | "Approve N shown" | 3: what is approved for each item (a category, a Flex block, "Leave as computed") is not named |
| Changing a saved answer | "Undo", and for category and drive answers a list and "Change" | Clear; category names fail 6 |

### 4.3 Review queue: vehicles and clocks

| Rule | Current text | Current answers | Verdict |
| --- | --- | --- | --- |
| VEH-03, several in use | "Two or more of your vehicles were in use on this date. Which vehicle was this?" | each vehicle, "No car (taxi or ride-share)", "Another vehicle, or on foot" | Clear; 5 on the Review page |
| VEH-03, deleted vehicle | "You answered that these drives were in NAME, which you deleted. Which vehicle was it?" | same, Undo | Clear |
| VEH-03, lost answer | "Your vehicle answer for RANGE no longer matches any drive." | Undo | Clear: a statement |
| VEH-04, one date | "No vehicle was in use on DATE, but REASONS. Which vehicle did you use for these drives?" | each vehicle, no car, other | 4: section 5.8 |
| VEH-04, before or after all periods | "No vehicle entered for these dates: add a vehicle, or mark as no car" | "Mark all as no car", link "Add a vehicle or an in-use period" | 3, 4, 5: no dates; nothing says that all their miles stop counting |
| VEH-09, below 0.75 | "The odometer of NAME went up X mi from A to B, but your drives in it add up to Y mi. Did someone else drive it, or are these miles otherwise not your trips?" | "Explained (for example, someone else drove)", "Not explained: these are my own trips the app missed; keep the computed factor" | 1, 6 ("computed factor") |
| VEH-09, above 1.03 | "Your drives in NAME add up to Y mi from A to B, more than the X mi its odometer went up. Were some of these drives in another vehicle, or is a reading wrong? Is the difference explained?" | "Explained (for example, someone else drove)" | 1: two questions, one answer whose example does not fit |
| VEH-09, stale | "Your answer that the odometer of NAME from A to B is ... no longer matches two readings in a row." | Undo | 6 ("computed factor kept") |
| SRC-06, no clock found | "The app could not tell how far off the dashcam clock was for this recording, so its drives are not used. Which clock offset is right?" | "Use OFFSET (the nearest confirmed recording's offset)" when there is one; a typed offset | 5, 6: which recording is only in "Why" |
| SRC-06, dropped points | "Many dashcam fixes in this recording were dropped as glitches, so its drives are not used until you confirm its clock. Is the computed offset right?" | "Keep the computed offsets"; a typed offset | 1, 5, 6 |

### 4.4 Day view

| What | Current text and answers | Verdict |
| --- | --- | --- |
| Vehicle of a drive (VEH-03 a) | "Not my car?": each vehicle, no car, other | 1: the list also holds the user's own cars |
| Category of a drive (CLS-13) | "Change category": 13 category names | 3, 6 |
| Stop without an order (CAN-07) | "What was this stop?": the four answers | as CAN-07 above |
| Marking a Flex block (FLX-01) | "Tap the first and the last row of the block": "Save", "Cancel"; while editing, a line says that the whole block is replaced | Clear |
| Removing a mark | "Remove" next to the block, no confirmation | Clear; can be marked again |
| Placing a store (VEN-07) | "Placing STORE. Drag the pin or tap the map where the store is. Every guessed pickup stop of STORE, on any date, moves here.": "Save", "Cancel" | Clear |
| Undo of an answer | "Undo" next to the answer, with its text | Clear; "Left as computed: SEG-07" fails 6 |

### 4.5 Vehicles and settings

| What | Current text and answers | Verdict |
| --- | --- | --- |
| Part V, lines 34 to 36 (VEH-01) | three IRS questions: "Not set", "Yes", "No" | Clear; IRS wording, keep |
| Second vehicle (VEH-01) | "Until now every drive was counted in NAME. When was NAME in use?": first day, still in use, "Save both vehicles", "Cancel" | Clear |
| Shared dates (VEH-02) | "Which vehicle is the default on RANGE?": each vehicle, "Not now: ask me per trip" | 3: "default" is not explained |
| Home office (OUT-12) | "Is your home your principal place of business (a qualifying home office)?": "No", "Yes", then "Which home is the office?" | Clear; the effect on miles is not named (3) |
| Accepted orders (OUT-13) | "Count driving after DoorDash offered an order you accepted as business?": "No", "Yes" | 6: can be read two ways; 3 |
| Delete a vehicle | "Delete NAME? Its N in-use periods and N odometer readings are deleted too.": OK, Cancel | 3: what happens to its drives and to answers that name it is missing |
| Delete an in-use period, a default or a reading | "Delete", no confirmation, no Undo | 3: deleting a period or a default can change miles |
| Reset the history cutoff (STO-13) | "Reset the history cutoff? Tripsheet will accept files from before DATE again, and then recomputes. ...": OK, Cancel | Clear |

### 4.6 Import, replace and delete confirmations

| What | Current text and answers | Verdict |
| --- | --- | --- |
| Import files (STO-10) | no question; a result list | Clear |
| Import a vault or backup over data (STO-06, STO-07) | "This browser already holds Tripsheet data: COUNTS. Importing replaces them with the file's: COUNTS. ... Replace?": OK, Cancel | 1, 3: OK and Cancel do not name what happens; no backup is offered |
| Remove old history (STO-13) | "Remove everything before DATE from this browser? ... This cannot be undone: ...": "Download full backup", "Remove", "Cancel" | Clear |
| Advanced cleanup (STO-15): a file, a date range, kept facts | "Remove ... ?", what changes, "This cannot be undone: ...": same three buttons | Clear, except "clock period in review" (6) and, for card statements and Google Pay, "Remove undefined from ..." (a bug: #423) |
| Clear saved map answers | explained above the button, no confirmation | Clear; changes no figure |
| New version | "A new version of Tripsheet is available. Reload to use it; an import still running would stop.": "Reload" | Clear |

## 5. Proposals

**While an answer waits to be applied.** One behavior for every item, as today unless a group says otherwise: the item
shows "Your answer: ... (not applied yet)" with Undo, another answer on the item replaces it, and bulk approve skips
it. New: the line repeats the words of the button that was tapped, never "Left as computed: SEG-07".

TIME and RANGE below are local times; D is a distance in miles or feet.

### 5.1 The standard and the common parts (Q1)

- Section 3 is REV-09 in RULES.md, the standard for new questions.
- Every item starts with its date and time, for example "Tue, Mar 3, 14:02 - 14:20".
- The answer that "Approve N shown" would store is marked on its item ("suggested"), and the button says "Accept N suggested
  answers".
- The rule code moves from the start of the question to its "Why". The filter by rule stays.

### 5.2 Texts where the answers already exist (Q2)

No new stored answer, and the results stay as they are. Most rows change only words; those marked * also need screen work
(a confirmation, a link or a map).

| Item | Proposed text | Proposed answers and what each does |
| --- | --- | --- |
| SEG-07 | "The car stood still from TIME to TIME during this drive. Did you stop there?" | "Yes, keep the stop": two drives, as now. "No, it was one drive": joined and measured as one |
| SEG-12, edge, over standing, over a silence, beside others | "Google shows a drive RANGE, but WHY. How did you travel?" WHY: "there is no camera record then", "the camera saw your car standing", "the camera was off and your car did not move", "you said the drive RANGE at the same time was a taxi" | "My own car, camera off (miles can count)", "Taxi or ride-share (no miles)", "Another vehicle, or on foot (no miles)" |
| SEG-12, the car's move | "Your car moved D between TIME and TIME while the camera was off, but you said the drive RANGE was a taxi. Who moved the car?" | "I drove it (miles can count)", "I was in a taxi (no miles)", "Another vehicle, or on foot (no miles)" |
| SEG-12, answer not applied | "You said the drive RANGE was X, and the drive RANGE at the same time was Y. Both cannot be right, so neither counts yet. Which one is wrong?" Two other reasons become statements that name the drive to answer first. The last one: "You said the drive RANGE was X, but the camera's drive then counts as a taxi by your answer about the drive RANGE, so this one does not count." | "This one: it was Z" for the other two answers; "Remove this answer". A line says where the other drive is |
| REV-07 | "You said X, but FACT. Is your answer still right?" Only where X can count miles (a category or own car): "Until you confirm it, this drive stays out of the IRS log." | "Yes, keep X" (with "(no miles)" for a taxi, no car or another vehicle), "No, it was Z" per other answer, "Remove my answer". Where the answer covers less than half: "OK, the recorded drive stays my car's" instead of "Yes" |
| LOC-01 * | "Do you live at this place? You were there on N nights." with the place on the map | "Yes, this is my home (drives between home and work count as commuting)", "No, not my home (the app looks for another place)" |
| LOC-04 | "Did you refuel here? You stopped for N min near STATION." | "Yes, I refueled (a refuel between orders counts as business)", "No" |
| LOC-07 | "You paid for fuel at TIME, during this drive. Did you stop for gas there?" | "Yes, add the stop (splits this drive in two)", "No, leave the drive as it is" |
| FLX-02, no marked block | "Were you working an Amazon Flex block RANGE? You visited the Flex station, then made N short stops." | "Yes, mark this block (its drives count as business)", "No, not a Flex block" |
| CAN-07 | text unchanged | "Cancelled order (business)", "Refueling (business)", "Waiting for the next order (business)", "Personal stop" with the result the app computed: "(the drives stay business)" or "(N drives, D, become personal)" |
| DIST-09, stale | "This drive changed, so the road distance you accepted (D) no longer fits. The app uses D now." | "Check by road again", "Remove the old road distance": the drive uses D, and any open question about D stays |
| SRC-07 | "Two Timeline files disagree about RANGE. No drive in it counts until you choose. Which file is right?" | one button per file: name, import date. What each file shows: section 7 |
| VEH-04, before or after all periods | "You have N drives RANGE (D), before the first (after the last) date any vehicle was in use. What did you drive?" With no dates entered at all: "You have several vehicles but entered no dates for them, so N drives (D) have no vehicle." | "Add a vehicle or its dates", "No car: do not count any of these drives" |
| VEH-09, below 0.75 | "The odometer of NAME went up X mi from A to B, but the app found only Y mi of drives. Were the missing miles yours?" | "No, someone else drove", "Yes, my trips are missing here". Both only change the odometer-adjusted figure, and the item says so |
| VEH-09, above 1.03 * | "The app counts Y mi in NAME from A to B, but its odometer went up only X mi. Check the readings, and whether some drives were in another vehicle." | links to the readings and to the days; "I checked, both are right" (the stored "explained") |
| VEH-09, stale | "The readings of NAME changed, so your answer about A to B no longer applies." | "Remove the old answer" |
| SRC-06, no clock found | "The app does not know the real time of a dashcam recording. The camera's clock said A to B. Its drives are not used until you say how far off the clock was." | "Use OFFSET, as in the nearest recording (the recording becomes C to D)", or a typed correction |
| SRC-06, dropped points | "Many GPS points of a dashcam recording were unusable, so its drives are not used yet. By the app's clock correction it ran from A to B. Is that right?" | "Yes, use these times", "No, I will type the correction" |
| Vehicle of a drive | "Which car was this?" | unchanged |
| Shared dates | "NAME and NAME are both in use RANGE. Which one should the app use for drives on these dates?" | each vehicle, "Ask me about each drive" |
| Home office | text unchanged, plus "Yes: drives between this home and work can count as business." | "No", "Yes" |
| Accepted orders | "After you accept an order, does the drive to its pickup count as business, even if it is the first of the day?" | "No, it is commuting", "Yes, count it" |
| Delete a vehicle * | "Delete NAME? Its N periods and N readings are deleted, and so are the default choices for it. Its drives may stop counting, move to another of your vehicles, or be asked about again. This cannot be undone." | "Delete NAME", "Cancel" |
| Delete a period or a default * | "Delete this period? Drives on these dates may stop counting, move to another of your vehicles, or be asked about again." For a default: "Delete this choice? Drives on these dates then follow your other choices for them, if there are any. Where two vehicles are in use and no choice is left, the app asks about each drive." Deleting a period or a vehicle also says that drives on other dates may be asked about (#428). | "Delete", "Cancel" |
| Import over data * | text unchanged, without "Replace?" | "Replace my data with the file", "Download full backup", "Cancel" |

### 5.3 Category questions (Q3)

The answers stay the 13 categories. What changes is that the likely ones come first, in the words of the question, with
"(business)" or "(not business)", and the rest wait under "Something else". Commutes say "(commute: not business unless
your home is your office)". Bulk approve keeps the rule of REV-06.

| Rule | Proposed text | First answers |
| --- | --- | --- |
| CLS-03 | "You had an order with you and went home on the way: D instead of D. Does this drive count as delivery?" | "Yes, delivery (business)", "No, personal" |
| CLS-06 | "Did you drive home in the middle of a dash, with no order? The app treats this drive as personal." | "Yes, personal", "No, I was working (business)": stored as between orders |
| CLS-07 | "Did you drive to STORE for an order that was cancelled? There is no order there in your DoorDash data." | "Yes, cancelled order (business)", "No, personal" |
| CLS-09 | "What was this drive? The first pickup came more than 3 hours after it started." or "... There was an order within 3 hours, but nothing links this drive to it." | "Personal", "Commute to the dash", "Commute home from the dash" |
| CLS-12 | "Was this drive part of your Flex block? There was a DoorDash pickup or delivery at one end of it." | "Yes, Amazon Flex (business)", "No, DoorDash delivery (business)", "No, to a DoorDash pickup (business)" |
| CLS-13 | "You marked a drive RANGE as X, but after the last import no drive has these times. Is this drive, RANGE, X too?" | "Yes, X", "No, forget the old answer" (the app's own category applies). On a stop: a statement with "Forget the old answer" |
| CAN-04, store near | "Did you drive toward STORES for an order that was cancelled? The drive went D off the direct way. The app treats it as X." | "Yes, cancelled order (business)", "No, keep X" |
| CAN-04, large detour | "This drive took D where the direct way is D. The app treats it as X. Is that right?" | "Yes, X", "No, personal"; with an order in hand as REV-02 below |
| REV-02 | "This drive lasted N min with no order during it. The app treats it as X. Is that right?" | "Yes, X", "No, personal". With an order in hand "personal" is not among the first answers: REV-07 would question it at once |
| FLX-03, into a block | "Did you drive to the Flex block straight from DoorDash work?" | "Yes, between two jobs (business)", "No, commute to the block" |
| FLX-03, out, next gig near | "Did you drive from the Flex block straight to your next DoorDash work?" | "Yes, between two jobs (business)", "No, commute home", "No, personal" |
| FLX-03, out, no home or gig | "What was this drive after the Flex block? It did not end at home or at a pickup." | "Commute home", "Personal", "Between two jobs (business)" |

"X" is the computed category in the same plain words. Where it is unknown, CAN-04 and REV-02 ask "What was this drive?"
and offer "Personal" and "Something else". An answer already waiting on the drive, from this item or from "Change
category", is shown and replaced as today.

### 5.4 Nothing to choose (Q4)

EVT-06, EVT-07, EVT-02 without a map link, the SRC-06 overlap and both SEG-05 texts. Today they are worded as questions,
or never close. Proposed: a statement of what the app did, with one button, "OK", that closes the item and changes nothing.

| Item | Proposed statement |
| --- | --- |
| EVT-02 | "The app had to guess where the pickup (delivery) at TIME was: REASON." With a map link: "Place STORE on the map" and "OK, keep the guess" |
| EVT-06 | "Two pickups at TIME and TIME are D apart, too far to drive in that time. One of the times may be wrong. The app keeps both stops." |
| EVT-07 | "You marked the pickup (delivery) at TIME while the car was moving. The app put it where the car was then." |
| SRC-06, overlap | "Two dashcam recordings both cover RANGE. The app uses the one that started first for this time." |
| SEG-05, no later drive | "A short movement of D at this stop is not in any drive, so its miles are not counted." |
| SEG-05, not counted | "D of Google's distance around this stop is not counted, because the app cannot tell whether your car drove it." |

For SEG-05 "OK" is a new answer kind: D-52 (1) and D-67 (1) give it none.
The miles stay uncounted, so a tap adds nothing. For the
others "OK" is the stored "Leave as computed".

### 5.5 Stops without an order (Q5)

CAN-01, CAN-02 and CAN-05 ask what CAN-07 asks, but cannot be answered. Proposed: the same question and the four answers of
CAN-07. No open CAN-01 or CAN-02 item and 7 open CAN-05 items were counted on the private fixtures (design 0063, 1.1).
The CAN-07 answers are read only for stops CAN-07 covers, so this needs a design and can change miles: "Personal stop"
can make drives personal. A saved "Leave as computed" keeps its item closed, but the button goes, which changes D-52 (1).

### 5.6 Was there a drive? (Q6)

SEG-03, SEG-06, SEG-09 and SEG-08 ask whether something happened and offer no answer, or no "no". A drive with an open
SEG-03 or SEG-06 item can never enter the IRS log, even with an accepted road distance (RULES.md, DIST-09, "Open").

| Item | Proposed text | Proposed answers and what each does |
| --- | --- | --- |
| SEG-03, SEG-06 | "Your timeline has no record RANGE, but you moved D. Did you drive?" With a camera: "Your car moved D ... while the camera was off" | "Yes, in my car": the drive is real, and its distance is asked as in 5.7. "Taxi, another vehicle or on foot (no miles)". "No, I did not go anywhere (no miles)": not offered when the camera shows that the car moved |
| SEG-09 | "Google shows a movement RANGE (D) but not how you moved. Did you drive?" | "Yes, in my car (miles can count)", "Taxi, another vehicle or on foot (no miles)" |
| SEG-08 | "This round trip passed PLACE at TIME. Did you stop there?" | "Yes, keep the stop": as now. "No, it was one drive": joined and measured as one |

"Yes" never accepts an estimated distance, which keeps the reason for D-52 (1). A drive the user denies stays in the
timeline as a movement without miles, so stop, trip, stop still alternate.

### 5.7 Is the distance right? (Q7)

DIST-04, DIST-06, DIST-07, DIST-08 and SEG-13. Proposed text for all: "The app is not sure how long this drive was: REASON.
It uses D. Until this is settled the drive stays out of the IRS log."

- "Check by road" (today's Road distance). The result shows both distances.
- Then "Use the road distance (D)" or "Keep D". **Keep becomes a real answer**: it closes the item, and the evidence
  names both distances. Today it only closes the panel.
- Where no road check is possible, or it fails, the item says so and stays open.

### 5.8 A vehicle answer for many drives (Q8)

VEH-04 answers cover a range, and the latest vehicle answer that holds a drive's start wins. So if the user first answers
one drive and then answers the whole date, or "Mark all as no car", the second silently replaces the first. This happens
while the first answer waits, and also after it was applied: the range runs from the first to the last open drive and can
span an answered one. Example: "No car" for a drive in the middle, then "Honda" for the date; the taxi ride now counts as
the Honda's miles. Reproduced on synthetic items for an applied answer (#434).
Proposed: an answer
for many drives leaves alone the drives that already have their own answer, and the question says so: "N drives already
have your answer and stay as they are."

## 6. Questions for Kirill

Answered 2026-12-23: every recommendation (D-107).

| Q | Question | Options | Recommended |
| --- | --- | --- | --- |
| Q1 | The seven points as the standard; date and time first; rule codes under "Why" | (a) all three; (b) the standard and the times, codes stay in front; (c) other | a |
| Q2 | New texts where the answers already exist (5.2) | (a) all of the table; (b) only the questions named in #422; (c) other | a |
| Q3 | Category questions (5.3) | (a) likely answers first, the rest under "Something else"; (b) keep all 13 in view, in plain words; (c) other | a |
| Q4 | Nothing to choose (5.4) | (a) a statement with "OK"; (b) do not show them in the review at all, only under "Why" | a |
| Q5 | CAN-01, CAN-02, CAN-05 (5.5) | (a) the four answers of CAN-07; (b) a statement with "OK" | a |
| Q6 | Was there a drive? (5.6) | (a) the answers of the table, "yes" confirms the drive and not its distance; (b) a statement, the drive stays out of the log | a |
| Q7 | The distance (5.7) | (a) "Keep D" closes the question only after a road check; (b) "Keep D" is always offered; (c) only the road distance closes it, as now | a |
| Q8 | An answer for many drives (5.8) | (a) drives with their own answer stay as they are; (b) the later answer replaces them, and the question names them first | a |

Decisions this changes: Q4 (for SEG-05), Q6 and Q7 change D-52 (1) and D-67 (1); Q5 changes D-52 (1); the VEH-09 texts of
Q2 replace the button texts quoted in D-63. Q8 changes the rule VEH-03 (a), "the latest answer applies". Q7 (a) and (b) let a distance the app is not sure of into the tax log on the
user's word; with (a) the road distance is on record next to it.

## 7. Follow-up issues

No new answers:

- #425: date and time first, rule codes under "Why", the waiting answer in its button's words, "Accept N suggested
  answers" (Q1). First, since the others build on it.
- #426: stops and drives of 5.2. #427: vehicles, odometer and clocks of 5.2. #428: settings, confirmations and
  the home question of 5.2 (Q2).
- #429: category questions (Q3).

A new answer, or a change of miles or behavior:

- #430: statements with "OK", SEG-05 included (Q4).
- #431: CAN-01, CAN-02 and CAN-05 with CAN-07's answers (Q5).
- #432: "Was there a drive?" for SEG-03, SEG-06 and SEG-09, and "No" for SEG-08 (Q6).
- #433: "Keep D" as an answer after a road check (Q7).
- #434: vehicle answers for many drives (Q8); a bug, since a taxi ride can count as the car's miles.
- #435: SRC-07 shows what each file has in the range, since a file name alone does not say which is right.

# 0082. Ask again when "Personal stop" would do something else

Issue #520. Rules: CAN-07 (new part (h)), DIST-09, REV-05, STO-02. Builds on designs 0050 and 0070.
Decision: D-118 (Kirill, 2026-12-29, option a). D-72 stays as it is, short and long personal stops included.

**Status: accepted.**

## Context

"Personal stop" is short or long by the distances of its window (CAN-07 b). A road distance accepted or undone later could move the window over
the limit, and the next run changed the drives around the stop between business and personal without a question.

## Decision

- **The answer stores what its button said it does.** `split: true` when "Personal stop" splits the dash, `false` when it does not. The value comes
  from `Stop.ifPersonal.splits`, which is the one decision of `personalBreaks` (issue #455), so the button, the answer and the next run compare
  the same thing.
- **The stop asks again when the two differ.** The old answer then does nothing: no split, not passed through. One item with rule CAN-07 sits on the
  stop and on the window trips that would change sides, so those drives are in neither the business figure nor the IRS log (CAN-07 c). This holds in both directions, and
  also at a stop outside CAN-07 (a), whose first question leaves its drives in the log: there the drives would otherwise become business unasked.
- **The question** says what the answer did, what it would do now, and how many drives and miles change. Drives with an answer of their own are neither counted nor
  held; where all have one, a split is taken back without a question. Outside (a) the buttons say that the drives count again, not "no drive changes".
- Any of the four answers closes it; "Personal stop" then stores the new `split`. When the old distance is back before that, the old answer
  does again what it did, and nothing is asked.
- **Any cause counts, not only a road distance.** The stored answer shows that its effect changed, not why. An import that moves the window over the
  limit asks too. This replaces "short and long are recomputed" in design 0050, section 6: miles never become business without a question.

## Answers saved before this change

They have no `split`, so a change cannot be seen: they follow the window as before (STO-04: the field is optional, no migration). Saving "Personal
stop" again adds it. Asking about all of them once was not chosen: most did not change, and Kirill has only test answers so far.
One exception: at a labeled place with orders within 15 min on both sides such an answer did nothing, and now it splits a long window as it says,
so those drives become personal (never the reverse).

## Edge cases

- CAN-01 and CAN-02 do not ask at a labeled place with order events within 15 min on both sides, nor CAN-05 between two visits home. A stop with a
  "Personal stop" answer that comes to be such a stop (a label or an order added later) stays a stop of (g): before, its drives became business unasked.
- The answer is given on a run that does not yet know a waiting road distance: it holds what the button said, and the next run asks.
- "Cancelled order", "Refueling" and "Waiting for the next order" do not depend on the window and never ask again.
- A long window whose stop did not break the session is asked with the first question's words, as before.
- An import that leaves an outside stop with no window (b) at all: the item sits on the stop only and says that no drive changes.
- Taking the split back makes a drive whole again that an offer point (EVT-08) had cut; a road distance accepted on its part then asks by DIST-09.

## Tests

Both directions, each for a road distance accepted and undone, at a stop of (a) and at a labeled place (g); the new answer holds; an old answer follows
the window; a label and an order added later; drives with answers of their own; the buttons outside (a); the stored form and its shape check. Golden runs hold no answers, so they cannot show this change.

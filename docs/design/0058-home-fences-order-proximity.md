# 0058. A home stop fences the 3 h order proximity test

Issue #270 (feature). Rules: CLS-07, CLS-08, CLS-09 (and CLS-01's too-early branch).
Decision: D-82 (Kirill, 2026-12-19). Related: CAN-05 (the same "home stop between" test), D-26, D-34.

**Status: accepted.** Kirill chose none of the issue's options (a), (b), (c): the rule is about
home, not about personal neighbors.

## 1. Context

A short drive whose neighbors were `personal` went to review as `unknown` (CLS-09): an order
event lay within 3 h, so CLS-08 did not apply. Kirill: "Arriving home cuts off every suspicion of
a cancelled order. Proximity to DoorDash events must not fire when those events are separated
from the drive by a stop at home."

v1 had no such fence in Rules 7 to 9 (classifier/rules.py:387-470; docs/spec/V1_TRACE.md rows
CLS-07 to CLS-09). It did have it for long stops: CAN-05 (classifier/stops.py:505-530, test
`test_ambiguous_dwell_resolved_by_home_after`). This note gives the trip rules the same test.

## 2. Goal and non-goals

Goal: in the 3 h proximity tests, an order event on the other side of a home stop is not near.

Non-goals: CAN-03, CAN-05, CAN-07, CLS-10, SES-*; the 3 h and 15 min values; rule order.

## 3. Rules

- **CLS-07, CLS-08, CLS-09**: "an order event within 3 h before or after the trip" counts only
  events on the trip's side of home (the fence, section 5). CLS-07's 15 min bracket uses it too.
- **CLS-01** reading: the too-early trip into the first pickup picks CLS-08 or CLS-09 by the
  fenced test.
- CLS-08's evidence says when the fence removed events, so the reason is auditable.

## 4. Data

None. The fence is computed in `src/core/classify.ts` from the stops' home flag (LOC-01, the
same flag chains use) and their times. No new type or stored field.

## 5. Algorithm

For a drive trip from stop S to stop E:

1. Before-window: events in [start − 3 h, start], but only those later than the arrival (start)
   of the latest home stop at or before S.
2. After-window: events in [end, end + 3 h], but only those earlier than the departure (end) of
   the earliest home stop at or after E.
3. The search walks over any number of stops: in home → errand → errand, events before the home
   arrival reach neither errand drive.
4. Events during a home stop's own stay still count. This is conservative: a delivery to a
   neighbor during the stay keeps the question. It mirrors CAN-05, where an event at or before
   a home stop's arrival (or at or after its departure) is separated.

Two prefix scans (latest home arrival, earliest home departure per index): O(n), then the
existing sorted-event lookup.

**Why the order of rules makes this safe.** CLS-01, CLS-02, CLS-03 (order in hand, D-26,
including its detour-home review), CLS-04, CLS-05 and CLS-06 all come before CLS-07 and do not
use the 3 h test, so they are unchanged. CLS-06 (a trip home while the session continues) takes
its trip by "ends at home inside a session's span", before CLS-07 runs: untouched by
construction.

**Consequences.**

- A drive from home to a registry venue whose only near events lie before the home arrival is
  now `personal` (CLS-08), not a `cancelled_order` question. This is Kirill's wording: "the
  drive from home is personal".
- A drive into home whose only near events come after the home departure is `personal` too.
- Such a trip is a confident CLS-08 trip, so REV-02's long-drive item skips it (REV-04).
- For the same reason CAN-04 only records its detour ratio on such a trip and asks no venue or detour question (the confident `personal` exemption in CAN-04): home cuts off the suspicion of a cancelled order there too.
- On the after side, an event during the end home stop or exactly at its departure cannot be tested through CLS-08 or CLS-09: an order event on a home stop inside a session's span sends the trip into that home to CLS-06 first. The tests pin the before side, which runs the same fence code.
- Fewer CLS-09 trips reach CLS-10; CLS-10 itself is unchanged.

## 6. Edge cases

- Event exactly at the home arrival (or departure): separated (strict inequality), as CAN-05.
- Trip starts at home with an event during that home stay: the event counts.
- Several homes (D-38): any home fences.
- No home stop on a side: the window is the plain 3 h window, as before.
- CLS-07 bracket with a home end: already never silent ("destination is not home"); unchanged.

## 7. Test plan

Synthetic fixtures in tests/fixtures/synthetic/ (built in code):

- `CLS-08-home-fence-after`: dash, delivery, home 2 h, drive home → venue 30 min later, no event
  after: `personal` CLS-08, evidence says "on its side of home". Without the home stop: CLS-07.
- `CLS-08-home-fence-before`: errand → home drive with no event in the 3 h before it, the dash
  starts after leaving home: `personal`.
- `CLS-09-home-stay-event`: event during the home stay, then a drive out: still CLS-09 (critical
  failure path: the fence must not swallow in-stay events).
- `CLS-08-home-fence-chain`: home → errand → errand, events before home only: both `personal`.
- CLS-01 too-early trip fenced by an earlier home stop: CLS-08, not CLS-09.

Golden impact: some CLS-07 and CLS-09 review items become CLS-08 `personal`; deductible miles can
drop by the `cancelled_order` trips that become personal. Check the count on golden data.

## 8. Open questions

None.

# 0037. DoorDash texts in the day view

Issue #120. Builds on designs 0018 (EVT-08 d, CAN-06) and 0026 (day view). Decision D-45.

## 1. Context

Issue #120 listed the app parts of design 0018. Most of them landed with other phase 3 tasks:

- Import screen: `.sms` files are read and stored, with the dropped count shown (SRC-09, D-12;
  src/worker/recompute.ts, src/app/ImportPanel.tsx).
- Settings: the OUT-13 switch per tax year, default off, with the Pub. 463 / Rev. Rul. 99-7 note
  (src/app/Setup.tsx, design 0032).
- Reports: OUT-02 counts `commute_accepted` once with OUT-13 or OUT-12, Part V line 31 or line 30
  with the commute-category miles noted, and the category's own subtotal (src/core/report.ts,
  design 0034); OUT-05's purpose and LOC-06's split-row naming (src/core/log.ts, design 0035).
- Core: the pipeline stores the paired offers (`offers`), the information texts (`info`) and the
  marker positions (`markers`, `offerMarkers` in src/core/sms.ts) in the working DB's `output`
  table.

What is missing: the day view does not show them (design 0026 left offer markers to #120).

## 2. Goal and non-goals

Goal: the day view shows each DoorDash text of the day in a list, with the paired offer's
EVT-08 d wording, and marks each text with a store on the map: a filled marker for a paired
offer, a hollow one for an information text (CAN-06).

Non-goals: no core change; no new answer, review item or setting; no change to classification
or miles. Golden checks of the 90 min window and the name comparison need a golden week with
its texts file in the private fixtures repository; that is a separate task.

## 3. Rules

- EVT-08 d, reading (design 0037): the marker carries only our own label `T<n>`, the text's
  number in the day's list, because the map shows no file text (design 0026); the list row reads
  "T<n> Order offered <time>, <store> (text message)", the store as React text. Tapping a marker
  selects the item that holds the text's time.
- CAN-06, reading (design 0037): the day's list of information texts:
  - an offer that did not pair: "Order offered <time>, <store> (text message), not matched to a
    delivered order", with " and <n> other store(s)" after the store for a stacked offer;
  - a cancel text: "Order canceled <time>, <store> (text message)";
  - a removed text: "Order removed from the app <time> (text message)"; it has no store, so no
    marker.
  Times use the day view's 24-hour local time. A text belongs to the day whose span holds its
  time (as the day's other reviews); a text outside every work day is not shown in the day view.
  Tapping a row or a marker selects the item that holds the text: a paired offer's own stop (the
  offer point, or the stop whose departure is T'), else a stop holding the time, its end
  included, else the trip, as `offerMarkers` places the marker.

## 4. Data

`WorkDayDetail.texts: DayText[]`, in time order:

```ts
interface DayText {
  time: number;
  kind: 'offered' | 'offer' | 'cancel' | 'removed'; // 'offered': paired (EVT-08); the rest CAN-06
  store: string | null;  // untrusted text (rule 7)
  others: number;        // stacked offer: n of "and n other stores"
  position: LatLng | null; // from `markers`; null for a text with no store
  seq: number;           // the day's item holding the text (section 3)
}
```

The worker builds it from the stored `offers`, `info` and `markers` outputs: a marker belongs to
the text with the same time, store and kind (`offered` for a paired offer, `info` otherwise).

## 5. Test plan

- Worker (tests/worker/days.test.ts): a day with a paired offer, an unpaired stacked offer, a
  cancel text and a removed text, plus a text on the next day: the day gets the four in time
  order, with position and holding seq; the next day's text stays out.
- App wording (tests/app): each kind's line, including the stacked count and the removed text.

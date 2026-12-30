// What the assistant is told about each rule that can ask a question (design 0064, 4.1; AI-01). Pure; fixed text only.
import { USE_TIMES } from '../core/answer-words';
import type { AnswerKind } from '../storage/vault';
import type { QueueItem } from '../worker/protocol';

export interface AskRule {
  /** The fixed description sent once per text. */
  about: string;
  /** The answer kinds the rule offers; an item with any other kind is left out of the text. */
  kinds: readonly AnswerKind[];
  /**
   * The assistant's own question, where the app's can hold a vehicle, file, station or place name, a reading, a fuel payment, or the length of a
   * straight line between two places (CLS-03, CAN-04, SEG-06, SEG-09, SEG-12, EVT-06), which could tell where home is. Absent or null: the app's question is sent.
   */
  question?: (item: QueueItem) => string | null;
  /** Asked after every other question: the text cannot hold what decides it. */
  last?: true;
}

const CATEGORY: readonly AnswerKind[] = ['categories'], KEPT: readonly AnswerKind[] = ['kept'], VEHICLE: readonly AnswerKind[] = ['tripVehicles'];
const STOP: readonly AnswerKind[] = ['categories', 'gas', 'kept'];
const first = (item: QueueItem): { kind: AnswerKind | undefined; value: Record<string, unknown> } =>
  ({ kind: item.offers[0]?.kind, value: (item.offers[0]?.value ?? {}) as Record<string, unknown> });

/** VEH-04 before or after all periods, and VEH-09, cover weeks: only their dates are sent, and no rows. */
export const datesOnly = (item: Pick<QueueItem, 'rule' | 'seq'>): boolean => item.rule === 'VEH-09' || (item.rule === 'VEH-04' && item.seq === null);

/** REV-07: the first answer is "keep", so its value is the stored answer the question is about. */
function contradicted(item: QueueItem): string {
  const { kind, value } = first(item);
  const said = kind === 'categories' ? 'You gave this drive a category that is not business, but you had a DoorDash order with you then.'
    : kind === 'drives' && value.answer === 'own_car' ? 'You said this was your own car with the camera off, but the camera recorded your car standing then.'
      : kind === 'drives' && !item.offers[0]!.label.startsWith('Yes') ? 'Your answer that this drive was not in your own car covers less than half of a drive the camera recorded, so it does not apply to that drive.'
        : `You said this was ${(kind === 'drives' ? value.answer : value.vehicle) === 'taxi' ? 'a taxi or ride-share' : 'another vehicle, or on foot'}, but the camera recorded your car driving then.`;
  return `${said} Is your answer still right?`;
}

/** A denial that newer data contradicts: its "No" is a vehicle answer. */
const denied = (item: QueueItem): string | null => (item.offers.some((o) => o.kind === 'tripVehicles')
  ? 'You said that you did not drive your car then, but the app now shows your car driving. Was it your car?' : null);

/** SEG-03, SEG-06 (design 0071): an old answer that does not apply now is in `undo`, or, where newer data shows a drive, its "No" is a vehicle answer. */
function unexplained(item: QueueItem, what: string): string {
  const lost = denied(item);
  if (lost !== null) return lost;
  const said = (item.undo.find((u) => u.kind === 'kept')?.value as { drove?: unknown } | undefined)?.drove;
  if (said === 'car') return 'You said that you drove here, but the stops on both sides leave no time for a drive, so it is not counted. What happened?';
  return `${what}${said === 'none' ? ' You said that you did not go anywhere, but the camera shows that the car moved.' : ''} Did you drive it then?`;
}

function dashcam(item: QueueItem): string {
  const { kind, value } = first(item);
  if (kind === 'kept') return 'More than one dashcam recording covers this time. Where they overlap, the app uses the one that started first.';
  return value.offsetMs === null ? "Many GPS points of a dashcam recording were unusable. Is the time that the app's clock correction gives it, shown here, right?"
    : 'The app does not know the real time of a dashcam recording. With the offset it proposes, the recording has the time shown here. Is that right?';
}

const ODOMETER_NONE = 'The odometer of this vehicle went up between these two readings, but the app counts no drives in it yet.';
const ODOMETER_LOW = 'The odometer of this vehicle went up clearly more between these two readings than the drives the app counts. Were the missing miles yours?';
const ODOMETER_HIGH = 'The app counts more miles of drives in this vehicle between these two readings than its odometer went up. Are both right?';

/** SEG-12: only the question about a move across a camera silence names a distance, the straight line of the move. */
const HAS_DISTANCE = /\d (mi|ft)\b/;

/** A `Map`, so a rule name from the data is never looked up as an object key. */
export const ASK_RULES: ReadonlyMap<string, AskRule> = new Map<string, AskRule>([
  ['CLS-03', { about: 'a drive with an order in the car that went home on the way', kinds: CATEGORY,
    question: () => 'You had an order with you and went home on the way. Does this drive count as delivery?' }],
  ['CLS-06', { about: 'a drive home in the middle of a dash with no order', kinds: CATEGORY }],
  ['CLS-07', { about: 'a drive to a store with no order there, maybe a cancelled order', kinds: CATEGORY }],
  ['CLS-09', { about: 'a drive the app could not give a category', kinds: CATEGORY }],
  ['CLS-12', { about: 'a drive in an Amazon Flex block next to a DoorDash order', kinds: CATEGORY }],
  ['CLS-13', { about: "the user's old category answer matches no drive now", kinds: CATEGORY }],
  ['CAN-04', { about: 'a detour, maybe for a cancelled order', kinds: CATEGORY,
    question: (i) => (i.question.includes('straight line is') ? 'This drive was much longer than the straight line between its ends. Is the category the app gave it right?'
      : i.question.replace(/went [\d.]+ (?:mi|ft) off the straight line/, 'went far off the straight line')) }],
  ['REV-02', { about: 'a very long drive with no order event', kinds: CATEGORY }],
  ['FLX-03', { about: 'a drive to or from an Amazon Flex block', kinds: CATEGORY }],
  ['CAN-01', { about: 'a stop near a store during a dash with no order there', kinds: STOP }],
  ['CAN-02', { about: 'a stop during a dash with no order and no known store near it', kinds: STOP }],
  ['CAN-05', { about: 'a long stop near a store with no order there', kinds: STOP }],
  ['CAN-07', { about: 'a stop during a dash with no order event', kinds: STOP }],
  ['LOC-04', { about: 'a stop that may have been for gas', kinds: ['gas', 'kept'], question: () => 'Did you refuel at this stop?' }],
  ['LOC-07', { about: 'a possible gas station stop inside a drive', kinds: ['gas', 'kept'], question: () => 'Did you stop for gas at this time, during this drive?' }],
  ['EVT-02', { about: 'an order event whose place the app had to guess', kinds: KEPT }],
  ['EVT-06', { about: 'two order events too far apart for their times', kinds: KEPT,
    question: () => 'Two pickups, or two deliveries, at different stops are too far apart to drive in the time between them. One of the times may be wrong. The app keeps both stops.' }],
  ['EVT-07', { about: 'an order event marked while the car was moving', kinds: KEPT }],
  ['SEG-03', { about: 'a movement of the car that no record explains', kinds: ['kept', 'tripVehicles'],
    question: (i) => unexplained(i, 'The records have a gap or a jump here: the car left one place and was next seen, or next driven, from another.') }],
  ['SEG-05', { about: 'a short movement at a stop whose miles are not counted', kinds: KEPT }],
  ['SEG-06', { about: 'the recorded points are far apart, but no record shows a drive', kinds: ['kept', 'tripVehicles'],
    question: (i) => unexplained(i, i.question.startsWith('Your car moved ') ? 'Your car moved around this time while the camera was off, and Google shows no drive.'
      : 'The points recorded around this time are far apart, so the car may have moved, but no record shows a drive.') }],
  ['SEG-07', { about: 'the car stood still during a drive', kinds: KEPT }],
  ['SEG-08', { about: 'a round trip that passed a known place', kinds: KEPT, question: () => 'This round trip passed a place the app knows. Did you stop there?' }],
  ['SEG-19', { about: 'an order picked up and delivered at one stop, with no drive found in between', kinds: KEPT }],
  ['SEG-09', { about: 'a movement Google shows without saying how the user moved', kinds: ['kept', 'tripVehicles'],
    question: (i) => denied(i) ?? 'Google shows a movement at this time but not how you moved. Did you drive?' }],
  ['SEG-12', { about: "how the user travelled on a drive the dashcam did not record; often only the user knows", kinds: ['drives'],
    question: (i) => (HAS_DISTANCE.test(i.question) ? 'Your car moved at this time while the camera was off, but you said that you were not in your car then. Who moved the car?' : null) }],
  ['REV-07', { about: "clear facts contradict the user's own answer", kinds: ['categories', 'drives', 'tripVehicles'], question: contradicted }],
  ['FLX-02', { about: 'a visit to an Amazon Flex station followed by short stops', kinds: ['flexMarks', 'kept'] }],
  ['VEH-03', { about: 'which vehicle a drive was in', kinds: VEHICLE,
    question: (i) => (i.undo.length > 0 ? 'You answered that these drives were in a vehicle that you deleted later. Which vehicle was it?' : "Which of your vehicles was this drive in? The vehicles' dates do not decide it.") }],
  ['VEH-04', { about: 'drives on dates when no vehicle was in use', kinds: VEHICLE,
    question: (i) => (datesOnly(i) ? 'These drives are on dates for which no vehicle was entered as in use. What did you drive?' : 'No vehicle was entered as in use on this date. Which vehicle did you use for these drives?') }],
  ['SRC-06', { about: "the time of a dashcam recording; the camera's clock can be wrong", kinds: ['clock', 'kept'], question: dashcam }],
  ['LOC-01', { about: "whether a place where the user spent nights is home; the date is the first night's", kinds: ['labels', 'notHome'],
    question: () => 'Do you live at the place where you spent this night and others? Until you answer, the app treats it as your home.' }],
  ['SRC-07', { about: 'two or more Timeline files disagree; what they hold is not sent', kinds: ['stretches'], last: true, question: () => 'Timeline files disagree about this time. Which file is right?' }],
  ['VEH-09', { about: 'the odometer and the counted drives differ; the readings are not sent', kinds: ['odometerIntervals'], last: true,
    question: (i) => (i.check !== undefined ? ODOMETER_HIGH : i.offers.length === 1 ? ODOMETER_NONE : ODOMETER_LOW) }],
]);

/** A clock answer without its offset, which would tell how far off the camera was. */
export const clockWords = (offsetMs: unknown): string => (offsetMs === null ? USE_TIMES : 'Use the proposed offset');

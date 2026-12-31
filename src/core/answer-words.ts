// The words of the answers that both the review queue's buttons and the saved answers show (design 0068, 5.2; REV-05, REV-09).
// Pure text; the screen renders it as React text only (CLAUDE.md rule 7).
import { DEDUCTIBLE, type Category } from './golden';
import { distanceText } from './geo';
import type { DriveAnswer } from './items';

/** CLS-13, D-107 (3): each category in plain words, as questions quote it. */
export const CATEGORY_NAMES: Readonly<Record<Category, string>> = {
  to_pickup: 'drive to a DoorDash pickup', delivery: 'delivery', between_orders: 'between orders', commute_to_dash: 'commute to the dash',
  commute_from_dash: 'commute home from the dash', personal: 'personal', cancelled_order: 'cancelled order', unknown: 'not known', flex: 'Amazon Flex',
  commute_to_flex: 'commute to the Flex block', commute_from_flex: 'commute home from the Flex block', between_gigs: 'between two jobs', refuel: 'refueling',
  commute_accepted: 'drive to the pickup after you accepted an order',
};
/** What a category does to the miles (OUT-02, OUT-12, OUT-13). */
const effectOf = (c: Category): string =>
  (DEDUCTIBLE.includes(c) ? ' (business)' : c === 'personal' ? ' (not business)' : c === 'unknown' ? ''
    : c === 'commute_accepted' ? ' (commute: business only if your tax-year settings count it)' : ' (commute: not business unless your home is your office)');
/** The name and the effect, after "Yes, " or "No, ". */
export const categoryWords = (c: Category): string => `${CATEGORY_NAMES[c]}${effectOf(c)}`;
/** The same as a button of its own. */
export const categoryButton = (c: Category): string => { const w = categoryWords(c); return w.charAt(0).toUpperCase() + w.slice(1); };

/** SEG-12: how the user travelled: the answer stored, its button, and the same after "it was" (REV-07, SEG-17). */
export const DRIVE_WORDS: readonly { answer: DriveAnswer['answer']; button: string; was: string }[] = [
  { answer: 'own_car', button: 'My own car, camera off (miles can count)', was: 'my own car (miles can count)' },
  { answer: 'taxi', button: 'Taxi or ride-share (no miles)', was: 'a taxi or ride-share (no miles)' },
  { answer: 'other', button: 'Another vehicle, or on foot (no miles)', was: 'another vehicle, or on foot (no miles)' },
];
/** SEG-12 for a move of the car: who moved it. */
export const MOVE_WORDS: Readonly<Record<DriveAnswer['answer'], string>> = {
  own_car: 'I drove it (miles can count)', taxi: 'I was in a taxi (no miles)', other: 'Another vehicle, or on foot (no miles)',
};
/** LOC-01. */
export const HOME_YES = 'Yes, this is my home';
export const HOME_NO = 'No, not my home';
/** SEG-07. */
export const KEEP_STOP = 'Yes, keep the stop';
export const ONE_DRIVE = 'No, it was one drive';
/** SEG-19 (design 0085): one order's pickup and delivery on one stop. */
export const NO_DRIVE_THEN = 'No, I did not drive then (the customer was here, or the order was closed later)';
export const DRIVE_MISSING = 'Yes, a drive is missing (no miles are added)';
/** SEG-03, SEG-06, SEG-09 (design 0071): did you drive? */
export const YES_MY_CAR = 'Yes, in my car';
export const NOT_MY_CAR = 'Taxi, another vehicle or on foot (no miles)';
export const STAYED = 'No, I did not go anywhere (no miles)';
/** DIST-09 (D-107 (7), design 0072): the two answers a road check gives, with the distance each one uses. */
export const useRoad = (meters: number): string => `Use the road distance (${distanceText(meters)})`;
export const keepDistance = (meters: number): string => `Keep ${distanceText(meters)}`;
/** D-107 (4), REV-08: a statement's one answer. */
export const OK = 'OK';
/** D-107 (4): the rules whose item is a statement with "OK"; stored as "Leave as computed" is. */
export const STATEMENT_RULES: readonly string[] = ['EVT-02', 'EVT-06', 'EVT-07', 'SRC-06', 'SEG-05', 'SEG-07'];
/** REV-10 (D-130): the rules whose item is a note on the stop's row in the day view: nobody is asked, and it is in no count of open items. */
export const NOTE_RULES: readonly string[] = ['EVT-02', 'SEG-07'];
/** CAN-07 (d): the business answers of an unexplained stop. */
export const CANCELLED_ORDER = 'Cancelled order (business)';
export const REFUELING = 'Refueling (business)';
export const WAITING = 'Waiting for an order, or went back for one (business)';
/** CAN-07 (g), design 0070: the names alone, and the answers of a stop where they change no drive. */
export const CANCELLED_NAME = 'Cancelled order';
export const WAITING_NAME = 'Waiting for an order, or went back for one';
export const PERSONAL_NAME = 'Personal stop';
export const NO_CHANGE = ' (no drive changes)';
/** The same buttons when an answer already applied changed drives, which another answer takes back. */
export const UNDOES_SPLIT = ' (the drives count as before the split again)';
export const DECIDES_AGAIN = ' (the app decides the drive to this stop again)';
export const REFUELING_MAYBE = 'Refueling (a refuel between orders counts as business)';
/** CAN-07 (h), design 0082: the drives wait because "Personal stop" would do something else now. */
export const ENDS_WAIT = ' (the drives count again as the app works them out)';
/** VEH-09 (D-63): the answers about an odometer interval; `explained` is one stored answer with a button for each question. */
export const NOT_MY_MILES = 'No, someone else drove';
export const SOMEONE_ELSE = 'Someone else drove these miles';
export const BOTH_RIGHT = 'I checked, both are right';
/** VEH-09 (design 0087): added to `BOTH_RIGHT` when it takes back an "Another vehicle" answer. */
export const COUNTS_AGAIN = ' (takes back "Another vehicle": those miles count again)';
/** VEH-09 (design 0087): the button of one round trip; `what` is its time, drives and miles. */
export const otherVehicle = (what: string): string => `Another vehicle: ${what}`;
export const TRIPS_MISSING = 'Yes, my trips are missing here';
/** SRC-06 (e): the app's own correction is right. */
export const USE_TIMES = 'Yes, use these times';

// The words of the answers that both the review queue's buttons and the saved answers show (design 0068, 5.2; REV-05, REV-09).
// Pure text; the screen renders it as React text only (CLAUDE.md rule 7).
import type { DriveAnswer } from './segment';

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
/** CAN-07 (d): the business answers of an unexplained stop. */
export const CANCELLED_ORDER = 'Cancelled order (business)';
export const REFUELING = 'Refueling (business)';
export const WAITING = 'Waiting for the next order (business)';
/** VEH-09 (D-63): the answers about an odometer interval; `explained` is one stored answer with a button for each question. */
export const NOT_MY_MILES = 'No, someone else drove';
export const SOMEONE_ELSE = 'Someone else drove these miles';
export const BOTH_RIGHT = 'I checked, both are right';
export const TRIPS_MISSING = 'Yes, my trips are missing here';
/** SRC-06 (e): the app's own correction is right. */
export const USE_TIMES = 'Yes, use these times';

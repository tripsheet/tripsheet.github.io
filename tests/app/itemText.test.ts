// Design 0068, 5.1 (D-107): the texts every review item shares (REV-05, REV-06, REV-09).
import { describe, expect, it } from 'vitest';
import { describe as answerText, offersLeft, waitingText } from '../../src/app/ItemAnswers';
import { drivesLink, isKeptLow, keepLowQuestion, keepLowText, keptLowText, lowOffers, savedNote, otherUndo, askedBy, askedOnRow, isSuggested, itemWhen, undoText } from '../../src/app/itemText';
import { dayHash } from '../../src/app/dayHash';
import { categoryButton } from '../../src/core/answer-words';
import { CATEGORIES, DEDUCTIBLE } from '../../src/core/golden';
import type { Offer, StoredAnswer } from '../../src/worker/protocol';

const TZ = 'America/New_York';
const at = (iso: string): number => Date.parse(iso);
const now = at('2026-06-01T12:00:00Z');
const key = (start: string, end: string) => ({ key: { start: at(start), end: at(end) } });

describe('itemWhen (REV-05)', () => {
  it('gives the local date and time range, one time for a moment, both dates over midnight', () => {
    expect(itemWhen(key('2026-03-03T19:02:00Z', '2026-03-03T19:20:00Z'), TZ, now)).toBe('Tue, Mar 3, 14:02 - 14:20');
    expect(itemWhen(key('2026-03-03T19:02:00Z', '2026-03-03T19:02:30Z'), TZ, now)).toBe('Tue, Mar 3, 14:02');
    expect(itemWhen(key('2026-03-04T04:50:00Z', '2026-03-04T05:12:00Z'), TZ, now)).toBe('Tue, Mar 3, 23:50 - Wed, Mar 4, 00:12');
  });
  it('names the year when it is not the year of the results', () => {
    expect(itemWhen(key('2025-12-31T23:00:00Z', '2026-01-01T06:00:00Z'), TZ, now)).toBe('Wed, Dec 31, 2025, 18:00 - Thu, Jan 1, 2026, 01:00');
  });
  it('says that a camera clock is not confirmed, and does not throw on a time no date holds', () => {
    const clock = {} as NonNullable<Parameters<typeof itemWhen>[0]['clock']>;
    expect(itemWhen({ ...key('2026-03-03T19:02:00Z', '2026-03-03T19:20:00Z'), clock }, TZ, now)).toBe('Tue, Mar 3, 14:02 - 14:20 (camera clock not confirmed)');
    expect(itemWhen({ key: { start: 9e15, end: 9e15 }, clock }, TZ, now)).toBe('An impossible date (camera clock not confirmed)');
  });
});

describe('the buttons beside an answer that waits (REV-05, issue #581)', () => {
  const given = (o: Offer): StoredAnswer => ({ kind: o.kind, key: 'k', value: o.value, day: null, pending: true });
  it('leaves out the one already given: none for a statement, the others for a choice, all again after Undo', () => {
    const ok: Offer = { label: 'OK', kind: 'kept', value: { rule: 'SEG-05', start: 1, end: 2 } };
    expect(offersLeft({ offers: [ok], answered: given(ok) })).toEqual([]);
    expect(offersLeft({ offers: [ok], answered: null })).toEqual([ok]);
    const [a, b] = ['delivery', 'personal'].map((category): Offer => ({ label: category, kind: 'categories', value: { category } })) as [Offer, Offer];
    expect(offersLeft({ offers: [a, b], answered: given(b) })).toEqual([a]);
  });
  it('keeps the button of a distance that differs from the one kept', () => {
    const keep = (meters: number): Offer => ({ label: `Keep ${(meters / 1609.344).toFixed(2)} mi`, kind: 'kept', value: { rule: 'DIST-04', start: 1, end: 2, meters } });
    expect(offersLeft({ offers: [keep(1609.344)], answered: given(keep(1609.344)) })).toEqual([]);
    expect(offersLeft({ offers: [keep(3218.688)], answered: given(keep(1609.344)) })).toHaveLength(1);
  });
});

describe('the rule and the suggested answer (REV-05, REV-06)', () => {
  const keep: Offer = { label: 'Keep: delivery', kind: 'categories', value: { category: 'delivery' } };
  const same: Offer = { label: 'delivery', kind: 'categories', value: { category: 'delivery' } };
  it('marks only the offer bulk approve stores, and none while an answer waits', () => {
    expect([keep, same].map((o) => isSuggested({ approve: keep, answered: null }, o))).toEqual([true, false]);
    expect(isSuggested({ approve: null, answered: null }, keep)).toBe(false);
    expect(isSuggested({ approve: keep, answered: { kind: 'categories', key: 'k', value: keep.value, day: null, pending: true } }, keep)).toBe(false);
  });
  it('names the rule under "Why" and counts the answers on the button', () => {
    expect(askedBy({ rule: 'SEG-05' })).toBe('SEG-05: says this'); // D-107 (4): a statement
    expect(askedBy({ rule: 'SRC-06', clock: {} })).toBe('SRC-06: asks this question');
    expect(askedOnRow({ rule: 'EVT-07', question: 'The app put it there.' })).toBe('EVT-07: says "The app put it there."');
    expect(askedBy({ rule: 'SEG-08' })).toBe('SEG-08: asks this question');
    expect(askedOnRow({ rule: 'SEG-08', question: 'Was there a stop?' })).toBe('SEG-08: asks "Was there a stop?"');
  });
});

it('the button that removes an old answer says so in the words of its question (REV-09); elsewhere it names the answer', () => {
  expect(['REV-07', 'SEG-12', 'DIST-09', 'VEH-03', 'CLS-13', 'VEH-09'].map((rule) => undoText({ undo: [], rule, offers: [] }))).toEqual(['Remove my answer', 'Remove this answer', 'Remove the old road distance', null, 'Forget the old answer', 'Remove the old answer']);
  expect(undoText({ undo: [], rule: 'CLS-13', offers: [{ label: 'x', kind: 'categories', value: {} }] })).toMatch(/^No, forget the old answer/);
  expect(undoText({ undo: [], rule: 'VEH-09', offers: [{ label: 'x', kind: 'odometerIntervals', value: {} }] })).toBeNull(); // an open question with an old answer next to it
});

it('the Undo of the waiting answer shows once, and the link to an interval\'s drives is one the day view reads', () => {
  const [a, b] = ['a', 'b'].map((key): StoredAnswer => ({ kind: 'clock', key, value: {}, day: null }));
  expect(otherUndo({ undo: [a!, b!], answered: a! })).toEqual([b]);
  expect(otherUndo({ undo: [a!], answered: null })).toEqual([a]);
  expect(dayHash(drivesLink({ day: '2026-01-05', seq: 7 }))).toEqual({ key: '2026-01-05', seq: 7 });
  expect(drivesLink(null)).toBe('#days');
});

it('D-107 (3): every category says in plain words what it does to the miles', () => {
  for (const c of CATEGORIES) {
    const effect = DEDUCTIBLE.includes(c) ? /\(business\)$/ : c === 'personal' ? /\(not business\)$/ : c === 'unknown' ? /^Not known$/ : /\(commute: /;
    expect(categoryButton(c)).toMatch(effect);
    expect(categoryButton(c)).not.toMatch(/_|gig/);
  }
});

describe('stored answers repeat their button (REV-05, REV-09)', () => {
  const range = { start: at('2026-03-03T19:02:00Z'), end: at('2026-03-03T19:20:00Z') };
  const text = (kind: StoredAnswer['kind'], value: object, more: Partial<StoredAnswer> = {}): string => answerText({ kind, key: 'k', value: { ...range, ...value }, day: null, ...more }, TZ, []);
  it('never shows a rule code', () => {
    for (const rule of ['EVT-02', 'EVT-06', 'EVT-07', 'CAN-01', 'CAN-02', 'CAN-05', 'VEN-04', 'SEG-05', 'SEG-07', 'SEG-08', 'SRC-06', 'FLX-02', 'LOC-04', 'LOC-07', 'CAN-07']) {
      expect(text('kept', { rule }), rule).not.toMatch(/[A-Z]{3}-\d\d|earlier question/);
    }
    expect(text('kept', { rule: 'SEG-07' })).toBe('Yes, keep the stop: 03/03/2026, 14:02 to 03/03/2026, 14:20');
    expect(text('kept', { rule: 'SEG-07', noStop: true })).toContain('No, it was one drive: ');
    expect(text('kept', { rule: 'SEG-08' })).toBe('Yes, keep the stop: 03/03/2026, 14:02 to 03/03/2026, 14:20');
    expect(text('kept', { rule: 'SEG-19' })).toContain('No, I did not drive then');
    expect(text('kept', { rule: 'SEG-19', missing: true })).toContain('Yes, a drive is missing');
    expect(text('kept', { rule: 'SEG-08', noStop: true })).toContain('No, it was one drive: ');
    expect(text('kept', { rule: 'SEG-03', drove: 'car' })).toBe('Yes, in my car: 03/03/2026, 14:02 to 03/03/2026, 14:20'); // design 0071
    expect(text('kept', { rule: 'SEG-09', drove: 'other' })).toContain('Taxi, another vehicle or on foot (no miles): ');
    expect(text('kept', { rule: 'SEG-06', drove: 'none' })).toContain('No, I did not go anywhere (no miles): ');
    expect(text('kept', { rule: 'SEG-05' })).toBe('OK (short movement not counted): 03/03/2026, 14:02 to 03/03/2026, 14:20');
    expect(text('kept', { rule: 'EVT-02' })).toContain('OK (guessed place of an order): ');
    expect(text('categories', { category: 'between_gigs' })).toBe('Drive 03/03/2026, 14:02 to 03/03/2026, 14:20: Between two jobs (business)');
    expect(text('drives', { answer: 'taxi' })).toBe('Drive 03/03/2026, 14:02 to 03/03/2026, 14:20: Taxi or ride-share (no miles)');
  });
  it('names the chosen file, the home and the odometer answer as their buttons do', () => {
    expect(text('stretches', { fileId: 'f' }, { file: 'Timeline.json, imported 2026-04-01' })).toContain('Timeline.json, imported 2026-04-01');
    expect(text('gas', { placeId: null })).toContain('Gas station (refueling)');
    expect(text('labels', { kind: 'home', name: 'Home' })).toContain('Yes, this is my home');
    expect(text('notHome', { lat: 1, lng: 2 })).toContain('No, not my home');
    expect(text('odometerIntervals', { answer: 'computed' })).toContain('Yes, my trips are missing here');
    expect(text('odometerIntervals', { answer: 'explained' })).toContain('the difference is explained (someone else drove, or both figures are right)'); // one value, a button for each question
    expect(text('clock', { epoch: 0, offsetMs: null })).toContain('Yes, use these times');
  });
  it("DIST-09 (design 0072): a road check's answer reads as its button, and a stored one adds the time and the other distance", () => {
    const road: StoredAnswer = { kind: 'roads', key: 'k', value: { ...range, meters: 11_000, replaced: { meters: 8000, rules: [] } }, day: null };
    const keep: StoredAnswer = { ...road, value: { ...(road.value as object), keep: true } };
    expect([road, keep].map((a) => waitingText({ offers: [] }, a, TZ, []))).toEqual(['Use the road distance (6.84 mi)', 'Keep 4.97 mi']);
    expect(answerText(keep, TZ, [])).toMatch(/^Keep 4\.97 mi \(the road check gave 6\.84 mi\): /);
    expect(answerText(road, TZ, [])).toMatch(/^Use the road distance \(6\.84 mi\): /);
    expect([road, keep].map((a) => undoText({ rule: 'DIST-09', offers: [], undo: [a] }))).toEqual(['Remove the old road distance', 'Remove the old answer']);
  });
  it('DIST-04 (design 0073): the one answer for many drives names how many and how far, before and after it is saved', () => {
    const two = [{ meters: 1609.344 }, { meters: 3218.688 }];
    expect(keepLowText(two)).toBe("Keep the app's distance for these 2 drives (3.00 mi)");
    expect(keepLowText(two.slice(1))).toBe("Keep the app's distance for this drive (2.00 mi)");
    expect(keepLowQuestion(two)).toMatch(/^2 drives \(3\.00 mi\): .*too few recorded points.*undo this/);
    expect(keptLowText(two)).toBe("Keep the app's distance, without a road check: 2 drives (3.00 mi)");
    const a: StoredAnswer = { kind: 'kept', key: 'k', value: { rule: 'DIST-04', ...range, meters: 8000 }, day: null };
    expect(isKeptLow(a)).toBe(true);
    expect(isKeptLow({ ...a, unused: true })).toBe(false);
    expect(waitingText({ offers: [] }, a, TZ, [])).toBe('Keep 4.97 mi');
    expect(answerText(a, TZ, [])).toMatch(/^Keep 4\.97 mi \(without a road check\): /);
  });
  it('design 0079: with a road map distance the question calls them estimates, and never says that they are rarely too long', () => {
    const text = keepLowQuestion([{ meters: 1609.344, closes: ['DIST-04'] }, { meters: 1609.344 }]);
    expect(text).toMatch(/^2 drives \(2\.00 mi\)\. These distances are estimates\..*A single one can be much too long\./);
    expect(text).not.toContain('almost never');
    expect(text).toContain('check it before you keep it'); // D-117: a drive with no open distance question has no button
    expect(text).not.toContain('afterwards');
  });
  it('D-122: the local date an answer was saved, the first and last of several, and nothing when unknown', () => {
    const late = { savedAt: at('2026-12-31T03:00:00Z') }, next = { savedAt: at('2027-01-02T15:00:00Z') };
    expect(savedNote([late], TZ)).toBe(' Saved Dec 30, 2026.');
    expect(savedNote([next, {}, late], TZ)).toBe(' Saved Dec 30, 2026 to Jan 2, 2027.');
    expect(savedNote([{}], TZ)).toBe('');
  });
  it('a drive with two distance questions is offered once, one with an answer waiting not at all', () => {
    const o = (start: number): Offer => ({ label: 'l', kind: 'kept', value: { rule: 'DIST-04', start, end: start + 1, meters: 1 } });
    const waiting: StoredAnswer = { kind: 'kept', key: 'k', value: {}, day: null };
    expect(lowOffers([{ low: [o(1)], answered: null }, { low: [o(1), o(5)], answered: null }, { low: [o(9)], answered: waiting }, { low: [], answered: null }]).map((x) => (x.value as { start: number }).start)).toEqual([1, 5]);
  });
  it('a waiting answer shows its button and the place saved with it', () => {
    const offers: Offer[] = [{ label: 'Personal stop', kind: 'kept', value: { rule: 'CAN-07', ...range } }];
    const a: StoredAnswer = { kind: 'kept', key: 'k', value: { rule: 'CAN-07', ...range, venue: { name: 'Cafe A', id: null } }, day: null, pending: true };
    expect(waitingText({ offers }, a, TZ, [])).toBe('Personal stop (Cafe A)');
    expect(waitingText({ offers: [] }, a, TZ, [])).toMatch(/^Personal stop \(Cafe A\): /);
  });
});

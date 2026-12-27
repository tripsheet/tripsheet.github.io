// AI-04, REV-06 (design 0064, 5.3): the mark, bulk approve, the lines above Accept, and the panel's list. Synthetic days only.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { askedQuestions } from '../../src/ai/pack';
import { MSG_ANSWERED, MSG_GONE, type Matched } from '../../src/ai/reply';
import { SuggestionList } from '../../src/app/SuggestionList';
import { beforeAccept, canAddMiles, MILES_LINE, replacedBy, type NoteDay } from '../../src/app/suggestionNotes';
import { offerRequest, withoutHeld } from '../../src/app/suggestions';
import { SUGGESTED_KINDS } from '../../src/storage/vaultFile';
import type { Offer, QueueItem, StoredAnswer } from '../../src/worker/protocol';
import { at, dayInput, daysOf, MARK, queueOf, stop, trip } from '../helpers/assistantDay';

const input = dayInput(), queue = queueOf(input), days = daysOf(input), asked = askedQuestions(queue, days);
const dayOf = (item: QueueItem): NoteDay | null => (item.day === null ? null : { detail: days.get(item.day)!, first: input.days.find((d) => d.key === item.day)!.first });
const find = (rule: string): QueueItem => asked.find((q) => q.item.rule === rule)!.item;
const offerOf = (rule: string, label: string): Offer => find(rule).offers.find((o) => o.label.startsWith(label))!;
const wait = (item: QueueItem, offer = item.offers[0]!) => ({ computedAt: 5000, list: [{ item, offer }] });

describe('the mark of a saved offer', () => {
  const item = find('CAN-07'), waiting = wait(item, item.offers[1]!);
  it('is set on the suggested answer from any screen, a picked place aside, and on no other answer or other results', () => {
    const venue = { name: 'Sample', id: null }, gas = item.offers[1]!;
    const marked = (o: Offer, results = 5000): unknown => (offerRequest(o, results, waiting)[0][0]!.value as { suggested?: true }).suggested;
    expect(marked(gas)).toBe(true);
    expect(offerRequest({ ...gas, value: { ...(gas.value as object), venue } }, 5000, waiting)[0]).toEqual([{ kind: 'gas', value: { ...(gas.value as object), venue, suggested: true } }]);
    for (const k of [0, 2, 3]) expect(marked(item.offers[k]!)).toBeUndefined();
    expect(marked(gas, 6000)).toBeUndefined();
    expect(offerRequest(gas, 5000)[0]).toEqual([{ kind: 'gas', value: gas.value }]);
  });
  it('covers every drive of one answer, and sends what the answer removes', () => {
    const value = { start: 1, end: 2, vehicle: 'other' }, o: Offer = { label: 'No', kind: 'tripVehicles', value, also: [{ kind: 'tripVehicles', value: { ...value, start: 3 } }], remove: [{ kind: 'kept', key: 'k' }] };
    expect(offerRequest(o, 5000, wait(item, o))).toEqual([[{ kind: 'tripVehicles', value: { ...value, suggested: true } }, { kind: 'tripVehicles', value: { ...value, start: 3, suggested: true } }], [{ kind: 'kept', key: 'k' }]]);
  });
});

describe('REV-06: bulk approve', () => {
  const approvable = (items: readonly QueueItem[]): QueueItem[] => items.filter((i) => i.approve !== null);
  it('leaves out the item with a suggestion waiting, and a question the same answer would settle', () => {
    const cls = find('CLS-06'), item: QueueItem = { ...cls, approve: cls.offers[0]! }, twin: QueueItem = { ...item, rule: 'CLS-12' }, others = approvable(queue.items);
    expect(others.length).toBeGreaterThan(3);
    const all = [...others, item, twin];
    expect(approvable(withoutHeld(all, wait(item, item.offers.at(-1)!)))).toEqual(others);
    expect(approvable(withoutHeld(all, wait(others[0]!)))).toEqual(all.slice(1));
    expect(withoutHeld(queue.items, { computedAt: 5000, list: [] })).toBe(queue.items);
    expect(approvable(withoutHeld(all, { computedAt: 5000, list: [], checking: true }))).toEqual([]);
  });
  it('leaves out a wider Flex block over the suggested one', () => {
    const item = find('FLX-02'), wider: QueueItem = { ...item, key: { ...item.key, start: item.key.start - 60_000 }, approve: { ...item.approve!, value: { start: item.key.start - 60_000, end: item.key.end } } };
    expect(approvable(withoutHeld([wider], wait(item)))).toEqual([]);
  });
});

describe('the miles line', () => {
  const says = (o: Offer, item: QueueItem, day = dayOf(item), items: readonly QueueItem[] = [], answers: StoredAnswer[] = []): boolean => canAddMiles(o, item, day, items, { answers });
  /** For each kind an offer of the scenario. */
  const OFFERS: Record<string, [rule: string, label: string]> = {
    categories: ['CLS-09', 'Commute to the dash'], drives: ['SEG-12', 'Taxi'], stretches: ['SRC-07', ''], gas: ['CAN-07', 'Refueling'], flexMarks: ['FLX-02', 'Yes'], clock: ['SRC-06', ''],
    labels: ['LOC-01', 'Yes'], notHome: ['LOC-01', 'No'], kept: ['SEG-07', 'No, it was one drive'], tripVehicles: ['VEH-03', 'No car'], odometerIntervals: ['VEH-09', ''],
  };
  it.each(SUGGESTED_KINDS)('shows on %s', (kind) => {
    const [rule, label] = OFFERS[kind]!, q = asked.find((x) => x.item.rule === rule && x.item.offers.some((o) => o.kind === kind && o.label.startsWith(label)))!;
    expect(says(q.item.offers.find((o) => o.kind === kind && o.label.startsWith(label))!, q.item)).toBe(true);
  });
  it('shows on an unknown kind, on all four answers of a stop, and where the day is not known', () => {
    const can07 = find('CAN-07');
    for (const o of can07.offers) expect(says(o, can07)).toBe(true);
    expect(says({ label: 'x', kind: 'later' as never, value: {} }, can07)).toBe(true);
    expect(says(offerOf('SEG-05', 'OK'), find('SEG-05'), null)).toBe(true);
    expect(says({ ...offerOf('FLX-02', 'No'), remove: [] }, find('FLX-02'))).toBe(true); // "remove the existing one"
  });
  it('does not show on an answer that only closes the question of a stop; on a trip it does', () => {
    for (const [rule, label] of [['EVT-02', 'OK'], ['EVT-06', 'OK'], ['EVT-07', 'OK'], ['SEG-05', 'OK'], ['SEG-07', 'Yes'], ['SEG-08', 'Yes'], ['LOC-04', 'No'], ['FLX-02', 'No']] as const) expect([rule, says(offerOf(rule, label), find(rule))]).toEqual([rule, false]);
    const item = find('SEG-05');
    expect(says(item.offers[0]!, { ...item, seq: item.seq! - 1 })).toBe(true);
  });
  it('does not show on "Personal", unless an old answer is asked about there or replaced', () => {
    const item = find('CLS-09'), personal = offerOf('CLS-09', 'Personal');
    expect(says(personal, item, dayOf(item), [item])).toBe(false);
    for (const rule of ['CLS-13', 'REV-07']) {
      expect(says(personal, item, dayOf(item), [item, { ...item, rule }])).toBe(true);
      expect(says(personal, { ...item, rule })).toBe(true);
    }
    expect(says(personal, item, dayOf(item), [], [{ kind: 'categories', key: 'k', value: {}, day: null }])).toBe(true);
  });
});

describe('what is said before Accept', () => {
  const text = (a: StoredAnswer): string => `${a.kind} ${a.key}`;
  const saved = (kind: StoredAnswer['kind'], start: number, end: number, value: object): StoredAnswer => ({ kind, key: `${start}/${end}`, value: { start, end, ...value }, day: null });
  const A = { start: at(0), end: at(10) }, B = { start: at(20), end: at(30) };
  const NOTE: NoteDay = { first: 0, detail: { earlier: [], next: null, items: [trip(A.start, A.end), stop(A.end, B.start), trip(B.start, B.end)] } };
  const item = (rule: string, extra: Partial<QueueItem> = {}): QueueItem => ({ day: 'd', seq: 0, rule, question: 'q', key: A, evidence: [], offers: [], approve: null, undo: [], noAnswer: null, place: null, road: null, low: null, answered: null, ...extra });
  const personal: Offer = { label: 'Personal', kind: 'categories', value: { ...A, category: 'personal' } };
  const lost = saved('categories', at(0), at(30), { category: 'delivery' });

  it('one lost answer over two drives: it goes only with the last drive that waits for it, and then the panel says so', () => {
    const cls13 = item('CLS-13'), waits = [cls13, item('CLS-13', { seq: 2, key: B })];
    const lines = (answers: StoredAnswer[]) => beforeAccept(personal, cls13, NOTE, { items: waits, answers, vehicles: [] }, text);
    expect(lines([lost])).toEqual([MILES_LINE]); // the other drive still asks about it, so it stays
    expect(lines([saved('categories', B.start, B.end, { category: 'personal' }), lost])).toEqual([MILES_LINE, `It replaces your saved answer, and Undo may not bring that back: categories ${lost.key}`, 'Other drives that waited on that old answer may then be counted.']);
  });
  it("names a stop's other answer and a vehicle answer that go; the same answer again replaces nothing", () => {
    const gas: Offer = { label: 'Refueling', kind: 'gas', value: { start: A.end, end: B.start, position: { lat: 1, lng: 2 }, placeId: null } }, places = { at: { lat: 1, lng: 2 }, stores: [] };
    const position = { lat: 1, lng: 2 }, old = saved('kept', A.end, B.start, { rule: 'CAN-07', position }), can01 = { ...saved('kept', A.end, B.start, { rule: 'CAN-01', position }), key: 'CAN-01' };
    const mid = stop(A.end, B.start, { position: { value: position, confidence: 1, evidence: [], source: 'visit' }, evidence: [{ rule: 'CAN-07', note: '' }] }), note: NoteDay = { first: 0, detail: { earlier: [], next: null, items: [trip(A.start, A.end), mid, trip(B.start, B.end)] } };
    expect(replacedBy(gas, item('CAN-07', { seq: 1, places }), note, [old, can01, saved('kept', 1, 2, { rule: 'SEG-05', position })]).answers).toEqual([old, can01]);
    const cancelled: Offer = { label: 'Cancelled order', kind: 'categories', value: { ...A, category: 'cancelled_order' } };
    expect(replacedBy(cancelled, item('CLS-07'), note, [old]).answers).toEqual([old]); // on the drive into that stop
    const taxi: Offer = { label: 'No car', kind: 'tripVehicles', value: { ...A, vehicle: 'taxi' } };
    const part = saved('tripVehicles', at(2), at(4), { vehicle: 'v' }), both = saved('tripVehicles', at(0), at(30), { vehicle: 'v' });
    expect(replacedBy(taxi, item('VEH-03'), NOTE, [part, both]).answers).toEqual([part]);
    expect(replacedBy(personal, item('REV-07'), NOTE, [saved('categories', A.start, A.end, { category: 'personal', suggested: true })]).answers).toEqual([]);
    expect(replacedBy(personal, item('REV-07'), NOTE, [saved('categories', A.start, A.end, { category: 'delivery' })])).toMatchObject({ answers: [{ kind: 'categories' }], lost: false });
  });
  it('names the vehicle whose in-use dates Undo would keep', () => {
    const car: Offer = { label: 'Civic', kind: 'tripVehicles', value: { ...A, vehicle: 'v' } };
    expect(beforeAccept(car, item('VEH-03'), NOTE, { items: [], answers: [], vehicles: [{ id: 'v', name: 'Civic' }] }, text).join(' ')).toContain("Undo keeps the dates added to Civic's in-use periods");
  });
});

describe('the list of suggestions', () => {
  const unescape = (s: string): string => s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&amp;', '&');
  const show = (matched: Matched[]): string => unescape(renderToStaticMarkup(createElement(SuggestionList, { matched, queue, dayOf, busy: false, onSend: () => {}, onLeave: () => {} })));
  const suggest = (rule: string, k = 0, reason = 'because'): Matched => { const q = asked.find((x) => x.item.rule === rule)!; return { kind: 'suggestion', id: q.id, item: q.item, offer: q.answers[k]!.offer, reason }; };

  it("shows the app's question, evidence and every usual button beside the assistant's reason, which stays plain text", () => {
    const item = find('SEG-12'), html = renderToStaticMarkup(createElement(SuggestionList, { matched: [suggest('SEG-12', 1, '<img src=x> [a](https://example.com)')], queue, dayOf, busy: false, onSend: () => {}, onLeave: () => {} }));
    expect(html).not.toContain('<img');
    const text = unescape(html);
    for (const t of [item.question, ...item.evidence.map((e) => e.note), `Assistant suggests: ${item.offers[1]!.label}`, "The assistant's reason: <img src=x> [a](https://example.com)", MILES_LINE, '>Accept<', ...item.offers.map((o) => `>${o.label}</button>`)]) expect(text).toContain(t);
    expect(text).toContain('<details class="why" open="">');
  });
  it('names vehicles, files and the clock by the real labels', () => {
    expect(show([suggest('VEH-03')])).toContain(`Assistant suggests: ${MARK}`);
    expect(show([suggest('SRC-07')])).toMatch(new RegExp(`Assistant suggests: ${MARK}-[ab]\\.json, imported`));
    const clock = asked.find((q) => q.item.clock !== undefined && (q.answers[0]?.offer.value as { offsetMs?: unknown })?.offsetMs !== null)!;
    const html = show([{ kind: 'suggestion', id: clock.id, item: clock.item, offer: clock.answers[0]!.offer, reason: '' }]);
    expect(html).toContain(`Assistant suggests: ${clock.item.offers[0]!.label}`);
    expect(html).toContain('did not see the clock offset');
  });
  it('gives no Accept to "unsure" and to a refused suggestion', () => {
    const q = asked.find((x) => x.item.rule === 'SEG-12')!;
    const answered: QueueItem = { ...q.item, answered: { kind: 'drives', key: 'k', value: { ...q.item.key, answer: 'taxi' }, day: null, pending: true } };
    const html = show([{ kind: 'unsure', id: q.id, item: q.item, reason: 'only you know' }, { kind: 'refused', message: MSG_GONE }, { kind: 'refused', message: MSG_ANSWERED, id: 'x', item: answered }]);
    for (const t of ['The assistant is not sure. Its reason: only you know', MSG_GONE, MSG_ANSWERED, 'Your answer: Taxi']) expect(html).toContain(t);
    expect(html).not.toContain('>Accept<');
  });
});

describe('a save tells every list on screen', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });
  it('after an accepted and after a refused one', async () => {
    let refuse = false;
    vi.stubGlobal('Worker', class {
      onmessage: ((e: { data: unknown }) => void) | null = null;
      postMessage(m: { id: number }): void { queueMicrotask(() => this.onmessage!({ data: refuse ? { id: m.id, ok: false, error: 'changed' } : { id: m.id, ok: true, status: {} } })); }
    });
    const { sendAnswers, watchSaves, watchStorage } = await import('../../src/worker/client');
    watchStorage(() => {});
    const page = vi.fn(), panel = vi.fn();
    watchSaves(page);
    const off = watchSaves(panel);
    await sendAnswers(1, [], []);
    refuse = true;
    await expect(sendAnswers(1, [], [])).rejects.toThrow('changed');
    expect([page.mock.calls.length, panel.mock.calls.length]).toEqual([2, 2]);
    off();
    await expect(sendAnswers(1, [], [])).rejects.toThrow('changed');
    expect(panel).toHaveBeenCalledTimes(2);
  });
});

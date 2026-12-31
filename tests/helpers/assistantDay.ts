// The synthetic scenario of the assistant's tests (design 0064, section 7): one item for every row of the table of 4.1, built by the real
// queue code, with a marker in every field that must never be sent. Everything is invented.
import type { ClockQuestion } from '../../src/core/dashcam';
import type { StoredRow } from '../../src/storage/vault';
import { workDays } from '../../src/worker/days';
import type { QueueIndex, ReportIndex, WorkDayDetail } from '../../src/worker/protocol';
import { buildQueue, type QueueInput } from '../../src/worker/queue';
import type { Item, Review } from '../../src/core/items';

/** In every text field that must not leave the browser. */
export const MARK = 'ZQMARK';
/** Positions, readings and offsets that must not leave it either, as they would print. */
export const SECRET_NUMBERS = ['12.3456', '65.4321', '98765', '98999', '7654', '27543', '7 h 39'];
export const FILE_A = 'a1'.repeat(32), FILE_B = 'b2'.repeat(32), FILE_GONE = 'c3'.repeat(32);
const OFFSET = 27_543_000; // 7 h 39 min
const position = { lat: 12.3456, lng: 65.4321 };
const evidence = [{ rule: 'SEG-01', note: `${MARK} evidence at 12.3456, 65.4321` }];
/** Minutes after 2026-01-05 08:00 UTC. */
export const at = (minute: number): number => Date.UTC(2026, 0, 5, 8, 0) + minute * 60_000;
export const STORE = 'Sample Diner (Main Street)';

export const stop = (start: number, end: number, extra: object = {}): Item => ({
  kind: 'stop', start, end, type: { value: 'stop', confidence: 1, evidence, place: `${MARK}-place` }, position: { value: position, confidence: 1, evidence, source: 'timeline_visit' },
  events: [], reviews: [], confidence: 1, evidence, offerPoint: false, offer: null, personal: null, ...extra,
}) as unknown as Item;
export const trip = (start: number, end: number, extra: object = {}): Item => ({
  kind: 'trip', start, end, mode: 'drive', parts: [], awaiting: null, vehicle: { value: 'v-b', confidence: 1, evidence }, chain: null, activities: [],
  category: { value: 'between_orders', confidence: 0.5, evidence }, distance: { value: 3862, confidence: 1, evidence, source: 'activity' }, carryInMeters: 0, reviews: [], confidence: 1, evidence, ...extra,
}) as unknown as Item;

type On = (r: { start: number; end: number }) => Partial<Review> & { rule: string };
const taxi = (r: object) => ({ kind: 'drives' as const, value: { ...r, answer: 'taxi' as const, keptFacts: [`dashcam:${MARK}`] } }) as NonNullable<Review['about']>;
/** One drive for each. */
const ON_TRIPS: On[] = [
  ...['CLS-03', 'CLS-06', 'CLS-07', 'CLS-09', 'CLS-12', 'CAN-04', 'REV-02', 'FLX-03'].map((rule): On => () => ({ rule, question: `app question ${rule} near ${STORE}`, likely: [{ label: 'Yes, delivery (business)', category: 'delivery' }] })),
  (r) => ({ rule: 'CLS-13', about: { kind: 'categories', value: { ...r, category: 'delivery' } } }),
  () => ({ rule: 'SEG-03', question: `Your drive that ended at ${MARK} work left the car 2.1 mi from here.` }),
  () => ({ rule: 'SEG-06' }), () => ({ rule: 'SEG-09' }),
  (r) => ({ rule: 'SEG-03', question: `${MARK} lost`, ask: 'lost', named: [r], about: { kind: 'kept', value: { rule: 'SEG-03', ...r, position, drove: 'none' } } }),
  () => ({ rule: 'SEG-12' }),
  (r) => ({ rule: 'REV-07', question: `${MARK} category`, facts: [`order:${MARK}`], computed: 'delivery', about: { kind: 'categories', value: { ...r, category: 'personal' } } }),
  (r) => ({ rule: 'REV-07', question: `${MARK} taxi`, facts: [`dashcam:${MARK}`], about: taxi(r) }),
  (r) => ({ rule: 'REV-07', question: `${MARK} part`, facts: [`dashcam:${MARK}`], about: taxi(r), ask: 'part' }),
  (r) => ({ rule: 'REV-07', question: `${MARK} own car`, facts: [], about: { kind: 'drives', value: { ...r, answer: 'own_car' } } }),
  (r) => ({ rule: 'REV-07', question: `You said ${MARK} vehicle`, facts: [`dashcam:${MARK}`], answer: { ...r, vehicle: 'taxi' } }),
  () => ({ rule: 'VEH-03', question: `${MARK} several` }),
  (r) => ({ rule: 'VEH-03', question: `${MARK} deleted`, answer: { ...r, vehicle: 'v-gone' } }),
  () => ({ rule: 'VEH-04', question: `${MARK} one date` }),
  () => ({ rule: 'SRC-07', question: `${MARK} files`, files: [FILE_GONE, FILE_B, FILE_A] }),
  () => ({ rule: 'SEG-13' }), () => ({ rule: 'DIST-04' }), // no offers
];
/** One stop for each. */
const ON_STOPS: On[] = [
  ...['CAN-01', 'CAN-02', 'CAN-05', 'CAN-07', 'EVT-02', 'EVT-06', 'EVT-07', 'SEG-05', 'SEG-07', 'SEG-19', 'FLX-02'].map((rule): On => () => ({ rule })),
  () => ({ rule: 'SEG-08', question: `This round trip passed ${MARK} gym.` }),
  () => ({ rule: 'SRC-06', question: `${MARK} overlap` }),
  () => ({ rule: 'CLS-13', about: { kind: 'categories', value: { start: 1, end: 2, category: 'delivery' } } }), // no offers on a stop
];
const review = (on: On, r: { start: number; end: number }): Review => ({ question: `app question ${on(r).rule}`, key: { start: r.start, end: r.end, position }, ...on(r) });
const order = (minute: number): string => `${MARK}${minute}|${MARK}|${STORE}`;

export function dayItems(): Item[] {
  const items: Item[] = [stop(at(-600), at(0), { type: { value: 'home', confidence: 1, evidence, place: `${MARK}-home` } })];
  const n = Math.max(ON_TRIPS.length, ON_STOPS.length);
  for (let i = 0; i < n; i++) {
    const t = { start: at(i * 20), end: at(i * 20 + 10) }, s = { start: at(i * 20 + 10), end: at(i * 20 + 20) };
    items.push(trip(t.start, t.end, ON_TRIPS[i] ? { reviews: [review(ON_TRIPS[i]!, t)] } : {}));
    const events = i % 5 === 0 ? [{ time: s.start, kind: 'pickup', order: order(i) }, { time: s.end, kind: 'delivery', order: order(i) }] : [];
    items.push(stop(s.start, s.end, { events, ...(events.length > 0 ? { type: { value: 'venue', confidence: 1, evidence, place: null } } : {}), ...(ON_STOPS[i] ? { reviews: [review(ON_STOPS[i]!, s)] } : {}) }));
  }
  return items;
}

const clock = (reasons: string[], proposalMs: number | null, first: number): Review => ({
  rule: 'SRC-06', question: `${MARK} clock`, key: { start: first * 1000 + (proposalMs ?? 0), end: first * 1000 + 600_000 + (proposalMs ?? 0) },
  clock: { key: { epoch: first, lat: 12.3456, lng: 65.4321 }, firstEpoch: first, lastEpoch: first + 600, reasons, proposalMs, fixes: 1, dropped: 0, votes: 0, top: null, runnerUp: null, files: [{ fileId: FILE_A, read: 1, glitches: 0 }] } as unknown as ClockQuestion,
});
const odometer = (day: number, ratio: number): Review => {
  const from = { id: 'r1', vehicle: 'v-a', at: at(day * 1440), miles: 98765, source: 'manual', note: MARK }, to = { ...from, id: 'r2', at: at((day + 9) * 1440), miles: 98999 };
  return { rule: 'VEH-09', question: `The odometer of ${MARK} went up 7654 mi`, key: { start: from.at, end: to.at },
    odometer: { answer: { vehicle: 'v-a', from: from.at, to: to.at, answer: 'explained' }, interval: { vehicle: 'v-a', from, to, odometer: 7654, measured: 7654 * ratio, trips: 3, dashcam: 0, ratio, factor: 1 } } } as unknown as Review;
};

export const VEHICLES = [{ id: 'v-b', name: `${MARK} Civic` }, { id: 'v-a', name: `${MARK} Prius` }];
export function dayInput(items: Item[] = dayItems(), over: Partial<QueueInput> = {}): QueueInput {
  const days = workDays(items, true, 'UTC');
  const stored: StoredRow[] = items.flatMap((it) => it.reviews).flatMap((r) => (r.answer ? [{ kind: 'tripVehicles' as const, key: `${r.answer.start}/${r.answer.end}`, value: r.answer }] : []));
  return {
    computedAt: 5000, timeZone: 'UTC', items, days, weeks: [], homeEvidence: evidence, stored,
    others: [
      { rule: 'LOC-01', question: `Do you live at ${MARK}?`, key: { start: at(-500), end: at(-60), position } },
      { rule: 'VEH-04', question: `${MARK} bulk`, key: { start: at(0), end: at(100_000) } },
      clock(['no-winner'], OFFSET, (at(100) - OFFSET) / 1000), clock(['burst'], null, at(200) / 1000), clock(['no-winner'], null, at(300) / 1000),
      odometer(-40, 0.5), odometer(-30, 1.4), odometer(-20, 0),
      { rule: 'VEH-03', question: `${MARK} lost`, key: { start: at(5), end: at(6) }, answer: { start: at(5), end: at(6), vehicle: 'v-a' } }, // no offers
    ],
    sources: new Map([[FILE_A, { fileName: `${MARK}-a.json`, importedAt: at(0) }], [FILE_B, { fileName: `${MARK}-b.json`, importedAt: at(1) }]]),
    vehicles: VEHICLES.map((v) => ({ ...v, ownership: 'owned', inService: null, line34: null, line35: null, line36: null })), periods: [],
    gas: { found: new Map([[2 * ON_STOPS.length + 2, { station: `${MARK} Fuel`, evidence, stop: { seq: 2 * ON_STOPS.length + 2, start: at(270), end: at(280), position, placeId: MARK } }]]), waiting: [MARK], waitingStops: [] } as unknown as NonNullable<QueueInput['gas']>,
    fuel: [{ time: at(3), cents: 7654, position, seq: 1, atStop: false, row: { date: '', cents: 7654, merchant: MARK }, confidence: 1, evidence, ask: true }],
    registry: { venues: Array.from({ length: 10 }, (_, i) => ({ store: `Store ${String(i).padStart(2, '0')}`, center: position, radius: 100, folded: [] })), pins: [] } as unknown as NonNullable<QueueInput['registry']>,
    ...over,
  };
}
export const queueOf = (input: QueueInput = dayInput()): QueueIndex => buildQueue(input);

/** The `workDay` replies, every field next to `items` marked. */
export function daysOf(input: QueueInput = dayInput()): Map<string, WorkDayDetail> {
  const answer = { kind: 'kept', key: MARK, value: { position }, day: null };
  return new Map(input.days.map((d) => [d.key, {
    items: input.items.slice(d.first, d.last + 1), earlier: [], next: null, tracks: { 1: [{ source: 'line', points: [[12.3456, 65.4321]] }] }, names: { [`${MARK}-home`]: `${MARK} home` }, stores: { [order(0)]: MARK },
    unattached: [{ time: at(1), kind: 'pickup', order: MARK }], marks: [answer], texts: [{ time: at(1), kind: 'offer', store: `${MARK} text`, others: 0, position, seq: 0 }], vehicleRows: { 1: { offers: [{ label: MARK }], answer: null } },
    categoryRows: {}, undoRows: { 1: [answer] }, stopAnswerRows: {}, placeRows: { 2: { store: MARK, placed: null } }, fuel: [], roadRows: {}, roadRoutes: {},
  } as unknown as WorkDayDetail]));
}

const figure = (miles: number, trips = 1) => ({ id: MARK, miles, trips });
export const reportOf = (): ReportIndex => ({
  computedAt: 5000, timeZone: 'UTC', vehicles: VEHICLES, readings: [{ id: MARK, vehicle: 'v-a', at: 1, miles: 98765, source: 'manual', note: MARK }], openReviews: { 2026: 3 }, intervals: [], history: null,
  years: [{ year: 2026, drive: figure(1234.56), business: figure(1000), share: { value: 0.8123, denominator: 7654, unassignedAdded: figure(0), gpsBased: true },
    deduction: { parts: [{ rate: {}, miles: 1000, dollars: 725.5 }], dollars: 725.5, noRate: figure(0, 0) }, rows: [{ vehicle: { name: MARK }, total: { miles: 7654 } }], flags: [] }],
}) as unknown as ReportIndex;

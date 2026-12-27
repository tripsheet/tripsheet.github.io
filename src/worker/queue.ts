// The review queue and its answers (design 0027; REV-05, REV-06, STO-02, STO-03).
// `buildQueue` is pure; `readQueue` and `applyAnswer` take sqlite-wasm databases, so Node tests run them.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { BOTH_RIGHT, DRIVE_WORDS, categoryWords, HOME_NO, HOME_YES, keepDistance, KEEP_GUESS, KEEP_STOP, MOVE_WORDS, NOT_MY_MILES, OK, ONE_DRIVE, SOMEONE_ELSE, STATEMENT_RULES, TRIPS_MISSING, USE_TIMES } from '../core/answer-words';
import { answerMatches, answerTargets } from '../core/classify';
import { DROVE_BUTTONS, DROVE_RULES, isDroveRule, itemOf, type DroveAnswer } from '../core/drove';
import { offsetText, type ClockQuestion } from '../core/dashcam';
import { datedRangeIn } from '../core/time';
import type { FuelPayment } from '../core/fuel';
import { storeOf } from '../core/doordash';
import { buildReport, intervalReviews, lowRatio } from '../core/report';
import { CATEGORIES } from '../core/golden';
import { KEPT_RULES, keptMatches, type KeptAnswer } from '../core/pipeline';
import { asksDistance, lowDistance } from '../core/road';
import { answerDates, answerFor, checkRange, covers, drivesKeepingAnswer, extendPeriods, holds, isVehicleTrip, keepsPlace, onlyCar, validAnswers, vehiclesOf, withAnswer, localText, milesText, type IntervalAnswer, type IntervalFacts, type TripVehicleAnswer, type Vehicle, type VehiclePeriod } from '../core/vehicles';
import { gasMayAddMiles, type GasStop } from '../core/gas';
import { distanceText, haversineMeters, type LatLng } from '../core/geo';
import { HOME_RADIUS_METERS, type HomeResult, type PlaceLabel } from '../core/places';
import type { Registry } from '../core/venues';
import type { Evidence, Item, Review, Trip } from '../core/segment';
import type { FileShows } from '../core/timeline';
import { SHAPES } from '../storage/vaultFile';
import { roadSeqs } from '../storage/work';
import { MAX_TRIP_VEHICLE_ANSWERS, answerKey, cutoffMs, deleteAnswer, putAnswer, updateAnswer, readAnswers, readSourceNames, readVaultInputs, type AnswerKind, type AnswerTypes, type StoredRow } from '../storage/vault';
import { MAX_NAME_CHARS, categoryOffers, computedAt, placeStore, flexOffers, flexQuestion, isStopAnswer, localDate, NOT_OFFERED, stopFinder, stopOffers, noCarOffer, otherOffer, vehicleOffer, otherReviews, outputOf, readItems, readWorkDays, registryOf, reportInput, stopPlaces, fileText, withFile, type SourceNames } from './days';
import { MSG_CHANGED, type Offer, type QueueIndex, type QueueItem, type StorageStatus, type StoredAnswer, type WorkDaySummary } from './protocol';
import { readStatus } from './recompute';
import { fuelQuestions, gasCarrier, gasExclusions, readGas, type GasIndex } from './gas';
import { isUnapplied, marked, readAppliedSet, type AppliedSet } from './pending';

/** The kinds this screen writes (design 0027, section 5). */
const WRITTEN: readonly AnswerKind[] = ['categories', 'drives', 'stretches', 'flexMarks', 'labels', 'notHome', 'kept', 'tripVehicles', 'clock', 'odometerIntervals', 'gas', 'venues']; // 'gas': CAN-07 "Refueling" (design 0050), LOC-04
/** REV-05: rules whose item a CLS-13 category answer resolves (design 0027, table). */
const CATEGORY_RULES: ReadonlySet<string> = new Set(['CLS-03', 'CLS-06', 'CLS-12', 'CAN-04', 'REV-02', 'CLS-07', 'CLS-09', 'FLX-03', 'CLS-13']);
/** REV-06: of those, the rules with a computed category to approve. CLS-07, CLS-09, FLX-03 have none. */
const APPROVE_RULES: ReadonlySet<string> = new Set(['CLS-03', 'CLS-06', 'CLS-12', 'CAN-04', 'REV-02']);
/** Design 0033, 5.4: rules whose item sits on several trips with one key; the queue keeps one. */
const ONE_PER_KEY: ReadonlySet<string> = new Set(['VEH-03', 'VEH-04', 'REV-07', 'SRC-07', 'CAN-07', 'SEG-12', ...DROVE_RULES]);
/** CAN-07 (d), (g): the rules that ask "What was this stop?". */
const STOP_RULES: ReadonlySet<string> = new Set(['CAN-07', 'CAN-01', 'CAN-02', 'CAN-05']);
const clockTime = (ms: number, timeZone: string): string => new Date(ms).toLocaleString('en-GB', { timeZone, hour12: false });

export interface QueueInput {
  computedAt: number; timeZone: string;
  items: readonly Item[]; others: readonly Review[]; homeEvidence: readonly Evidence[];
  days: readonly WorkDaySummary[]; weeks: readonly { week: string; monday: string; keys: string[] }[];
  stored: readonly StoredRow[]; sources: SourceNames;
  /** VEH-03, VEH-04: the vehicles in save order and their in-use periods, for the vehicle offers. */
  vehicles: readonly Vehicle[]; periods: readonly VehiclePeriod[];
  /** STO-13 (i): the history cutoff K in epoch ms while the setting is present; an item whose work day ends before it is hidden. */
  historyFrom?: number;
  /** DIST-09: the seqs of the trips that offer the road check (a plan is stored). */
  roads?: ReadonlySet<number>;
  /** STO-16: the answer rows the working DB's run read; without it every answer reads as applied. */
  applied?: AppliedSet;
  /** LOC-04 (b), (c): the gas station suggestions and the map tiles still to look up. */
  gas?: GasIndex;
  /** LOC-07: the fuel payments inside a drive that ask for a gas station stop. */
  fuel?: readonly FuelPayment[];
  /** VEN-06: the stores an item of STOP_RULES lists. */
  registry?: Pick<Registry, 'venues' | 'pins'>;
}

/** The "Why" lines of an item, as the day view shows them. */
const evidenceOf = (it: Item): Evidence[] =>
  it.kind === 'trip' ? [...it.evidence, ...(it.category?.evidence ?? []), ...(it.distance?.evidence ?? [])] : [...it.evidence, ...it.type.evidence, ...it.position.evidence];

/** SEG-12, REV-07 (b), (c): the other answers about a drive, "it was ..." after `before`. */
const otherDriveOffers = (range: { start: number; end: number }, not: string, before: string): Offer[] =>
  DRIVE_WORDS.filter((w) => w.answer !== not).map((w): Offer => ({ label: `${before} ${w.was}`, kind: 'drives', value: { ...range, answer: w.answer } }));
/** REV-07: "Yes, keep X" of a drive answer. */
const KEEP_DRIVE: Readonly<Record<string, string>> = { own_car: 'Yes, keep my own car', taxi: 'Yes, keep a taxi (no miles)', other: 'Yes, keep another vehicle (no miles)' };

/**
 * REV-07 (a) to (c), REV-05: keep the answer (its kept facts gain the item's facts), or change it: the computed value
 * one tap away, then the other answers of the original question. Never approved in bulk (REV-06).
 */
function contradictionOffers(about: NonNullable<Review['about']>, facts: readonly string[], computed: string | null, ask: Review['ask']): Offer[] {
  const range = { start: about.value.start, end: about.value.end };
  if (about.kind === 'kept') return []; // no REV-07 item is about one
  const keptFacts = [...new Set([...(about.value.keptFacts ?? []), ...facts])].sort();
  if (about.kind === 'categories') {
    const others = CATEGORIES.filter((c) => !NOT_OFFERED.includes(c) && c !== about.value.category);
    const first = others.filter((c) => c === computed), rest = others.filter((c) => c !== computed);
    return [
      { label: `Yes, keep ${categoryWords(about.value.category)}`, kind: 'categories', value: { ...about.value, keptFacts } },
      ...[...first, ...rest].map((c): Offer => ({ label: `No, it was ${categoryWords(c)}`, kind: 'categories', value: { ...range, category: c } })),
    ];
  }
  return [
    // REV-07 (c), D-95: an answer that covers less than half of the recorded drive changes nothing, so keeping it says so.
    { label: ask === 'part' ? "OK, the recorded drive stays my car's" : KEEP_DRIVE[about.value.answer]!, kind: 'drives', value: { ...about.value, keptFacts } },
    ...otherDriveOffers(range, about.value.answer, 'No, it was'),
  ];
}

/**
 * STO-02, REV-07 (design 0064, 4.3): Keep, the only offer with kept facts, keeps the mark `suggested` of the answer stored now, not of the
 * one the run read: an answer changed or undone since then lost its mark.
 */
function keepsMark(o: Offer, stored: readonly StoredRow[]): Offer {
  const { suggested: _mark, ...value } = o.value as Record<string, unknown>;
  if (value.keptFacts === undefined) return o;
  const key = answerKey(o.kind, value as unknown as AnswerTypes[typeof o.kind]);
  const now = stored.find((s) => s.kind === o.kind && s.key === key)?.value as Record<string, unknown> | undefined;
  const same = now !== undefined && ['category', 'answer', 'vehicle'].every((k) => now[k] === value[k]);
  return { ...o, value: same && now.suggested === true ? { ...value, suggested: true } : value };
}

/** SRC-06 (e), REV-05 (design 0039, 5.3): the offers of a clock item; the typed offset is the page's. */
function clockOffers(c: ClockQuestion, timeZone: string): Offer[] {
  const put = (offsetMs: number | null, text: string): Offer => ({ label: text, kind: 'clock', value: { ...c.key, offsetMs } });
  if (!c.reasons.includes('no-winner')) return [put(null, USE_TIMES)]; // keeps the drift (SRC-06 d)
  return c.proposalMs === null ? [] : [put(Math.round(c.proposalMs), `Use ${offsetText(c.proposalMs)}, as in the nearest recording (the recording becomes ${datedRangeIn({ start: c.firstEpoch * 1000 + Math.round(c.proposalMs), end: c.lastEpoch * 1000 + Math.round(c.proposalMs) }, timeZone)})`)];
}

/** SRC-06 (e), design 0039, 5.5: the "Why" lines of a clock item; file names live in the vault. */
function clockEvidence(c: ClockQuestion, input: QueueInput): Evidence[] {
  const e = (note: string): Evidence => ({ rule: 'SRC-06', note });
  const utc = (s: number): string => clockTime(s * 1000, 'UTC');
  const noWinner = c.reasons.includes('no-winner');
  const out = [e(`camera clock from ${utc(c.firstEpoch)} to ${utc(c.lastEpoch)} UTC, as the camera counted it (not corrected)`)];
  out.push(e(c.proposalMs === null ? 'placed in your days by the uncorrected camera clock'
    : `with the proposed offset: ${clockTime(c.firstEpoch * 1000 + c.proposalMs, input.timeZone)} to ${clockTime(c.lastEpoch * 1000 + c.proposalMs, input.timeZone)}`));
  out.push(e(`${c.fixes} fixes; ${c.dropped} dropped as outliers (DIST-10)`));
  out.push(e(c.votes === 0 ? 'no Timeline point matched this recording'
    : `${c.votes} votes: best offset ${c.top ? offsetText(c.top.offsetMs) : 'none'} with ${c.top?.votes ?? 0}; best non-adjacent ${c.runnerUp ? offsetText(c.runnerUp.offsetMs) : 'none'} with ${c.runnerUp?.votes ?? 0} (a winner needs 100 and 5 times the next)`));
  for (const f of c.files) out.push(e(`camera file: ${input.sources.get(f.fileId)?.fileName ?? f.fileId.slice(0, 8)}: ${f.glitches} of ${f.read} fixes dropped as glitches`));
  out.push(e(!noWinner ? 'computed offset kept for drift; confirm or type one'
    : c.proposalMs === null ? 'no proposal: no recording with a known clock nearby; type the offset' : 'proposal: the nearest confirmed recording\'s offset'));
  return out;
}

/** VEH-09, design 0040, 5.5: the "Why" lines of an odometer interval item; vehicle names live in the vault. */
function intervalEvidence(r: NonNullable<Review['odometer']>, input: QueueInput): Evidence[] {
  const e = (note: string, rule = 'VEH-09'): Evidence => ({ rule, note });
  const name = input.vehicles.find((v) => v.id === r.answer.vehicle)?.name ?? 'a deleted vehicle';
  const f: IntervalFacts | null = r.interval;
  const at = (ms: number): string => localText(ms, input.timeZone);
  if (f === null) return [e(`no two readings in a row of ${name} are at these times now`)];
  const out = [
    e(`odometer: ${milesText(f.from.miles)} mi on ${at(f.from.at)} (${f.from.source}) to ${milesText(f.to.miles)} mi on ${at(f.to.at)} (${f.to.source}): ${milesText(f.odometer)} mi`),
    e(`measured: ${milesText(f.measured)} mi in ${f.trips} drives of ${name} starting in this interval`),
    e(f.dashcam > 0 && f.measured > 0 ? `dashcam share: ${milesText(f.dashcam)} mi of the measured miles (${Math.round(f.dashcam / f.measured * 100)}%)` : 'dashcam share: none'),
    e(f.ratio === null ? 'the odometer did not move' : `ratio measured / odometer: ${f.ratio.toFixed(2)}; expected 0.75 to 1.03 (Timeline alone gives about 0.85, the dashcam about 0.97)`),
    e(f.factor === null ? 'no drive miles here to scale' : `odometer-adjusted figure: factor ${f.factor.toFixed(3)} here, marked provisional; "${f.ratio === 0 ? SOMEONE_ELSE : lowRatio(f) ? NOT_MY_MILES : BOTH_RIGHT}" makes it factor 1${lowRatio(f) ? `, "${TRIPS_MISSING}" keeps this factor; either ends the mark` : ''}. The primary figure does not change.`, 'OUT-09'),
  ];
  return out;
}

/** FLX-02: the ranges of every suggested block, as mark keys. */
const suggestedBlocks = (items: readonly Item[]): ReadonlySet<string> =>
  new Set(items.flatMap((it) => it.reviews).filter((r) => r.rule === 'FLX-02').map((r) => answerKey('flexMarks', { start: r.key.start, end: r.key.end })));

/**
 * FLX-02 (D-106): the stored marks, applied or not, that overlap the suggested range, by start. A mark of exactly that range is the
 * "Yes" itself; once it is stored, a "Yes" to another overlapping suggestion is no conflict either (bulk approve stores both).
 */
function marksInside(r: Review, input: QueueInput): { key: string; start: number; end: number }[] {
  const own = answerKey('flexMarks', { start: r.key.start, end: r.key.end });
  const marks = input.stored.filter((s) => s.kind === 'flexMarks').map((s) => ({ key: s.key, ...(s.value as { start: number; end: number }) }));
  const yes = marks.some((m) => m.key === own) ? suggestedBlocks(input.items) : null;
  return marks.filter((m) => m.start < r.key.end && m.end > r.key.start && m.key !== own && yes?.has(m.key) !== true).sort((a, b) => a.start - b.start);
}

/** VEH-03 (a), D-107 (8): the drives in a vehicle question's range that have their own answer, applied or not, which its answer leaves alone. */
function keptDrivesText(r: Review, answers: readonly TripVehicleAnswer[], vehicles: readonly Vehicle[], trips: readonly Trip[]): string {
  const n = drivesKeepingAnswer(answers, vehicles, r.key, trips);
  if (n === 0) return '';
  // An item about a stored answer says "your answer" for that one, so the others are told apart from it.
  if (r.answer !== undefined) return n === 1 ? ' 1 other drive in this time has its own answer from you and stays as it is.' : ` ${n} other drives in this time have their own answers from you and stay as they are.`;
  return n === 1 ? ' 1 drive already has your answer and stays as it is.' : ` ${n} drives already have your answer and stay as they are.`;
}

/** SRC-07 (issue #435): what a file shows in the disputed range, after its name on the button. Information only: the answer stores the file. */
function showsText(s: FileShows | undefined): string {
  if (s === undefined) return '';
  if (s.drives === null) return ': nothing recorded then';
  const { count, meters, untyped } = s.drives;
  return `: ${count === 0 ? 'no drives' : `${count} ${count === 1 ? 'drive' : 'drives'}, ${distanceText(meters)}`}${untyped === 0 ? '' : `, ${untyped} ${untyped === 1 ? 'movement' : 'movements'} of unknown type`}`;
}

/** SEG-03, SEG-06, SEG-09 (design 0071): did you drive? A lost denial asks about the drives the results show now: "Yes" replaces it, "No" is their vehicle answer. */
function droveOffers(r: Review): Offer[] {
  if (r.about?.kind === 'kept' && r.ask === 'lost') {
    const { suggested: _mark, ...denial } = r.about.value as KeptAnswer & { suggested?: true }; // STO-02: "Yes" is a new answer, so it has no mark
    const [first, ...rest] = (r.named ?? [r.key]).map(({ start, end }) => ({ kind: 'tripVehicles' as const, value: { start, end, vehicle: 'other' as const } }));
    return [
      { label: 'Yes, it was my car (replaces my old answer)', kind: 'kept', value: { ...denial, drove: 'car' }, remove: [first!, ...rest].map((o) => ({ kind: o.kind, key: answerKey('tripVehicles', o.value) })) },
      { label: 'No, a taxi, another vehicle or on foot (no miles)', ...first!, ...(rest.length > 0 ? { also: rest } : {}) },
    ];
  }
  if (r.key.position === undefined) return [];
  const range = { start: r.key.start, end: r.key.end, position: r.key.position };
  // An answer that does not apply is removed or changed, never given again.
  const said = r.about?.kind === 'kept' ? r.about.value.drove : null;
  return (['car', 'other', 'none'] as const).filter((d) => d !== said && !(d === 'none' && (r.moved === true || r.rule === 'SEG-09')))
    .map((d): Offer => ({ label: `${DROVE_BUTTONS[d]}${d === 'car' && r.rule === 'SEG-09' ? ' (miles can count)' : ''}`, kind: 'kept', value: { rule: r.rule, ...range, drove: d } }));
}

/**
 * Design 0071: refuses an answer to "did you drive?" that no open item offers now (so never "I did not go anywhere" where the camera saw the
 * car move), and returns the stored ones a new one replaces: about the same item only. Any other stays: a denial
 * about no item now may be about a drive that waits, and still has to ask.
 */
function replacedDroves(items: readonly Item[], stored: readonly StoredRow[], put: readonly { kind: AnswerKind; value: Record<string, unknown> }[]): StoredRow[] {
  const droves = put.filter((p) => p.kind === 'kept' && p.value.drove !== undefined).map((p) => p.value as unknown as DroveAnswer & KeptAnswer);
  if (droves.length === 0) return [];
  const asked = items.flatMap((it) => it.reviews).filter((r) => isDroveRule(r.rule));
  // The denial a lost item is about can be given again: Undo of a waiting "Yes" puts it back.
  const offered = new Set([...asked.flatMap(droveOffers).filter((o) => o.kind === 'kept').map((o) => o.value as KeptAnswer), ...asked.flatMap((r) => (r.ask === 'lost' && r.about?.kind === 'kept' ? [r.about.value] : []))]
    .map((v) => `${answerKey('kept', v)}/${v.drove}`));
  if (droves.some((d) => !offered.has(`${answerKey('kept', d)}/${d.drove}`))) throw new Error('This question changed. Reload the list.');
  const known = [...asked.filter((r) => r.ask !== 'lost'), ...items.flatMap((it) => it.closed ?? [])];
  return stored.filter((s) => {
    const v = s.value as KeptAnswer;
    if (s.kind !== 'kept' || v.drove === undefined) return false;
    const own = itemOf(v as unknown as DroveAnswer, known);
    return own !== undefined && droves.some((d) => answerKey('kept', d) !== s.key && own === itemOf(d, known));
  });
}

/** DIST-04 (D-110, design 0073): what the one answer for many drives stores for this drive; null when its distance is doubted for any other reason. */
function lowOffer(it: Item | null): Offer | null {
  const r = it === null ? null : lowDistance(it);
  if (r === null || it?.kind !== 'trip') return null;
  const meters = it.distance!.value;
  return { label: keepDistance(meters), kind: 'kept', value: { rule: 'DIST-04', start: it.start, end: it.end, meters } };
}

/** REV-05, REV-06: the answers of one review item, from its rule (design 0027, item table). Items whose rule defines none get none (D-52). */
function offersOf(r: Review, carrier: Item | null, input: QueueInput, seq: number | null): { offers: Offer[]; approve: Offer | null } {
  const none = { offers: [], approve: null };
  const range = { start: r.key.start, end: r.key.end };
  const gas = seq === null || carrier?.kind !== 'stop' ? undefined : input.gas?.found.get(seq);
  const isGas: Offer | null = gas === undefined ? null : { label: 'Gas station', kind: 'gas', value: { start: gas.stop.start, end: gas.stop.end, position: gas.stop.position, placeId: gas.stop.placeId } };
  if (r.rule === 'LOC-04' && isGas !== null) { // LOC-04 (d), REV-06: "Yes" is the suggested answer, so it can be approved in bulk, unless it could add miles
    const yes: Offer = { ...isGas, label: 'Yes, I refueled (a refuel between orders counts as business)' };
    return { offers: [yes, { label: 'No', kind: 'kept', value: { rule: 'LOC-04', ...range, position: r.key.position } }], approve: gasMayAddMiles(input.items, seq!) ? null : yes };
  }
  if (r.rule === 'LOC-07') { // LOC-07 step 10: never in bulk (REV-06)
    const at = r.key.position!;
    return { offers: [
      { label: 'Yes, add the stop (splits this drive in two)', kind: 'gas', value: { ...range, position: at, placeId: null, tap: true } },
      { label: 'No, leave the drive as it is', kind: 'kept', value: { rule: 'LOC-07', ...range, position: at } },
    ], approve: null };
  }
  if (STOP_RULES.has(r.rule)) { // designs 0050, 0070: before the REV-08 branch; no default, never bulk (REV-06)
    return { offers: carrier?.kind === 'stop' && seq !== null ? stopOffers(carrier, input.items[seq - 1]) : [], approve: null };
  }
  if (r.rule === 'REV-07' && r.about !== undefined) return { offers: contradictionOffers(r.about, r.facts ?? [], r.computed ?? null, r.ask), approve: null };
  if (r.clock !== undefined) return { offers: clockOffers(r.clock, input.timeZone), approve: null }; // SRC-06 e: no default, so never approved in bulk (REV-06)
  // VEH-09 (design 0040, 5.4; D-63): no default, so never approved in bulk (REV-06); a stale answer has Undo only. "My trips are
  // missing" only below ratio 0.75: missed trips cannot explain measuring more than the odometer.
  if (r.odometer !== undefined) {
    const f = r.odometer.interval;
    if (f === null) return none;
    const offers: Offer[] = [{ label: f.ratio === 0 ? SOMEONE_ELSE : lowRatio(f) ? NOT_MY_MILES : BOTH_RIGHT, kind: 'odometerIntervals', value: r.odometer.answer }];
    if (lowRatio(f)) offers.push({ label: TRIPS_MISSING, kind: 'odometerIntervals', value: { ...r.odometer.answer, answer: 'computed' } });
    return { offers, approve: null };
  }
  if (CATEGORY_RULES.has(r.rule)) {
    if (carrier?.kind !== 'trip' || carrier.mode !== 'drive') return none; // a category answer applies to a drive
    // CLS-13 (D-52): a category answer is offered also on a drive with a CLS-13 item; saving it replaces the old answer, once no other drive asks about it.
    // D-107 (3): the likely answers first, in the question's words; every other category waits under "Something else".
    const likely = r.likely ?? [];
    const first = likely.map((a): Offer => ({ label: a.label, kind: 'categories', value: { ...range, category: a.category } }));
    const rest = categoryOffers(range).filter((o) => !likely.some((a) => a.category === (o.value as { category: string }).category)).map((o): Offer => ({ ...o, more: true }));
    const computed = carrier.category?.value;
    // REV-06 (D-52): a drive that also carries a CLS-13 item has a lost answer of the user's; bulk approve never replaces it.
    const hasLostAnswer = carrier.reviews.some((x) => x.rule === 'CLS-13');
    const approvable = APPROVE_RULES.has(r.rule) && !hasLostAnswer && computed !== undefined && computed !== 'unknown' && computed !== 'cancelled_order';
    return { offers: [...first, ...rest], approve: approvable ? first[likely.findIndex((a) => a.category === computed)] ?? null : null };
  }
  if (r.rule === 'DIST-04') return none; // DIST-09's road check, or `low`: one answer for many drives (design 0073)
  if (isDroveRule(r.rule)) return { offers: droveOffers(r), approve: null }; // design 0071: no default, so never approved in bulk (REV-06)
  if ((KEPT_RULES as readonly string[]).includes(r.rule)) {
    // REV-08: "Leave as computed", on a statement "OK" (D-107 (4)), closes the item and changes nothing else.
    const value: KeptAnswer = { rule: r.rule as KeptAnswer['rule'], ...range, ...(r.key.position ? { position: r.key.position } : {}) };
    if (r.rule === 'FLX-02') { // REV-06: the suggested mark, unless it would replace a block the user marked (D-106)
      const marked = marksInside(r, input), offers = flexOffers(r, marked);
      return { offers, approve: marked.length > 0 ? null : offers[0]! };
    }
    const oneDrive = r.rule === 'SEG-07' || r.rule === 'SEG-08'; // designs 0048, 0071
    const keepLabel = oneDrive ? KEEP_STOP : !STATEMENT_RULES.includes(r.rule) ? 'Leave as computed' : r.rule === 'EVT-02' && carrier !== null && placeStore(carrier) !== null ? KEEP_GUESS : OK;
    const kept: Offer = { label: keepLabel, kind: 'kept', value };
    // REV-05, REV-06 (designs 0048, 0071): a SEG-07 or SEG-08 item also offers "one drive"; approve stays the stop as computed.
    if (oneDrive && r.key.position) return { offers: [kept, { label: ONE_DRIVE, kind: 'kept', value: { ...value, noStop: true } }], approve: kept };
    return { offers: [kept], approve: kept };
  }
  switch (r.rule) {
    case 'VEH-03': case 'VEH-04': case 'REV-07': {
      // REV-05, REV-06 (design 0033, 5.4): no item here has a default, so none has `approve`.
      const pick = (v: Vehicle): Offer => vehicleOffer(range, v);
      const noCar = noCarOffer(range), other = otherOffer(range);
      if (r.rule === 'VEH-04') {
        if (carrier === null) return { offers: [{ label: 'No car: do not count any of these drives', kind: 'tripVehicles', value: { ...range, vehicle: 'taxi' } }], approve: null }; // the link to #setup is the page's
        return { offers: [...input.vehicles.map(pick), noCar, other], approve: null };
      }
      if (r.rule === 'REV-07') {
        if (r.answer === undefined) return none;
        const was = (o: Offer): Offer => ({ ...o, label: `No, it was ${o.label}` });
        const wasOther: Offer = r.answer.vehicle === 'taxi' ? { ...other, label: 'No, it was another vehicle, or on foot (no miles)' } : { ...noCar, label: 'No, it was a taxi or ride-share (no miles)' };
        const kept: Offer = { label: r.answer.vehicle === 'taxi' ? 'Yes, keep no car (no miles)' : 'Yes, keep another vehicle (no miles)', kind: 'tripVehicles', value: { ...r.answer, keptFacts: [...new Set([...(r.answer.keptFacts ?? []), ...(r.facts ?? [])])].sort() } };
        return { offers: [kept, ...input.vehicles.map(pick).map(was), wasOther], approve: null };
      }
      if (r.answer !== undefined) return carrier === null ? none : { offers: [...input.vehicles.map(pick), noCar, other], approve: null }; // deleted vehicle; lost: Undo only
      // VEH-03 d: the vehicles in use that date, then no car and other.
      const date = carrier?.kind === 'trip' ? localDate(carrier.start, input.timeZone) : null;
      const live = input.vehicles.filter((v) => input.periods.some((p) => p.vehicle === v.id && date !== null && covers(p, date)));
      return { offers: [...(live.length > 0 ? live : input.vehicles).map(pick), noCar, other], approve: null };
    }
    case 'SEG-12':
      // D-90: on a disputed answer the other choices; keeping it is changing the other drive's answer.
      if (r.about?.kind === 'drives') return { offers: otherDriveOffers(range, r.about.value.answer, 'This one: it was'), approve: null };
      return { offers: DRIVE_WORDS.map((w): Offer => ({ label: r.ask === 'move' ? MOVE_WORDS[w.answer] : w.button, kind: 'drives', value: { ...range, answer: w.answer } })), approve: null };
    case 'SRC-07':
      return { offers: (r.files ?? []).map((id): Offer => ({ label: `${fileText(id, input.sources, input.timeZone)}${showsText(r.shows?.find((s) => s.fileId === id))}`, kind: 'stretches', value: { ...range, fileId: id } })), approve: null };
    case 'LOC-01':
      if (r.key.position === undefined) return none;
      return { offers: [ // the id is assigned by the worker when it stores the label
        { label: `${HOME_YES} (drives between home and work count as commuting)`, kind: 'labels', value: { kind: 'home', name: 'Home', center: r.key.position, radius: HOME_RADIUS_METERS } },
        { label: `${HOME_NO} (the app looks for another place)`, kind: 'notHome', value: r.key.position },
      ], approve: null };
    default:
      return none; // D-52: no answer is defined for this rule
  }
}

/**
 * REV-05, DIST-09 (D-32; design 0072): the distance items of a trip that offers the road check are answered after it;
 * the others say why nothing can be answered.
 */
const DISTANCE_TEXT = 'The app cannot check this drive by road, so this question stays open and the drive stays out of the IRS log.';
const noAnswerText = (rule: string): string => {
  return rule === 'SEG-13' || rule.startsWith('DIST-') ? DISTANCE_TEXT : 'No answer is defined for this question yet.';
};

/** CLS-13: the stored category answers that match no drive trip (the "lost" set). */
function lostAnswers(stored: readonly StoredRow[], items: readonly Item[]): StoredRow[] {
  const drives = items.filter((it) => it.kind === 'trip' && it.mode === 'drive');
  const cats = stored.filter((s) => s.kind === 'categories');
  const targets = answerTargets(cats.map((s) => s.value as { start: number; end: number }), drives);
  return cats.filter((_, k) => targets[k]! < 0);
}

/**
 * CLS-13 (D-52, issue #447): the stored category answers the new ones replace: that of the new one's own trip, and each lost one it
 * overlaps, but not while the lost one still overlaps a drive to which no later answer applies: that drive's question is about it. An
 * answer that still matches another trip stays. An answer about a whole drive that is in parts now (`Stop.cancels`, issue #458) replaces
 * those of its parts, so none comes back with the split.
 */
function replacedCategories(stored: readonly StoredRow[], items: readonly Item[], puts: readonly { start: number; end: number }[]): StoredRow[] {
  type Range = { start: number; end: number };
  const drives = items.filter((it) => it.kind === 'trip' && it.mode === 'drive');
  const lost = new Set(lostAnswers(stored, items).map((s) => s.key));
  const range = (s: StoredRow): Range => s.value as Range;
  const over = (a: Range, b: Range): boolean => a.start < b.end && a.end > b.start;
  const wholes = puts.filter((p) => items.some((it) => it.kind === 'stop' && it.cancels?.start === p.start && it.cancels.end === p.end));
  const ofPart = (s: StoredRow): boolean => {
    const d = wholes.length === 0 ? undefined : drives[answerTargets([range(s)], drives)[0]!];
    return d !== undefined && wholes.some((p) => p.start <= d.start && d.end <= p.end);
  };
  const own = stored.filter((s) => puts.some((p) => over(range(s), p) && answerMatches(p, range(s))) || ofPart(s));
  const left = stored.filter((s) => !own.includes(s)).reverse(); // save order; the new ones come after them
  const latest = new Map<number, number>(); // by drive: the place of the latest answer that applies to it, as in the run
  answerTargets([...left.map(range), ...puts], drives).forEach((d, k) => { if (d >= 0) latest.set(d, k); });
  return [...own, ...left.filter((s, k) => lost.has(s.key) && puts.some((p) => over(range(s), p)) && !drives.some((d, i) => over(range(s), d) && (latest.get(i) ?? -1) < k))];
}

/** LOC-01 (issue #291): the stored home labels within 150 m of a home label, newest first: the same home, which an answer replaces. Homes farther away are other homes (D-38). */
function sameHome(stored: readonly StoredRow[], home: PlaceLabel): StoredRow[] {
  return stored.filter((s) => {
    const l = s.value as PlaceLabel;
    return s.kind === 'labels' && l.kind === 'home' && haversineMeters(l.center, home.center) <= HOME_RADIUS_METERS;
  });
}

/**
 * STO-02 (issue #297): the two answers of a LOC-01 or FLX-02 question are of different kinds, so saving one does not replace the
 * other by its key; the stored answers to delete, so the latest one wins. LOC-01: a home label and "not my home" within 150 m.
 * FLX-02: a mark and "No, not a Flex block" of the same range.
 */
function opposites(stored: readonly StoredRow[], put: readonly { kind: AnswerKind; value: Record<string, unknown> }[]): StoredRow[] {
  const homes = put.filter((p) => p.kind === 'labels' && p.value.kind === 'home').map((p) => (p.value as unknown as PlaceLabel).center);
  const notHomes = put.filter((p) => p.kind === 'notHome').map((p) => p.value as unknown as LatLng);
  const near = (places: readonly LatLng[], at: LatLng): boolean => places.some((p) => haversineMeters(p, at) <= HOME_RADIUS_METERS);
  const isNoFlex = (kind: AnswerKind, v: unknown): boolean => kind === 'kept' && (v as KeptAnswer).rule === 'FLX-02';
  const range = (v: unknown): string => answerKey('flexMarks', v as AnswerTypes['flexMarks']);
  const marks = new Set(put.filter((p) => p.kind === 'flexMarks').map((p) => range(p.value)));
  const noFlex = new Set(put.filter((p) => isNoFlex(p.kind, p.value)).map((p) => range(p.value)));
  return stored.filter((s) => {
    if (s.kind === 'notHome') return near(homes, s.value as LatLng);
    if (s.kind === 'labels') return (s.value as PlaceLabel).kind === 'home' && near(notHomes, (s.value as PlaceLabel).center);
    if (s.kind === 'flexMarks') return noFlex.has(range(s.value));
    return isNoFlex(s.kind, s.value) && marks.has(range(s.value));
  });
}

/** Design 0027, section 5: every open review item with its day, offers and approve, the stored answers and the weekly counts. */
export function buildQueue(input: QueueInput): QueueIndex {
  const { items, days } = input;
  const dayOfSeq = (seq: number): WorkDaySummary | null => days.find((d) => seq >= d.first && seq <= d.last) ?? null;
  const dayOfTime = (t: number): WorkDaySummary | null => {
    const last = days.at(-1);
    if (!last || t < items[days[0]!.first]!.start || t > items[last.last]!.end) return null;
    return days.filter((d) => items[d.first]!.start <= t).at(-1) ?? null;
  };
  // STO-16 (e): a stored answer the working DB's run did not read is marked; `waiting` finds one by kind and key.
  const mark = (a: StoredAnswer): StoredAnswer => withFile(input.applied === undefined ? a : marked(input.applied, a), input.sources, input.timeZone);
  const waiting = new Map<string, StoredAnswer>();
  if (input.applied !== undefined) for (const s of input.stored) if (isUnapplied(input.applied, s)) waiting.set(`${s.kind}/${s.key}`, { kind: s.kind, key: s.key, value: s.value, day: null, pending: true });
  const queue: QueueItem[] = [];
  const seen = new Set<string>();
  // FLX-02 (D-106): two suggestions can overlap (two visits to the station). A waiting "Yes" to one that covers another answers both.
  const suggested = suggestedBlocks(items);
  const coveringYes = (r: Review): StoredAnswer | null => {
    if (r.rule !== 'FLX-02' || waiting.has(`flexMarks/${answerKey('flexMarks', { start: r.key.start, end: r.key.end })}`)) return null;
    return [...waiting.values()].find((a) => {
      const v = a.value as { start: number; end: number };
      return a.kind === 'flexMarks' && suggested.has(a.key) && v.start <= r.key.start && v.end >= r.key.end;
    }) ?? null;
  };
  const trips = items.filter((it): it is Trip => it.kind === 'trip');
  const vehicleAnswers = input.stored.filter((s) => s.kind === 'tripVehicles').map((s) => s.value as TripVehicleAnswer).reverse(); // save order
  /** VEH-09: the first drive an interval counts, for the item's link to the days; null when none is on a day (history kept from before the cutoff). */
  const firstDrive = (f: IntervalFacts): { day: string; seq: number } | null => {
    for (const [seq, it] of items.entries()) {
      if (it.kind !== 'trip' || it.mode !== 'drive' || it.vehicle?.value !== f.vehicle || it.awaiting !== null || it.distance === null || it.start < f.from.at || it.start >= f.to.at) continue;
      const day = dayOfSeq(seq); // STO-13 (i): the day view hides a day that ends before the cutoff
      if (day !== null && (input.historyFrom === undefined || items[day.last]!.end >= input.historyFrom)) return { day: day.key, seq };
    }
    return null;
  };
  /** STO-13 (i): out of history, by the end of the item's work day, else of its own range (an odometer interval has no work day). */
  const outOfHistory = (r: Review, day: WorkDaySummary | null): boolean => input.historyFrom !== undefined && (day === null ? r.key.end : items[day.last]!.end) < input.historyFrom;
  const add = (r: Review, seq: number | null, evidence: Evidence[]): void => {
    const carrier = seq === null ? null : items[seq]!;
    const day = r.odometer !== undefined ? null : seq === null ? dayOfTime(r.key.start) : dayOfSeq(seq); // VEH-09: an interval covers weeks, so no work day
    if (outOfHistory(r, day)) return; // before `seen`: a later trip with the same question then shows it (issue #379)
    const about = r.odometer !== undefined ? { kind: 'odometerIntervals' as const, key: answerKey('odometerIntervals', r.odometer.answer) } : r.clock !== undefined ? { kind: 'clock' as const, key: answerKey('clock', { ...r.clock.key, offsetMs: null }) } : r.about !== undefined ? { kind: r.about.kind, key: r.about.kind === 'categories' ? answerKey('categories', r.about.value) : r.about.kind === 'kept' ? answerKey('kept', r.about.value) : answerKey('drives', r.about.value) }
      : r.answer !== undefined ? { kind: 'tripVehicles' as const, key: answerKey('tripVehicles', r.answer as TripVehicleAnswer) } : null;
    // DIST-09 (design 0004, 5.6): a stale road answer's item has "Remove the old road distance" (the answer's Undo) and "Check by road again".
    const roadKey = r.road !== undefined ? answerKey('roads', { start: r.road.start, end: r.road.end } as AnswerTypes['roads']) : null;
    const undo = roadKey !== null ? input.stored.filter((s) => s.kind === 'roads' && s.key === roadKey).map((s): StoredAnswer => mark({ kind: s.kind, key: s.key, value: s.value, day: day?.key ?? null }))
      : r.ask === 'lost' ? [] // its "Yes" replaces the old answer
      : about !== null // VEH-03, REV-07, CLS-13: the stored answer the item is about
      ? input.stored.filter((s) => s.kind === about.kind && s.key === about.key)
        .map((s): StoredAnswer => mark({ kind: s.kind, key: s.key, value: s.value, day: day?.key ?? null }))
      : [];
    // Design 0033, 5.4: a block or answer item sits on several trips with one key (as SRC-07 does); the first carrier shows it.
    // An item about a stored answer is a different item from a question with the same range, so it is never dropped behind it.
    const once = `${r.rule}/${r.key.start}/${r.key.end}/${about?.kind ?? 'q'}${isDroveRule(r.rule) && r.key.position ? `/${r.key.position.lat}/${r.key.position.lng}` : ''}`;
    if (ONE_PER_KEY.has(r.rule) || r.ask === 'lost') { if (seen.has(once)) return; seen.add(once); }
    const covering = coveringYes(r);
    const answers = covering !== null ? { offers: [], approve: null } : offersOf(r, carrier, input, seq); // its Undo reopens both questions
    if (r.rule === 'REV-07') answers.offers = answers.offers.map((o) => keepsMark(o, input.stored));
    // A saved "Yes" has the denial's key; it is the item's `answered`, not the denial.
    const lost = r.ask === 'lost' && about !== null ? input.stored.find((s) => s.kind === about.kind && s.key === about.key && (s.value as KeptAnswer).drove !== 'car') : undefined;
    const marked = r.rule === 'FLX-02' && covering === null ? marksInside(r, input) : [];
    // REV-05 (design 0045, D-67): an item with no answer says why. (A VEH-04 item with no carrier has the offer to mark all as no car.)
    // DIST-09, D-32: the distance items of a trip that offers the road check, and a stale answer's item, carry the button.
    const road = seq !== null && input.roads?.has(seq) === true && asksDistance(r) ? seq : null;
    const low = r.rule === 'DIST-04' ? lowOffer(carrier) : null;
    // STO-16 (e): the answer of this item that is saved and not applied yet (an offer's kind and key), shown instead of the question.
    // LOC-01: a home label's key is the id it got when stored, so the offer finds it by its place.
    const keyOf = (o: Offer): string | undefined => (o.kind === 'labels' ? sameHome([...waiting.values()], o.value as PlaceLabel)[0]?.key : answerKey(o.kind, o.value as AnswerTypes[typeof o.kind]));
    const answered = waiting.size === 0 ? null : covering ?? answers.offers.map((o) => waiting.get(`${o.kind}/${keyOf(o)}`)).find((a) => a !== undefined && !(r.ask === 'lost' && a.kind === 'kept' && (a.value as KeptAnswer).drove !== 'car')) // the denial itself, put back by Undo, is no answer here
      // SRC-06 (e), issue #441: a typed offset is no offer, but it has the item's key.
      // DIST-09 (design 0072): a road check's answer is no offer either; it has the trip's own times.
      ?? (carrier?.kind === 'trip' && asksDistance(r) ? waiting.get(`roads/${answerKey('roads', { start: carrier.start, end: carrier.end } as AnswerTypes['roads'])}`) : undefined)
      ?? (low !== null ? waiting.get(`kept/${answerKey('kept', low.value as KeptAnswer)}`) : undefined) // design 0073
      ?? (r.clock !== undefined ? waiting.get(`clock/${about!.key}`) : undefined) ?? null;
    // Design 0071: until the next run a waiting answer to a lost denial can be changed or taken back whole: the denial and the drives' vehicle answers.
    if (r.ask === 'lost' && r.about?.kind === 'kept' && answered !== null) {
      const denial = { kind: 'kept' as const, value: r.about.value }, [yes, no] = answers.offers as [Offer, Offer];
      answered.undo = answered.kind === 'kept' ? { put: [denial], remove: [] } : { put: [], remove: yes.remove! };
      if (answered.kind === 'kept') no.also = [...(no.also ?? []), denial];
    }
    const kept = answers.offers.some((o) => o.kind === 'tripVehicles') ? keptDrivesText(r, vehicleAnswers, vehiclesOf(input.vehicles), trips) : '';
    const asked = kept === '' || /[.?!]$/.test(r.question) ? r.question : `${r.question}.`;
    const answerless = covering === null && answers.offers.length === 0 && undo.length === 0 && r.clock === undefined && road === null;
    queue.push({ day: day?.key ?? null, seq, rule: r.rule, question: marked.length > 0 ? flexQuestion(r, marked, input.timeZone) : `${asked}${kept}`, key: r.key, evidence: r.clock !== undefined ? clockEvidence(r.clock, input) : r.odometer !== undefined ? intervalEvidence(r.odometer, input) : evidence,
      ...answers, undo, ...(lost === undefined ? {} : { lost: { kind: lost.kind, key: lost.key, value: lost.value, day: day?.key ?? null } }), answered: answered === null ? null : { ...answered, day: day?.key ?? null }, noAnswer: answerless ? noAnswerText(r.rule) : null,
      place: r.rule === 'EVT-02' && carrier !== null ? placeStore(carrier) : null, road, low, ...(STOP_RULES.has(r.rule) && carrier?.kind === 'stop' ? { places: stopPlaces(carrier, input.registry ?? { venues: [], pins: [] }) } : {}), ...(r.clock !== undefined ? { clock: r.clock } : {}),
      ...(r.odometer?.interval && !lowRatio(r.odometer.interval) && r.odometer.interval.ratio !== 0 ? { check: firstDrive(r.odometer.interval) } : {}) });
  };
  items.forEach((it, seq) => {
    const gas = it.kind === 'stop' ? input.gas?.found.get(seq) : undefined;
    const carrier = gas === undefined ? null : gasCarrier(it);
    if (gas !== undefined && carrier === null) { // LOC-04 (b)
      add({ rule: 'LOC-04', question: `Did you refuel here? You stopped for ${Math.round((gas.stop.end - gas.stop.start) / 60_000)} min${gas.station === undefined ? '' : ` near ${gas.station ?? 'a gas station'}`}.`, key: { start: gas.stop.start, end: gas.stop.end, position: gas.stop.position } }, seq, [...gas.evidence, ...evidenceOf(it)]);
    }
    for (const r of it.reviews) {
      if (r.rule === 'CAN-07' && it.kind === 'trip') continue; // design 0050 5.2: the question sits on the stop's row; the window trips point to it
      // REV-07: name the camera files by the names the user imported them under; the orders are named in the trip's evidence.
      const files = (r.facts ?? []).filter((f) => f.startsWith('dashcam:')).map((f) => ({ rule: 'REV-07', note: `camera file: ${input.sources.get(f.slice('dashcam:'.length))?.fileName ?? f}` }));
      add(r, seq, [...(r.rule === carrier ? gas!.evidence : []), ...evidenceOf(it), ...files]); // LOC-04 (e)
    }
  });
  for (const p of input.fuel ?? []) { // LOC-07 step 10: a question on the drive, held by the queue only, so the trip's totals do not change
    const time = new Date(p.time).toLocaleTimeString('en-GB', { timeZone: input.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    add({ rule: 'LOC-07', question: `You paid for fuel at ${time}, during this drive. Did you stop for gas there?`, key: { start: p.time, end: p.time, position: p.position! } }, p.seq, p.evidence);
  }
  for (const r of input.others) add(r, null, r.rule === 'LOC-01' ? [...input.homeEvidence] : []);
  queue.sort((a, b) => a.key.start - b.key.start || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));

  // DIST-04 (design 0073): a kept distance that closes nothing now (the drive changed, is gone or has a road distance) is listed on its own.
  const closedLow = items.flatMap((it) => it.closed ?? []).filter((c) => c.rule === 'DIST-04');
  const closedTimes = new Set(closedLow.map((c) => `${c.key.start}/${c.key.end}`));
  const unused = (a: StoredAnswer): boolean => {
    const v = a.value as KeptAnswer;
    return a.kind === 'kept' && v.rule === 'DIST-04' && a.pending !== true && !closedTimes.has(`${v.start}/${v.end}`) && !closedLow.some((c) => keptMatches(v, c));
  };
  const answers = input.stored.filter((s) => WRITTEN.includes(s.kind)).map((s): StoredAnswer => {
    const start = (s.value as { start?: unknown }).start;
    const a = mark({ kind: s.kind, key: s.key, value: s.value, day: typeof start === 'number' ? (dayOfTime(start)?.key ?? null) : null });
    return unused(a) ? { ...a, unused: true } : a;
  });
  const open = new Map<string, number>();
  for (const q of queue) if (q.day !== null && q.answered === null) open.set(q.day, (open.get(q.day) ?? 0) + 1);
  // STO-13 (i): a week whose days are all out of history is not listed either.
  const hiddenDay = (key: string): boolean => { const d = days.find((x) => x.key === key); return input.historyFrom !== undefined && d !== undefined && items[d.last]!.end < input.historyFrom; };
  const weeks = input.weeks.filter((w) => !w.keys.every(hiddenDay)).map((w) => ({ week: w.week, monday: w.monday, open: w.keys.reduce((n, k) => n + (open.get(k) ?? 0), 0) }));
  const unplaced = queue.filter((q) => q.day === null && q.answered === null).length;
  return { computedAt: input.computedAt, timeZone: input.timeZone, items: queue, answers, weeks, unplaced, vehicles: input.vehicles.map((v) => ({ id: v.id, name: v.name })), gasTiles: input.gas?.waiting ?? [] };
}

/** The queue of the working DB and the vault; empty when the working DB was never written. */
export function readQueue(vault: Database, work: Database, now = Date.now()): QueueIndex {
  const items = readItems(work);
  const index = readWorkDays(vault, work, items, false);
  if (index.computedAt === 0) return { computedAt: 0, timeZone: index.timeZone, items: [], answers: [], weeks: [], vehicles: [], unplaced: 0, gasTiles: [] };
  const homes = outputOf<HomeResult>(work, 'home')?.homes ?? [];
  const vaultInputs = readVaultInputs(vault);
  const veh = vaultInputs.vehicles;
  const from = cutoffMs(vaultInputs); // STO-13 (i)
  const input = reportInput(vault, work, items);
  return buildQueue({
    // VEH-09 (design 0040): the interval items are computed here, from the report's own intervals
    computedAt: index.computedAt, timeZone: index.timeZone, items, others: [...otherReviews(work), ...intervalReviews(buildReport(input), input)],
    homeEvidence: homes.filter((h) => h.source === 'night_visits').flatMap((h) => h.evidence),
    days: index.days, weeks: index.weeks, stored: readAnswers(vault, [...WRITTEN, 'roads']), sources: readSourceNames(vault),
    vehicles: veh.vehicles, periods: veh.periods,
    ...(from === null ? {} : { historyFrom: from }),
    roads: new Set(roadSeqs(work, 0, items.length - 1)),
    applied: readAppliedSet(work),
    gas: readGas(vault, work, items, outputOf<GasStop[]>(work, 'gasStops') ?? [], now),
    fuel: fuelQuestions(vault, work, outputOf<FuelPayment[]>(work, 'fuelPayments') ?? []),
    registry: registryOf(work),
  });
}

/**
 * CAN-07 (d), STO-02: saving one of a stop's four answers deletes the others, so the stop has one. Returns the stored answers to delete:
 * those of the other kinds (and of its own kind under another key, a stop that moved a little) that belong to the same stop as a saved answer. "Personal stop" and "Waiting for the next order" share one key and replace each other.
 * An old "Leave as computed" of CAN-01, CAN-02 or CAN-05 at the stop goes too (CAN-07 g).
 */
export function stopExclusions(items: readonly Item[], stored: readonly StoredRow[], put: readonly { kind: AnswerKind; value: Record<string, unknown> }[]): { kind: AnswerKind; key: string }[] {
  const stopOf = stopFinder(items);
  const out = new Map<string, { kind: AnswerKind; key: string }>();
  // Each stored answer's stop is found once: a bulk approve can hold hundreds of answers (LOC-04).
  const own = put.some((p) => isStopAnswer(p.kind, p.value)) ? stored.filter((s) => isStopAnswer(s.kind, s.value as Record<string, unknown>) || (s.kind === 'kept' && STOP_RULES.has((s.value as KeptAnswer).rule))).map((s) => ({ s, stop: stopOf(s.kind, s.value as Record<string, unknown>) })) : [];
  for (const p of put) {
    if (!isStopAnswer(p.kind, p.value)) continue;
    const at = stopOf(p.kind, p.value);
    if (at < 0) continue;
    for (const { s, stop } of own) {
      if ((s.kind === p.kind && s.key === answerKey(p.kind, p.value as unknown as AnswerTypes[typeof p.kind])) || stop !== at) continue; // the same key is replaced by the save itself
      out.set(`${s.kind}/${s.key}`, { kind: s.kind, key: s.key });
    }
  }
  return [...out.values()];
}

const MAX_CHANGES = 5000;
/** A request larger than this is refused, so the vault and its export stay within the STO-06 import limit. */
const MAX_REQUEST_CHARS = 1_000_000;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * REV-05, REV-06, STO-02, STO-16: refuse a stale `computedAt` or a wrong shape and write nothing; otherwise delete
 * each `remove` and the answers a new one replaces (CLS-13, VEH-03 a), store each `put` in one vault transaction and run nothing. `newId` makes a label's id.
 */
export async function applyAnswer(
  vault: Database, work: Database, now: number, newId: () => string,
  req: { computedAt: unknown; put: unknown; remove: unknown },
): Promise<StorageStatus> {
  if (!Number.isSafeInteger(req.computedAt) || computedAt(work) !== req.computedAt) throw new Error(MSG_CHANGED);
  if (!Array.isArray(req.put) || !Array.isArray(req.remove) || req.put.length + req.remove.length > MAX_CHANGES
    || JSON.stringify([req.put, req.remove]).length > MAX_REQUEST_CHARS) throw new Error('Not a list of answers.');
  const written = (k: unknown): k is AnswerKind => typeof k === 'string' && (WRITTEN as readonly string[]).includes(k);
  const put = req.put.map((p: unknown): { kind: AnswerKind; value: Record<string, unknown> } => {
    if (!isObject(p) || !written(p.kind) || !isObject(p.value)) throw new Error('This answer is not one this screen can store.');
    const value = p.kind === 'labels' ? { ...p.value, id: newId() } : p.value; // LOC-01: the label's id is made here, outside core
    if (p.kind === 'labels' && String(value.name).length > MAX_NAME_CHARS) throw new Error('This answer has the wrong shape.');
    if (!SHAPES[p.kind](value)) throw new Error('This answer has the wrong shape.');
    return { kind: p.kind, value };
  });
  // CAN-07 (d), issue #458: "Cancelled order" on the last part of a drive only "Personal stop" cut is about the whole drive, whichever button gave it.
  if (put.some((p) => p.kind === 'categories' && p.value.category === 'cancelled_order')) {
    const now = readItems(work), stopOf = stopFinder(now);
    for (const p of put) {
      if (p.kind !== 'categories' || p.value.category !== 'cancelled_order') continue;
      const s = now[stopOf(p.kind, p.value)];
      if (s?.kind === 'stop' && s.cancels !== undefined) p.value = { ...p.value, ...s.cancels };
    }
  }
  // STO-02, VEN-07 (design 0055): a placed store must be named by a pickup on some current stop; the name is non-empty and bounded. Checked before any write.
  const placed = put.filter((p) => p.kind === 'venues').map((p) => (p.value as { store: string }).store);
  if (placed.length > 0) {
    const named = new Set(readItems(work).flatMap((it) => (it.kind === 'stop' ? it.events.filter((e) => e.kind === 'pickup').map((e) => storeOf(e.order)) : [])));
    if (placed.some((s) => s === '' || s.length > MAX_NAME_CHARS || !named.has(s))) throw new Error('This store is not on any stop now. Reload the list.');
  }
  // LOC-01 (issue #291): a home label replaces the stored home labels at its place. It keeps the newest one's id, so an Undo already on screen still finds it.
  const homes = put.filter((p) => p.kind === 'labels' && p.value.kind === 'home');
  const storedLabels = homes.length > 0 ? readAnswers(vault, ['labels']) : [];
  const replacedHomes = homes.flatMap((p) => {
    const same = sameHome(storedLabels, p.value as unknown as PlaceLabel);
    if (same.length > 0) p.value = { ...p.value, id: same[0]!.key };
    return same;
  });
  const replacedOpposites = opposites(readAnswers(vault, ['labels', 'notHome', 'flexMarks', 'kept']), put);
  const droves = replacedDroves(put.some((p) => p.value.drove !== undefined) ? readItems(work) : [], readAnswers(vault, ['kept']), put);
  // DIST-04 (D-110, design 0073): only a drive that asks just because of too few points can keep its distance unchecked, and only the one it has now.
  // As with a road answer, a new one replaces the older ones over the same time.
  const lows = put.filter((p) => p.kind === 'kept' && p.value.rule === 'DIST-04').map((p) => p.value as unknown as KeptAnswer);
  const replacedLows: StoredRow[] = [];
  if (lows.length > 0) {
    const idOf = (v: KeptAnswer): string => `${answerKey('kept', v)}/${v.meters}`;
    const offered = new Set(readItems(work).map(lowOffer).flatMap((o) => (o === null ? [] : [idOf(o.value as KeptAnswer)])));
    if (lows.some((v) => !offered.has(idOf(v)))) throw new Error('A distance question changed. Reload the list.');
    replacedLows.push(...readAnswers(vault, ['kept']).filter((s) => { const v = s.value as KeptAnswer; return v.rule === 'DIST-04' && lows.some((l) => l.start < v.end && l.end > v.start); }));
  }
  const remove = req.remove.map((r: unknown): { kind: AnswerKind; key: string } => {
    // DIST-09: a road answer is removed here (Undo) and only stored by acceptRoad (src/worker/road.ts).
    if (!isObject(r) || !(written(r.kind) || r.kind === 'roads') || typeof r.key !== 'string' || r.key.length > 1024) throw new Error('This answer is not one this screen can remove.');
    return { kind: r.kind, key: r.key };
  });
  // VEH-03 (a), design 0033, 5.5: an answer naming a vehicle puts that vehicle in use on the dates of the drives it covers.
  // Checked first, so a refusal writes nothing; written in the transaction below.
  const periodPuts: VehiclePeriod[] = [];
  const superseded: string[] = [];
  const inPlace = new Set<unknown>(); // issue #437: the puts that keep the save order of the answer they replace
  const tripPuts = put.filter((p) => p.kind === 'tripVehicles').map((p) => p.value as unknown as TripVehicleAnswer);
  if (tripPuts.length > 0) { // VEH-03 (a): a cap on the rows, so the vault stays within the import limit
    const rows = readAnswers(vault, ['tripVehicles']);
    const stored = new Set(rows.map((s) => s.key));
    const added = new Set(tripPuts.map((a) => answerKey('tripVehicles', a)).filter((k) => !stored.has(k)));
    if (stored.size + added.size > MAX_TRIP_VEHICLE_ANSWERS) throw new Error('Too many vehicle answers are stored. Undo some first.');
    // A new answer for one drive replaces the stored ones on it that hold no other trip (VEH-03 a), so an older one cannot come back when a
    // later run moves or splits the drive (issue #434). One that also covers another trip stays for it, even while that trip is no drive.
    const moves = readItems(work).filter((it): it is Trip => it.kind === 'trip' && it.mode !== 'walk');
    for (const a of tripPuts) {
      if (keepsPlace(a, moves)) inPlace.add(a);
      if (!moves.some((t) => t.start === a.start && t.end === a.end)) continue;
      const own = answerKey('tripVehicles', a);
      for (const s of rows) {
        const v = s.value as TripVehicleAnswer;
        if (s.key !== own && v.start < a.end && v.end > a.start && !moves.some((t) => (t.start !== a.start || t.end !== a.end) && holds(v, t))) superseded.push(s.key);
      }
    }
  }
  const gone = new Set([...remove.filter((r) => r.kind === 'tripVehicles').map((r) => r.key), ...superseded]);
  if (tripPuts.length > 0 || gone.size > 0) {
    const inputs = readVaultInputs(vault);
    const vehicles = inputs.vehicles.vehicles;
    for (const a of tripPuts) if (a.vehicle !== 'taxi' && a.vehicle !== 'other' && !vehicles.some((v) => v.id === a.vehicle)) throw new Error('This vehicle no longer exists.');
    // The answers as they stand before and after this save, in save order.
    const stored = readAnswers(vault, ['tripVehicles']).reverse();
    const before = validAnswers(stored.map((s) => s.value as TripVehicleAnswer), vehicles);
    const trips = readItems(work).filter((it): it is Trip => it.kind === 'trip');
    const after = validAnswers(tripPuts.reduce((all, a) => withAnswer(all, a, trips), stored.filter((s) => !gone.has(s.key)).map((s) => s.value as TripVehicleAnswer)), vehicles);
    // The drives that now follow an answer naming a vehicle, by answer: a new one, or an older wider one after an Undo. A drive that
    // keeps its own answer adds no date (D-107 (8)).
    const follows = new Map<TripVehicleAnswer, Trip[]>();
    // VEH-01: the only car is in use on every date already; a period would end that and take the car off all other dates.
    const one = onlyCar(vehiclesOf(vehicles), inputs.vehicles.periods) !== null;
    for (const t of one ? [] : trips) {
      if (!isVehicleTrip(t)) continue;
      const a = answerFor(after, t);
      if (a === undefined || a.vehicle === 'taxi' || a.vehicle === 'other' || (!tripPuts.includes(a) && answerFor(before, t) === a)) continue;
      follows.set(a, [...(follows.get(a) ?? []), t]);
    }
    const periods = [...inputs.vehicles.periods];
    for (const [a, on] of follows) {
      const changed = extendPeriods(a.vehicle, answerDates(on, a, inputs.timeZone), periods, newId);
      for (const p of changed) {
        const bad = checkRange(p, vehicles); // the setup write check
        if (bad !== null) throw new Error(bad);
        const at = periods.findIndex((x) => x.id === p.id);
        if (at >= 0) periods[at] = p; else periods.push(p);
        periodPuts.push(p);
      }
    }
  }
  // REV-07 Keep: an answer equal to the stored one of its key but for added kept facts is updated in place, so it keeps its
  // save order (VEH-03 a) and replaces no other answer (CLS-13). Decided before any delete of this request.
  const storedNow = new Map(readAnswers(vault, ['categories', 'drives', 'tripVehicles']).map((r) => [`${r.kind}/${r.key}`, r.value as Record<string, unknown>]));
  const removed = new Set(remove.map((r) => `${r.kind}/${r.key}`));
  const isKeep = (p: { kind: AnswerKind; value: Record<string, unknown> }): boolean => {
    const field = p.kind === 'categories' ? 'category' : p.kind === 'drives' ? 'answer' : p.kind === 'tripVehicles' ? 'vehicle' : null;
    if (field === null || p.value.keptFacts === undefined) return false;
    const id = `${p.kind}/${answerKey(p.kind, p.value as unknown as AnswerTypes[typeof p.kind])}`;
    return !removed.has(id) && storedNow.get(id)?.[field] === p.value[field];
  };
  const keeps = new Set(put.filter(isKeep));
  // VEH-09 (design 0040, 5.4): an answer is stored only while its vehicle has two readings in a row at both times. A reading
  // edit does not change `computedAt`, so the stale check above cannot catch it; checked first, so a refusal writes nothing.
  // D-63, security L2: checked against the current intervals: the pair is an interval, in review or already answered under the
  // same key (so changing an answer works), and "computed" only below ratio 0.75.
  const ivPuts = put.filter((p) => p.kind === 'odometerIntervals').map((p) => p.value as unknown as IntervalAnswer);
  if (ivPuts.length > 0) {
    const current = buildReport(reportInput(vault, work, readItems(work))).intervals;
    const answered = new Set(readAnswers(vault, ['odometerIntervals']).map((r) => r.key));
    for (const a of ivPuts) {
      const iv = current.find((x) => x.vehicle === a.vehicle && x.from.at === a.from && x.to.at === a.to);
      const ok = iv !== undefined && (iv.inReview || answered.has(answerKey('odometerIntervals', a))) && (a.answer !== 'computed' || lowRatio(iv));
      if (!ok) throw new Error('These odometer readings changed. Reload the list.');
    }
  }
  // CAN-07 (d), STO-02: a stop has one of its four answers; the stored others go in the same transaction.
  const stopRows = put.some((p) => p.kind === 'kept' || isStopAnswer(p.kind, p.value)) ? readAnswers(vault, ['categories', 'gas', 'kept']) : [];
  const exclusive = [...(put.some((p) => isStopAnswer(p.kind, p.value)) ? stopExclusions(readItems(work), stopRows, put) : []), ...gasExclusions(stopRows, put)];
  vault.transaction(() => {
    for (const p of periodPuts) putAnswer(vault, 'vehiclePeriods', p); // VEH-02: no overlap question; VEH-03 d asks about that date's other drives
    for (const key of superseded) deleteAnswer(vault, 'tripVehicles', key); // VEH-03 (a)
    for (const r of [...remove, ...exclusive, ...replacedHomes, ...replacedOpposites, ...droves, ...replacedLows]) deleteAnswer(vault, r.kind, r.key);
    // CLS-13: all deletes run before any put.
    const cats = put.filter((p) => p.kind === 'categories' && !keeps.has(p)).map((p) => p.value as unknown as { start: number; end: number });
    if (cats.length > 0) for (const s of replacedCategories(readAnswers(vault, ['categories']), readItems(work), cats)) deleteAnswer(vault, 'categories', s.key);
    for (const p of put) {
      if ((keeps.has(p) || inPlace.has(p.value)) && updateAnswer(vault, p.kind, p.value as unknown as AnswerTypes[typeof p.kind])) continue;
      putAnswer(vault, p.kind, p.value as unknown as AnswerTypes[typeof p.kind]);
    }
  });
  // STO-16: no run here; the answers are pending until a batched run applies them (the worker's timer, leaving the day, "Apply now").
  return readStatus(vault, work);
}

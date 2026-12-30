// The whole pipeline in one call (design 0016): parsed files in, classified timeline out.
// Pure: no DOM, storage, clock or randomness. The order of steps is fixed by designs 0011, 0013 and 0015.
import { answerRows, type AnswerRow } from './answer-rows';
import type { PickedVenue } from './candidates';
import { mergeCard, type CardFile } from './card';
import { lowerBound, upperBound, classify, flexBlocks, personalBreaks, type CategoryAnswer, type FlexBlock } from './classify';
import { clockReviews, mergeDashcam, type ClockAnswer, type DashcamFacts, type DashcamFile } from './dashcam';
import { mergeDoorDash, orderEventTimes, type DoorDashFile } from './doordash';
import type { MapInput } from './distance';
import type { LatLng } from './geo';
import { fuelPayments, type FuelPayment } from './fuel';
import { mergeGpay, type GpayFile } from './gpay';
import { mergeSms, offerMarkers, pairOffers, placeOffers, type DoorDashText, type Offer, type OfferMarker, type SmsFile } from './sms';
import { findHome, knownPlaces, type GasYes, type HomeResult, type PlaceLabel } from './places';
import { buildSessions, type Session } from './sessions';
import type { PreservedFacts } from './history';
import { applyKeptDistances, applyRoadAnswers, type KeptCloses, type RoadAnswer } from './road';
import { DROVE_RULES, isDroveRule, lostDenials, type Drove, type DroveAnswer } from './drove';
import { keptKeyMatches, type NoStop } from './segment-google';
import { buildTimeline, findRuns, type DriveAnswer, type HaltAnswer, type Item, type Review, type Timeline } from './segment';
import { assignParts, assignVehicles, partOnly, piecesOf, restateBulk, vehicleGate, type TripVehicleAnswer, type VehicleInput } from './vehicles';
import { mergeTimelines, positionDays, type DayRange, type StretchAnswer, type TimelineFacts, type TimelineFile, type TimeRange } from './timeline';
import type { ManualVenue } from './venues';

/**
 * STO-03: goes up in every change that can change the pipeline's output for some input, or the working DB's
 * tables; the stored working DB is then rebuilt at the next start.
 */
export const PIPELINE_VERSION = 80;

/** The vault's answers; all empty in golden runs. */
export interface PipelineAnswers {
  clock: readonly ClockAnswer[]; stretches: readonly StretchAnswer[]; notHome: readonly LatLng[];
  drives: readonly DriveAnswer[]; halts: readonly HaltAnswer[]; venues: readonly ManualVenue[];
  gas: readonly GasYes[]; categories: readonly CategoryAnswer[]; kept: readonly KeptAnswer[];
  /** VEH-03 (a): save order, latest last. */
  tripVehicles: readonly TripVehicleAnswer[];
  /** DIST-09: the road distances the user accepted, save order. */
  roads: readonly RoadAnswer[];
}
/** REV-08: the rules whose review item "Leave as computed", or "OK" on a statement (D-107 (4)), closes (FLX-02: "No, not a Flex block"; CAN-07: "Personal stop", design 0050; LOC-04: "Not a gas station", design 0062, and LOC-07: "No" to a gas station stop, design 0065, which only the queue reads; SEG-03, SEG-06, SEG-09: "did you drive?", design 0071, which only the timeline build reads; DIST-04: the app's distance kept without a road check, designs 0073 and 0079). */
export const KEPT_RULES = [...DROVE_RULES, 'EVT-02', 'EVT-06', 'EVT-07', 'CAN-01', 'CAN-02', 'CAN-05', 'VEN-04', 'SEG-05', 'SEG-07', 'SEG-08', 'SRC-06', 'FLX-02', 'CAN-07', 'LOC-04', 'LOC-07', 'LOC-08', 'DIST-04'] as const;
/** `noStop` (design 0048), `waiting` (design 0050): "No, it was one drive", only with rule SEG-07 or SEG-08 (design 0071) and a position; that rule does not make the stop. */
export interface KeptAnswer extends TimeRange { rule: (typeof KEPT_RULES)[number]; position?: LatLng; /** The kept distance (design 0073): always on DIST-04, and only there. */ meters?: number; /** The distance questions open when a distance from the road map was kept (DIST-12, design 0079): only on DIST-04, absent when the distance was not the map's. */ closes?: KeptCloses[]; /** "I don't know", only on LOC-08 (design 0075). */ unsure?: true; noStop?: true; /** "Did you drive?" (design 0071): always on SEG-03, SEG-06 and SEG-09, with a position, and only there. */ drove?: Drove; /** CAN-07 (design 0050 Q2 b): "Waiting for the next order", a CAN-07 answer with a position; it replaces "Personal stop" of the same key. */ waiting?: true; /** CAN-07 (h), design 0082: only on "Personal stop": whether it split the dash when it was given; absent on older answers. */ split?: boolean; /** CAN-07 (g): "Cancelled order" at a stop no drive leads into; as `waiting`, and never with it. */ cancelled?: true; /** CAN-07 (d), VEN-06 (design 0063): only with rule CAN-07. */ venue?: PickedVenue }
export const NO_ANSWERS: PipelineAnswers = {
  clock: [], stretches: [], notHome: [], drives: [], halts: [], venues: [], gas: [], categories: [], kept: [], tripVehicles: [], roads: [],
};
export interface PipelineInput {
  /** Import order, oldest first (SRC-07). */
  timeline: readonly TimelineFile[];
  doordash: readonly DoorDashFile[];
  dashcam: readonly DashcamFile[];
  /** SRC-09: DoorDash's texts, read by readSmsFile; [] when there are none. */
  sms: readonly SmsFile[];
  /** SRC-13, SRC-14: card statements and Google Pay activity; absent means none (golden runs carry none). */
  card?: readonly CardFile[];
  gpay?: readonly GpayFile[];
  /** `vehicles`: VEH-01 to VEH-04; absent or empty means the assumed car alone (VEH-01; golden runs). */
  given: { timeZone: string; labels: readonly PlaceLabel[]; flexMarks: readonly TimeRange[]; vehicles?: VehicleInput; /** STO-13: what stands for removed history; null or absent when none was removed. */ preserved?: PreservedFacts | null };
  answers: PipelineAnswers;
  /** DIST-12: the road map; absent (golden runs) every distance is as without it. */
  map?: MapInput;
}
export interface PipelineResult {
  /** Classified; SEG-01 holds. */
  items: Item[];
  timeline: Omit<Timeline, 'items'>;
  home: HomeResult; sessions: Session[]; blocks: FlexBlock[];
  dashcam: DashcamFacts; facts: TimelineFacts;
  /** STO-10 (D-57): the local dates the kept raw positions cover, for the import summary. */
  positionDays: DayRange[];
  /** EVT-08, CAN-06: paired offers, the information texts and their map markers. */
  offers: Offer[]; info: DoorDashText[]; markers: OfferMarker[];
  /** VEH-04 b: the bulk review items (no carrier trip). */
  vehicleReviews: Review[];
  /** LOC-07: the fuel taps, with where each lies and its statement row. */
  fuelPayments: FuelPayment[];
  /** REV-05 (design 0066): the row each SEG-12 and SRC-07 answer is shown on. */
  answerRows: AnswerRow[];
  /** SRC-06 (e): one item per dashcam clock period in review (design 0039). */
  clockReviews: Review[];
  /** DIST-09: stale road answers over no drive trip (shown on the day), and answers the dashcam made obsolete (the vault deletes them). */
  roadReviews: Review[]; obsoleteRoads: RoadAnswer[];
}

/** REV-08: a `kept` answer matches an item of its rule by start and end within 2 min and position within 200 m. */
export const keptMatches = (k: KeptAnswer, r: Pick<Review, 'rule' | 'key'>): boolean =>
  k.rule === r.rule && keptKeyMatches(k, r.key);

/** REV-08: whether a review of a rule in KEPT_RULES is closed by a `kept` answer; no other rule is ever resolved. */
export const isKept = (r: Review, kept: readonly KeptAnswer[]): boolean =>
  // CAN-07: classify reads its own answers (the window decides what they do); an item still open means the answer did nothing, so this step never closes it.
  // DIST-04: applyKeptDistances also compares the distance.
  r.clock === undefined && r.rule !== 'CAN-07' && r.rule !== 'DIST-04' && (KEPT_RULES as readonly string[]).includes(r.rule) && kept.some((k) => keptMatches(k, r));

/**
 * SRC-06 (c), D-54: step 2 of the pipeline alone. Path points and raw positions vote alike; a point held by several files
 * (same time, lat, lng) votes once, the first in import order. Planning a history removal needs the periods without a full run (issue #267).
 */
export function dashcamOf(input: { timeline: readonly TimelineFile[]; dashcam: readonly DashcamFile[]; clock: readonly ClockAnswer[]; preserved: PreservedFacts | null }): DashcamFacts {
  const seen = new Set<string>();
  const points = input.timeline.flatMap((f) => [...f.points, ...f.positions]).filter((p) => {
    const key = `${p.time}|${p.lat}|${p.lng}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.time - b.time);
  return mergeDashcam(input.dashcam, points, input.clock, input.preserved?.clocks);
}

export function runPipeline(input: PipelineInput): PipelineResult {
  const { given } = input;
  // REV-08: "No, it was one drive" goes to SEG-07 (design 0048) and SEG-08, "did you drive?" to SEG-03, SEG-06 and SEG-09 (design 0071); the last step reads the others.
  const noStops: NoStop[] = input.answers.kept.flatMap((k) => ((k.rule === 'SEG-07' || k.rule === 'SEG-08') && k.noStop && k.position ? [{ rule: k.rule, start: k.start, end: k.end, position: k.position }] : []));
  const drove: DroveAnswer[] = input.answers.kept.flatMap((k) => (isDroveRule(k.rule) && k.drove && k.position ? [{ rule: k.rule, start: k.start, end: k.end, position: k.position, drove: k.drove }] : []));
  const answers = { ...input.answers, kept: input.answers.kept.filter((k) => !k.noStop && !isDroveRule(k.rule)) };
  // 1. DoorDash orders.
  const orders = mergeDoorDash(input.doordash);
  const eventTimes = orderEventTimes(orders);
  // 2. Dashcam periods against the Timeline points of every file, in time order (SRC-06).
  const preserved = given.preserved ?? null;
  const dashcam = dashcamOf({ timeline: input.timeline, dashcam: input.dashcam, clock: answers.clock, preserved });
  // 3-4. Timeline facts, cross-checked with order events and dashcam runs (SRC-07).
  const runs0 = findRuns(dashcam.periods, [], eventTimes);
  const facts = mergeTimelines(input.timeline, { orderEventTimes: eventTimes, dashcamRuns: runs0 }, answers.stretches);
  // 5. Homes and known places (LOC-01).
  // STO-13: one partition: visits before the seam come from the preserved facts, from the seam on from this run.
  const visits = preserved === null ? facts.visits : [...preserved.visits, ...facts.visits.filter((v) => v.start >= preserved.at)];
  const home = findHome(visits, given.labels, answers.notHome, given.timeZone, preserved?.at ?? null);
  const places = knownPlaces(home.homes, given.labels);
  // 6. SES-01 spans, which SEG-05 reads.
  const spans = buildSessions(orders, [], places, []).map((s) => ({ start: s.start, end: s.end }));
  // 6a. DoorDash's texts: pair offers with orders.
  const { offers, info } = pairOffers(orders, mergeSms(input.sms));
  // 7. The timeline (SEG-01 to SEG-14, EVT, VEN, DIST).
  const { items: builtItems, ...rest } = buildTimeline({
    timeZone: given.timeZone,
    periods: dashcam.periods, facts, orders, sessions: spans, places,
    // LOC-07 step 10: the gas station stops the user added at a fuel payment inside a drive.
    answers: { drives: answers.drives, halts: answers.halts, noStops, drove, taps: answers.gas.flatMap((g) => (g.tap ? [{ time: g.start, position: g.position }] : [])), roads: answers.roads }, venues: answers.venues, offerTimes: offers.map((o) => o.text.time),
    seg12Asks: vehicleGate(given.vehicles, given.timeZone), // SEG-12 (a): ask only on dates a vehicle was in use
    preserved: preserved === null ? null : { at: preserved.at, pickups: preserved.pickups },
    ...(input.map ? { map: input.map } : {}),
  });
  // EVT-08, CLS-13 (issue #487): each drive names the offers inside it, paired or not, so an answer about a part is told from one about the whole drive.
  const offered = [...offers.map((o) => o.text), ...info.filter((x) => x.kind === 'offer')].map((x) => x.time).sort((a, b) => a - b);
  const timelineItems = builtItems.map((it): Item => {
    const inside = it.kind === 'trip' && it.mode === 'drive' ? offered.slice(upperBound(offered, it.start), lowerBound(offered, it.end)) : [];
    return inside.length === 0 ? it : { ...it, offerTimes: inside } as Item;
  });
  // 8. Flex blocks and the full sessions (SES-02 to SES-04).
  const blocks = flexBlocks(timelineItems, given.flexMarks);
  // 8a. VEH-02 to VEH-04: the vehicle of each drive trip; after the blocks, which VEH-04 reads, before SES-02 and classify.
  const vehiclesFor = (on: Item[], tripAnswers: readonly TripVehicleAnswer[]) =>
    assignVehicles(on, given.vehicles, { timeZone: given.timeZone, orderTimes: eventTimes, blocks, dashcam: dashcam.periods }, tripAnswers);
  const whole = vehiclesFor(timelineItems, answers.tripVehicles);
  // 8b. The offer points of the paired offers (EVT-08); sessions never read them.
  const dist = { facts, periods: dashcam.periods, dashcamTime: rest.dashcamTime, silences: rest.silences };
  // The offer points, the vehicles of split drives and the accepted road distances: the final drives of a run with these sessions.
  const finish = (sessions: Session[]) => {
    const placeOn = (items: Item[]) => placeOffers({ items, orders, sessions, places, blocks, offers, ctx: dist, answers: { categories: answers.categories, drives: answers.drives, roads: answers.roads } });
    // VEH-03 (a), EVT-08 (issue #436): an answer that starts or ends inside a drive may be about one part of its split, so nothing may
    // decide that drive before the split: the offers are first placed on it as built. Where that splits no drive, the answers apply to the whole one.
    const partly = new Set<Item>(timelineItems.filter((it) => it.kind === 'trip' && it.mode === 'drive' && answers.tripVehicles.some((a) => partOnly(a, it))));
    const without = (drives: ReadonlySet<Item>) => placeOn(whole.items.map((it, i) => (drives.has(timelineItems[i]!) ? timelineItems[i]! : it)));
    const trial = partly.size === 0 ? [] : piecesOf(without(partly).items, timelineItems);
    const split = new Set(timelineItems.filter((it, i) => partly.has(it) && trial[i]!.length > 1));
    const placed = split.size === 0 ? placeOn(whole.items) : without(split);
    // The vehicles are set again with those drives in parts. The parts of any other drive keep what the whole drive got (D-45 (3)).
    const pieces = piecesOf(placed.items, timelineItems);
    const { items: built, reviews: vehicleReviews } = split.size === 0 ? { items: placed.items, reviews: whole.reviews }
      : assignParts(timelineItems, pieces, split, (on) => vehiclesFor(on, answers.tripVehicles));
    // 8c. DIST-09: the road distances the user accepted, on the trips they still fit; after EVT-08, so a part's answer meets that part
    // (the day's road plans are built from the same final items), and EVT-08 never splits a trip an answer fits whole.
    return { sessions, blocks: placed.blocks, vehicleReviews, roads: applyRoadAnswers(built, answers.roads, facts, dashcam.periods) };
  };
  // 8d. CAN-07 (b), (e), SES-02 (issue #455): the windows and the long personal stops that break the orders at their arrival are decided once,
  // on the final distances of the run without splits, the one that shows the question. With a split, 8b and 8c run again on the split sessions.
  const stopAnswers = answers.kept.filter((k) => k.rule === 'CAN-07');
  const unsplit = finish(buildSessions(orders, whole.items, places, blocks));
  const splits = personalBreaks({ registry: rest.registry, items: unsplit.roads.items, orders, places, blocks: unsplit.blocks, gas: answers.gas, categories: answers.categories, kept: stopAnswers, sessions: unsplit.sessions });
  const { sessions, blocks: finalBlocks, vehicleReviews, roads } = splits.breaks.length === 0 ? unsplit : finish(buildSessions(orders, whole.items, places, blocks, splits.breaks));
  // 9. Categories and review items (CLS, FLX, CAN, REV).
  const classified = classify({
    timeZone: given.timeZone,
    items: roads.items, orders, sessions, places, registry: rest.registry, blocks: finalBlocks, gas: answers.gas,
    answers: answers.categories, points: { facts, periods: dashcam.periods }, info, offers, kept: stopAnswers, splits,
  });
  // 10. REV-08: the last step. Closed items leave; their stop or trip keeps its values and says why. Nothing after reads reviews.
  const closing = applyKeptDistances(classified, answers.kept).map((it): Item => {
    const gone = it.reviews.filter((r) => isKept(r, answers.kept));
    if (gone.length === 0) return it;
    // REV-08 (design 0052): the carrier keeps the closed items' rule and key, so the day view can show the answer on its row.
    return { ...it, reviews: it.reviews.filter((r) => !gone.includes(r)), closed: [...(it.closed ?? []), ...gone.map((r) => ({ rule: r.rule, key: r.key }))],
      evidence: [...it.evidence, ...gone.map((r) => ({ rule: 'REV-08', note: `left as computed by your answer (${r.rule})` }))] };
  });
  // Design 0071 (5.4): a movement the user denied that is a drive now asks; on the final drives and vehicles.
  const items = lostDenials(closing, drove, given.timeZone);
  // 11. LOC-07 and the answers' rows (REV-05): read from the final timeline; they change no item.
  const fuel = fuelPayments(items, mergeGpay(input.gpay ?? []), mergeCard(input.card ?? []), orders, given.timeZone);
  return { items, fuelPayments: fuel, answerRows: answerRows(items, facts.activities, answers.drives, facts.stretches), timeline: rest, home, sessions, blocks: finalBlocks, dashcam, facts,
    positionDays: positionDays(facts.positions, given.timeZone), offers, info, markers: offerMarkers(items, offers, info, dist), vehicleReviews: restateBulk(vehicleReviews, items, given.vehicles, given.timeZone), clockReviews: clockReviews(dashcam, given.timeZone),
    roadReviews: roads.reviews, obsoleteRoads: roads.obsolete };
}

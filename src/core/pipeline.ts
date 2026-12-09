// The whole pipeline in one call (design 0016): parsed files in, classified timeline out.
// Pure: no DOM, storage, clock or randomness. The order of steps is fixed by designs 0011, 0013 and 0015.
import { classify, flexBlocks, type CategoryAnswer, type FlexBlock } from './classify';
import { mergeDashcam, type ClockAnswer, type DashcamFacts, type DashcamFile } from './dashcam';
import { mergeDoorDash, orderEventTimes, type DoorDashFile } from './doordash';
import type { LatLng } from './geo';
import { findHome, knownPlaces, type GasYes, type HomeResult, type PlaceLabel } from './places';
import { buildSessions, type Session } from './sessions';
import { buildTimeline, findRuns, type DriveAnswer, type HaltAnswer, type Item, type Timeline } from './segment';
import { mergeTimelines, type StretchAnswer, type TimelineFacts, type TimelineFile, type TimeRange } from './timeline';
import type { ManualVenue } from './venues';

/** The vault's answers; all empty in golden runs. */
export interface PipelineAnswers {
  clock: readonly ClockAnswer[]; stretches: readonly StretchAnswer[]; notHome: readonly LatLng[];
  drives: readonly DriveAnswer[]; halts: readonly HaltAnswer[]; venues: readonly ManualVenue[];
  gas: readonly GasYes[]; categories: readonly CategoryAnswer[];
}
export const NO_ANSWERS: PipelineAnswers = {
  clock: [], stretches: [], notHome: [], drives: [], halts: [], venues: [], gas: [], categories: [],
};
export interface PipelineInput {
  /** Import order, oldest first (SRC-07). */
  timeline: readonly TimelineFile[];
  doordash: readonly DoorDashFile[];
  dashcam: readonly DashcamFile[];
  given: { timeZone: string; labels: readonly PlaceLabel[]; flexMarks: readonly TimeRange[] };
  answers: PipelineAnswers;
}
export interface PipelineResult {
  /** Classified; SEG-01 holds. */
  items: Item[];
  timeline: Omit<Timeline, 'items'>;
  home: HomeResult; sessions: Session[]; blocks: FlexBlock[];
  dashcam: DashcamFacts; facts: TimelineFacts;
}

export function runPipeline(input: PipelineInput): PipelineResult {
  const { given, answers } = input;
  // 1. DoorDash orders.
  const orders = mergeDoorDash(input.doordash);
  const eventTimes = orderEventTimes(orders);
  // 2. Dashcam periods against the Timeline points of every file, in time order (SRC-06).
  const points = input.timeline.flatMap((f) => f.points).sort((a, b) => a.time - b.time);
  const dashcam = mergeDashcam(input.dashcam, points, answers.clock);
  // 3-4. Timeline facts, cross-checked with order events and dashcam runs (SRC-07).
  const runs0 = findRuns(dashcam.periods, [], eventTimes);
  const facts = mergeTimelines(input.timeline, { orderEventTimes: eventTimes, dashcamRuns: runs0 }, answers.stretches);
  // 5. Homes and known places (LOC-01).
  const home = findHome(facts.visits, given.labels, answers.notHome, given.timeZone);
  const places = knownPlaces(home.homes, given.labels);
  // 6. SES-01 spans, which SEG-05 reads.
  const spans = buildSessions(orders, [], places, []).map((s) => ({ start: s.start, end: s.end }));
  // 7. The timeline (SEG-01 to SEG-14, EVT, VEN, DIST).
  const { items: built, ...rest } = buildTimeline({
    periods: dashcam.periods, facts, orders, sessions: spans, places,
    answers: { drives: answers.drives, halts: answers.halts }, venues: answers.venues,
  });
  // 8. Flex blocks and the full sessions (SES-02 to SES-04).
  const blocks = flexBlocks(built, given.flexMarks);
  const sessions = buildSessions(orders, built, places, blocks);
  // 9. Categories and review items (CLS, FLX, CAN, REV).
  const items = classify({
    items: built, orders, sessions, places, registry: rest.registry, blocks, gas: answers.gas,
    answers: answers.categories, points: { facts, periods: dashcam.periods },
  });
  return { items, timeline: rest, home, sessions, blocks, dashcam, facts };
}

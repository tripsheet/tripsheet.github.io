// DIST-09 (design 0004, 5.4): the lines of the Road distance result panel. Pure, so Node tests run it.
import { keepDistance, useRoad } from '../core/answer-words';
import { distanceText } from '../core/geo';
import type { RoadPlan, RoadResult } from '../core/road';

/** Design 0072: said after a failed road check on an item that asks about the distance. */
export const STAYS_OPEN = 'This question stays open, and the drive stays out of the IRS log.';
/** The panel's two buttons; without an open question about the distance there is nothing to keep, so the second only closes the panel. */
export const roadButtons = (plan: RoadPlan, r: { meters: number }, asked: boolean): { use: string; keep: string } =>
  ({ use: useRoad(r.meters), keep: asked ? keepDistance(plan.current.meters) : 'Close, change nothing' });

/** The panel's lines, from the plan and the reading of the answer. */
export function roadLines(plan: RoadPlan, r: Extract<RoadResult, { ok: true }>): string[] {
  const diff = r.meters - plan.current.meters;
  const pct = plan.current.meters > 0 ? ` (${diff >= 0 ? '+' : ''}${(diff / plan.current.meters * 100).toFixed(1)}%)` : '';
  // DIST-09 (issue #269): M counts recorded points only; the stops and fixes sent as anchors are left out.
  const recorded = plan.coordinates - new Set(plan.pieces.flatMap((p) => [p.first, p.last])).size;
  const ignoredText = recorded > 0 ? `${r.ignored} of ${recorded} points ignored as off the road` : 'matched on the stops alone';
  const lines = [
    `Current distance: ${distanceText(plan.current.meters)} (${plan.current.rules.join(', ') || 'no rule'})`,
    `Road distance: ${distanceText(r.meters)}`,
    `Difference: ${diff >= 0 ? '+' : '-'}${distanceText(Math.abs(diff))}${pct}`,
    `Matcher confidence: ${r.confidence.toFixed(2)} (lowest of the routed parts); ${ignoredText}`,
  ];
  if (plan.gaps.length > 0) lines.push(`Only the ${plan.gaps.length === 1 ? 'part' : `${plan.gaps.length} parts`} without dashcam was routed; the dashcam track stays.`);
  if (r.empty > 0) lines.push(r.empty === plan.pieces.length ? 'No recorded points in this trip: this is the shortest road route between the stops.' : 'Some parts have no recorded points: they follow the shortest road route.');
  return lines;
}


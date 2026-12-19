// DIST-09 (design 0004, 5.4): the lines of the Road distance result panel. Pure, so Node tests run it.
import type { RoadPlan, RoadResult } from '../core/road';

const miles = (m: number): string => (m / 1609.344).toFixed(1);

/** The panel's lines, from the plan and the reading of the answer. */
export function roadLines(plan: RoadPlan, r: Extract<RoadResult, { ok: true }>): string[] {
  const diff = r.meters - plan.current.meters;
  const pct = plan.current.meters > 0 ? ` (${diff >= 0 ? '+' : ''}${(diff / plan.current.meters * 100).toFixed(1)}%)` : '';
  // DIST-09 (issue #269): M counts recorded points only; the stops and fixes sent as anchors are left out.
  const recorded = plan.coordinates - new Set(plan.pieces.flatMap((p) => [p.first, p.last])).size;
  const ignoredText = recorded > 0 ? `${r.ignored} of ${recorded} points ignored as off the road` : 'matched on the stops alone';
  const lines = [
    `Current distance: ${miles(plan.current.meters)} mi (${plan.current.rules.join(', ') || 'no rule'})`,
    `Road distance: ${miles(r.meters)} mi`,
    `Difference: ${diff >= 0 ? '+' : ''}${miles(diff)} mi${pct}`,
    `Matcher confidence: ${r.confidence.toFixed(2)} (lowest of the routed parts); ${ignoredText}`,
  ];
  if (plan.gaps.length > 0) lines.push(`Only the ${plan.gaps.length === 1 ? 'part' : `${plan.gaps.length} parts`} without dashcam was routed; the dashcam track stays.`);
  if (r.empty > 0) lines.push(r.empty === plan.pieces.length ? 'No recorded points in this trip: this is the shortest road route between the stops.' : 'Some parts have no recorded points: they follow the shortest road route.');
  return lines;
}


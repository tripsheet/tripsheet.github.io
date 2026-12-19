import { describe, expect, it } from 'vitest';
import type { RoadPlan } from '../../src/core/road';
import { roadLines } from '../../src/app/roadText';

const plan = { current: { meters: 16_093.44, rules: ['DIST-01'] }, gaps: [], pieces: [{}] } as unknown as RoadPlan;

describe('DIST-09 result panel lines', () => {
  it('current, routed, difference in miles and percent, confidence and ignored points', () => {
    expect(roadLines(plan, { ok: true, meters: 17_702.784, confidence: 0.83, sent: 40, ignored: 3, empty: 0, routes: [] })).toEqual([
      'Current distance: 10.0 mi (DIST-01)', 'Road distance: 11.0 mi', 'Difference: +1.0 mi (+10.0%)',
      'Matcher confidence: 0.83 (lowest of the routed parts); 3 of 40 points ignored as off the road',
    ]);
  });
  it('a shorter road distance shows a negative difference; a trip with no points says it is the shortest route', () => {
    const lines = roadLines(plan, { ok: true, meters: 14_484.096, confidence: 1, sent: 2, ignored: 0, empty: 1, routes: [] });
    expect(lines[2]).toBe('Difference: -1.0 mi (-10.0%)');
    expect(lines.at(-1)).toMatch(/shortest road route between the stops/);
  });
});

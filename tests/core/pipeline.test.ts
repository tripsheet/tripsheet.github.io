import { describe, expect, it } from 'vitest';
import { parseDoorDash } from '../../src/core/doordash';
import { NO_ANSWERS, runPipeline, type PipelineInput } from '../../src/core/pipeline';
import { checkTimeline } from '../../src/core/segment';
import { parseTimeline } from '../../src/core/timeline';
import orders from '../fixtures/synthetic/SRC-03-normal.csv?raw';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';

const given = { timeZone: 'UTC', labels: [], flexMarks: [] };
const base: PipelineInput = { timeline: [], doordash: [], dashcam: [], given, answers: NO_ANSWERS };

describe('runPipeline (design 0016)', () => {
  it('runs the raw synthetic files: SEG-01 holds and every drive trip has a distance and a category', () => {
    const t = parseTimeline('in1', day);
    const d = parseDoorDash('in2', orders);
    if (!t.ok || !d.ok) throw new Error('fixture does not parse');
    const r = runPipeline({ ...base, timeline: [t.file], doordash: [d.file] });
    expect(r.items.length).toBeGreaterThan(0);
    expect(checkTimeline(r.items)).toEqual([]);
    const drives = r.items.filter((i) => i.kind === 'trip' && i.mode === 'drive');
    expect(drives.length).toBeGreaterThan(0);
    for (const t of drives) {
      if (t.kind !== 'trip') continue;
      expect(t.distance).not.toBeNull();
      expect(t.category).not.toBeNull();
    }
  });

  it('empty inputs give an empty result and do not throw', () => {
    const r = runPipeline(base);
    expect(r.items).toEqual([]);
    expect(r.sessions).toEqual([]);
    expect(r.blocks).toEqual([]);
    expect(r.dashcam.periods).toEqual([]);
  });
});

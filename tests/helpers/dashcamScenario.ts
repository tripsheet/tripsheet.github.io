// Expands a small scenario (invented places and times) into dashcam file text and Timeline points.
// A car drives a straight line north at 15 m/s, one fix per second; each segment has its own lane (longitude).
import type { TimedPoint } from '../../src/core/track';

const SPEED_MPS = 15;
const METERS_PER_DEG = 111_195;
const LANE_DEG = 0.5;
const SPIKE_DEG = 0.02; // about 2 km east
const TWO_YEARS_S = 63_072_000;
const VOTE_EVERY = 20; // SRC-06 c

export interface Spike { at: number; timelineOffsetSec?: number }
export interface Segment {
  utc: string;                // true start time
  seconds: number;            // fixes, one per second
  offsetSec: number;          // true Timeline time minus camera epoch
  clipOffsetSec?: number;     // true time minus the video clock (default 5 h)
  file?: number;              // which dashcam file the segment goes to (default 0)
  lane?: number;              // longitude lane (default: the segment's index)
  startMeters?: number;       // along-track start (a file that continues the previous one)
  continues?: boolean;        // first fix directly follows the previous segment's last
  // Timeline points: every second on the path (default), none, only the first N seconds, or exact votes at
  // the voting fixes (the segment's position in the stream must be as listed in the scenario).
  timeline?: boolean | number | { votes: { offsetSec: number; count: number }[] };
  glitches?: number;          // fixes dated two years ahead, evenly spread
  spikes?: Spike[];           // fix index put 2 km off the path
}
export interface Scenario { segments: Segment[] }
export interface Expanded {
  files: string[];
  timeline: TimedPoint[];
  truth: { firstEpoch: number; lastEpoch: number; offsetMs: number }[];
}

const r6 = (x: number): number => Number(x.toFixed(6));
const two = (n: number): string => String(n).padStart(2, '0');
const clipName = (ms: number): string => {
  const d = new Date(Math.floor(ms / 60_000) * 60_000);
  const date = `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}`;
  return `NO${date}-${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}-000123F.MP4`;
};

export function expand(scenario: Scenario): Expanded {
  const files: string[][] = [];
  const timeline: TimedPoint[] = [];
  const truth: Expanded['truth'] = [];
  let moving = 0; // moving fixes so far, in segment order
  scenario.segments.forEach((seg, si) => {
    const lines = (files[seg.file ?? 0] ??= ['$V02']);
    const startMs = Date.parse(seg.utc);
    const startEpoch = startMs / 1000 - seg.offsetSec;
    const lane = seg.lane ?? si;
    const pos = (t: number, spiked: boolean) => ({
      lat: r6(10 + ((seg.startMeters ?? 0) + SPEED_MPS * t) / METERS_PER_DEG),
      lng: r6(20 + lane * LANE_DEG + (spiked ? SPIKE_DEG : 0)),
    });
    const spikes = new Map((seg.spikes ?? []).map((s) => [s.at, s]));
    const glitchAt = new Set(Array.from({ length: seg.glitches ?? 0 }, (_, k) => Math.floor(((k + 1) * seg.seconds) / ((seg.glitches ?? 0) + 1))));
    const votes = typeof seg.timeline === 'object' ? seg.timeline.votes : null;
    const voteOffsets = votes?.flatMap((v) => Array<number>(v.count).fill(v.offsetSec)) ?? [];
    let voter = 0;
    for (let t = 0; t < seg.seconds; t++) {
      const spike = spikes.get(t);
      const p = pos(t, spike !== undefined);
      const epoch = startEpoch + t + (glitchAt.has(t) ? TWO_YEARS_S : 0);
      lines.push(`${epoch},A,${p.lat},${p.lng},0,0,0,0,0,${clipName(startMs + t * 1000 - (seg.clipOffsetSec ?? 18_000) * 1000)},0,0,0`);
      const isMoving = t > 0 || seg.continues === true;
      if (isMoving) moving++;
      const tl = seg.timeline ?? true;
      const trueMs = startMs + t * 1000;
      if (spike?.timelineOffsetSec !== undefined) timeline.push({ ...p, time: epoch * 1000 + spike.timelineOffsetSec * 1000 });
      else if (votes) {
        if (isMoving && moving % VOTE_EVERY === 0 && voter < voteOffsets.length) {
          timeline.push({ ...p, time: epoch * 1000 + voteOffsets[voter++]! * 1000 });
        }
      } else if (tl === true || (typeof tl === 'number' && t < tl)) timeline.push({ ...p, time: trueMs });
    }
    truth.push({ firstEpoch: startEpoch, lastEpoch: startEpoch + seg.seconds - 1, offsetMs: seg.offsetSec * 1000 });
  });
  return { files: files.map((l) => `${l.join('\n')}\n`), timeline, truth };
}

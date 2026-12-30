import { datedRangeIn } from '../../src/core/time';
import { describe, expect, it } from 'vitest';
import { checkDashcamRetention, clockReviews, mergeDashcam, offsetText, parseDashcam, parseOffset, type ClockAnswer, type ClockPeriod, type DashcamFacts, type DashcamFile, type PreservedClock } from '../../src/core/dashcam';
import type { Activity } from '../../src/core/timeline';
import { expand, type Scenario } from '../helpers/dashcamScenario';
import rejectedText from '../fixtures/synthetic/SRC-06-rejected.txt?raw';
import linesText from '../fixtures/synthetic/SRC-06-lines.txt?raw';
import knownOffset from '../fixtures/synthetic/SRC-06-known-offset.json';
import glitchScenario from '../fixtures/synthetic/SRC-06-glitch.json';
import resetScenario from '../fixtures/synthetic/SRC-06-reset.json';
import noVotesScenario from '../fixtures/synthetic/SRC-06-reset-no-votes.json';
import repeatFilesScenario from '../fixtures/synthetic/SRC-06-reset-repeat-files.json';
import repeatScenario from '../fixtures/synthetic/SRC-06-reset-repeat.json';
import driftScenario from '../fixtures/synthetic/SRC-06-drift.json';
import fewVotesScenario from '../fixtures/synthetic/SRC-06-few-votes.json';
import growingScenario from '../fixtures/synthetic/SRC-06-growing-copy.json';
import spikeScenario from '../fixtures/synthetic/DIST-10-dashcam.json';
import burstScenario from '../fixtures/synthetic/DIST-10-dashcam-burst.json';
import silenceScenario from '../fixtures/synthetic/DIST-10-dashcam-silence.json';
import retentionScenario from '../fixtures/synthetic/SRC-08-retention.json';

const H = 3_600_000;
const parseOk = (id: string, text: string): DashcamFile => {
  const r = parseDashcam(id, text);
  if (!r.ok) throw new Error(r.warning.text);
  return r.file;
};
/** Expands a scenario, parses its files as f0, f1, ... and merges them. */
const run = (s: Scenario, answers: ClockAnswer[] = [], withTimeline = true) => {
  const x = expand(s);
  const files = x.files.map((text, i) => parseOk(`f${i}`, text));
  return { x, files, facts: mergeDashcam(files, withTimeline ? x.timeline : [], answers) };
};
const offsetOf = (x: ReturnType<typeof expand>, epoch: number): number =>
  x.truth.find((t) => epoch >= t.firstEpoch && epoch <= t.lastEpoch)!.offsetMs;
const expectTimesNearTruth = (x: ReturnType<typeof expand>, periods: ClockPeriod[]) => {
  for (const p of periods) {
    for (const f of p.fixes) expect(Math.abs(f.time - (f.epoch * 1000 + offsetOf(x, f.epoch)))).toBeLessThanOrEqual(1000);
  }
};
const only = (facts: DashcamFacts): ClockPeriod => {
  expect(facts.periods).toHaveLength(1);
  return facts.periods[0]!;
};
const withVotes = (votes: { offsetSec: number; count: number }[]): Scenario => ({
  segments: [{ utc: '2026-03-02T14:00:00Z', seconds: 3600, offsetSec: 28800, timeline: { votes } }],
});

describe('parseDashcam (SRC-06 a, SRC-05)', () => {
  it('rejects a file that does not start with $V02, and an empty one', () => {
    for (const text of [rejectedText, '', '\n']) {
      const r = parseDashcam('x', text);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.warning.code).toBe('DC_NOT_V02');
    }
  });

  it('reads a file with only the tag as ok with DC_NO_FIXES', () => {
    const f = parseOk('x', '$V02\n');
    expect(f.fixes).toEqual([]);
    expect(f.warnings.map((w) => w.code)).toEqual(['DC_NO_FIXES']);
  });

  it('keeps good A lines with line-number origins and counts V lines and bad lines', () => {
    for (const text of [linesText, `﻿${linesText.replace(/\n/g, '\r\n')}`]) {
      const f = parseOk('x', text);
      expect(f.fixes.map((x) => x.origin)).toEqual([{ fileId: 'x', line: 2 }, { fileId: 'x', line: 3 }, { fileId: 'x', line: 5 }]);
      expect(f.noFixLines).toBe(1);
      expect(f.glitches).toEqual([]);
      expect(f.warnings).toHaveLength(1);
      expect(f.warnings[0]).toMatchObject({ code: 'DC_BAD_LINES', count: 4, origin: { fileId: 'x', line: 6 } });
    }
  });
});

describe('mergeDashcam: coarse offset from votes (SRC-06 c, d)', () => {
  it('recovers an 8 h epoch offset over two days and times every fix within 1 s', () => {
    const { x, facts } = run(knownOffset);
    const p = only(facts);
    expect(p.status).toBe('settled');
    expect(p.confidence).toBe(0.95);
    expect(p.winningBinMs).toBe(8 * H);
    expect(p.fixes).toHaveLength(7200);
    expect(p.dayOffsets).toHaveLength(2);
    expect(p.runnerUp).toBeNull();
    expectTimesNearTruth(x, facts.periods);
  });

  it('SRC-06 c: removing the first moving fixes of a stream leaves every later vote and offset unchanged', () => {
    const { x, files } = run(withVotes([{ offsetSec: 28800, count: 120 }]));
    const full = mergeDashcam(files, x.timeline, []);
    const cut = (fix: { epoch: number }) => fix.epoch >= files[0]!.fixes[0]!.epoch + 37;
    const rest = [{ ...files[0]!, fixes: files[0]!.fixes.filter(cut) }];
    const after = mergeDashcam(rest, x.timeline, []);
    // The same votes for the fixes both runs have; the votes of the 37 removed seconds are the only difference.
    const removedVotes = files[0]!.fixes.slice(1, 38).filter((f) => f.epoch % 20 === 0).length;
    expect(only(after).votes).toBe(only(full).votes - removedVotes);
    expect(only(after).dayOffsets[0]!.offsetMs).toBe(only(full).dayOffsets[0]!.offsetMs);
    expect(only(after).fixes.map((f) => f.time)).toEqual(only(full).fixes.filter(cut).map((f) => f.time));
  });

  it('wins with 100 votes against 20 and loses against 21, or with 99 against none', () => {
    const win = only(run(withVotes([{ offsetSec: 28800, count: 100 }, { offsetSec: 10800, count: 20 }])).facts);
    expect(win).toMatchObject({ status: 'settled', votes: 120, winningBinMs: 8 * H });
    expect(win.top?.votes).toBe(100);
    expect(win.runnerUp?.votes).toBe(20);
    const close = only(run(withVotes([{ offsetSec: 28800, count: 100 }, { offsetSec: 10800, count: 21 }])).facts);
    expect(close).toMatchObject({ status: 'review', reasons: ['no-winner'], winningBinMs: null });
    const few = only(run(withVotes([{ offsetSec: 28800, count: 99 }])).facts);
    expect(few).toMatchObject({ status: 'review', reasons: ['no-winner'] });
  });

  it('does not treat a drift of one bin as a reset', () => {
    const p = only(run({ segments: [
      { utc: '2026-03-02T14:00:00Z', seconds: 3600, offsetSec: 28800, file: 0 },
      { utc: '2026-03-03T14:00:00Z', seconds: 3600, offsetSec: 28800 + 900, file: 1 },
    ] }).facts);
    expect(p.status).toBe('settled');
  });
});

describe('mergeDashcam: glitches (SRC-06 b, e)', () => {
  it('drops 3 fixes dated two years ahead and still settles', () => {
    const { files, facts } = run(glitchScenario);
    expect(files[0]!.glitches).toHaveLength(3);
    const p = only(facts);
    expect(p.status).toBe('settled');
    expect(p.fixes).toHaveLength(3597);
    expect(facts.files[0]).toMatchObject({ read: 3600, glitches: 3 });
  });

  it('sends a period to review when more than 1% of a file was dropped, and an answer confirms the computed offset', () => {
    const two = (n: number): Scenario => ({ segments: [{ ...glitchScenario.segments[0]!, glitches: n }] });
    expect(only(run(two(36)).facts).status).toBe('settled'); // exactly 1%
    const { x, facts } = run(two(72)); // 2%
    const p = only(facts);
    expect(p).toMatchObject({ status: 'review', reasons: ['dropped-fixes'], confidence: 0 });
    const computed = p.dayOffsets[0]!.offsetMs;
    expect(p.proposalMs).toBe(computed);
    expect(p.fixes[0]!.time).toBe(p.fixes[0]!.epoch * 1000); // clock time, not used

    const confirmed = only(run(two(72), [{ ...p.key, offsetMs: null }]).facts);
    expect(confirmed).toMatchObject({ status: 'answer', confidence: 1, reasons: ['dropped-fixes'] });
    for (const f of confirmed.fixes) expect(f.time).toBe(f.epoch * 1000 + computed);
    expect(Math.abs(computed - offsetOf(x, p.firstEpoch))).toBeLessThanOrEqual(1000);
  });
});

describe('mergeDashcam: clock resets (SRC-06 c, e)', () => {
  it('splits two days at +8 h and two days at +3 h into two periods at the pause', () => {
    const { x, files, facts } = run(resetScenario);
    expect(facts.periods).toHaveLength(2);
    const [a, b] = facts.periods as [ClockPeriod, ClockPeriod];
    expect([a.status, b.status]).toEqual(['settled', 'settled']);
    expect([a.winningBinMs, b.winningBinMs]).toEqual([8 * H, 3 * H]);
    expect(a.fixes).toHaveLength(7200);
    expect(b.fixes).toHaveLength(7200);
    expect(a.key).toEqual({ epoch: x.truth[0]!.firstEpoch, lat: files[0]!.fixes[0]!.lat, lng: files[0]!.fixes[0]!.lng });
    expect(b.key).toEqual({ epoch: x.truth[2]!.firstEpoch, lat: files[2]!.fixes[0]!.lat, lng: files[2]!.fixes[0]!.lng });
    expectTimesNearTruth(x, facts.periods);
  });

  it('splits where the clock restarts at epoch values already used, and collapses no fix', () => {
    const { facts } = run(repeatScenario);
    expect(facts.periods).toHaveLength(2);
    expect(facts.periods.map((p) => p.fixes.length)).toEqual([7200, 3600]);
    expect(facts.periods.map((p) => p.status)).toEqual(['settled', 'settled']);
    expect(facts.periods[1]!.firstEpoch).toBe(facts.periods[0]!.firstEpoch);
    expect(facts.files[0]).toMatchObject({ read: 10_800, duplicates: 0 });
    // Epoch values repeat, so the truth is looked up per period, not per epoch.
    [0, 14_400_000].forEach((offset, i) => {
      for (const f of facts.periods[i]!.fixes) expect(Math.abs(f.time - (f.epoch * 1000 + offset))).toBeLessThanOrEqual(1000);
    });
  });

  it('splits where the clock restarts at repeated epoch values when the restart is in its own file', () => {
    const { facts } = run(repeatFilesScenario);
    expect(facts.periods.map((p) => [p.fixes.length, p.status])).toEqual([[7200, 'settled'], [3600, 'settled']]);
    expect(facts.files.map((f) => f.duplicates)).toEqual([0, 0]);
  });

  it('puts a reset with no Timeline on the newer side into review and proposes the neighbor offset', () => {
    const { facts } = run(noVotesScenario);
    expect(facts.periods).toHaveLength(2);
    const [a, b] = facts.periods as [ClockPeriod, ClockPeriod];
    expect(a.status).toBe('settled');
    expect(b).toMatchObject({ status: 'review', reasons: ['no-winner'], votes: 0 });
    expect(b.proposalMs).toBe(a.dayOffsets[0]!.offsetMs);
    for (const f of b.fixes) expect(f.time).toBe(f.epoch * 1000);
  });

  it('does the same when the newer file clock is set seven years back and sorts first', () => {
    const [s1, s2] = noVotesScenario.segments as [Scenario['segments'][0], Scenario['segments'][0]];
    const back = (Date.parse(s2.utc) - Date.parse('2019-03-03T11:00:00Z')) / 1000;
    const { facts } = run({ segments: [s1, { ...s2, offsetSec: back, clipOffsetSec: back + 18_000 }] });
    expect(facts.periods).toHaveLength(2);
    const [old, good] = facts.periods as [ClockPeriod, ClockPeriod];
    expect(good.status).toBe('settled');
    expect(old).toMatchObject({ status: 'review', reasons: ['no-winner'] });
    expect(old.proposalMs).toBe(good.dayOffsets[0]!.offsetMs);
  });

  it('starts a period at any backward clock step', () => {
    const { facts } = run({ segments: [
      { utc: '2026-03-02T14:00:00Z', seconds: 3600, offsetSec: 28800 },
      { utc: '2026-03-02T15:00:00Z', seconds: 3600, offsetSec: 28800 + 7200, lane: 1 },
    ] });
    expect(facts.periods).toHaveLength(2);
  });

  it('needs 20 votes in a day for a reset: 19 give none, 20 give one', () => {
    // One file, so the file-boundary rule does not cut: only votes can split it.
    const three = (n: number): Scenario => ({ segments: [
      { utc: '2026-03-02T14:00:00Z', seconds: 3600, offsetSec: 28800 },
      { utc: '2026-03-03T14:00:00Z', seconds: 3600, offsetSec: 28800, timeline: { votes: [{ offsetSec: 10800, count: n }] } },
      { utc: '2026-03-04T14:00:00Z', seconds: 3600, offsetSec: 28800 },
    ] });
    expect(run(three(19)).facts.periods).toHaveLength(1);
    const split = run(three(20)).facts.periods;
    expect(split).toHaveLength(3);
    expect(split[1]).toMatchObject({ status: 'review', votes: 20 });
  });

  it('needs a clear top bin in that day: votes spread over many bins give no reset (issue #78)', () => {
    const three = (votes: { offsetSec: number; count: number }[]): Scenario => ({ segments: [
      { utc: '2026-03-02T14:00:00Z', seconds: 3600, offsetSec: 28800 },
      { utc: '2026-03-03T14:00:00Z', seconds: 3600, offsetSec: 28800, timeline: { votes } },
      { utc: '2026-03-04T14:00:00Z', seconds: 3600, offsetSec: 28800 },
    ] });
    // Only other passes vote on the middle day, five bins apart: one settled period, the day interpolated.
    const spread = run(three([10800, 14400, 18000, 21600, 25200].map((offsetSec) => ({ offsetSec, count: 5 }))));
    expect(only(spread.facts)).toMatchObject({ status: 'settled', winningBinMs: 8 * H });
    // Boundary: 20 against 4 is clear (a reset), 20 against 5 is not.
    expect(run(three([{ offsetSec: 10800, count: 20 }, { offsetSec: 18000, count: 4 }])).facts.periods).toHaveLength(3);
    expect(run(three([{ offsetSec: 10800, count: 20 }, { offsetSec: 18000, count: 5 }])).facts.periods).toHaveLength(1);
  });
});

describe('mergeDashcam: drift (SRC-06 d)', () => {
  it('interpolates a day without votes and holds the first offset before the first anchor', () => {
    const { x, facts } = run(driftScenario);
    const p = only(facts);
    expect(p.status).toBe('settled');
    expect(p.dayOffsets).toHaveLength(2);
    const [a, b] = p.dayOffsets as [typeof p.dayOffsets[0], typeof p.dayOffsets[0]];
    expect(Math.abs(a.offsetMs - 28_800_000)).toBeLessThanOrEqual(1000);
    expect(Math.abs(b.offsetMs - 29_040_000)).toBeLessThanOrEqual(1000);

    const first = p.fixes[0]!;
    expect(first.epoch).toBeLessThan(a.atEpoch);
    expect(first.time).toBe(first.epoch * 1000 + a.offsetMs);

    const mid = p.fixes.find((f) => f.epoch === x.truth[1]!.firstEpoch + 1800)!;
    const expected = a.offsetMs + ((b.offsetMs - a.offsetMs) * (mid.epoch - a.atEpoch)) / (b.atEpoch - a.atEpoch);
    expect(mid.time).toBe(Math.round(mid.epoch * 1000 + expected));
    expect(Math.abs(mid.time - (mid.epoch * 1000 + 28_920_000))).toBeLessThanOrEqual(5000);

    const last = p.fixes[p.fixes.length - 1]!;
    expect(last.time).toBe(last.epoch * 1000 + b.offsetMs);
  });
});

describe('mergeDashcam: a period without enough votes (SRC-06 e)', () => {
  it('goes to review with clock times and the neighbor offset proposed, until an answer settles it', () => {
    const { x, facts } = run(fewVotesScenario);
    expect(facts.periods).toHaveLength(2);
    const [good, weak] = facts.periods as [ClockPeriod, ClockPeriod];
    expect(good.status).toBe('settled');
    expect(weak.votes).toBeGreaterThanOrEqual(20);
    expect(weak.votes).toBeLessThan(100);
    expect(weak).toMatchObject({ status: 'review', reasons: ['no-winner'], confidence: 0, winningBinMs: null });
    for (const f of weak.fixes) expect(f.time).toBe(f.epoch * 1000);
    expect(weak.proposalMs).toBe(good.dayOffsets[good.dayOffsets.length - 1]!.offsetMs);

    const answered = run(fewVotesScenario, [{ ...weak.key, offsetMs: 3 * H }]).facts.periods[1]!;
    expect(answered).toMatchObject({ status: 'answer', confidence: 1 });
    for (const f of answered.fixes) expect(f.time).toBe(f.epoch * 1000 + 3 * H);
    expect(offsetOf(x, weak.firstEpoch)).toBe(3 * H);

    // An answer that confirms the computed offsets does nothing without a winner.
    expect(run(fewVotesScenario, [{ ...weak.key, offsetMs: null }]).facts.periods[1]!.status).toBe('review');
  });

  it('puts every period in review with no proposal when there are no Timeline points', () => {
    const { facts } = run(fewVotesScenario, [], false);
    expect(facts.periods.length).toBeGreaterThan(0);
    for (const p of facts.periods) expect(p).toMatchObject({ status: 'review', proposalMs: null, votes: 0 });
  });

  it('ignores an answer whose key is not in the period', () => {
    const { facts } = run(fewVotesScenario, [{ epoch: 1, lat: 1, lng: 1, offsetMs: 0 }]);
    expect(facts.periods[1]!.status).toBe('review');
  });
});

describe('mergeDashcam: overlapping and continuing files (SRC-06 f, SRC-05)', () => {
  const x = expand(growingScenario);
  const lines = x.files[0]!.split('\n');
  const prefix = lines.slice(0, 1 + Math.round((lines.length - 2) * 0.6)).join('\n') + '\n';
  const A = parseOk('A', prefix);
  const B = parseOk('B', x.files[0]!);

  it('keeps every fix once whatever the import order, with origins from the longer copy', () => {
    const ab = mergeDashcam([A, B], x.timeline, []);
    expect(mergeDashcam([B, A], x.timeline, [])).toEqual(ab);
    const p = only(ab);
    expect(p.fixes).toHaveLength(3600);
    expect(p.fixes.every((f) => f.origin.fileId === 'B')).toBe(true);
    const summaryA = ab.files.find((f) => f.fileId === 'A')!;
    expect(summaryA.duplicates).toBe(summaryA.read);
    expect(summaryA.read).toBe(2160);
    expect(summaryA.first).toBe(p.fixes[0]!.time);
  });

  it('continues one clock period across two files', () => {
    const files = x.files.map((t, i) => parseOk(`f${i}`, t));
    const facts = mergeDashcam(files, x.timeline, []);
    const p = only(facts);
    expect(p.fixes).toHaveLength(7200);
    expect(p.status).toBe('settled');
    expect(facts.files.map((f) => f.duplicates)).toEqual([0, 0]);
    expect(new Set(p.fixes.map((f) => f.origin.fileId))).toEqual(new Set(['f0', 'f1']));
  });

  it('gives an empty result for no files', () => {
    expect(mergeDashcam([], [], [])).toEqual({ periods: [], files: [] });
  });
});

describe('mergeDashcam: GPS outliers per clock period (DIST-10)', () => {
  it('drops a fix 2 km off the line with its origin and discards its vote', () => {
    const { facts } = run(spikeScenario);
    const p = only(facts);
    expect(p.status).toBe('settled');
    expect(p.droppedFixes).toHaveLength(1);
    expect(p.droppedFixes[0]!.origin).toEqual({ fileId: 'f0', line: 42 });
    expect(p.fixes).toHaveLength(3599);
    expect(p.runnerUp).toBeNull(); // the spike's vote for +3 h is gone
  });

  it('drops a burst of three consecutive fixes 2 km off the line (issue #93)', () => {
    const p = only(run(burstScenario).facts);
    expect(p.droppedFixes.map((f) => f.origin.line)).toEqual([42, 43, 44]);
    expect(p.fixes).toHaveLength(3597);
  });

  it('drops the false first fixes after a silence (issue #563)', () => {
    const p = only(run(silenceScenario).facts);
    expect(p.droppedFixes).toHaveLength(2);
    expect(p.fixes).toHaveLength(3598);
    expect(p.droppedFixes[1]!.time).toBeLessThan(p.fixes[1800]!.time);
  });

  it('runs on each period on its own, so a clock reset is not an outlier', () => {
    const { facts } = run(resetScenario);
    for (const p of facts.periods) expect(p.droppedFixes).toEqual([]);
  });
});

describe('checkDashcamRetention (SRC-08)', () => {
  const x = expand(retentionScenario);
  const files = x.files.map((t, i) => parseOk(`f${i}`, t));
  const facts = mergeDashcam(files, x.timeline, []);
  const drive = (start: string, end: string, mode = 'IN_PASSENGER_VEHICLE'): Activity => ({
    start: Date.parse(start), end: Date.parse(end), from: { lat: 10, lng: 20 }, to: { lat: 10, lng: 20 },
    distanceMeters: null, mode, origins: [], cut: false,
  });
  const drives = [...retentionScenario.drives.map((d) => drive(d.start, d.end)), drive('2026-03-05T15:00:00Z', '2026-03-05T15:30:00Z', 'WALKING')];
  const newest = Date.parse('2026-03-06T14:59:59Z');
  const DAY = 86_400_000;

  it('reminds only when the newest fix is more than 30 days old', () => {
    expect(facts.periods[0]!.status).toBe('settled');
    expect(checkDashcamRetention(facts, [], newest + 31 * DAY, 'America/Chicago')).toMatchObject({ remind: true, newestFix: newest });
    expect(checkDashcamRetention(facts, [], newest + 30 * DAY, 'America/Chicago').remind).toBe(false);
  });

  it('lists local days of drives in a gap between files, not those before the first fix or inside a file', () => {
    const r = checkDashcamRetention(facts, drives, newest, 'America/Chicago');
    expect(r.daysWithoutDashcam).toEqual(['2026-03-03']); // 03:00 UTC is the evening before in Chicago
    expect(checkDashcamRetention(facts, drives, newest, 'UTC').daysWithoutDashcam).toEqual(['2026-03-04']);
  });

  it('ignores a later fix in a review period', () => {
    const later = expand({ segments: [...retentionScenario.segments, { utc: '2026-04-20T14:00:00Z', seconds: 600, offsetSec: 10800, file: 2, timeline: false }] });
    const f2 = later.files.map((t, i) => parseOk(`f${i}`, t));
    const withReview = mergeDashcam(f2, later.timeline, []);
    expect(withReview.periods.map((p) => p.status)).toEqual(['settled', 'review']);
    expect(checkDashcamRetention(withReview, drives, newest + 30 * DAY, 'America/Chicago'))
      .toEqual(checkDashcamRetention(facts, drives, newest + 30 * DAY, 'America/Chicago'));
    expect(withReview.files[2]).toMatchObject({ first: null, last: null });
  });

  it('does not remind and lists nothing when there are no fixes', () => {
    expect(checkDashcamRetention({ periods: [], files: [] }, drives, 0, 'UTC')).toEqual({ remind: false, newestFix: null, daysWithoutDashcam: [] });
  });
});

describe('clockReviews (SRC-06 e, design 0039)', () => {
  it('no winner: one item per review period, placed by the raw clock when there is no proposal', () => {
    const { facts } = run(fewVotesScenario, [], false); // no Timeline points: every period in review, no proposal
    const items = clockReviews(facts, 'UTC');
    expect(items).toHaveLength(facts.periods.length);
    facts.periods.forEach((p, i) => {
      expect(p.proposalMs).toBeNull();
      expect(items[i]).toMatchObject({ rule: 'SRC-06', key: { start: p.firstEpoch * 1000, end: p.lastEpoch * 1000 },
        clock: { key: p.key, reasons: ['no-winner'], proposalMs: null, fixes: p.fixes.length } });
      expect(items[i]!.key.position).toBeUndefined();
      expect(items[i]!.question).toMatch(/^The app does not know the real time of a dashcam recording\. Without a correction it ran \w+ \d+, \d{4}, \d\d:\d\d - .*\d\d:\d\d, your time\. Its drives are not used until you say how far off the clock was\.$/);
    });
  });

  it('a neighbor proposal places the item by it', () => {
    const { facts } = run(noVotesScenario);
    const items = clockReviews(facts, 'UTC');
    const b = facts.periods[1]!;
    expect(items).toHaveLength(1);
    expect(items[0]!.key).toEqual({ start: b.firstEpoch * 1000 + b.proposalMs!, end: b.lastEpoch * 1000 + b.proposalMs! });
    expect(items[0]!.clock).toMatchObject({ proposalMs: b.proposalMs, reasons: ['no-winner'], votes: 0 });
  });

  it('dropped fixes only: the confirm question and the per-file glitch counts', () => {
    const { facts } = run({ segments: [{ ...glitchScenario.segments[0]!, glitches: 72 }] });
    const [r] = clockReviews(facts, 'UTC');
    expect(r!.clock).toMatchObject({ reasons: ['dropped-fixes'], files: [{ fileId: 'f0', read: facts.files[0]!.read, glitches: 72 }] });
    // REV-09: the times are the corrected ones, in the user's time zone.
    const p = facts.periods[0]!, times = datedRangeIn({ start: p.firstEpoch * 1000 + p.proposalMs!, end: p.lastEpoch * 1000 + p.proposalMs! }, 'America/Chicago');
    expect(clockReviews(facts, 'America/Chicago')[0]!.question).toBe(`Many GPS points of a dashcam recording were unusable, so its drives are not used yet. By the app's clock correction it ran ${times}. Is that right?`);
    expect(r!.question).not.toContain(times);
  });

  it('no winner: the uncorrected times are local, so the correction is the real time minus the time shown', () => {
    const { facts } = run(fewVotesScenario, [], false);
    const p = facts.periods[0]!;
    expect(clockReviews(facts, 'America/Chicago')[0]!.question).toContain(`it ran ${datedRangeIn({ start: p.firstEpoch * 1000, end: p.lastEpoch * 1000 }, 'America/Chicago')}, your time.`);
  });

  it('a camera clock no date can hold is shown as text and stops nothing', () => {
    const { facts } = run(fewVotesScenario, [], false);
    const p = { ...facts.periods[0]!, firstEpoch: 9e15, lastEpoch: 9e15 };
    expect(clockReviews({ ...facts, periods: [p] }, 'UTC')[0]!.question).toContain("Without a correction it ran an impossible date");
  });

  it('a settled period and a period with an answer get no item', () => {
    expect(clockReviews(run(knownOffset).facts, 'UTC')).toEqual([]);
    const weak = run(fewVotesScenario).facts.periods[1]!;
    expect(clockReviews(run(fewVotesScenario).facts, 'UTC')).toHaveLength(1);
    expect(clockReviews(run(fewVotesScenario, [{ ...weak.key, offsetMs: 3 * H }]).facts, 'UTC')).toEqual([]);
  });

  it('no files: no items', () => {
    expect(clockReviews({ periods: [], files: [] }, 'UTC')).toEqual([]);
  });
});

describe('parseOffset, offsetText (SRC-06 e)', () => {
  it('accepts hours, signed hours and hours:minutes', () => {
    expect(parseOffset('8')).toBe(8 * H);
    expect(parseOffset('+8:00')).toBe(8 * H);
    expect(parseOffset(' -7:30 ')).toBe(-7.5 * H);
    expect(parseOffset('0:05')).toBe(300_000);
    expect(parseOffset('999')).toBe(999 * H);
  });
  it('refuses anything else', () => {
    for (const t of ['8:60', '1000', '+8h', '', ' ', '8:5', '--8', '+-8', '8:00:00', '1e2']) expect(parseOffset(t)).toBeNull();
  });
  it('writes the offset to the minute with an ASCII sign', () => {
    expect(offsetText(8 * H)).toBe('+8 h 00 min');
    expect(offsetText(-7.5 * H)).toBe('-7 h 30 min');
    expect(offsetText(0)).toBe('+0 h 00 min');
  });
});

// Issue #267: a fix's key is built only when its epoch is one an answer or a kept clock names; the result must not change.
describe('mergeDashcam: answer and kept-clock lookup by epoch (SRC-06 e, STO-13, issue #267)', () => {
  const weakOf = () => {
    const { files, x } = run(fewVotesScenario);
    const base = mergeDashcam(files, x.timeline, []);
    return { files, x, weak: base.periods[1]!, good: base.periods[0]! };
  };

  it('ignores an answer whose epoch matches a fix but whose lat or lng does not', () => {
    const { files, x, weak } = weakOf();
    for (const wrong of [{ lat: weak.key.lat + 0.001, lng: weak.key.lng }, { lat: weak.key.lat, lng: weak.key.lng + 0.001 }]) {
      const facts = mergeDashcam(files, x.timeline, [{ epoch: weak.key.epoch, ...wrong, offsetMs: 3 * H }]);
      expect(facts.periods[1]!.status).toBe('review');
    }
  });

  it('applies an answer on a fix that is not the first of its period', () => {
    const { files, x, weak } = weakOf();
    const f = weak.fixes[10]!;
    const facts = mergeDashcam(files, x.timeline, [{ epoch: f.epoch, lat: f.lat, lng: f.lng, offsetMs: 3 * H }]);
    expect(facts.periods[1]).toMatchObject({ status: 'answer', confidence: 1 });
    expect(facts.periods[0]!.status).toBe('settled');
  });

  it('takes the first answer when two name the same period', () => {
    const { files, x, weak } = weakOf();
    const f = weak.fixes[10]!;
    const facts = mergeDashcam(files, x.timeline, [{ ...weak.key, offsetMs: 2 * H }, { epoch: f.epoch, lat: f.lat, lng: f.lng, offsetMs: 3 * H }]);
    expect(facts.periods[1]!.fixes[0]!.time).toBe(weak.fixes[0]!.epoch * 1000 + 2 * H);
  });

  it('finds a kept clock by its first key or by its last key, and not by a key with another position', () => {
    const { files, x, weak, good } = weakOf();
    const last = weak.fixes[weak.fixes.length - 1]!;
    const anchors = good.dayOffsets;
    const clock = (key: PreservedClock['key'], lastKey: PreservedClock['lastKey']): PreservedClock =>
      ({ key, lastKey, winningBinMs: good.winningBinMs!, anchors, lastDay: Math.floor(good.firstEpoch / 86_400) });
    const bogus = { epoch: weak.key.epoch, lat: weak.key.lat + 0.001, lng: weak.key.lng };
    const byFirst = mergeDashcam(files, x.timeline, [], [clock(weak.key, bogus)]).periods[1]!;
    const byLast = mergeDashcam(files, x.timeline, [], [clock(bogus, { epoch: last.epoch, lat: last.lat, lng: last.lng })]).periods[1]!;
    const none = mergeDashcam(files, x.timeline, [], [clock(bogus, bogus)]).periods[1]!;
    expect(byFirst.status).not.toBe('review');
    expect(byLast).toEqual(byFirst);
    expect(none.status).toBe('review');
  });
});

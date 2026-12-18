// STO-15 (e), design 0051: the cut of each kind by a date range keeps every original index. Synthetic fixtures only.
import { describe, expect, it } from 'vitest';
import type { CutRange } from '../../src/core/cleanup';
import { mergeDashcam, parseDashcam, type DashcamFile } from '../../src/core/dashcam';
import { parseDoorDash } from '../../src/core/doordash';
import { cutDashcamText, cutDoorDashText, cutSmsText, cutTimelineText } from '../../src/core/history';
import { readSmsFile } from '../../src/core/sms';
import { parseTimeline } from '../../src/core/timeline';
import { expand } from '../helpers/dashcamScenario';
import timelineText from '../fixtures/synthetic/STO-13-timeline.json?raw';
import doordashText from '../fixtures/synthetic/STO-13-doordash.csv?raw';
import smsText from '../fixtures/synthetic/STO-13-sms.json?raw';

const D = (s: string): number => Date.parse(s);
const range = (from: string, to: string): CutRange => ({ from: D(from), to: D(to) });

describe('STO-15 (e) range cut: DoorDash and texts', () => {
  it('DoorDash: only the order delivered inside the range becomes empty lines; the others keep their row numbers', () => {
    const r = cutDoorDashText(doordashText, range('2024-01-01T00:00:00Z', '2024-01-01T12:00:00Z'));
    expect(r.kind).toBe('cut');
    if (r.kind !== 'cut') return;
    const full = parseDoorDash('f', doordashText), cut = parseDoorDash('f', r.text);
    if (!full.ok || !cut.ok) throw new Error('does not parse');
    expect(cut.file.orders.map((o) => o.id)).toEqual(full.file.orders.filter((o) => o.delivery < D('2024-01-01T00:00:00Z') || o.delivery >= D('2024-01-01T12:00:00Z')).map((o) => o.id));
    expect(cut.file.orders).toHaveLength(2);
    expect(cut.file.orders.map((o) => o.origins[0]!.row)).toEqual(full.file.orders.filter((o) => o.id !== full.file.orders[1]!.id).map((o) => o.origins[0]!.row));
  });

  it('DoorDash: nothing inside the range leaves the file whole, and a range over every order removes it', () => {
    expect(cutDoorDashText(doordashText, range('2024-02-01T00:00:00Z', '2024-03-01T00:00:00Z'))).toEqual({ kind: 'whole' });
    expect(cutDoorDashText(doordashText, range('2023-01-01T00:00:00Z', '2025-01-01T00:00:00Z'))).toEqual({ kind: 'remove' });
  });

  it('texts: messages inside the range become blank sent messages, the others stay as they were', () => {
    const r = cutSmsText(smsText, range('2023-12-29T00:00:00Z', '2023-12-30T00:00:00Z'));
    expect(r.kind).toBe('cut');
    if (r.kind !== 'cut') return;
    const was = (JSON.parse(smsText) as { listSms: { time: number; body: string }[] }).listSms, now = (JSON.parse(r.text) as { listSms: { time: number; body: string; type: number }[] }).listSms;
    expect(now).toHaveLength(was.length);
    now.forEach((m, i) => {
      if (m.time >= D('2023-12-29T00:00:00Z') && m.time < D('2023-12-30T00:00:00Z')) expect([m.body, m.type]).toEqual(['', 2]);
      else expect(m).toEqual(was[i]);
    });
    const full = readSmsFile(smsText, 'f'), cut = readSmsFile(r.text, 'f');
    if (!full.ok || !cut.ok) throw new Error('does not read');
    expect(cut.file.texts).toEqual(full.file.texts.filter((t) => t.time < D('2023-12-29T00:00:00Z') || t.time >= D('2023-12-30T00:00:00Z')));
  });
});

describe('STO-15 (e) range cut: Timeline', () => {
  it('leaves out the segments wholly inside the range, keeps one that crosses an edge, and every kept one keeps its index', () => {
    const r = cutTimelineText(timelineText, range('2023-12-29T15:10:00Z', '2023-12-29T16:20:00Z'));
    expect(r.kind).toBe('cut');
    if (r.kind !== 'cut') return;
    const full = parseTimeline('f', timelineText), cut = parseTimeline('f', r.text);
    if (!full.ok || !cut.ok) throw new Error('does not parse');
    const inside = (s: number, e: number): boolean => s >= D('2023-12-29T15:10:00Z') && e < D('2023-12-29T16:20:00Z');
    // Visits 15:20-15:40 and 16:00-16:10 are inside; the segments at 15:00-15:20 and 16:10-16:30 cross an edge and stay.
    expect(cut.file.visits.map((v) => v.start)).toEqual(full.file.visits.filter((v) => !inside(v.start, v.end)).map((v) => v.start));
    expect(cut.file.visits.length).toBe(full.file.visits.length - 2);
    expect(cut.file.visits[0]!.origins).toEqual(full.file.visits[0]!.origins);
    expect(cut.file.visits[1]!.origins).toEqual(full.file.visits[3]!.origins); // original segment index
    expect(JSON.parse(r.text)).toMatchObject({ format: 'tripsheet-timeline', version: 2 });
  });

  it('a range holding nothing leaves the full file whole; a prefix range is STO-13 cut at the seam minus the vote window', () => {
    expect(cutTimelineText(timelineText, range('2024-06-01T00:00:00Z', '2024-06-02T00:00:00Z'))).toEqual({ kind: 'whole' });
    const prefix = cutTimelineText(timelineText, { from: -Infinity, to: D('2024-01-01T05:00:00Z') });
    const viaRange = cutTimelineText(timelineText, { from: -Infinity, to: D('2024-01-01T05:00:00Z') });
    expect(prefix).toEqual(viaRange);
    expect(prefix.kind).toBe('cut');
  });
});

describe('STO-15 (e) range cut: dashcam', () => {
  const x = expand({ segments: [{ utc: '2024-01-01T01:00:00Z', seconds: 14_000, offsetSec: 28_800 }] });
  const text = x.files[0]!;
  const parsed = (t: string): DashcamFile => { const r = parseDashcam('f', t); if (!r.ok) throw new Error(r.warning.text); return r.file; };
  const file = parsed(text);
  const facts = mergeDashcam([file], x.timeline, []);

  it('blanks the lines whose corrected time is inside the range, no alignment, line numbers stay', () => {
    const r = cutDashcamText(text, range('2024-01-01T03:00:00Z', '2024-01-01T03:30:00Z'), 'f', file, facts);
    expect(r.kind).toBe('cut');
    if (r.kind !== 'cut') return;
    const was = text.split('\n'), now = r.text.split('\n');
    expect(now).toHaveLength(was.length);
    const blank = now.map((l, i) => (l === '' && was[i] !== '' ? i : -1)).filter((i) => i >= 0);
    expect(blank).toHaveLength(1800);
    const after = parsed(r.text);
    expect(after.fixes.length + after.glitches.length).toBe(14_000 - 1800);
    expect(now.filter((_, i) => !blank.includes(i))).toEqual(was.filter((_, i) => !blank.includes(i))); // the rest byte for byte
  });

  it('a range over the whole file removes it; a range with no fix leaves it whole', () => {
    expect(cutDashcamText(text, range('2023-12-31T00:00:00Z', '2024-01-02T00:00:00Z'), 'f', file, facts)).toEqual({ kind: 'remove' });
    expect(cutDashcamText(text, range('2024-02-01T00:00:00Z', '2024-02-02T00:00:00Z'), 'f', file, facts)).toEqual({ kind: 'whole' });
  });

  it('a clock period in review (time unknown) is never cut: the file is kept whole and says why', () => {
    const review = mergeDashcam([file], [], []);
    expect(review.periods[0]!.status).toBe('review');
    expect(cutDashcamText(text, range('2024-01-01T03:00:00Z', '2024-01-01T03:30:00Z'), 'f', file, review)).toEqual({ kind: 'whole', held: true });
  });

  it('a period with a clock answer stays whole too', () => {
    const first = file.fixes[0]!;
    const answered = mergeDashcam([file], x.timeline, [{ epoch: first.epoch, lat: first.lat, lng: first.lng, offsetMs: null }]);
    expect(answered.periods[0]!.status).toBe('answer');
    expect(cutDashcamText(text, range('2024-01-01T03:00:00Z', '2024-01-01T03:30:00Z'), 'f', file, answered)).toEqual({ kind: 'whole', held: true });
  });

  it('a cut that would change the glitch decision of SRC-06 (e) leaves the file whole', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ ...file.fixes[0]!, origin: { ...file.fixes[0]!.origin, line: 100_000 + i } }));
    expect(cutDashcamText(text, range('2024-01-01T01:00:00Z', '2024-01-01T04:00:00Z'), 'f', { ...file, glitches: many }, facts)).toEqual({ kind: 'whole' });
  });
});

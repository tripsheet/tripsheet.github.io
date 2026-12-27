// The assistant's reply (design 0064, 4.2 and 5.2; AI-03).
import { describe, expect, it } from 'vitest';
import { askedQuestions, packQuestions } from '../../src/ai/pack';
import { matchReply, MSG_ANSWERED, MSG_GONE, MSG_NO_OFFER, MSG_TWICE, readReply } from '../../src/ai/reply';
import { trip, dayInput, dayItems, daysOf, queueOf } from '../helpers/assistantDay';

const input = dayInput(), queue = queueOf(input), days = daysOf(input), current = askedQuestions(queue, days);
const can07 = current.find((q) => q.item.rule === 'CAN-07')!;
const one = (question: string, answer = 'a1', reason = 'because') => ({ question, answer, reason });
const reply = (over: object = {}): string => JSON.stringify({ format: 'tripsheet-answers', version: 1, text: 'Hello', suggestions: [], ...over });
const NOT_FOUND = { ok: false, message: 'No Tripsheet answer found in this text.' };

describe('AI-03 finding and checking the reply (design 0064, 5.2)', () => {
  it('reads the last reply of a paste, with a code fence and other text around it', () => {
    const paste = `${reply({ text: 'old' })}\nSure, here is {"it"}:\n\`\`\`json\n${reply({ text: 'a } brace and a \\" quote', suggestions: [one('x')] }).replace('{"format":', '{ "format" : ')}\n\`\`\`\nBye }`;
    expect(readReply(paste)).toEqual({ ok: true, text: 'a } brace and a \\" quote', suggestions: [one('x')] });
  });

  it('refuses a cut-off reply, no reply, another version, extra or missing fields, wrong types and too many suggestions', () => {
    expect(readReply(reply({ suggestions: [one('x')] }).slice(0, -4))).toEqual(NOT_FOUND);
    expect(readReply('')).toEqual(NOT_FOUND);
    expect(readReply('{"format": "tripsheet-answers", oops}')).toEqual(NOT_FOUND);
    expect(readReply(reply({ version: 2 }))).toMatchObject({ ok: false, message: expect.stringContaining('version') });
    const bad = [{ extra: 1 }, { text: 5 }, { text: undefined }, { suggestions: {} }, { suggestions: [null] }, { suggestions: [{ ...one('x'), more: 1 }] }, { suggestions: [{ question: 'x', answer: 1, reason: '' }] }];
    for (const over of bad) expect(readReply(reply(over))).toMatchObject({ ok: false, message: expect.stringContaining('expected form') });
    expect(readReply(reply().replace('"text"', '"__proto__":{},"text"'))).toMatchObject({ ok: false });
    expect(readReply(reply({ suggestions: Array.from({ length: 11 }, (_, i) => one(`q${i}`)) }))).toMatchObject({ ok: false, message: expect.stringContaining('too many') });
  });

  it('cleans and cuts the texts, and keeps HTML and links as plain text', () => {
    const r = readReply(reply({ text: `<b>one</b> https://example.com\n\n\u202etwo\u0007 ${'x'.repeat(5000)}`, suggestions: [one('x', 'a1', `a\u200b\nb ${'y'.repeat(400)}`)] }));
    if (!r.ok) throw new Error(r.message);
    expect(r.text.startsWith('<b>one</b> https://example.com\n\ntwo xxx')).toBe(true);
    expect(r.text).toHaveLength(4000);
    expect(r.suggestions[0]!.reason).toHaveLength(300);
    expect(r.suggestions[0]!.reason.startsWith('a b yyy')).toBe(true);
  });

  it('refuses a paste over the limit, and gives up on one full of starts without hanging', () => {
    const start = '{"format":"tripsheet-answers",';
    expect(readReply('x'.repeat(100_001))).toMatchObject({ ok: false, message: expect.stringContaining('too long') });
    const full = start.repeat(4000).slice(0, 100_000), began = performance.now();
    expect(readReply(full)).toEqual(NOT_FOUND);
    expect(readReply('{ '.repeat(50_000))).toEqual(NOT_FOUND);
    expect(performance.now() - began).toBeLessThan(2000);
    expect(readReply(reply() + start.repeat(20))).toEqual(NOT_FOUND); // at most 20 starts are tried
  });

  it('the question text itself, pasted back, is no reply', () => {
    expect(readReply(packQuestions(queue, days, 0, { typed: reply(), pending: false }).text)).toEqual(NOT_FOUND);
  });
});

describe('AI-03 matching suggestions (design 0064, 5.2)', () => {
  it('gives the current offer of a known question, never the reply\'s own words', () => {
    const [m] = matchReply([one(can07.id, 'a4')], current);
    expect(m).toEqual({ kind: 'suggestion', id: can07.id, item: can07.item, offer: can07.item.offers[3], reason: 'because' });
  });

  it('unsure, an unknown offer, an unknown id and an answered question can not be accepted', () => {
    expect(matchReply([one(can07.id, 'unsure')], current)).toEqual([{ kind: 'unsure', id: can07.id, item: can07.item, reason: 'because' }]);
    for (const a of ['a5', 'A1', '', '__proto__', 'constructor', 'Cancelled order (business)']) expect(matchReply([one(can07.id, a)], current)).toMatchObject([{ kind: 'refused', message: MSG_NO_OFFER, id: can07.id }]);
    for (const id of ['__proto__', 'constructor', '', '2026-01-05.0000000000']) expect(matchReply([one(id)], current)).toEqual([{ kind: 'refused', message: MSG_GONE }]);
    const answered = current.map((q) => (q === can07 ? { ...q, item: { ...q.item, answered: { kind: 'gas' as const, key: 'k', value: {}, day: null } } } : q));
    for (const a of ['a1', 'unsure']) expect(matchReply([one(can07.id, a)], answered)).toMatchObject([{ kind: 'refused', message: MSG_ANSWERED, id: can07.id, item: { rule: 'CAN-07' } }]);
    // Accepted in the panel and applied since: the question is gone because it was answered.
    expect(matchReply([one('2026-01-05.0000000000')], current, new Set(['2026-01-05.0000000000']))).toEqual([{ kind: 'refused', message: MSG_ANSWERED }]);
  });

  it('two answers for one question drop both, also for __proto__', () => {
    const other = current.find((q) => q.item.rule === 'SEG-12')!;
    expect(matchReply([one(can07.id), one(other.id, 'a2'), one(can07.id, 'a2')], current)).toMatchObject([{ kind: 'refused', message: MSG_TWICE }, { kind: 'suggestion', id: other.id }]);
    expect(matchReply([one('__proto__'), one('__proto__')], current)).toEqual([{ kind: 'refused', message: MSG_TWICE }]);
  });

  it('a changed neighbor or a moved vehicle letter makes the old suggestion stale', () => {
    const items = dayItems(), k = items.findIndex((it) => it.reviews.some((r) => r.rule === 'CAN-07'));
    items[k - 1] = trip(items[k - 1]!.start, items[k - 1]!.end, { reviews: items[k - 1]!.reviews, category: { value: 'personal', confidence: 1, evidence: [] } });
    const changed = dayInput(items);
    expect(matchReply([one(can07.id)], askedQuestions(queueOf(changed), daysOf(changed)))).toEqual([{ kind: 'refused', message: MSG_GONE }]);
    const veh = current.find((q) => q.item.rule === 'VEH-03')!;
    const added = dayInput(dayItems(), { vehicles: [...input.vehicles, { ...input.vehicles[0]!, id: 'v-0', name: 'New' }] });
    expect(matchReply([one(veh.id)], askedQuestions(queueOf(added), daysOf(added)))).toEqual([{ kind: 'refused', message: MSG_GONE }]);
  });
});

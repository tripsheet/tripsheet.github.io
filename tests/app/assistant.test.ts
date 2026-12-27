// The assistant's panel (design 0064, 5.3 and 5.5; AI-05). Synthetic days only.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { packDay, packYear } from '../../src/ai/pack';
import { copyText, QuestionText, ReplyText } from '../../src/app/Assistant';
import { ALL_QUESTIONS, chooseSubject, isAbout, questionsSubject, type Choices } from '../../src/app/subject';
import { daysOf, MARK, queueOf, reportOf, VEHICLES } from '../helpers/assistantDay';

const unescape = (s: string): string => s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&amp;', '&');
const reply = (text: string, suggestions: object[] = []): string => JSON.stringify({ format: 'tripsheet-answers', version: 1, text, suggestions });

describe('chooseSubject: what the panel asks about at first', () => {
  const choices: Choices = { questions: [], days: ['day/2026-03-11', 'day/2026-03-10'], years: ['year/2026', 'year/2025'] };
  it('is what the page shows, else the newest day, or the newest year on the Report and the IRS log', () => {
    expect(chooseSubject('days', 'day/2026-03-10', null, choices)).toBe('day/2026-03-10');
    expect(chooseSubject('log', 'year/2025', null, choices)).toBe('year/2025');
    expect(chooseSubject('log', 'year/2019', null, choices)).toBe('year/2026');
    expect(chooseSubject('report', null, null, choices)).toBe('year/2026');
    for (const page of ['home', 'review', 'setup'] as const) expect(chooseSubject(page, null, null, choices)).toBe('day/2026-03-11');
    expect(chooseSubject('home', null, null, { questions: [], days: [], years: [] })).toBeNull();
  });
  it('is the open questions on Review, Home and Vehicles and settings, the ones shown first', () => {
    const shown = questionsSubject('2026-03-10', 'CLS-09'), open = { ...choices, questions: [shown, ALL_QUESTIONS] };
    expect(chooseSubject('review', shown, null, open)).toBe(shown);
    expect(chooseSubject('review', shown, null, { ...open, questions: [ALL_QUESTIONS] })).toBe(ALL_QUESTIONS); // none left with these filters
    for (const page of ['home', 'setup'] as const) expect(chooseSubject(page, null, null, open)).toBe(ALL_QUESTIONS);
    expect(chooseSubject('days', null, null, open)).toBe('day/2026-03-11');
    expect(chooseSubject('report', null, null, open)).toBe('year/2026');
    expect([isAbout(shown, { day: '2026-03-10', rule: 'CLS-09' }), isAbout(shown, { day: null, rule: 'CLS-09' }), isAbout(shown, { day: '2026-03-10', rule: 'SEG-12' }), isAbout(ALL_QUESTIONS, { day: null, rule: 'x' })]).toEqual([true, false, false, true]);
  });
  it('is the pick of the user, unless that day is gone', () => {
    expect(chooseSubject('days', 'day/2026-03-10', 'year/2025', choices)).toBe('year/2025');
    expect(chooseSubject('days', 'day/2026-03-10', 'day/2020-01-01', choices)).toBe('day/2026-03-10');
  });
});

describe('the question text on screen', () => {
  const day = packDay(queueOf(), daysOf(), '2026-01-05', false, { typed: 'Why?', pending: true })!;
  const html = renderToStaticMarkup(createElement(QuestionText, { packed: day, pending: true }));
  const box = unescape(/<textarea[^>]*>([\s\S]*?)<\/textarea>/.exec(html)![1]!);

  it('has the whole text in its box and the real names only outside it', () => {
    expect(box).toBe(day.text);
    expect(day.legend.length).toBeGreaterThan(0);
    for (const v of VEHICLES) expect(box).not.toContain(v.name);
    expect(box).not.toContain(MARK);
    for (const l of day.legend) expect(unescape(html.replace(/<textarea[\s\S]*?<\/textarea>/, ''))).toContain(`${l.name}: ${l.real}`);
  });
  it('holds no open question and asks for no suggestion', () => {
    for (const p of [day, packYear(reportOf(), 2026, { typed: '', pending: false })!]) {
      expect(p.shown).toBe(0);
      expect(p.text).not.toContain('"kind":"question"');
      expect(p.text).toContain('must be empty');
    }
  });
  it('says when answers are not applied yet', () => {
    expect(html).toContain('not applied to this text yet');
    expect(day.text).toContain('not applied to this data yet');
    expect(renderToStaticMarkup(createElement(QuestionText, { packed: day, pending: false }))).not.toContain('not applied to this text yet');
  });
});

describe('copyText', () => {
  it('copies exactly the text, and leaves it selected when the browser refuses', async () => {
    const box = { focus: vi.fn(), select: vi.fn() }, writeText = vi.fn().mockResolvedValue(undefined);
    expect(await copyText('a text', box, { writeText })).toBe('copied');
    expect(writeText).toHaveBeenCalledWith('a text');
    expect(box.select).not.toHaveBeenCalled();
    expect(await copyText('a text', box, { writeText: vi.fn().mockRejectedValue(new Error('no')) })).toBe('failed');
    expect(await copyText('a text', box, undefined)).toBe('failed'); // no clipboard outside a secure page
    expect(box.select).toHaveBeenCalledTimes(2);
  });
  it('no code of the app reads the clipboard', () => {
    const sources = import.meta.glob<string>('../../src/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true });
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(Object.entries(sources).filter(([, text]) => /readText|clipboard\??\.read|clipboardData|execCommand/.test(text)).map(([f]) => f)).toEqual([]);
  });
});

describe('AI-05 the reply on screen', () => {
  const show = (text: string): string => renderToStaticMarkup(createElement(ReplyText, { reply: text }));
  it('is plain text marked as the assistant\'s: HTML, links and formatting stay characters', () => {
    const words = '<img src=x onerror=alert(1)> <a href="https://example.com">x</a> [y](https://example.com) **z** javascript:alert(1)';
    const html = show(reply(words));
    expect(html).not.toMatch(/<(img|a|strong|script)\b/);
    expect(unescape(html)).toContain(words);
    expect(html).toContain('Written by the assistant, not by Tripsheet');
  });
  it('leaves the suggestions of a reply to the checked list (AI-04)', () => {
    const html = show(reply('Fine.', [{ question: '2026-01-05.0123456789', answer: 'a1', reason: 'Because of the orders.' }]));
    expect(html).toContain('Fine.');
    expect(html).not.toContain('Because');
    expect(html).not.toContain('<button');
  });
  it('says why a paste is refused, and nothing for an empty box', () => {
    expect(show('Sorry, I cannot help.')).toContain('No Tripsheet answer found in this text.');
    expect(show('  ')).toBe('');
  });
});

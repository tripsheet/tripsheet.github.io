// D-86 (4), STO-02, REV-05 (design 0064, 4.3): what the screens say about an answer that followed the assistant's suggestion.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { changedValue } from '../../src/app/itemText';
import { suggestedCount, suggestedNote, suggestedWhy } from '../../src/app/suggestedText';
import { WorkDayList } from '../../src/app/WorkDayList';
import { addRawSource, migrateVault, putAnswer } from '../../src/storage/vault';
import { readWorkDay, readWorkDays } from '../../src/worker/days';
import type { StoredAnswer } from '../../src/worker/protocol';
import { readQueue } from '../../src/worker/queue';
import { recompute } from '../../src/worker/recompute';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';

const TRIP = { start: Date.UTC(2026, 2, 2, 8, 30), end: Date.UTC(2026, 2, 2, 8, 45) };
const answer = (value: object, key = 'k'): StoredAnswer => ({ kind: 'categories', key, value: { ...TRIP, category: 'personal', ...value }, day: null });
const mark = { suggested: true };

it('names each marked answer once, and says nothing about the others', () => {
  expect(suggestedNote(answer({}))).toBe('');
  expect(suggestedNote(answer(mark))).toBe(' You gave this answer after the assistant suggested it.');
  expect(suggestedWhy([answer({}, 'a'), answer(mark, 'b'), answer(mark, 'b')], 'UTC', [])).toEqual(['You gave this answer after the assistant suggested it: Drive 02/03/2026, 08:30 to 02/03/2026, 08:45: Personal (not business)']);
  expect(suggestedCount([answer({}), answer({})])).toBe('');
  expect(suggestedCount([answer(mark)])).toBe(' You gave this answer after the assistant suggested it.');
  expect(suggestedCount([answer({}), answer(mark), answer(mark)])).toBe(' You gave 2 of these 3 answers after the assistant suggested them.');
});

it('Change under "Your answers" keeps the range only', () => {
  expect(changedValue({ ...TRIP, category: 'personal', keptFacts: ['x'], venue: { name: 'A', id: null }, ...mark }, 'category', 'delivery')).toEqual({ ...TRIP, category: 'delivery' });
});

it('the "Why" of the row that shows the answer says it, in the day view, and no other row does', async () => {
  const vault = await memoryDb(), work = await memoryDb();
  migrateVault(vault);
  vault.exec({ sql: "INSERT INTO setting (key, json) VALUES ('timeZone', ?)", bind: [JSON.stringify('UTC')] });
  addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'a'.repeat(64), importedAt: 1, bytes: new TextEncoder().encode(day) });
  const rows = async (value: object): Promise<string[]> => {
    putAnswer(vault, 'categories', { ...TRIP, category: 'personal', ...value });
    await recompute(vault, work, 1000);
    const { days, computedAt } = readWorkDays(vault, work), { first, last } = days[0]!;
    const none = (): void => {};
    const html = renderToStaticMarkup(createElement(WorkDayList, { detail: readWorkDay(vault, work, { computedAt, first, last })!, first, timeZone: 'UTC', selected: null, onSelect: none, onOpenNext: none,
      marking: null, onPick: none, onOffer: none, busy: false, onRemove: none, refuelNotes: [], queueItems: readQueue(vault, work).items, vehicles: [], onClock: none, onPlace: none, placing: null,
      road: { computedAt, onRoutes: none, onChanged: none }, google: null, onGoogle: none }));
    return html.split('<details class="why">').slice(1).map((h) => h.slice(0, h.indexOf('</details>'))).filter((h) => h.includes('the assistant suggested it'));
  };
  expect(await rows({})).toEqual([]);
  const said = await rows(mark);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain('You gave this answer after the assistant suggested it: Drive 02/03/2026, 08:30 to 02/03/2026, 08:45: Personal (not business)');
});

// The main flow in a real browser, on the production build (issue #537): import, report, backup, Advanced cleanup, restore.
// The second test answers a review question, applies it and undoes it (issue #550).
// They cover what the unit tests cannot: the screens and the page's side of the storage worker. Everything below is invented.
import { writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

// SRC-11 leaves out old Timeline history by today's date, so the one work day is always 10 days ago.
const DAY = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
const at = (time: string): string => `${DAY}T${time}:00Z`;

const HOME = '10.0000°, 20.0000°';
const STORE = '10.0500°, 20.0000°';
const CUSTOMER = '10.0800°, 20.0300°';
const PARK = '10.1200°, 20.0600°';
const visit = (from: string, to: string, placeId: string, latLng: string, semanticType = 'UNKNOWN') =>
  ({ startTime: at(from), endTime: at(to), visit: { topCandidate: { placeId, semanticType, placeLocation: { latLng } } } });
const drive = (from: string, to: string, start: string, end: string, distanceMeters: number) =>
  ({ startTime: at(from), endTime: at(to), activity: { start: { latLng: start }, end: { latLng: end }, distanceMeters, topCandidate: { type: 'IN_PASSENGER_VEHICLE' } } });

const TIMELINE = {
  semanticSegments: [
    visit('16:00', '17:00', 'home', HOME, 'HOME'),
    drive('17:00', '17:20', HOME, STORE, 6000),
    visit('17:20', '17:40', 'store', STORE),
    drive('17:40', '18:00', STORE, CUSTOMER, 5000),
    visit('18:00', '18:10', 'customer', CUSTOMER),
    drive('18:10', '18:40', CUSTOMER, HOME, 10000),
    visit('18:40', '20:00', 'home', HOME, 'HOME'),
  ],
};
/** The same first order, then a stop no order explains, a second order and home. */
const TIMELINE_WITH_QUESTION = {
  semanticSegments: [
    ...TIMELINE.semanticSegments.slice(0, 5),
    drive('18:10', '18:25', CUSTOMER, PARK, 6000),
    visit('18:25', '18:50', 'park', PARK),
    drive('18:50', '19:15', PARK, STORE, 11000),
    visit('19:15', '19:30', 'store', STORE),
    drive('19:30', '19:50', STORE, CUSTOMER, 5000),
    visit('19:50', '20:00', 'customer', CUSTOMER),
    drive('20:00', '20:30', CUSTOMER, HOME, 10000),
    visit('20:30', '22:00', 'home', HOME, 'HOME'),
  ],
};
const DOORDASH = [
  'ORDER_CREATED_TIME,ACTUAL_PICKUP_TIME,ACTUAL_DELIVERY_TIME,STORE_NAME,TOTAL_ITEM_COUNT,SUBTOTAL_IN_CENTS,ORDER_STATUS',
  `${DAY} 17:10:00,${DAY} 17:30:00,${DAY} 18:05:00,Test Burger,2,1500,Order Delivered`,
].join('\n');
const DOORDASH_TWO = `${DOORDASH}\n${DAY} 18:55:00,${DAY} 19:20:00,${DAY} 19:55:00,Test Burger,1,900,Order Delivered`;

/** Presses a button that opens the file picker and picks the files at these paths. */
async function pick(page: Page, button: string, files: string[]): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: button, exact: true }).click();
  await (await chooser).setFiles(files);
}

/** Opens the report from the home page, checks its business miles and goes back. */
async function expectBusinessMiles(page: Page, miles: string): Promise<void> {
  await page.getByRole('link', { name: 'Your tax year report' }).click();
  await expect(page.getByRole('heading', { name: `Totals ${DAY.slice(0, 4)}` })).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: /^Business miles:/ }).getByRole('button').first()).toHaveText(miles);
  await page.getByRole('link', { name: 'Home', exact: true }).click();
}

test('import, report, backup, Advanced cleanup and restore', async ({ page }, testInfo) => {
  const timeline = testInfo.outputPath('timeline.json');
  const orders = testInfo.outputPath('orders.csv');
  writeFileSync(timeline, JSON.stringify(TIMELINE));
  writeFileSync(orders, DOORDASH);

  await page.goto('/');
  const stored = (n: number) => expect(page.getByText(`Raw source files: ${n}`, { exact: true })).toBeVisible();
  await stored(0);

  await pick(page, 'Import files', [timeline, orders]);
  await expect(page.getByText('timeline.json: added (Timeline)')).toBeVisible();
  await expect(page.getByText('orders.csv: added (DoorDash)')).toBeVisible();
  await stored(2);
  await expectBusinessMiles(page, '3.1 mi'); // the 5,000 m from the store to the customer

  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download full backup' }).click();
  const backup = await (await downloading).path();
  await page.getByRole('group', { name: 'Was the file saved?' }).getByRole('button', { name: 'Yes' }).click();

  await page.getByText('Advanced cleanup', { exact: true }).click();
  await page.getByRole('listitem').filter({ hasText: 'orders.csv' }).getByRole('button', { name: 'Remove…' }).click();
  await page.getByRole('group', { name: 'Confirm cleanup' }).getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(page.getByText('Removed 1 file.')).toBeVisible();
  await stored(1);
  await expectBusinessMiles(page, '0.0 mi');

  await pick(page, 'Import vault or backup', [backup]);
  await page.getByRole('button', { name: 'Replace my data with the file' }).click();
  await stored(2);
  await expectBusinessMiles(page, '3.1 mi');
});

test('answer a review question, apply it and undo it', async ({ page }, testInfo) => {
  const timeline = testInfo.outputPath('timeline.json');
  const orders = testInfo.outputPath('orders.csv');
  writeFileSync(timeline, JSON.stringify(TIMELINE_WITH_QUESTION));
  writeFileSync(orders, DOORDASH_TWO);

  await page.goto('/');
  await pick(page, 'Import files', [timeline, orders]);
  await expect(page.getByText('orders.csv: added (DoorDash)')).toBeVisible();
  await expectBusinessMiles(page, '6.2 mi'); // the two deliveries; the drives to and from the unexplained stop wait for the answer

  const question = page.getByText('What was this stop?');
  const nothing = page.getByText('Nothing to review.', { exact: true });
  const waiting = page.getByText('Your answer:'); // STO-16 (e): saved, not applied yet
  const apply = page.getByRole('button', { name: 'Apply now' });
  // The rows under "Your answers", told from the questions by their text.
  const stored = page.getByRole('listitem').filter({ hasText: /^(Personal stop|Waiting for an order, or went back for one): / });

  await page.goto('/#review');
  await expect(question).toBeVisible();
  await page.getByRole('button', { name: /^Personal stop/ }).click();
  await expect(waiting).toContainText('Personal stop');
  await page.getByRole('button', { name: 'Waiting for an order, or went back for one (business)' }).click(); // CAN-07 (d): replaces the first answer
  await expect(waiting).toContainText('Waiting for an order, or went back for one');
  await expect(stored).toHaveCount(1);
  await expect(stored).toContainText('(not applied yet)');

  await apply.click();
  await expect(nothing).toBeVisible();
  await page.reload(); // STO-02: the answer is kept
  await expect(stored).toHaveCount(1);
  await expect(stored).toContainText('Waiting for an order, or went back for one');
  await expect(nothing).toBeVisible();
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await expectBusinessMiles(page, '16.8 mi'); // with the 17,000 m to the stop and back to the store

  await page.goto('/#review');
  await stored.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText('None yet.')).toBeVisible();
  await apply.click();
  await expect(question).toBeVisible();
  await page.getByRole('link', { name: 'Open day' }).click();
  await expect(page.getByRole('heading', { name: 'Work days' })).toBeVisible();
  await expect(question.first()).toBeVisible(); // REV-05: the day view asks the same question, on each row it is about
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await expectBusinessMiles(page, '6.2 mi');
});

test('a long review list is shown in parts', async ({ page }, testInfo) => {
  // Issue #577: thousands of questions at once ran a phone out of memory. 60 days with one question each.
  const move = (json: string, days: number): string => json.replaceAll(DAY, new Date(Date.parse(DAY) - days * 86_400_000).toISOString().slice(0, 10));
  const days = Array.from({ length: 60 }, (_, k) => 59 - k);
  const timeline = testInfo.outputPath('timeline.json');
  const orders = testInfo.outputPath('orders.csv');
  writeFileSync(timeline, JSON.stringify({ semanticSegments: days.flatMap((d) => JSON.parse(move(JSON.stringify(TIMELINE_WITH_QUESTION.semanticSegments), d)) as unknown[]) }));
  const [header, ...rows] = DOORDASH_TWO.split('\n');
  writeFileSync(orders, [header, ...days.flatMap((d) => rows.map((r) => move(r, d)))].join('\n'));

  await page.goto('/');
  await pick(page, 'Import files', [timeline, orders]);
  await expect(page.getByText('orders.csv: added (DoorDash)')).toBeVisible();
  await page.goto('/#review');
  const questions = page.getByText('What was this stop?');
  await expect(page.getByText('60 items. The first 50 are listed below.')).toBeVisible();
  await expect(questions).toHaveCount(50);
  await page.getByRole('button', { name: 'Show 10 more questions (10 left)' }).click();
  await expect(questions).toHaveCount(60);
  await expect(page.getByRole('button', { name: /more questions/ })).toHaveCount(0);
});

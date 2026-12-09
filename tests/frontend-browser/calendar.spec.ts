import { expect, test, type Page } from '@playwright/test';

const calendarDateKey = (date = new Date()) => `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const currentMonthRoute = () => `/calendar-proof#calendar/month/${calendarDateKey()}`;
const eventSlot = (page: Page) => page.locator('.calendar-slot-control').first();
const agenda = (page: Page) => page.locator('#calendar-agenda:not([hidden])');
const agendaEvent = (page: Page, title: string) => agenda(page).getByText(title, { exact: true });

async function displayedEvent(page: Page, title: string) {
  const agendaItem = agendaEvent(page, title);
  return await agendaItem.isVisible()
    ? agendaItem
    : page.getByText(title, { exact: true }).first();
}

async function eventTrigger(page: Page) {
  const slot = eventSlot(page);
  return await slot.isVisible()
    ? slot
    : agenda(page).getByRole('button', { name: 'Add an event', exact: true });
}

async function openEventEditor(page: Page) {
  await (await eventTrigger(page)).click();
  return page.getByRole('dialog', { name: 'Add event' });
}

async function openPhoneEventEditor(page: Page) {
  const addEvent = page.getByRole('button', { name: 'Add an event', exact: true });
  await addEvent.click();
  return page.getByRole('dialog', { name: 'Add event' });
}

test('revoked access clears retained events and closes the event editor', async ({ page }) => {
  await page.goto('/calendar-proof?revoke-access=1');
  await expect(agendaEvent(page, 'Morning briefing')).toBeVisible();
  await page.getByRole('button', { name: /Morning briefing/u }).last().click();
  await expect(page.getByRole('dialog', { name: 'Edit event' })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('alert')).toContainText('Calendar access was revoked.');
  await expect(page.getByText('Morning briefing', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(await eventTrigger(page)).toBeDisabled();
});

test('revoked access during event creation clears stale calendar state and revalidates permissions on retry', async ({ page }) => {
  await page.goto('/calendar-proof?revoke-mutation=create');
  await expect(agendaEvent(page, 'Morning briefing')).toBeVisible();
  const editor = await openEventEditor(page);
  await editor.getByLabel('Title').fill('Permission proof');
  await editor.getByRole('button', { name: 'Save event' }).click();

  await expect(page.getByRole('alert')).toContainText('Calendar access was revoked.');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Morning briefing', { exact: true })).toHaveCount(0);
  await expect(await eventTrigger(page)).toBeDisabled();

  await page.getByRole('button', { name: 'Refresh events' }).click();
  await expect(agendaEvent(page, 'Morning briefing')).toBeVisible();
  await expect(await eventTrigger(page)).toBeEnabled();
});

test('revoked access during event update clears stale state despite an older pending read', async ({ page }) => {
  await page.goto('/calendar-proof?revoke-mutation=update&slow-stale-read=1');
  await expect(agendaEvent(page, 'Morning briefing')).toBeVisible();
  await page.getByRole('button', { name: /Morning briefing/u }).last().click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await editor.getByLabel('Title').fill('Stale update');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await editor.getByRole('button', { name: 'Save event' }).click();

  await expect(page.getByRole('alert')).toContainText('Calendar access was revoked.');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Morning briefing', { exact: true })).toHaveCount(0);
  await expect.poll(async () => page.getByText('Morning briefing', { exact: true }).count()).toBe(0);
  await expect(await eventTrigger(page)).toBeDisabled();
});

test('revoked access during event deletion clears stale calendar state', async ({ page }) => {
  await page.goto('/calendar-proof?revoke-mutation=delete');
  await expect(agendaEvent(page, 'Morning briefing')).toBeVisible();
  await page.getByRole('button', { name: /Morning briefing/u }).last().click();
  await page.getByRole('dialog', { name: 'Edit event' }).getByRole('button', { name: 'Delete event' }).click();
  await page.getByRole('alertdialog', { name: 'Delete calendar event?' }).getByRole('button', { name: 'Delete event' }).click();

  await expect(page.getByRole('alert')).toContainText('Calendar access was revoked.');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Morning briefing', { exact: true })).toHaveCount(0);
  await expect(await eventTrigger(page)).toBeDisabled();
});

test('a failed source bootstrap recovers on manual refresh and restores event writes', async ({ page }) => {
  await page.goto('/calendar-proof?source-bootstrap-fails-once=1');
  await expect(page.getByRole('alert')).toContainText('Calendar sources are temporarily unavailable.');
  await expect(await eventTrigger(page)).toBeDisabled();
  await expect(page.getByText('Morning briefing', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Refresh events' }).click();
  await expect(agendaEvent(page, 'Morning briefing')).toBeVisible();
  await expect(await eventTrigger(page)).toBeEnabled();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.calendarSourceReads)).toBe('2');

  const editor = await openEventEditor(page);
  await editor.getByLabel('Title').fill('Recovered source write');
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(page.getByText('Recovered source write', { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.calendarMutations)).toBe('1');
});

test('an ordinary event refresh failure preserves loaded calendar state and write access', async ({ page }) => {
  await page.goto('/calendar-proof?event-refresh-fails-once=1');
  await expect(agendaEvent(page, 'Morning briefing')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('alert')).toContainText('Calendar events are temporarily unavailable.');
  await expect(agendaEvent(page, 'Morning briefing')).toBeVisible();
  await expect(await eventTrigger(page)).toBeEnabled();
});

test('Calendar opens its bare route in week view without the redundant page introduction', async ({ page }) => {
  await page.goto('/calendar-proof');
  const viewPicker = page.getByRole('group', { name: 'Calendar view' });
  await expect(viewPicker.getByRole('button', { name: 'Week', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('Week view')).toBeVisible();
  await expect(page.getByLabel('Month view')).toHaveCount(0);
  await expect(page.getByText('Private workspace · Mock data', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add event', exact: true })).toHaveCount(0);
});

test('Calendar keeps event creation visible for a populated day on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/calendar-proof');
  await expect(page.getByText('Morning briefing', { exact: true }).last()).toBeVisible();
  const addEvent = page.getByRole('button', { name: 'Add an event', exact: true });
  await expect(addEvent).toBeInViewport();
  await addEvent.click();
  await expect(page.getByRole('dialog', { name: 'Add event' })).toBeVisible();
});

test('event week selection moves both dates while retaining the time and duration', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/calendar-proof');
  const editor = await openPhoneEventEditor(page);
  await editor.getByLabel('Starts').fill('2026-11-16T21:38');
  await editor.getByLabel('Ends').fill('2026-11-17T22:08');
  const week = editor.getByRole('group', { name: 'Event week' });
  await expect(week.getByRole('button', { name: 'Move event to Monday, 16 November', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await week.getByRole('button', { name: 'Move event to Wednesday, 18 November', exact: true }).click();
  await expect(editor.getByLabel('Starts')).toHaveValue('2026-11-18T21:38');
  await expect(editor.getByLabel('Ends')).toHaveValue('2026-11-19T22:08');
  await editor.getByLabel('All-day event').check();
  await week.getByRole('button', { name: 'Move event to Friday, 20 November', exact: true }).click();
  await expect(editor.getByLabel('Starts')).toHaveValue('2026-11-20');
  await expect(editor.getByLabel('Ends')).toHaveValue('2026-11-21');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('selecting days within a loaded calendar interval updates the agenda without fetching again', async ({ page }) => {
  await page.goto(currentMonthRoute());
  await expect(page.getByText('Morning briefing', { exact: true })).toBeVisible();
  const initialReads = await page.evaluate(() => Number(document.documentElement.dataset.calendarReads));
  const currentMonth = page.locator('.calendar-day:not(.outside)');
  await currentMonth.nth(1).click();
  await currentMonth.nth(4).click();
  await currentMonth.nth(7).click();
  await expect(currentMonth.nth(7)).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => Number(document.documentElement.dataset.calendarReads))).toBe(initialReads);

  await page.getByRole('button', { name: 'Next month', exact: true }).click();
  await expect.poll(() => page.evaluate(() => Number(document.documentElement.dataset.calendarReads))).toBe(initialReads + 1);
  await page.getByRole('button', { name: 'Week', exact: true }).click();
  await expect.poll(() => page.evaluate(() => Number(document.documentElement.dataset.calendarReads))).toBe(initialReads + 2);
  const weekReads = await page.evaluate(() => Number(document.documentElement.dataset.calendarReads));
  await page.getByRole('button', { name: 'Day', exact: true }).click();
  await expect.poll(() => page.evaluate(() => Number(document.documentElement.dataset.calendarReads))).toBe(weekReads + 1);
});

test('Calendar combines sources and supports event creation and filtering', async ({ page }, testInfo) => {
  await page.goto(currentMonthRoute());
  await expect(page.getByText('Morning briefing', { exact: true })).toBeVisible();
  await expect(page.getByText('Property viewing', { exact: true })).toBeVisible();
  const selectedDay = page.locator('.calendar-day.selected');
  await expect(selectedDay.getByText('+2 more', { exact: true })).toBeVisible();
  if (testInfo.project.name === 'chromium') await page.screenshot({ path: '.data/calendar-desktop.png', fullPage: true });
  await page.getByLabel(/Viewings/u).uncheck();
  await expect(page.getByText('Property viewing', { exact: true })).toHaveCount(0);
  await page.getByLabel(/Viewings/u).check();
  await page.getByRole('button', { name: 'Week', exact: true }).click();
  const editor = await openEventEditor(page);
  await expect(editor).toBeVisible();
  await editor.getByLabel('Title').fill('Vendor call');
  await editor.getByLabel('Calendar').selectOption('outlook-viewings');
  await editor.getByLabel('Location').fill('Teams');
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Vendor call', { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.calendarMutations)).toBe('1');
});

test('Calendar preserves an edit after a revision conflict', async ({ page }) => {
  await page.goto('/calendar-proof?conflict=1');
  await page.getByRole('button', { name: /Morning briefing/u }).last().click();
  await expect(page.getByRole('dialog', { name: 'Edit event' })).toBeVisible();
  await page.getByLabel('Title').fill('Updated briefing');
  await page.getByRole('button', { name: 'Save event' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await expect(editor.getByRole('alert')).toContainText('changed elsewhere');
  await expect(editor).toBeVisible();
  await expect(page.getByLabel('Title')).toHaveValue('Updated briefing');
});

test('Calendar edits and deletes an existing event', async ({ page }) => {
  await page.goto('/calendar-proof');
  await page.getByRole('button', { name: /Morning briefing/u }).last().click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await editor.getByLabel('Title').fill('Team briefing');
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(agendaEvent(page, 'Team briefing')).toBeVisible();
  await page.getByRole('button', { name: /Team briefing/u }).last().click();
  await page.getByRole('dialog', { name: 'Edit event' }).getByRole('button', { name: 'Delete event' }).click();
  const confirmation = page.getByRole('alertdialog', { name: 'Delete calendar event?' });
  await expect(confirmation).toContainText('This permanently removes “Team briefing”');
  await confirmation.getByRole('button', { name: 'Cancel' }).click();
  await expect(agendaEvent(page, 'Team briefing')).toBeVisible();
  await page.getByRole('dialog', { name: 'Edit event' }).getByRole('button', { name: 'Delete event' }).click();
  await page.getByRole('alertdialog', { name: 'Delete calendar event?' }).getByRole('button', { name: 'Delete event' }).click();
  await expect(page.getByText('Team briefing', { exact: true })).toHaveCount(0);
});

test('Calendar delete confirmation remains usable on a short phone', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.goto('/calendar-proof');
  await page.getByRole('button', { name: /Morning briefing/u }).last().click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await editor.getByRole('button', { name: 'Delete event' }).click();
  const confirmation = page.getByRole('alertdialog', { name: 'Delete calendar event?' });
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText('Morning briefing');
  for (const target of [confirmation.getByRole('button', { name: 'Cancel' }), confirmation.getByRole('button', { name: 'Delete event' })])
    expect(await target.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  if (testInfo.project.name === 'chromium') await page.screenshot({ path: testInfo.outputPath('calendar-delete-dialog-320-short.png') });
  await confirmation.getByRole('button', { name: 'Cancel' }).focus();
  await page.keyboard.press('Tab');
  await expect.poll(() => confirmation.evaluate(dialog => dialog.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(confirmation).toHaveCount(0);
  await expect(editor).toBeVisible();
});

test('Calendar canonicalises a legacy all-day end without extending its inclusive date', async ({ page }) => {
  await page.goto(currentMonthRoute());
  await page.locator('.calendar-day').filter({ hasText: 'Personal leave' }).click();
  await page.getByRole('button', { name: /Personal leave/u }).click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  const inclusiveEnd = await editor.getByLabel('Ends').inputValue();
  expect(inclusiveEnd).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.calendarLastMutation)).toContain('T00:00:00.000Z');
  await page.locator('.calendar-day').filter({ hasText: 'Personal leave' }).click();
  await page.getByRole('button', { name: /Personal leave/u }).click();
  await expect(page.getByRole('dialog', { name: 'Edit event' }).getByLabel('Ends')).toHaveValue(inclusiveEnd);
});

test('Calendar creates a one-day all-day event from the default same-date inputs', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-11-14T12:00:00Z') });
  await page.goto('/calendar-proof');
  const editor = await openEventEditor(page);
  await editor.getByLabel('Title').fill('Office closed');
  await editor.getByLabel('All-day event').check();
  expect((await editor.getByLabel('Starts').inputValue()).slice(0, 10)).toBe((await editor.getByLabel('Ends').inputValue()).slice(0, 10));
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(await displayedEvent(page, 'Office closed')).toBeVisible();
});

test('Calendar uses date-only controls for all-day events on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/calendar-proof');
  await expect(page.locator('.calendar-agenda').getByText('Morning briefing', { exact: true })).toBeVisible();
  const editor = await openPhoneEventEditor(page);
  await editor.getByLabel('Title').fill('Office closed');
  await editor.getByLabel('All-day event').check();
  await expect(editor.getByLabel('Starts')).toHaveAttribute('type', 'date');
  await editor.getByLabel('Starts').fill('2026-12-03');
  await editor.getByLabel('Ends').fill('2026-12-04');
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.calendarLastMutation)).toContain('2026-12-05T00:00:00.000Z');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('Calendar shows a UTC-midnight summer all-day event on one inclusive date', async ({ page }) => {
  await page.goto('/calendar-proof#calendar/month/2026-07-13');
  await expect(page.getByRole('button', { name: /^Monday, 13 July, 1 events$/u })).toContainText('Summer leave');
  await expect(page.getByRole('button', { name: /^Tuesday, 14 July, 0 events$/u })).not.toContainText('Summer leave');
  await page.getByRole('group', { name: 'Calendar view' }).getByRole('button', { name: 'Week', exact: true }).click();
  const summerLeave = page.getByLabel('Week view').locator('.calendar-all-day').getByRole('button', { name: 'Summer leave' });
  await expect(summerLeave).not.toHaveClass(/starts-before|ends-after/u);
});

test.describe('Calendar legacy all-day fetch boundaries', () => {
  test.use({ timezoneId: 'Etc/GMT+12' });

  test('fetches a UTC+12 legacy date in UTC-12 while excluding padding-only timed events', async ({ page }) => {
    await page.goto('/calendar-proof?extreme-boundary=1#calendar/day/2026-07-13');
    await expect(page.getByLabel('Day view').getByRole('button', { name: 'UTC+12 legacy leave' })).toBeVisible();
    await expect(page.getByText('Padding-only call', { exact: true })).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.calendarLastQuery)).toBe(JSON.stringify({
      start: '2026-07-12T12:00:00.000Z',
      end: '2026-07-15T12:00:00.000Z',
    }));
  });
});

test.describe('Calendar canonical all-day dates at UTC+14', () => {
  test.use({ timezoneId: 'Pacific/Kiritimati' });

  test('keeps the UTC-midnight date fixed while querying the padded local day', async ({ page }) => {
    await page.goto('/calendar-proof#calendar/day/2026-07-13');
    await expect(page.getByLabel('Day view').getByRole('button', { name: 'Summer leave' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.calendarLastQuery)).toBe(JSON.stringify({
      start: '2026-07-11T10:00:00.000Z',
      end: '2026-07-14T10:00:00.000Z',
    }));
  });
});

test('Calendar gives an all-day event a valid timed end when all-day is cleared', async ({ page }) => {
  await page.goto(currentMonthRoute());
  await page.locator('.calendar-day').filter({ hasText: 'Personal leave' }).click();
  await page.getByRole('button', { name: /Personal leave/u }).click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await editor.getByLabel('All-day event').uncheck();
  expect(await editor.getByLabel('Ends').inputValue()).not.toBe(await editor.getByLabel('Starts').inputValue());
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('Calendar handles empty source filters and events spanning midnight', async ({ page }) => {
  // Freeze the browser clock so the harness's relative seeding and the
  // expected dates below cannot straddle a midnight boundary.
  await page.clock.install({ time: new Date('2026-11-14T12:00:00Z') });
  await page.goto('/calendar-proof#calendar/month/2026-11-14');
  const tomorrowKey = '2026-11-15';
  const tomorrowCell = page.locator('.calendar-day').filter({ has: page.locator(`time[datetime="${tomorrowKey}"]`) });
  await expect(tomorrowCell).toBeVisible();
  await tomorrowCell.click();
  await expect(page.getByText('Overnight handover', { exact: true })).toBeVisible();
  await page.getByLabel(/Work/u).uncheck();
  await page.getByLabel(/Viewings/u).uncheck();
  await expect(page.getByText('Overnight handover', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Nothing planned for this day.', { exact: true })).toBeVisible();
});

test('Calendar closes its editor with Escape and restores trigger focus', async ({ page }) => {
  await page.goto('/calendar-proof');
  const addEvent = await eventTrigger(page);
  await addEvent.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Add event' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(addEvent).toBeFocused();
});

test('Calendar keeps the complete six-week month inside desktop viewports', async ({ page }) => {
  for (const viewport of [{ width: 1280, height: 720 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport);
    await page.goto(currentMonthRoute());
    const lastDay = page.locator('.calendar-grid .calendar-day').last();
    await expect(lastDay).toBeVisible();
    const box = await lastDay.boundingBox();
    expect(box).not.toBeNull();
    expect((box?.y ?? viewport.height) + (box?.height ?? 1)).toBeLessThanOrEqual(viewport.height);
    await expect(page.locator('main.calendar-main')).toHaveCSS('height', `${String(viewport.height)}px`);
  }
});

test('Calendar keeps month event titles readable at 960px when side panels are closed and preserves dark-mode active day contrast', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 800 });
  await page.goto(currentMonthRoute());
  const eventChip = page.locator('.calendar-day__events > span').filter({ hasText: 'Morning briefing' }).first();
  await expect(eventChip).toBeVisible();
  expect(await eventChip.evaluate(element => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThan(0);

  await page.evaluate(() => { document.documentElement.dataset['appearance'] = 'dark'; });
  await page.setViewportSize({ width: 390, height: 844 });
  const editor = await openPhoneEventEditor(page);
  const selectedDay = editor.locator('.calendar-editor-week__days button[aria-pressed="true"]');
  await expect(selectedDay).toHaveCSS('color', 'rgb(7, 21, 34)');
  await expect(selectedDay.locator('strong')).toHaveCSS('color', 'rgb(7, 21, 34)');
});

test('Calendar navigates week and day views and returns to today', async ({ page }, testInfo) => {
  await page.goto('/calendar-proof');
  const viewPicker = page.getByRole('group', { name: 'Calendar view' });
  const period = page.locator('.calendar-toolbar h2');

  await expect(viewPicker.getByRole('button', { name: 'Week', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('Week view')).toBeVisible();
  const currentWeek = await period.textContent();
  await page.getByRole('button', { name: 'Next week' }).click();
  await expect(period).not.toHaveText(currentWeek ?? '');
  await page.getByRole('button', { name: 'Previous week' }).click();
  await expect(period).toHaveText(currentWeek ?? '');
  await page.getByRole('button', { name: 'Next week' }).click();
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(period).toHaveText(currentWeek ?? '');
  if (testInfo.project.name === 'chromium') {
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); window.scrollTo(0, 0); });
    await page.locator('main.calendar-main').evaluate(main => { main.scrollTo(0, 0); });
    await page.mouse.move(600, 100);
    await page.screenshot({ path: '.data/calendar-week.png' });
  }

  await viewPicker.getByRole('button', { name: 'Day', exact: true }).click();
  await expect(viewPicker.getByRole('button', { name: 'Day', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('Day view')).toBeVisible();
  const currentDay = await period.textContent();
  await page.getByRole('button', { name: 'Previous day' }).click();
  await expect(period).not.toHaveText(currentDay ?? '');
  await page.getByRole('button', { name: 'Next day' }).click();
  await expect(period).toHaveText(currentDay ?? '');
  await page.getByRole('button', { name: 'Previous day' }).click();
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(period).toHaveText(currentDay ?? '');
  if (testInfo.project.name === 'chromium') {
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); window.scrollTo(0, 0); });
    await page.locator('main.calendar-main').evaluate(main => { main.scrollTo(0, 0); });
    await page.mouse.move(600, 100);
    await page.screenshot({ path: '.data/calendar-day.png' });
  }
});

test('Calendar restores its dated view after refresh and browser navigation', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-11-14T12:00:00Z') });
  const today = new Date('2026-11-14T12:00:00Z');
  const initial = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7);
  const initialKey = `${String(initial.getFullYear()).padStart(4, '0')}-${String(initial.getMonth() + 1).padStart(2, '0')}-${String(initial.getDate()).padStart(2, '0')}`;
  await page.goto(`/calendar-proof#calendar/week/${initialKey}`);
  const viewPicker = page.getByRole('group', { name: 'Calendar view' });
  await expect(viewPicker.getByRole('button', { name: 'Week', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('Week view')).toBeVisible();

  await page.getByRole('button', { name: 'Next week' }).click();
  const nextWeekUrl = page.url();
  expect(nextWeekUrl).toMatch(/#calendar\/week\/\d{4}-\d{2}-\d{2}$/u);
  expect(nextWeekUrl).not.toContain(initialKey);
  await page.reload();
  await expect(viewPicker.getByRole('button', { name: 'Week', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(nextWeekUrl);

  await viewPicker.getByRole('button', { name: 'Day', exact: true }).click();
  await expect(page).toHaveURL(/#calendar\/day\/\d{4}-\d{2}-\d{2}$/u);
  await page.goBack();
  await expect(viewPicker.getByRole('button', { name: 'Week', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(nextWeekUrl);
  await page.goForward();
  await expect(viewPicker.getByRole('button', { name: 'Day', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('Calendar separates overlapping events and keeps all-day events in their own lane', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/calendar-proof');
  const week = page.getByLabel('Week view');
  const allDay = week.locator('.calendar-all-day');
  await expect(week.getByText('All day', { exact: true })).toBeVisible();
  await expect(allDay.getByRole('button', { name: /Team leave/u })).toBeVisible();

  const briefing = week.locator('.calendar-timed-event').filter({ hasText: 'Morning briefing' });
  const viewing = week.locator('.calendar-timed-event').filter({ hasText: 'Property viewing' });
  await expect(briefing).toBeVisible();
  await expect(viewing).toBeVisible();
  const [briefingBox, briefingTitleBox, viewingBox, weekBox] = await Promise.all([
    briefing.boundingBox(), briefing.locator('strong').boundingBox(), viewing.boundingBox(), week.boundingBox(),
  ]);
  expect(briefingBox).not.toBeNull();
  expect(briefingTitleBox).not.toBeNull();
  expect(viewingBox).not.toBeNull();
  expect(weekBox).not.toBeNull();
  expect((briefingBox?.x ?? 0) + (briefingBox?.width ?? 0)).toBeLessThanOrEqual((weekBox?.x ?? 0) + (weekBox?.width ?? 0) + 1);
  expect((viewingBox?.x ?? 0) + (viewingBox?.width ?? 0)).toBeLessThanOrEqual((weekBox?.x ?? 0) + (weekBox?.width ?? 0) + 1);
  expect(briefingTitleBox?.y ?? 0).toBeGreaterThanOrEqual(briefingBox?.y ?? 0);
  expect((briefingTitleBox?.y ?? 0) + (briefingTitleBox?.height ?? 0)).toBeLessThanOrEqual((briefingBox?.y ?? 0) + (briefingBox?.height ?? 0) + 1);
  expect(Math.max(briefingBox?.x ?? 0, viewingBox?.x ?? 0)).toBeGreaterThan(Math.min((briefingBox?.x ?? 0) + (briefingBox?.width ?? 0), (viewingBox?.x ?? 0) + (viewingBox?.width ?? 0)) - 2);
  expect(Math.max(briefingBox?.y ?? 0, viewingBox?.y ?? 0)).toBeLessThan(Math.min((briefingBox?.y ?? 0) + (briefingBox?.height ?? 0), (viewingBox?.y ?? 0) + (viewingBox?.height ?? 0)));
});

test('Calendar exposes read-only details without offering mutations', async ({ page }) => {
  await page.goto('/calendar-proof');
  await expect(page.locator('.calendar-sources label').filter({ hasText: 'Team' })).not.toContainText('Read only');
  const teamLeave = page.getByRole('button', { name: /Team leave/u }).last();
  await teamLeave.click();
  const details = page.getByRole('dialog', { name: 'Event details' });
  await expect(details).toContainText('can be viewed but not changed');
  await expect.poll(() => details.evaluate(dialog => dialog.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Tab');
  await expect.poll(() => details.evaluate(dialog => dialog.contains(document.activeElement))).toBe(true);
  await expect(details.getByRole('button', { name: 'Save event' })).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'Delete event' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(teamLeave).toBeFocused();

  const editor = await (await eventSlot(page).isVisible() ? openEventEditor(page) : openPhoneEventEditor(page));
  const destinationNames = await editor.getByLabel('Calendar').locator('option').allTextContents();
  expect(destinationNames).toEqual(expect.arrayContaining([expect.stringContaining('Work'), expect.stringContaining('Viewings')]));
  expect(destinationNames.join(' ')).not.toContain('Team');
  await editor.getByRole('button', { name: 'Close event editor' }).click();

  await page.getByRole('button', { name: /Morning briefing/u }).last().click();
  await expect(page.getByRole('dialog', { name: 'Edit event' }).getByRole('button', { name: 'Save event' })).toBeVisible();
});

test('Calendar keeps a midnight day-grid selection at 00:00', async ({ page }) => {
  await page.goto('/calendar-proof');
  await page.getByRole('group', { name: 'Calendar view' }).getByRole('button', { name: 'Day', exact: true }).click();
  const timeline = page.getByLabel('Day view');
  const scroller = timeline.locator('.calendar-timeline__scroll');
  await scroller.evaluate(element => { element.scrollTop = 0; });
  const slot = timeline.getByRole('button', { name: /Add event on/u });
  await slot.click({ position: { x: 10, y: 2 } });
  await expect(page.getByRole('dialog', { name: 'Add event' }).getByLabel('Starts')).toHaveValue(/T00:00$/u);
});

test('Calendar time slots support keyboard time selection and restore focus', async ({ page }) => {
  await page.goto('/calendar-proof');
  await page.getByRole('group', { name: 'Calendar view' }).getByRole('button', { name: 'Day', exact: true }).click();
  const slot = page.getByLabel('Day view').getByRole('button', { name: /Add event on/u });
  await slot.focus();
  await page.keyboard.press('ArrowDown');
  await expect(slot).toHaveAttribute('aria-label', /at 09:30/u);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Add event' }).getByLabel('Starts')).toHaveValue(/T09:30$/u);
  await page.getByRole('button', { name: 'Close event editor' }).click();
  await expect(slot).toBeFocused();
});

test('Calendar renders distinct month, week and day views on phones and tablets', async ({ page }, testInfo) => {
  for (const width of [320, 390, 589, 768, 1024]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(currentMonthRoute());
    await page.evaluate(() => { document.documentElement.dataset.appearance = 'dark'; });
    const viewPicker = page.getByRole('group', { name: 'Calendar view' });
    const month = page.getByLabel('Month view', { exact: true });
    await expect(month).toBeVisible();
    await expect(month.locator('.calendar-day')).toHaveCount(42);
    await expect(month.locator('.calendar-day').last()).toBeInViewport();
    const lastDate = month.locator('.calendar-day:not(.outside)').last();
    await lastDate.click();
    await expect(lastDate).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Today', exact: true }).click();
    if (width < 768) {
      for (const control of [
        page.getByRole('button', { name: 'Today', exact: true }),
        page.getByRole('button', { name: 'Calendars', exact: true }),
        page.getByRole('button', { name: 'Day details', exact: true }),
        page.getByRole('button', { name: 'Refresh events', exact: true }),
        ...(['Month', 'Week', 'Day'] as const).map(name => viewPicker.getByRole('button', { name, exact: true })),
      ]) expect(await control.evaluate(element => element.getBoundingClientRect().height), `${String(width)}px control height`).toBeGreaterThanOrEqual(44);
    }

    for (const view of ['Week', 'Day'] as const) {
      await viewPicker.getByRole('button', { name: view, exact: true }).click();
      const timeline = page.getByLabel(`${view} view`, { exact: true });
      await expect(timeline).toBeVisible();
      await expect(month).toHaveCount(0);
      await expect(timeline.locator('.calendar-time-day')).toHaveCount(view === 'Week' ? 7 : 1);
      if (view === 'Week' && width < 768) {
        await expect(timeline.locator('.calendar-timeline__body')).toBeHidden();
        const pickerDays = timeline.locator('.calendar-timeline__header>button');
        await expect(pickerDays).toHaveCount(7);
        const selectedPickerDay = pickerDays.filter({ has: page.locator('strong.today') });
        await expect(selectedPickerDay).toHaveClass(/selected/u);
        await expect(selectedPickerDay).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('.calendar-agenda')).toBeVisible();
        const allDayEvent = timeline.getByRole('button', { name: /Team leave/u });
        await expect(allDayEvent).toBeVisible();
        expect(await allDayEvent.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        if (width === 390 && testInfo.project.name === 'chromium') await page.screenshot({ path: '.data/calendar-mobile-week.png', fullPage: true });
        continue;
      }
      const geometry = await timeline.evaluate(element => {
        const header = element.querySelector('.calendar-timeline__header>button')?.getBoundingClientRect();
        const column = element.querySelector('.calendar-time-day')?.getBoundingClientRect();
        const scroll = element.querySelector('.calendar-timeline__scroll');
        return { headerX: header?.x, columnX: column?.x, headerWidth: header?.width, columnWidth: column?.width,
          viewportHeight: scroll?.clientHeight ?? 0, contentHeight: scroll?.scrollHeight ?? 0 };
      });
      expect(geometry.headerX).toBeCloseTo(geometry.columnX ?? 0, 0);
      expect(geometry.headerWidth).toBeCloseTo(geometry.columnWidth ?? 0, 0);
      expect(geometry.viewportHeight).toBeGreaterThan(150);
      expect(geometry.contentHeight).toBeGreaterThan(geometry.viewportHeight);
      const briefing = timeline.getByRole('button', { name: /Morning briefing/u });
      await briefing.scrollIntoViewIfNeeded();
      if (width < 768) expect(await briefing.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
      await briefing.click();
      await expect(page.getByRole('dialog', { name: 'Edit event' })).toBeVisible();
      await page.getByRole('button', { name: 'Close event editor' }).click();
      const lateEvent = timeline.getByRole('button', { name: /Overnight handover/u }).first();
      await lateEvent.scrollIntoViewIfNeeded();
      await expect(lateEvent).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (width === 390 && testInfo.project.name === 'chromium')
        await page.screenshot({ path: `.data/calendar-mobile-${view.toLowerCase()}.png`, fullPage: true });
    }
  }
});

test('Calendar adapts retained desktop panel defaults when resized to a phone', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto('/calendar-proof');
  await expect(page.getByRole('button', { name: 'Day details' })).toHaveAttribute('aria-expanded', 'false');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: 'Day details' })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.calendar-agenda')).toBeVisible();
  await expect(page.getByLabel('Week view').locator('.calendar-timeline__body')).toBeHidden();
});

test('Calendar month keeps its selected-day agenda accessible on a phone', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 667 });
  await page.goto(currentMonthRoute());
  await expect(page.getByLabel('Month view', { exact: true })).toBeVisible();
  const agenda = page.locator('.calendar-agenda');
  await expect(agenda.getByText('Morning briefing', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const finalEvent = agenda.getByRole('button', { name: /Overnight handover/u });
  await finalEvent.scrollIntoViewIfNeeded();
  await expect(finalEvent).toBeInViewport();
  if (testInfo.project.name === 'chromium') {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('main.calendar-main').evaluate(main => { main.scrollTo(0, 0); });
    await page.screenshot({ path: '.data/calendar-mobile.png', fullPage: true });
  }
});

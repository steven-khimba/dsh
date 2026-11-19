import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('short task titles have usable touch targets in the list view', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  const task = { id: '11111111-1111-4111-8111-111111111111', title: 'Go', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: Array.from({ length: 8 }, (_, index) => ({ id: `step-${String(index)}`, title: index === 0 ? 'Confirm time' : `Checklist step ${String(index + 1)}`, done: false })), sources: [], conversations: [], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const tasks = [task, ...['Send brochure', 'Confirm viewing', 'Call solicitor', 'Review photographs', 'Follow up enquiry', 'Check offer details', 'Prepare valuation'].map((title, index) => ({ ...task, id: `compact-${String(index)}`, title }))];
  let preferences = { proactive: true, view: 'board', timeZone: 'Europe/Dublin' };
  await page.route('**/api/todo/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) {
      if (route.request().method() === 'PATCH') preferences = { ...preferences, ...route.request().postDataJSON() as Partial<typeof preferences> };
      return route.fulfill({ headers, json: preferences });
    }
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks, boardRevision: 1, nextCursor: null } });
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  const title = page.getByRole('button', { name: 'Go', exact: true });
  await expect(title).toBeVisible();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 740 });
    const box = await title.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.y).toBeLessThan(240);
    const row = await page.locator('.todo-list .todo-card').first().boundingBox();
    expect(row!.height).toBeLessThanOrEqual(84);
    await expect(page.getByLabel('Filter by due date')).not.toBeVisible();
    await expect(page.getByLabel('Workspace time zone')).not.toBeVisible();
    await expect.poll(() => page.locator('html').evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    await title.focus();
    await expect(title).toBeFocused();
    await page.keyboard.press('Enter');
    const editor = page.getByRole('dialog', { name: 'Edit to-do' });
    await expect(editor).toBeVisible();
    const checklistTarget = editor.locator('.todo-check__toggle').first();
    const targetBox = await checklistTarget.boundingBox();
    expect(targetBox!.height).toBeGreaterThanOrEqual(44);
    await checklistTarget.getByText('Confirm time', { exact: true }).click();
    await expect(editor.getByRole('checkbox', { name: 'Complete Confirm time' })).toBeChecked();
    const saveBox = await editor.getByRole('button', { name: 'Save changes' }).boundingBox();
    expect(saveBox).not.toBeNull();
    expect(saveBox!.y + saveBox!.height).toBeLessThanOrEqual(740);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('heading', { name: 'To-Do', exact: true }).click();
  await page.screenshot({ path: 'output/playwright/todo-compact-mobile.png' });
  await expect(page.getByRole('button', { name: 'Board', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'List', exact: true })).toHaveCount(0);
  for (const name of ['Search', 'Filters', 'To-Do settings', 'Archive']) {
    const box = await page.getByRole('button', { name, exact: true }).boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByLabel('Search to-dos').fill('brochure');
  await expect(page.locator('.todo-list .todo-card')).toHaveCount(1);
  await page.getByLabel('Search to-dos').fill('');
  await page.getByRole('button', { name: 'To-Do settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'To-Do settings' });
  await settings.getByRole('checkbox').click();
  await expect(settings.getByRole('checkbox')).not.toBeChecked();
  await expect.poll(() => preferences.proactive).toBe(false);
  await settings.getByLabel('Workspace time zone').fill('not-a-time-zone');
  await settings.getByRole('button', { name: 'Save time zone' }).click();
  await expect(settings.getByRole('alert')).toContainText('Enter a valid time zone');
  expect(preferences.timeZone).toBe('Europe/Dublin');
  await settings.getByLabel('Workspace time zone').fill('Europe/London');
  await settings.getByRole('button', { name: 'Save time zone' }).click();
  await expect.poll(() => preferences.timeZone).toBe('Europe/London');
  await page.getByRole('button', { name: 'Close To-Do settings' }).click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: 'output/playwright/todo-compact-desktop.png' });
});

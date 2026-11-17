import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('status and priority filters combine in board and list views', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  const statuses = ['todo', 'in_progress', 'waiting', 'done'];
  const priorities = ['low', 'normal', 'high'];
  const tasks = statuses.flatMap((status, index) => priorities.map((priority, position) => ({
    id: `task-${String(index)}-${String(position)}`, title: `${status} ${priority}`, notes: '', dueDate: null,
    priority, status, checklist: [], sources: [], conversations: [], archived: false, revision: 1,
    createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z',
  })));
  const requests: string[] = [];
  let view = 'board';
  await page.route('**/api/todo/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/preferences')) {
      if (route.request().method() === 'PATCH') view = (route.request().postDataJSON() as { view?: string }).view ?? view;
      return route.fulfill({ headers, json: { proactive: true, view, timeZone: 'Europe/Dublin' } });
    }
    if (url.pathname.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (url.pathname.endsWith('/tasks')) {
      requests.push(url.search);
      const status = url.searchParams.get('status');
      const priority = url.searchParams.get('priority');
      return route.fulfill({ headers, json: { tasks: tasks.filter(task => (!status || task.status === status) && (!priority || task.priority === priority)), boardRevision: 1, nextCursor: null } });
    }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('button', { name: 'todo low', exact: true })).toBeVisible();
  const board = page.getByRole('region', { name: 'To-do board' });
  for (const width of [1440, 320, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.getByRole('button', { name: 'Filters', exact: true }).click();
    await page.getByLabel('Filter by status').selectOption('done');
    await page.getByRole('button', { name: 'Close Filter to-dos' }).click();
    await expect(board.getByRole('heading')).toHaveCount(1);
    await expect(board.getByRole('heading', { name: 'Done' })).toBeVisible();
    const done = board.getByRole('button', { name: 'done normal', exact: true });
    await expect(done).toBeVisible();
    const bounds = await done.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await expect(page.getByText('Swipe to see all columns')).toHaveCount(0);
    await page.getByRole('button', { name: 'Filters', exact: true }).click();
    await page.getByLabel('Filter by status').selectOption('all');
    await page.getByRole('button', { name: 'Close Filter to-dos' }).click();
    await expect(board.getByRole('heading')).toHaveCount(4);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const status of statuses) {
    await page.getByRole('button', { name: 'Filters', exact: true }).click();
    await page.getByLabel('Filter by status').selectOption(status);
    await page.getByRole('button', { name: 'Close Filter to-dos' }).click();
    await expect(page.getByRole('button', { name: `${status} normal`, exact: true })).toBeVisible();
    await expect.poll(() => requests.some(value => new URLSearchParams(value).get('status') === status)).toBe(true);
  }
  await page.getByRole('button', { name: 'List', exact: true }).click();
  for (const priority of priorities) {
    await page.getByRole('button', { name: 'Filters', exact: true }).click();
    await page.getByLabel('Filter by priority').selectOption(priority);
    await page.getByRole('button', { name: 'Close Filter to-dos' }).click();
    await expect(page.getByRole('button', { name: `done ${priority}`, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: `todo ${priority}`, exact: true })).toHaveCount(0);
    await expect.poll(() => requests.some(value => { const query = new URLSearchParams(value); return query.get('status') === 'done' && query.get('priority') === priority; })).toBe(true);
  }
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByLabel('Filter by status').selectOption('all');
  await page.getByRole('button', { name: 'Close Filter to-dos' }).click();
  await expect(page.getByRole('button', { name: 'todo high', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByLabel('Filter by priority').selectOption('all');
  await page.getByRole('button', { name: 'Close Filter to-dos' }).click();
  await expect(page.getByRole('button', { name: 'waiting low', exact: true })).toBeVisible();
});

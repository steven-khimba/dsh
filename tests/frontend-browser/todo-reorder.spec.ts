import { expect, type Page } from '@playwright/test';
import { test } from './embedded-office.js';

type Move = { expectedRevision: number; expectedBoardRevision: number; status: string; beforeId: string | null };
async function setup(page: Page, options: { partial?: boolean; conflict?: boolean; cross?: boolean } = {}) {
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex' }, organisationId: 'proof-org', organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  let tasks = ['First', 'Second', 'Third'].map((title, index) => ({ id: `task-${String(index)}`, title, notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' }));
  if (options.cross) tasks.push({ ...tasks[0]!, id: 'target', title: 'Waiting task', status: 'waiting' });
  let boardRevision = 7;
  const requests: Move[] = [];
  await page.route('**/api/todo/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (url.pathname.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (url.pathname.endsWith('/move')) {
      const body = route.request().postDataJSON() as Move; requests.push(body);
      if (options.conflict) { tasks = [tasks[2]!, tasks[0]!, tasks[1]!]; boardRevision++; return route.fulfill({ status: 409, headers, json: { error: { code: 'revision_conflict', message: 'Changed' } } }); }
      const id = url.pathname.split('/').at(-2);
      const index = tasks.findIndex(task => task.id === id);
      const [task] = tasks.splice(index, 1);
      task!.status = body.status;
      const before = body.beforeId ? tasks.findIndex(item => item.id === body.beforeId) : tasks.length;
      tasks.splice(before, 0, task!); boardRevision++;
      return route.fulfill({ headers, json: { task, boardRevision } });
    }
    if (url.pathname.endsWith('/tasks')) {
      const query = url.searchParams.get('query') ?? '';
      const status = url.searchParams.get('status');
      const priority = url.searchParams.get('priority');
      return route.fulfill({ headers, json: { tasks: tasks.filter(task => task.title.toLowerCase().includes(query.toLowerCase()) && (!status || task.status === status) && (!priority || task.priority === priority)), boardRevision, nextCursor: options.partial ? 'next' : null } });
    }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('button', { name: 'First', exact: true })).toBeVisible();
  return requests;
}
const titles = (page: Page) => page.locator('.todo-column--todo .todo-card__title');
async function openTask(page: Page, title: string) {
  await page.getByRole('button', { name: title, exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Edit to-do' })).toBeVisible();
}
async function setFilter(page: Page, name: string, value: string) {
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByLabel(name).selectOption(value);
  await page.getByRole('button', { name: 'Close Filter to-dos' }).click();
}

test('keyboard and mobile controls reorder using board revisions with status filtering', async ({ page }) => {
  const requests = await setup(page);
  await setFilter(page, 'Filter by status', 'todo');
  await openTask(page, 'Second');
  const earlier = page.getByRole('button', { name: 'Move Second earlier' });
  await expect(earlier).toBeEnabled(); await earlier.focus(); await page.keyboard.press('Enter');
  await expect(titles(page)).toHaveText(['Second', 'First', 'Third']);
  expect(requests[0]).toMatchObject({ expectedRevision: 1, expectedBoardRevision: 7, status: 'todo', beforeId: 'task-0' });
  await page.setViewportSize({ width: 390, height: 900 });
  const later = page.getByRole('button', { name: 'Move Second later' });
  await openTask(page, 'Second');
  const box = await later.boundingBox(); expect(box!.width).toBeGreaterThanOrEqual(44); expect(box!.height).toBeGreaterThanOrEqual(44);
  await later.click(); await expect(titles(page)).toHaveText(['First', 'Second', 'Third']);
  expect(requests[1]).toMatchObject({ expectedBoardRevision: 8, beforeId: 'task-2' });
});

test('filters prevent hidden tasks from being skipped and partial pages use known anchors', async ({ page }) => {
  const requests = await setup(page, { partial: true });
  await openTask(page, 'Second');
  await expect(page.getByRole('button', { name: 'Move Second later' })).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await openTask(page, 'First');
  await page.getByRole('button', { name: 'Move First later' }).click();
  await expect(titles(page)).toHaveText(['Second', 'First', 'Third']);
  expect(requests[0]?.beforeId).toBe('task-2');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByLabel('Search to-dos').fill('First');
  await openTask(page, 'First');
  await expect(page.getByRole('button', { name: 'Move First earlier' })).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByText('Clear search, date and priority filters to reorder.')).toBeVisible();
  await page.getByLabel('Search to-dos').fill('');
  await setFilter(page, 'Filter by priority', 'normal');
  await openTask(page, 'First');
  await expect(page.getByRole('button', { name: 'Move First earlier' })).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await setFilter(page, 'Filter by priority', 'all');
  await setFilter(page, 'Filter by due date', 'today');
  await expect(page.getByText('Clear search, date and priority filters to reorder.')).toBeVisible();
});

test('pointer drop uses a card anchor and conflicts reload the board', async ({ page }) => {
  const requests = await setup(page, { conflict: true });
  await page.locator('.todo-card').filter({ has: page.getByRole('button', { name: 'Third', exact: true }) }).dragTo(page.locator('.todo-card').filter({ has: page.getByRole('button', { name: 'First', exact: true }) }));
  await expect(page.getByRole('alert')).toContainText('changed elsewhere');
  await expect(titles(page)).toHaveText(['Third', 'First', 'Second']);
  expect(requests[0]).toMatchObject({ expectedBoardRevision: 7, beforeId: 'task-0' });
});


test('dragging across columns places a task before the target', async ({ page }) => {
  const requests = await setup(page, { cross: true });
  await page.locator('.todo-card').filter({ has: page.getByRole('button', { name: 'Third', exact: true }) }).dragTo(page.locator('.todo-card').filter({ has: page.getByRole('button', { name: 'Waiting task', exact: true }) }));
  await expect(page.locator('.todo-column--waiting .todo-card__title')).toHaveText(['Third', 'Waiting task']);
  await expect(titles(page)).toHaveText(['First', 'Second']);
  expect(requests[0]).toMatchObject({ expectedBoardRevision: 7, status: 'waiting', beforeId: 'target' });
});

test('reorder tooltip stays within the editor at 320px', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await setup(page);
  await openTask(page, 'First');
  const button = page.getByRole('button', { name: 'Move First later' });
  await page.keyboard.press('Tab');
  await button.focus();
  const tooltip = button.locator('.ghost-icon-button__tooltip');
  await expect(tooltip).toBeVisible();
  const bounds = await tooltip.boundingBox();
  const board = await page.getByRole('dialog', { name: 'Edit to-do' }).boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(board!.x);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(board!.x + board!.width);
});

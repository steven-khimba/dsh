import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('a changed board restarts pagination without appending a stale page', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  const task = (id: string, title: string) => ({ id, title, notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' });
  const oldTask = task('11111111-1111-4111-8111-111111111111', 'Previous first item');
  const newTask = task('22222222-2222-4222-8222-222222222222', 'Refreshed first item');
  let refreshed = false;
  await page.route('**/api/todo/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (url.pathname.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (url.pathname.endsWith('/tasks')) {
      if (url.searchParams.has('cursor')) {
        refreshed = true;
        return route.fulfill({ status: 409, headers, json: { error: { code: 'pagination_stale', message: 'The task list changed.' } } });
      }
      return route.fulfill({ headers, json: { tasks: [refreshed ? newTask : oldTask], boardRevision: refreshed ? 2 : 1, nextCursor: refreshed ? null : 'old-cursor' } });
    }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('button', { name: oldTask.title, exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.getByRole('button', { name: newTask.title, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: oldTask.title, exact: true })).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('The list has been refreshed');
});

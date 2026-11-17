import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('To-Do supports board, list, editing and archived tasks on desktop and mobile', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  let task = { id: '11111111-1111-4111-8111-111111111111', title: 'Call the vendor', notes: '', dueDate: null as string | null,
    priority: 'normal', status: 'todo', checklist: [] as { id: string; title: string; done: boolean }[], sources: [], conversations: [],
    archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  let view = 'board';
  const headers = { 'x-office-organisation': 'proof-org' };
  await page.route('**/api/todo/**', async route => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (url.pathname.endsWith('/preferences')) {
      if (method === 'PATCH') view = (route.request().postDataJSON() as { view?: string }).view ?? view;
      await route.fulfill({ headers, json: { proactive: true, view } }); return;
    }
    if (url.pathname.endsWith('/recent')) { await route.fulfill({ headers, json: { changes: [] } }); return; }
    if (url.pathname.endsWith('/tasks') && method === 'GET') {
      const archived = url.searchParams.get('archived') === 'true';
      await route.fulfill({ headers, json: { tasks: task.archived === archived ? [task] : [], boardRevision: task.revision, nextCursor: null } }); return;
    }
    if (url.pathname.endsWith(task.id) && method === 'PATCH') {
      const body = route.request().postDataJSON() as Partial<typeof task> & { expectedRevision: number };
      expect(body.expectedRevision).toBe(task.revision);
      const { expectedRevision: _expectedRevision, ...fields } = body;
      task = { ...task, ...fields, revision: task.revision + 1 };
      await route.fulfill({ headers, json: { task, boardRevision: task.revision } }); return;
    }
    await route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('heading', { name: 'To-Do' })).toBeVisible();
  await page.getByRole('button', { name: 'Call the vendor' }).click();
  await page.getByLabel('Notes').fill('Ask about the viewing.');
  await page.getByLabel('New checklist item').fill('Confirm time');
  await page.getByRole('button', { name: 'Add step' }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Ask about the viewing.')).toBeVisible();
  await expect(page.getByText('0/1 steps')).toBeVisible();
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await expect(page.getByRole('button', { name: 'List', exact: true })).toHaveAttribute('aria-pressed', 'true');
  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: width < 768 ? 740 : 900 });
    await expect.poll(() => page.locator('html').evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  }
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  await page.getByRole('button', { name: 'Archive', exact: true }).first().click();
  await expect(page.getByRole('button', { name: 'Restore' })).toBeVisible();
  await page.getByRole('button', { name: 'Restore' }).click();
  await page.getByRole('button', { name: 'Back to tasks' }).click();
  await expect(page.getByRole('button', { name: 'Call the vendor' })).toBeVisible();
});

import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('legacy duplicate checklist IDs are repaired only on save and rows edit independently', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  let task = { id: '11111111-1111-4111-8111-111111111111', title: 'Legacy follow up', notes: '', dueDate: null, priority: 'normal', status: 'todo',
    checklist: [{ id: 'same', title: 'Call', done: false }, { id: 'same', title: 'Email', done: false }],
    sources: [], conversations: [], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  let writes = 0;
  const headers = { 'x-office-organisation': 'proof-org' };
  await page.route('**/api/todo/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: task.revision } });
    if (path.endsWith(task.id) && route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON() as { checklist: typeof task.checklist };
      writes += 1;
      task = { ...task, checklist: body.checklist, revision: task.revision + 1 };
      return route.fulfill({ headers, json: { task, boardRevision: task.revision } });
    }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await page.getByRole('button', { name: 'Legacy follow up', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Complete Call' }).check();
  await expect(page.getByRole('checkbox', { name: 'Complete Email' })).not.toBeChecked();
  await page.getByRole('button', { name: 'Cancel' }).click();
  expect(writes).toBe(0);
  expect(task.checklist.map(item => item.id)).toEqual(['same', 'same']);

  await page.getByRole('button', { name: 'Legacy follow up', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Complete Call' })).not.toBeChecked();
  await page.getByRole('checkbox', { name: 'Complete Email' }).check();
  await expect(page.getByRole('checkbox', { name: 'Complete Call' })).not.toBeChecked();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => writes).toBe(1);
  expect(task.checklist).toEqual([
    { id: 'same', title: 'Call', done: false },
    { id: expect.any(String), title: 'Email', done: true },
  ]);
  expect(task.checklist[1]!.id).not.toBe('same');
});

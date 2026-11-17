import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('older assistant changes remain reachable and can be undone', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  const older = { receiptId: 'old-change', taskId: 'old-task', title: 'Older follow-up', createdAt: '2026-11-16T12:00:00.000Z', undoable: true, sessionId: 'chat', rootSessionId: 'chat' };
  const newer = Array.from({ length: 10 }, (_, index) => ({ ...older, receiptId: `new-${String(index)}`, taskId: `new-task-${String(index)}`, title: `New follow-up ${String(index)}` }));
  let undone = false;
  await page.route('**/api/todo/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (url.pathname.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [], boardRevision: 1, nextCursor: null } });
    if (url.pathname.endsWith('/recent')) return route.fulfill({ headers, json: url.searchParams.has('cursor') ? { changes: undone ? [] : [older], nextCursor: null } : { changes: newer, nextCursor: 'next-page' } });
    if (url.pathname.endsWith('/old-change/undo')) { undone = true; return route.fulfill({ headers, json: { undone: true } }); }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await page.getByText('Recent assistant changes').click();
  await expect(page.getByText('Older follow-up')).toHaveCount(0);
  await page.getByRole('button', { name: 'Load more changes' }).click();
  const row = page.getByRole('listitem').filter({ hasText: 'Older follow-up' });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => undone).toBe(true);
  await expect(page.getByText('Older follow-up')).toHaveCount(0);
});

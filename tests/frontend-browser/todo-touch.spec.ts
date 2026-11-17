import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('short task titles have usable touch targets in board and list views', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  const task = { id: '11111111-1111-4111-8111-111111111111', title: 'Go', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  let view = 'board';
  await page.route('**/api/todo/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) {
      if (route.request().method() === 'PATCH') view = (route.request().postDataJSON() as { view?: string }).view ?? view;
      return route.fulfill({ headers, json: { proactive: true, view, timeZone: 'Europe/Dublin' } });
    }
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1, nextCursor: null } });
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  const title = page.getByRole('button', { name: 'Go', exact: true });
  await expect(title).toBeVisible();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 740 });
    for (const mode of ['Board', 'List'] as const) {
      await page.getByRole('button', { name: mode, exact: true }).click();
      await expect(page.getByRole('button', { name: mode, exact: true })).toHaveAttribute('aria-pressed', 'true');
      const box = await title.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);
      await title.focus();
      await expect(title).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('dialog', { name: 'Edit to-do' })).toBeVisible();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    }
  }
});

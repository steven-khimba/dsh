import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

for (const appearance of ['light', 'dark']) {
  test(`Today is a friendly dashboard in ${appearance}`, async ({ page }, info) => {
    await page.route('**/api/me', route => route.fulfill({ json: {
      authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
      organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
      theme: { appearance },
    } }));
    await page.route('**/api/today?*', route => {
      const section = new URL(route.request().url()).searchParams.get('section');
      return route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
        section, updatedAt: '2026-11-14T12:00:00Z', items: section === 'attention'
          ? ['Willow Park, Maynooth', 'The Old Rectory, Celbridge', 'Coach House Yard, Johnstown', 'Orchard Walk, Leixlip', 'River Court, Dublin', 'Hawthorn Avenue, Naas'].map((address, index) => ({ propertyId: `property-${String(index)}`, address, action: index < 2 ? 'Review property details' : 'Add photos and documents', stage: index < 2 ? 'details' : 'assets' }))
          : section === 'work' ? ['A brochure for Coach House Yard', 'Preparing for tomorrow’s viewings', 'The photos for Willow Park', 'A note for the vendor', 'Next week’s appointments'].map((title, index) => ({ id: `chat-${String(index)}`, title, updatedAt: 1_794_657_600_000 - index * 3_600_000, files: [] })) : [],
      } });
    });
    let completed = false;
    await page.route('**/api/todo/preferences', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } }));
    await page.route('**/api/todo/tasks?*', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
      tasks: completed ? [] : [{ id: 'todo-one', title: 'Call the vendor', dueDate: '2000-01-01', status: 'todo', archived: false, revision: 1 }], boardRevision: 1, nextCursor: null,
    } }));
    await page.route('**/api/todo/tasks/todo-one', async route => {
      expect(route.request().method()).toBe('PATCH');
      expect(route.request().postDataJSON()).toMatchObject({ expectedRevision: 1, status: 'done' });
      completed = true;
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { task: { id: 'todo-one', status: 'done', revision: 2 }, boardRevision: 2 } });
    });
    await page.goto('/account-proof#today');
    const attention = page.locator('.today-section--attention');
    await expect(attention.getByRole('link', { name: /Willow Park/u })).toBeVisible();
    await expect(attention.locator('.work-list > li')).toHaveCount(3);
    await attention.getByRole('button', { name: 'Show all 6' }).click();
    await expect(attention.locator('.work-list > li')).toHaveCount(6);
    await attention.getByRole('button', { name: 'Show less' }).click();
    await expect(attention.locator('.work-list > li')).toHaveCount(3);
    await expect(page.getByRole('button', { name: /A brochure for Coach House Yard/u })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Complete Call the vendor' }).click();
    await expect(page.getByText('Nothing due today.')).toBeVisible();
    const work = page.locator('.today-section--work');
    await expect(work.locator('.work-list > li')).toHaveCount(3);
    await work.getByRole('button', { name: 'Show all 5' }).click();
    await expect(work.locator('.work-list > li')).toHaveCount(5);
    await work.getByRole('button', { name: 'Show less' }).click();
    await expect(page.getByText('Nothing scheduled for the next seven days.')).toBeVisible();
    for (const width of [1440, 1024, 768, 430, 390, 320]) {
      await page.setViewportSize({ width, height: width < 768 ? 740 : 900 });
      await expect.poll(() => page.locator('html').evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
      await expect(attention).toHaveCSS('border-top-width', '3px');
      await expect(attention).toHaveCSS('border-radius', '16px');
      if ([1440, 390].includes(width)) await page.screenshot({ path: `.data/friendly-today-${appearance}-${String(width)}-${info.project.name}.png` });
    }
    await page.route('**/api/today?section=work', route => route.fulfill({ status: 503, headers: { 'x-office-organisation': 'proof-org' }, json: { error: 'Recent work is temporarily unavailable.' } }));
    await page.reload();
    await expect(page.locator('.today-section--work .error-panel')).toBeVisible();
    await expect(page.locator('.today-section--attention .work-list > li')).toHaveCount(3);
  });
}

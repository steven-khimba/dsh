import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('Staff under People shows agency contact details and roles on mobile and supports search', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [] } } }));
  await page.route('**/api/crm/staff', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { staff: [
    { id: 'staff-1', name: 'Ada Lovelace', email: 'ada@example.test', phone: null, roles: ['admin'] },
    { id: 'staff-2', name: 'Grace Hopper', email: 'grace@example.test', phone: null, roles: ['member'] },
  ] } }));
  await page.goto('/account-proof#people');
  for (const name of ['People', 'Organisations', 'Groups', 'Staff']) {
    const button = page.getByRole('navigation', { name: 'People record types' }).getByRole('button', { name, exact: true });
    await expect(button).toBeVisible();
    expect(await button.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= window.innerWidth && bounds.height >= 44;
    })).toBe(true);
  }
  for (const name of ['Add person', 'Show archived people']) {
    const action = page.getByRole('button', { name, exact: true });
    await expect(action.locator('.ghost-icon-button__tooltip')).toBeHidden();
    expect(await action.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= window.innerWidth && bounds.height >= 44;
    })).toBe(true);
  }
  const toolbarPositions = await page.locator('.people-directory-toolbar').evaluate(element => Array.from(element.children).filter(child => child instanceof HTMLElement && (child.classList.contains('people-directory-search') || child.classList.contains('people-directory-action'))).map(child => child.getBoundingClientRect().top));
  expect(Math.max(...toolbarPositions) - Math.min(...toolbarPositions)).toBeLessThan(2);
  await page.getByRole('button', { name: 'Organisations', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'People record types' }).getByRole('button', { name: 'Organisations' })).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#people/organisations');
  await page.getByRole('button', { name: 'Groups', exact: true }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#people/groups');
  await page.getByRole('button', { name: 'Staff', exact: true }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#people/staff');
  await expect(page.getByRole('heading', { name: 'Staff', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await expect(page.getByText('ada@example.test', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'ada@example.test' })).toHaveAttribute('href', 'mailto:ada@example.test');
  await expect(page.getByText('Administrator', { exact: true })).toBeVisible();
  await expect(page.getByText('Not recorded', { exact: true })).toHaveCount(2);
  await page.getByLabel('Search staff').fill('grace@');
  await expect(page.getByRole('heading', { name: 'Grace Hopper' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toHaveCount(0);
  await page.getByLabel('Search staff').fill('nobody');
  await expect(page.getByRole('status').filter({ hasText: 'No staff match' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'People', exact: true }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#people');
  await expect(page.getByRole('button', { name: 'Staff', exact: true })).toBeVisible();
});

test('Staff deep links retry failed reads and reject another organisation’s response', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true,
  } }));
  let reads = 0;
  await page.route('**/api/crm/staff', route => {
    reads += 1;
    return reads === 1 ? route.fulfill({ status: 503, json: { error: 'Directory unavailable' } })
      : route.fulfill({ headers: { 'x-office-organisation': 'other-org' }, json: { staff: [{ id: 'staff-1', name: 'Private colleague', email: 'private@example.test', phone: null, roles: ['owner'] }] } });
  });
  await page.goto('/account-proof#people/staff');
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(() => reads).toBeGreaterThanOrEqual(2);
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByText('private@example.test', { exact: true })).toHaveCount(0);
});

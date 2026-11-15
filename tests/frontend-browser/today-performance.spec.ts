import { expect, type Route } from '@playwright/test';
import { test } from './embedded-office.js';

const profile = {
  authenticated: true,
  user: { id: 'proof-user', email: 'proof@example.test' },
  organisationId: 'proof-org',
  organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }],
  agencyExperience: true,
  modelConfigured: true,
};

test('Today refreshes all sections while focus is retained and stops polling when inactive', async ({ page }) => {
  let attentionItems = 6;
  const reads = { attention: 0, work: 0, schedule: 0 };
  await page.clock.install();
  await page.route('**/api/me', route => route.fulfill({ json: profile }));
  await page.route('**/api/today?*', (route: Route) => {
    const section = new URL(route.request().url()).searchParams.get('section');
    if (section !== 'attention' && section !== 'work' && section !== 'schedule') throw new Error(`Unexpected Today section: ${section}`);
    reads[section] += 1;
    return route.fulfill({
      headers: { 'x-office-organisation': 'proof-org' },
      json: { section, updatedAt: '2026-11-13T12:00:00.000Z', items: section === 'attention' ? Array.from({ length: attentionItems }, (_, index) => ({ propertyId: `property-${String(index)}`, address: `Property ${String(index)} update ${String(reads.attention)}`, action: 'Review details', stage: 'details' })) : [] },
    });
  });

  await page.goto('/account-proof#/today');
  await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  await expect(page.locator('.today-section[aria-busy="true"]')).toHaveCount(0);
  const initialReads = { ...reads };
  expect(initialReads.attention).toBeGreaterThanOrEqual(1);
  expect(initialReads.work).toBeGreaterThanOrEqual(1);
  expect(initialReads.schedule).toBeGreaterThanOrEqual(1);

  const attentionAction = page.getByRole('link', { name: 'Add property' });
  await attentionAction.focus();
  await expect(attentionAction).toBeFocused();
  await page.clock.fastForward(30_000);
  await expect.poll(() => ({ ...reads })).toEqual({
    attention: initialReads.attention + 1,
    work: initialReads.work + 1,
    schedule: initialReads.schedule + 1,
  });
  await expect(attentionAction).toBeFocused();
  const expand = page.getByRole('button', { name: 'Show all 6' });
  await expand.focus();
  await expand.press('Enter');
  const collapse = page.getByRole('button', { name: 'Show less' });
  await expect(collapse).toBeFocused();
  await page.clock.fastForward(30_000);
  await expect.poll(() => reads.attention).toBe(initialReads.attention + 2);
  await expect(page.getByText(`Property 0 update ${String(initialReads.attention + 2)}`, { exact: true })).toBeVisible();
  await expect(collapse).toBeFocused();

  attentionItems = 3;
  await page.clock.fastForward(30_000);
  await expect(page.locator('.today-section--attention .work-list > li')).toHaveCount(3);
  await expect(attentionAction).toBeFocused();

  const shell = page.context().pages()[0];
  if (!shell) throw new Error('The embedded Office shell was not created.');
  await shell.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('#office-panel-proof');
    if (!frame) throw new Error('The embedded Office panel was not created.');
    frame.style.display = 'none';
    frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: false }, location.origin);
  });
  const inactiveReads = { ...reads };
  await page.clock.fastForward(60_000);
  expect(reads).toEqual(inactiveReads);
});

import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

const profile = {
  authenticated: true,
  user: { id: 'proof-user', email: 'proof@example.test' },
  organisationId: 'proof-org',
  organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }],
  agencyExperience: true,
  modelConfigured: true,
};

test('Files presents open rows with one filename and compact secondary actions', async ({ page }, testInfo) => {
  await page.route('**/api/me', route => route.fulfill({ json: profile }));
  await page.route('**/api/workspace', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
    runtime: 'stopped', run: null, conversations: [], artifacts: [
      { id: 'finished', filename: 'Vendor report.pdf', bytes: 4096, kind: 'generated', version: 1, created_at: 1_794_484_800 },
      { id: 'source', filename: 'Viewing notes.txt', bytes: 1024, kind: 'source', version: 2, created_at: 1_794_484_900 },
    ],
  } }));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/account-proof#work/files');
  await expect(page.getByRole('heading', { name: 'All files' })).toBeVisible();
  await expect(page.getByText('Vendor report.pdf', { exact: true })).toHaveCount(1);
  const sourceRow = page.getByRole('listitem').filter({ hasText: 'Viewing notes.txt' });
  await expect(sourceRow.getByRole('link', { name: 'Download Viewing notes.txt' })).toBeVisible();
  await expect(sourceRow.getByRole('button', { name: 'Delete Viewing notes.txt' })).toBeVisible();
  await expect(sourceRow.getByText('Actions', { exact: true })).toHaveCount(0);
  expect(await page.locator('.files-section').first().evaluate(element => getComputedStyle(element).borderTopWidth)).toBe('0px');
  expect(await sourceRow.evaluate(element => getComputedStyle(element).borderRadius)).toBe('0px');
  if (testInfo.project.name === 'chromium') await page.screenshot({ path: '.data/friendly-files-1440.png' });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await expect(sourceRow.getByRole('link', { name: 'Download Viewing notes.txt' })).toBeInViewport();
  const rowHeight = await sourceRow.evaluate(element => element.getBoundingClientRect().height);
  await sourceRow.getByRole('button', { name: 'Delete Viewing notes.txt' }).focus();
  expect(await sourceRow.evaluate(element => element.getBoundingClientRect().height)).toBe(rowHeight);
  if (testInfo.project.name === 'chromium') await page.screenshot({ path: '.data/friendly-files-390.png', fullPage: true });
});

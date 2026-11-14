import { expect, test, type Page } from '@playwright/test';

test('mobile opens a message and returns to the inbox, including read errors', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto('/email-proof?mailbox=1');
  await page.getByRole('button', { name: /Viewing request/u }).click();
  await expect(page.getByRole('region', { name: 'Messages' })).toBeHidden();
  await expect(page.getByText('Can I arrange a viewing?')).toBeInViewport();
  await page.getByRole('button', { name: 'Back to messages' }).click();
  await expect(page.getByRole('button', { name: /Viewing request/u })).toBeVisible();
  await page.getByRole('button', { name: /Viewing request/u }).click();
  await expect(page.getByText('Can I arrange a viewing?')).toBeVisible();

  await page.goto('/email-proof?mailbox=1&read-fail=1');
  await page.getByRole('button', { name: /Viewing request/u }).click();
  await expect(page.getByRole('alert')).toHaveText('Message unavailable.');
  await page.getByRole('button', { name: 'Back to messages' }).click();
  await expect(page.getByRole('button', { name: /Viewing request/u })).toBeVisible();
});

test('Email keeps its page structure visible while the runtime starts', async ({ page }) => {
  await page.goto('/email-proof?slow=1');

  await expect(page.getByRole('heading', { name: 'Email' })).toBeVisible();
  await expect(page.getByText('Loading your email…')).toBeVisible();
  for (const name of ['Inbox', 'Drafts', 'Compose']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'No mailbox connected' })).toBeVisible();
});

test('slow and failing Drafts stay local and do not block Inbox startup', async ({ page }) => {
  await page.goto('/email-proof?drafts=slow');
  await expect(page.getByRole('heading', { name: 'No mailbox connected' })).toBeVisible();

  await page.goto('/email-proof?drafts=fail');
  await expect(page.getByRole('heading', { name: 'No mailbox connected' })).toBeVisible();
  await page.getByRole('button', { name: 'Open local drafts' }).click();
  await expect(page.getByRole('heading', { name: 'Drafts unavailable' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Draft store unavailable.');
  await page.getByRole('button', { name: 'Back to mailbox' }).click();
  await expect(page.getByRole('heading', { name: 'No mailbox connected' })).toBeVisible();
});

test('Email startup can retry a failed account read without remounting the retained panel or fetching Drafts', async ({ page }) => {
  await page.goto('/email-proof?accounts-fail=1');
  await expect(page.getByRole('heading', { name: 'Email unavailable' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Mailbox service unavailable.');
  const previousCloses = await page.evaluate(() => Number(document.documentElement.dataset.controllerCloses ?? '0'));
  await page.evaluate(() => { document.documentElement.dataset.accountsRecovered = '1'; });
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'No mailbox connected' })).toBeVisible();
  expect(await page.evaluate(() => Number(document.documentElement.dataset.draftReads ?? '0'))).toBe(0);
  expect(await page.evaluate(() => Number(document.documentElement.dataset.controllerCloses ?? '0'))).toBeGreaterThan(previousCloses);
});

test('returning to Drafts does not restore a deleted draft from the initial list', async ({ page }) => {
  await page.goto('/email-proof');
  await page.getByRole('button', { name: 'Open local drafts' }).click();
  await page.getByRole('button', { name: /Saved subject/u }).click();
  await expect(page.getByLabel('Message')).toHaveValue('Saved text');
  await page.getByRole('button', { name: 'Delete local draft', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Local drafts · 0' })).toBeVisible();
  await page.getByRole('button', { name: 'Back to mailbox', exact: true }).click();
  await page.getByRole('button', { name: 'Open local drafts' }).click();
  await expect(page.getByRole('heading', { name: 'Local drafts · 0' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Saved subject/u })).toHaveCount(0);
});

async function openEditedDraft(page: Page): Promise<void> {
  await page.goto('/email-proof');
  await page.getByRole('button', { name: 'Open local drafts' }).click();
  await page.getByRole('button', { name: /Saved subject/u }).click();
  const message = page.getByLabel('Message');
  await expect(message).toHaveValue('Saved text');
  await message.fill('Unsaved changes');
  await expect(page.getByText('Unsaved edits')).toBeVisible();
}

test('Inbox requires confirmation before discarding unsaved draft edits', async ({ page }) => {
  await openEditedDraft(page);
  page.once('dialog', dialog => { expect(dialog.message()).toBe('Discard unsaved edits and open the inbox?'); dialog.dismiss().catch(() => undefined); });
  await page.getByRole('button', { name: 'Back to mailbox' }).click();
  await expect(page.getByLabel('Message')).toHaveValue('Unsaved changes');

  page.once('dialog', dialog => { dialog.accept().catch(() => undefined); });
  await page.getByRole('button', { name: 'Back to mailbox' }).click();
  await expect(page.getByRole('heading', { name: 'No mailbox connected' })).toBeVisible();
});

test('desktop reader keeps secondary actions accessible and fits the workspace', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 735 });
  await page.goto('/email-proof?mailbox=1');
  await page.getByRole('button', { name: /Viewing request/u }).click();
  await expect(page.getByText('Can I arrange a viewing?')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reply', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reply all', exact: true })).toBeHidden();
  await page.getByText('More actions', { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Reply all', exact: true })).toBeVisible();
  const bounds = await page.locator('.email-workbench').boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(736);
  await expect(page.getByRole('region', { name: 'Messages', exact: true })).toBeVisible();
});

import { expect, test, type Page } from '@playwright/test';

test('Email keeps its page structure visible while the runtime starts', async ({ page }) => {
  await page.goto('/email-proof?slow=1');

  await expect(page.getByRole('heading', { name: 'Email' })).toBeVisible();
  await expect(page.getByText('Loading your email…')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Inbox' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Drafts' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Compose' })).toBeDisabled();

  await expect(page.getByRole('heading', { name: 'No mailbox connected' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Compose' })).toBeEnabled();
});

test('slow and failing Drafts stay local and do not block Inbox startup', async ({ page }) => {
  await page.goto('/email-proof?drafts=slow');
  await expect(page.getByRole('heading', { name: 'No mailbox connected' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Inbox' })).toBeEnabled();

  await page.goto('/email-proof?drafts=fail');
  await expect(page.getByRole('heading', { name: 'No mailbox connected' })).toBeVisible();
  await page.getByRole('button', { name: 'Open local drafts' }).click();
  await expect(page.getByRole('heading', { name: 'Drafts unavailable' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Draft store unavailable.');
  await page.getByRole('button', { name: 'Inbox' }).click();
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
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeEnabled();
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
  await page.getByRole('button', { name: 'Inbox', exact: true }).click();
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
  await page.getByRole('button', { name: 'Inbox' }).click();
  await expect(page.getByLabel('Message')).toHaveValue('Unsaved changes');

  page.once('dialog', dialog => { dialog.accept().catch(() => undefined); });
  await page.getByRole('button', { name: 'Inbox' }).click();
  await expect(page.getByRole('heading', { name: 'No mailbox connected' })).toBeVisible();
});

test('Compose does not create or adopt a draft until discard is confirmed', async ({ page }) => {
  await openEditedDraft(page);
  page.once('dialog', dialog => { expect(dialog.message()).toBe('Discard unsaved edits and create a new draft?'); dialog.dismiss().catch(() => undefined); });
  await page.getByRole('button', { name: 'Compose' }).click();
  await expect(page.getByLabel('Message')).toHaveValue('Unsaved changes');
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.createCalls ?? '0')).toBe('0');

  page.once('dialog', dialog => { dialog.accept().catch(() => undefined); });
  await page.getByRole('button', { name: 'Compose' }).click();
  await expect(page.locator('.email-draft-editor').getByRole('heading', { name: 'Untitled draft' })).toBeVisible();
  await expect(page.getByLabel('Message')).toHaveValue('');
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.createCalls)).toBe('1');
});

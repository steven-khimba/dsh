import { expect, test, type Page } from '@playwright/test';

test('mobile opens a message and returns to the inbox, including read errors', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto('/email-proof?mailbox=1');
  await expect(page.locator('[data-office-native-back]')).toHaveCount(0);
  await page.getByRole('button', { name: /Viewing request/u }).click();
  await expect(page.getByRole('button', { name: 'Back to messages' })).toHaveAttribute('data-office-native-back', '');
  await expect(page.getByRole('region', { name: 'Messages' })).toBeHidden();
  await expect(page.getByText('Can I arrange a viewing?')).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('email-reader-mobile.png') });
  await page.getByRole('button', { name: 'Back to messages' }).click();
  await expect(page.getByRole('button', { name: /Viewing request/u })).toBeVisible();
  await expect(page.locator('[data-office-native-back]')).toHaveCount(0);
  await page.getByRole('button', { name: /Viewing request/u }).click();
  await expect(page.getByText('Can I arrange a viewing?')).toBeVisible();

  await page.goto('/email-proof?mailbox=1&read-fail=1');
  await page.getByRole('button', { name: /Viewing request/u }).click();
  await expect(page.getByRole('alert')).toHaveText('Message unavailable.');
  await page.getByRole('button', { name: 'Back to messages' }).click();
  await expect(page.getByRole('button', { name: /Viewing request/u })).toBeVisible();
});

test('mobile mailbox toolbar keeps distinct labelled compose and folder actions visible', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/email-proof?mailbox=1');
  const folder = page.getByRole('combobox', { name: 'Folder' });
  const compose = page.getByRole('button', { name: 'Compose' });
  const manageFolders = page.getByRole('button', { name: 'Manage folders' });
  await expect(folder).toBeVisible();
  await expect(compose).toBeInViewport();
  await expect(compose).toContainText('Compose');
  await expect(manageFolders).toBeInViewport();
  await expect(manageFolders).toContainText('Manage folders');
  await expect(manageFolders).toHaveAttribute('data-icon', 'folder');
  const [folderBox, composeBox] = await Promise.all([folder.boundingBox(), compose.boundingBox()]);
  expect(folderBox!.y).toBe(composeBox!.y);
  expect(folderBox!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: testInfo.outputPath('email-toolbar-mobile.png') });
  await manageFolders.click();
  const folderDialog = page.getByRole('dialog', { name: 'Manage folders' });
  await expect(folderDialog).toBeVisible();
  const dialogBox = await folderDialog.boundingBox();
  expect(dialogBox).not.toBeNull();
  expect(dialogBox!.y).toBeGreaterThanOrEqual(0);
  expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(844);
});

test('Email keeps its page structure visible while the runtime starts', async ({ page }) => {
  await page.goto('/email-proof?slow=1');

  await expect(page.getByRole('region', { name: 'Email' })).toBeVisible();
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

test('a connected mailbox keeps drafts and compose reachable, including a reply draft', async ({ page }) => {
  await page.goto('/email-proof?mailbox=1');
  const folder = page.getByRole('combobox', { name: 'Folder' });
  await expect(folder).toHaveValue('folder:INBOX');
  await folder.selectOption('folder:Archive');
  await expect.poll(async () => page.evaluate(() => JSON.parse(document.documentElement.dataset.mailboxRequest ?? '{}').folder)).toBe('Archive');
  await folder.selectOption('local-drafts');
  await expect(page.getByRole('heading', { name: /Local drafts/u })).toBeVisible();
  await page.getByRole('combobox', { name: 'Folder' }).selectOption('folder:INBOX');
  await expect(page.getByRole('combobox', { name: 'Folder' })).toHaveValue('folder:INBOX');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Compose', exact: true }).dblclick();
  await expect(page.getByRole('region', { name: 'Draft editor' })).toBeVisible();
  await expect(page.getByLabel('Sending account')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.createdAccount)).toBe('proof');
  await expect(page.getByRole('heading', { name: 'Untitled draft', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.dataset.createCalls)).toBe('1');

  await page.getByRole('button', { name: 'Back to mailbox', exact: true }).click();
  await page.getByRole('button', { name: /Viewing request/u }).click();
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(page.getByLabel('Subject')).toHaveValue('Re: Viewing request');
  await expect(page.getByText('This draft replies in the original thread. Its sending account and subject remain fixed.')).toBeVisible();
  await page.getByLabel('Message').fill('Keep this reply.');
  page.once('dialog', dialog => { expect(dialog.message()).toBe('Discard unsaved edits and create a new draft?'); dialog.dismiss().catch(() => undefined); });
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await expect(page.getByLabel('Message')).toHaveValue('Keep this reply.');
});

test('mobile reader keeps Reply and AI draft reply together and opens an editable unsent AI draft', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/email-proof?mailbox=1');
  await page.getByRole('button', { name: /Viewing request/u }).click();

  const reply = page.getByRole('button', { name: 'Reply', exact: true });
  const aiDraft = page.getByRole('button', { name: 'AI draft reply', exact: true });
  await expect(reply).toBeVisible();
  await expect(aiDraft).toBeVisible();
  const [replyBox, aiBox] = await Promise.all([reply.boundingBox(), aiDraft.boundingBox()]);
  expect(replyBox).not.toBeNull();
  expect(aiBox).not.toBeNull();
  expect(Math.abs(replyBox!.y - aiBox!.y)).toBeLessThan(2);
  expect(replyBox!.height).toBeGreaterThanOrEqual(44);
  expect(aiBox!.height).toBeGreaterThanOrEqual(44);
  expect(replyBox!.x + replyBox!.width).toBeLessThanOrEqual(aiBox!.x);

  await aiDraft.click();
  await expect(page.getByLabel('Subject')).toHaveValue('Re: Viewing request');
  const message = page.getByLabel('Message');
  await expect(message).toHaveValue(/We would be happy to arrange a viewing\./u);
  await expect(message).toBeEditable();
  await message.fill('A revised reply that still needs review.');
  await expect(message).toHaveValue('A revised reply that still needs review.');
  expect(await page.evaluate(() => document.documentElement.dataset.aiDraftCalls)).toBe('1');
});

test('returning to Drafts does not restore a deleted draft from the initial list', async ({ page }) => {
  await page.goto('/email-proof');
  await page.getByRole('button', { name: 'Open local drafts' }).click();
  await page.getByRole('button', { name: /Saved subject/u }).click();
  await expect(page.getByLabel('Message')).toHaveValue('Saved text');
  await page.getByRole('button', { name: 'Delete local draft', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Local drafts · 0' })).toBeVisible();
  await expect(page.getByText('No local drafts yet. Choose Compose to start one.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back to mailbox', exact: true }).click();
  await page.getByRole('button', { name: 'Open local drafts' }).click();
  await expect(page.getByRole('heading', { name: 'Local drafts · 0' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Saved subject/u })).toHaveCount(0);
});

test('a lost send response reconciles a saved server receipt instead of offering another send', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/email-proof?send=lost-sent&preview-attachment');
  await page.getByRole('button', { name: 'Open local drafts' }).click();
  await page.getByRole('button', { name: /Saved subject/u }).click();
  await page.getByRole('button', { name: 'Review before sending' }).click();
  const attachment = page.getByRole('link', { name: 'Download to check' });
  await expect(attachment).toHaveAttribute('href', '/api/dsh-email/drafts?workspace=proof-workspace&preview=preview-stored-draft&attachment=proof-attachment');
  await expect(attachment).toHaveAttribute('download', 'Viewing notes.pdf');
  await page.getByRole('checkbox', { name: /I checked the sender/u }).check();
  await page.getByRole('button', { name: 'Confirm send', exact: true }).click();

  await expect(page.getByRole('status').filter({ hasText: 'server receipt confirms that the email was submitted' })).toBeVisible();
  await expect(page.getByText('Server receipt saved. This draft cannot send again.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm send', exact: true })).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a rejected send brings its recovery message into view on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/email-proof?send=rejected');
  await page.getByRole('button', { name: 'Open local drafts' }).click();
  await page.getByRole('button', { name: /Saved subject/u }).click();
  await page.getByRole('button', { name: 'Review before sending' }).click();
  await page.getByRole('checkbox', { name: /I checked the sender/u }).check();
  await page.getByRole('button', { name: 'Confirm send', exact: true }).click();

  const recovery = page.getByRole('alert').filter({ hasText: 'The refreshed draft is still marked as unsent.' });
  await expect(recovery).toBeInViewport();
  await expect(recovery).toBeFocused();
  await expect(page.getByRole('button', { name: 'Confirm send', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Review before sending' })).toBeEnabled();
});

async function openEditedDraft(page: Page): Promise<void> {
  await page.goto('/email-proof');
  await page.getByRole('button', { name: 'Open local drafts' }).click();
  await page.getByRole('button', { name: /Saved subject/u }).click();
  const message = page.getByLabel('Message');
  await expect(message).toHaveValue('Saved text');
  await message.fill('Unsaved changes');
  await expect(page.getByText('Unsaved edits', { exact: true })).toBeVisible();
}

test('Inbox requires confirmation before discarding unsaved draft edits', async ({ page }) => {
  await openEditedDraft(page);
  await page.getByRole('combobox', { name: 'Folder' }).selectOption('folder:');
  const confirmation = page.getByRole('alertdialog', { name: 'Discard unsaved edits?' });
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText('Discard unsaved edits and open the inbox?');
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByLabel('Message')).toHaveValue('Unsaved changes');
  await expect(page.getByRole('combobox', { name: 'Folder' })).toHaveValue('local-drafts');

  await page.getByRole('button', { name: 'Back to mailbox' }).click();
  await expect(page.getByRole('alertdialog', { name: 'Discard unsaved edits?' })).toBeVisible();
  await page.getByRole('alertdialog', { name: 'Discard unsaved edits?' }).getByRole('button', { name: 'Discard edits' }).click();
  await expect(page.getByRole('heading', { name: 'No mailbox connected' })).toBeVisible();
});

test('the mobile draft back action preserves the unsaved-edit confirmation', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openEditedDraft(page);
  const back = page.getByRole('button', { name: 'Back to drafts', exact: true });
  await expect(back).toHaveAttribute('data-office-native-back', '');
  await expect(page.getByRole('button', { name: 'Back to mailbox' })).toHaveAttribute('data-office-native-back', '');
  await back.click();
  const confirmation = page.getByRole('alertdialog', { name: 'Discard unsaved edits?' });
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText('Discard unsaved edits and return to drafts?');
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByLabel('Message')).toHaveValue('Unsaved changes');
});

test('draft deletion uses a focused confirmation dialog and mobile shows either the list or editor', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/email-proof');
  await page.getByRole('button', { name: 'Open local drafts' }).click();
  await page.getByRole('button', { name: /Saved subject/u }).click();
  await expect(page.getByRole('region', { name: 'Draft editor' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Local drafts · 1' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Back to drafts', exact: true })).toHaveAttribute('data-office-native-back', '');
  await page.getByRole('button', { name: 'Back to drafts', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Local drafts · 1' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Draft editor' })).toBeHidden();
  await page.getByRole('button', { name: /Saved subject/u }).click();
  await page.getByRole('button', { name: 'Delete local draft', exact: true }).click();
  await expect(page.getByRole('alertdialog', { name: 'Delete local draft?' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('alertdialog', { name: 'Delete local draft?' })).toBeHidden();
});

test('desktop reader keeps secondary actions accessible and fits the workspace', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1024, height: 735 });
  await page.goto('/email-proof?mailbox=1');
  await page.getByRole('button', { name: /Viewing request/u }).click();
  await expect(page.getByText('Can I arrange a viewing?')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reply', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reply all', exact: true })).toBeHidden();
  await page.getByText('More actions', { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Reply all', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Mark unread', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Reply all', exact: true })).toBeHidden();
  const bounds = await page.locator('.email-workbench').boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(736);
  await page.screenshot({ path: testInfo.outputPath('email-reader-desktop.png') });
  await expect(page.getByRole('region', { name: 'Messages', exact: true })).toBeVisible();
});

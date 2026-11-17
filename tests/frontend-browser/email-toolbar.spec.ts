import { expect, test } from '@playwright/test';

test('an authorised linked message opens directly in the mailbox reader', async ({ page }) => {
  await page.goto('/email-proof?mailbox=1&requested-message=1');
  await expect(page.getByRole('heading', { name: 'Viewing request' })).toBeVisible();
  await expect(page.getByText('Can I arrange a viewing?')).toBeVisible();
});

test('reopening a linked message restores it after the user selected another', async ({ page }) => {
  await page.goto('/email-proof?mailbox=1&requested-message=1&reopen-proof=1');
  await expect(page.getByText('Can I arrange a viewing?')).toBeVisible();
  await page.getByRole('button', { name: /Second message/u }).click();
  await expect(page.getByText('Second message body')).toBeVisible();
  await page.getByRole('button', { name: 'Open linked A' }).click();
  await expect(page.getByText('Can I arrange a viewing?')).toBeVisible();
});

test('a linked shared mailbox message is read from the selected mailbox', async ({ page }) => {
  const message = { id: `opaque-${'a'.repeat(600)}`, subject: 'Shared enquiry', from: 'Aoife', date: '2026-11-17T12:00:00Z', snippet: 'Please call', unread: false, text: 'Please call me.' };
  await page.route('**/api/email/microsoft/shared/sales/inbox', route => route.fulfill({ json: { messages: [] } }));
  let exactRead = false;
  await page.route('**/api/email/microsoft/shared/sales/messages/**', route => {
    exactRead = decodeURIComponent(route.request().url().split('/').at(-1) ?? '') === message.id;
    return route.fulfill({ json: { message } });
  });
  await page.goto(`/email-proof?shared=1&requested-message=${encodeURIComponent(message.id)}`);
  await expect(page.getByRole('heading', { name: 'Shared enquiry' })).toBeVisible();
  await expect(page.getByText('Please call me.')).toBeVisible();
  expect(exactRead).toBe(true);
});

test('mailbox controls form one compact row and retain folder, search and unread behaviour', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto('/email-proof?mailbox=1');
  await expect(page.getByText('Viewing request', { exact: true })).toBeVisible();

  const toolbar = page.getByLabel('Mailbox controls');
  await expect(toolbar).toBeVisible();
  if (process.env.EMAIL_TOOLBAR_SCREENSHOT) await page.screenshot({ path: process.env.EMAIL_TOOLBAR_SCREENSHOT });
  const geometry = await toolbar.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return { width: rect.width, scrollWidth: element.scrollWidth, viewport: window.innerWidth };
  });
  expect(geometry.width).toBeLessThanOrEqual(geometry.viewport);
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.viewport);
  await expect(page.getByLabel('Account')).toHaveCount(0);

  await page.getByLabel('Folder', { exact: true }).selectOption('Archive');
  await expect.poll(() => page.evaluate(() => JSON.parse(document.documentElement.dataset.mailboxRequest ?? '{}').folder)).toBe('Archive');

  const search = page.getByRole('button', { name: 'Search', exact: true });
  await expect(search).toBeEnabled();
  await search.click();
  await page.getByLabel('Search current folder').fill('willow');
  await search.click();
  await expect(page.getByText('Result for willow', { exact: true })).toBeVisible();
  const reads = await page.evaluate(() => Number(document.documentElement.dataset.mailboxReads ?? '0'));
  await search.click();
  await expect.poll(() => page.evaluate(() => Number(document.documentElement.dataset.mailboxReads ?? '0'))).toBe(reads + 1);
  await expect(search).toBeEnabled();

  await page.getByRole('button', { name: 'Close mailbox search', exact: true }).click();
  const unread = page.getByRole('button', { name: 'Show unread messages', exact: true });
  await unread.click();
  await expect(page.getByRole('button', { name: 'Show all messages', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => page.evaluate(() => JSON.parse(document.documentElement.dataset.mailboxRequest ?? '{}').unreadOnly)).toBe(true);
});

test('multiple mailbox accounts can be selected without retaining the old account state', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto('/email-proof?mailbox=1&multi-account=1');
  const toolbar = page.getByLabel('Mailbox controls');
  const geometry = await toolbar.evaluate(element => ({ width: element.getBoundingClientRect().width, scrollWidth: element.scrollWidth, viewport: window.innerWidth }));
  expect(geometry.width).toBeLessThanOrEqual(geometry.viewport);
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.viewport);
  const account = page.getByLabel('Account');
  await expect(account).toHaveValue('proof');
  await page.getByLabel('Folder', { exact: true }).selectOption('Archive');
  await expect.poll(() => page.evaluate(() => JSON.parse(document.documentElement.dataset.mailboxRequest ?? '{}').folder)).toBe('Archive');

  await account.selectOption('second');
  await expect.poll(() => page.evaluate(() => JSON.parse(document.documentElement.dataset.mailboxRequest ?? '{}'))).toMatchObject({ account: 'second', folder: 'INBOX', query: '', unreadOnly: false });
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await expect(page.getByLabel('Sending account')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.createdAccount)).toBe('second');
});

import { expect, test } from '@playwright/test';

test('a retained native panel releases its modal layer while hidden and restores its draft on return', async ({ page }) => {
  await page.goto('/email-proof?retained-dialog=1');
  const dialog = page.locator('dialog');
  const draft = dialog.getByLabel('Draft message');
  await expect(dialog).toBeVisible();
  await expect.poll(() => dialog.evaluate(element => element.matches(':modal'))).toBe(true);
  await draft.fill('Keep this unsaved reply');

  await page.goBack();
  await expect(page).toHaveURL(/#background$/u);
  await expect(dialog).toBeHidden();
  await expect.poll(() => dialog.evaluate(element => element.matches(':modal'))).toBe(false);
  await page.getByRole('button', { name: 'Use background panel' }).click();
  await expect(page.getByLabel('Background actions')).toHaveText('1');

  await page.goForward();
  await expect(page).toHaveURL(/#email$/u);
  await expect(dialog).toBeVisible();
  await expect.poll(() => dialog.evaluate(element => element.matches(':modal'))).toBe(true);
  await expect(draft).toHaveValue('Keep this unsaved reply');
});

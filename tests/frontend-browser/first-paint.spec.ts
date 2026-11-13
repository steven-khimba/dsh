import { expect, test } from '@playwright/test';
import { criticalAppearanceCspSource } from '../../apps/gateway/src/critical-appearance.js';
import { officePanelDocument } from '../../apps/gateway/src/office-panel-document.js';

for (const preference of ['dark', 'light', 'system'] as const) {
  for (const system of ['dark', 'light'] as const) {
    test(`first panel paint is themed before external assets: ${preference}, system ${system}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: system });
      const response = await officePanelDocument(new Response('<!doctype html><html><head><script src="/delayed-appearance.js"></script><link rel="stylesheet" href="/delayed-account.css"></head><body><div id="root"></div></body></html>'), 'http://localhost:4387', undefined, { theme: { appearance: preference } });
      const html = await response.text();
      await page.route('**/first-paint-proof', route => route.fulfill({ contentType: 'text/html', body: html, headers: { 'content-security-policy': `default-src 'self'; script-src 'self'; style-src 'self' ${criticalAppearanceCspSource}` } }));
      // Leave both theme dependencies pending: the initial document must paint correctly alone.
      await page.route('**/delayed-*', () => undefined);
      await page.goto('/first-paint-proof', { waitUntil: 'commit' });
      const dark = preference === 'dark' || preference === 'system' && system === 'dark';
      await expect.poll(() => page.locator('html').evaluate(el => getComputedStyle(el).backgroundColor)).toBe(dark ? 'rgb(17, 18, 20)' : 'rgb(255, 255, 255)');
      await expect(page.locator('html')).toHaveAttribute('data-appearance-preference', preference);
    });
  }
}

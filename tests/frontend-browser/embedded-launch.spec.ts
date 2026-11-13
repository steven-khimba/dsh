import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

for (const transition of ['hidden', 'left-and-returned', 'route-changed', 'unchanged'] as const) {
  test(`an embedded launch respects the latest screen after ${transition}`, async ({ page }) => {
    let release: (() => void) | undefined;
    const responseReady = new Promise<void>(resolve => { release = resolve; });
    let started: (() => void) | undefined;
    const requestStarted = new Promise<void>(resolve => { started = resolve; });
    let launches = 0;
    await page.route('**/api/me', route => route.fulfill({ json: {
      authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' },
      organisationId: 'proof-org', organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }],
      agencyExperience: false, modelConfigured: true,
    } }));
    await page.route('**/api/workspace', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
      runtime: 'stopped', run: null, artifacts: [], conversations: [{ header: { id: 'saved-chat', createdAt: 1_794_484_800_000 }, title: 'Saved conversation' }],
    } }));
    await page.route('**/api/workspace/launch', async route => {
      launches += 1; started?.(); await responseReady;
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { url: '/workspace-proof' } });
    });
    await page.goto('/account-proof#work');
    await page.evaluate(() => {
      addEventListener('message', event => {
        if (event.source === parent && event.origin === location.origin && event.data?.type === 'dsh-office:panel-activity')
          document.documentElement.dataset.observedActivity = String(event.data.active);
      });
    });
    await expect(page.getByRole('button', { name: /Saved conversation/u })).toBeVisible();
    await page.getByRole('button', { name: /Saved conversation/u }).click();
    await requestStarted;
    if (transition === 'hidden' || transition === 'left-and-returned') {
      await page.mainFrame().evaluate(() => {
        const frame = document.querySelector<HTMLIFrameElement>('#office-panel-proof');
        frame?.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: false }, location.origin);
      });
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.observedActivity)).toBe('false');
      if (transition === 'left-and-returned') {
        await page.mainFrame().evaluate(() => {
          document.querySelector<HTMLIFrameElement>('#office-panel-proof')?.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
        });
        await expect.poll(() => page.evaluate(() => document.documentElement.dataset.observedActivity)).toBe('true');
      }
    } else if (transition === 'route-changed') {
      await page.evaluate(() => { location.hash = '#work/files'; });
      await expect(page.getByRole('heading', { name: 'All files' })).toBeVisible();
    }
    release?.();
    if (transition === 'unchanged') {
      await expect(page).toHaveURL(/\/workspace-proof$/u);
    } else {
      await expect(page.getByRole('alert')).toContainText('The selected screen changed before the workspace opened.');
      await expect(page).not.toHaveURL(/\/workspace-proof$/u);
    }
    expect(launches).toBe(1);
  });
}

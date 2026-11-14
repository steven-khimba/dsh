import { expect, test } from '@playwright/test';

const profile = {
  authenticated: true,
  user: { id: 'proof-user', email: 'proof@example.test' },
  organisationId: 'proof-org',
  organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }],
  agencyExperience: true,
  modelConfigured: true,
};

test('a CSS-hidden retained panel warms once, pauses background work and refreshes when activated', async ({ page }) => {
  let profileReads = 0;
  let todayReads = 0;
  await page.clock.install();
  await page.route('**/api/me', route => {
    profileReads += 1;
    return route.fulfill({ json: profile });
  });
  await page.route('**/api/today?*', route => {
    todayReads += 1;
    const section = new URL(route.request().url()).searchParams.get('section');
    return route.fulfill({
      headers: { 'x-office-organisation': 'proof-org' },
      json: { section, updatedAt: '2026-11-13T12:00:00.000Z', items: [] },
    });
  });
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.id = 'office-panel-proof';
    frame.src = '/office-panel#today';
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const data = event.data as { type?: unknown } | null;
      if (data?.type === 'dsh-office:panel-ready') {
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: false }, location.origin);
      }
    });
    document.body.replaceChildren(frame);
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  await expect.poll(() => todayReads).toBeGreaterThanOrEqual(3);
  await new Promise(resolve => { setTimeout(resolve, 100); });

  const initialTodayReads = todayReads;
  const initialProfileReads = profileReads;
  await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('#office-panel-proof');
    if (!frame) throw new Error('Account panel missing');
    frame.style.display = 'none';
    frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: false }, location.origin);
    frame.contentWindow?.postMessage({ type: 'dsh-office:refresh-profile' }, location.origin);
  });
  expect(await office.locator('html').evaluate(() => document.visibilityState)).toBe('visible');
  await page.clock.fastForward(60_000);
  expect(todayReads).toBe(initialTodayReads);
  expect(profileReads).toBe(initialProfileReads);

  await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('#office-panel-proof');
    if (!frame) throw new Error('Account panel missing');
    frame.style.display = '';
    frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    frame.contentWindow?.postMessage({ type: 'dsh-office:refresh-profile' }, location.origin);
  });
  await expect.poll(() => todayReads).toBe(initialTodayReads + 3);
  await expect.poll(() => profileReads).toBe(initialProfileReads + 1);
});

test('profile refresh suspends retained content only for definitive access failures and explicit retry recovers it', async ({ page }) => {
  type ProfileResponse = 'ok' | 'transient' | 'unauthorised' | 'forbidden' | 'organisation-changed';
  let response: ProfileResponse = 'ok';
  let profileReads = 0;
  await page.route('**/api/me', route => {
    profileReads += 1;
    if (response === 'transient') return route.fulfill({ status: 503, json: { error: 'Profile service unavailable.' } });
    if (response === 'unauthorised') return route.fulfill({ status: 401, json: { error: 'Sign-in expired.' } });
    if (response === 'forbidden') return route.fulfill({ status: 403, json: { error: 'Account access was removed.' } });
    if (response === 'organisation-changed') return route.fulfill({ status: 409, json: { error: { code: 'organisation_changed', message: 'Organisation access changed.' } } });
    return route.fulfill({ json: profile });
  });
  await page.route('**/api/today?*', route => {
    const section = new URL(route.request().url()).searchParams.get('section');
    return route.fulfill({
      headers: { 'x-office-organisation': 'proof-org' },
      json: { section, updatedAt: '2026-11-13T12:00:00.000Z', items: section === 'attention'
        ? [{ propertyId: 'proof-property', address: 'Retained property', action: 'Review details', stage: 'details' }] : [] },
    });
  });
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.id = 'office-panel-proof';
    frame.src = '/office-panel#today';
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const data = event.data as { type?: unknown } | null;
      if (data?.type === 'dsh-office:panel-ready') {
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
      }
    });
    document.body.replaceChildren(frame);
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByText('Retained property')).toBeVisible();

  const refresh = async (next: ProfileResponse) => {
    const reads = profileReads;
    response = next;
    await page.evaluate(() => {
      const frame = document.querySelector<HTMLIFrameElement>('#office-panel-proof');
      if (!frame) throw new Error('Account panel missing');
      frame.contentWindow?.postMessage({ type: 'dsh-office:refresh-profile' }, location.origin);
    });
    await expect.poll(() => profileReads).toBe(reads + 1);
  };
  const recover = async () => {
    response = 'ok';
    await office.getByRole('button', { name: 'Try again' }).click();
    await expect(office.getByText('Retained property')).toBeVisible();
    await expect(office.getByRole('heading', { name: 'Unable to open DSH Office' })).toHaveCount(0);
  };

  await refresh('transient');
  await expect(office.getByText('Retained property')).toBeVisible();
  await expect(office.getByRole('heading', { name: 'Unable to open DSH Office' })).toHaveCount(0);

  for (const failure of ['unauthorised', 'forbidden', 'organisation-changed'] as const) {
    await refresh(failure);
    await expect(office.getByRole('heading', { name: 'Unable to open DSH Office' })).toBeVisible();
    await expect(office.getByText('Retained property')).toHaveCount(0);
    await recover();
  }
});

test('panel readiness recovers activity after an earlier parent notification was missed', async ({ page }) => {
  let workspaceReads = 0;
  await page.route('**/api/me', route => route.fulfill({ json: { ...profile, agencyExperience: false } }));
  await page.route('**/api/workspace', route => {
    workspaceReads += 1;
    return route.fulfill({
      headers: { 'x-office-organisation': 'proof-org' },
      json: { runtime: 'stopped', run: null, conversations: [], artifacts: [] },
    });
  });
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.id = 'office-panel-proof';
    // This notification targets the initial empty document and is intentionally
    // lost, reproducing a shell notification sent before the account listener.
    document.body.replaceChildren(frame);
    frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const data = event.data as { type?: unknown } | null;
      if (data?.type === 'dsh-office:panel-ready') {
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
      }
    });
    frame.src = '/office-panel#work';
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByRole('heading', { name: 'What would you like to get done?' })).toBeVisible();
  await expect.poll(() => workspaceReads).toBeGreaterThanOrEqual(1);
  await new Promise(resolve => { setTimeout(resolve, 100); });
  const baseline = workspaceReads;
  await office.locator('html').evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect.poll(() => workspaceReads).toBe(baseline + 1);
});

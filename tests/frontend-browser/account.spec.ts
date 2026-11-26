import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';

const profile = (overrides: Record<string, unknown> = {}) => ({
  authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' },
  organisationId: 'proof-org', organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }],
  agencyExperience: true, modelConfigured: true, ...overrides,
});
async function routeToday(page: Page, item = 'Proof property'): Promise<void> {
  await page.route('**/api/today?*', route => {
    const section = new URL(route.request().url()).searchParams.get('section');
    return route.fulfill({ headers: { 'x-office-organisation': route.request().headers()['x-office-organisation'] ?? 'proof-org' }, json: {
      section, updatedAt: '2026-11-12T12:00:00.000Z', items: section === 'attention'
        ? [{ propertyId: 'property-proof', address: item, action: 'Review details', stage: 'details' }] : [],
    } });
  });
}

test('embedded readiness is reported after the selected feature replaces its placeholder', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: profile() }));
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.id = 'office-panel-proof';
    frame.src = '/office-panel#settings';
    addEventListener('message', event => {
      if (event.origin !== location.origin || event.source !== frame.contentWindow) return;
      if (event.data?.type !== 'dsh-office:performance' || event.data.value?.name !== 'shell-ready') return;
      const main = frame.contentDocument?.querySelector('main');
      frame.dataset.ready = main?.querySelector('[data-office-screen-loading]') ? 'placeholder' : event.data.value.section;
      frame.dataset.readyHeading = main?.querySelector('h1')?.textContent ?? '';
    });
    document.body.replaceChildren(frame);
  });
  const frame = page.locator('#office-panel-proof');
  await expect(frame).toHaveAttribute('data-ready', 'settings');
  await expect(frame).toHaveAttribute('data-ready-heading', 'Settings');
});

test('cross-tab links ask the shell to navigate while preserving the source screen', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: profile({ crmScope: 'full' }) }));
  await routeToday(page);
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready')
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    }); frame.id = 'office-panel-proof'; frame.src = '/office-panel#today';
    document.body.replaceChildren(frame);
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { type?: string; destination?: string };
      if (message.type === 'dsh-office:section') document.documentElement.dataset.tabDestination = message.destination;
    });
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByText('Proof property', { exact: true })).toBeVisible();
  await office.getByText('Proof property', { exact: true }).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.tabDestination)).toBe('#properties/proof-org/property-proof/overview');
  await expect(office.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  expect(await office.locator('main').evaluate(() => location.hash)).toBe('#today');
});

test('document files open in an accessible slide-in preview and keep the original download', async ({ page }) => {
  const filename = 'signed_property_inspection_report_for_the_preparation_of_the_sale_2026.docx';
  await page.route('**/api/me', route => route.fulfill({ json: profile() }));
  await page.route('**/api/workspace', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
    runtime: 'ready', run: null, conversations: [], artifacts: [{ id: 'artifact-proof', filename, bytes: 2048, kind: 'generated', version: 3, created_at: 1_700_000_000 }],
  } }));
  let previewAttempts = 0;
  await page.route('**/api/document-previews', async route => {
    previewAttempts += 1;
    expect(route.request().postDataJSON()).toEqual({ ...(previewAttempts > 1 ? { retry: true } : {}), source: { owner: 'workspace-file', artifactId: 'artifact-proof', artifactVersion: 3, bytes: 2048 } });
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
      previewId: 'preview-proof', status: previewAttempts === 1 ? 'failed' : 'ready', error: previewAttempts === 1 ? 'The renderer was temporarily unavailable.' : undefined, filename, contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      converted: true, spreadsheetLayout: false, downloadUrl: '/api/files/artifact-proof', pageCount: 8,
      pages: Array.from({ length: 8 }, (_, index) => ({
        page: index + 1, width: 600, height: index === 7 ? 300 : 800,
        url: `/preview-page-${String(index + 1)}.png`,
        ...(index === 0 ? { text: 'The document is ready for visual review.' } : {}),
      })),
    } });
  });
  const renderedPage = await sharp({ create: { width: 600, height: 800, channels: 4, background: '#ffffff' } }).composite([{ input: Buffer.from('<svg width="600" height="800" xmlns="http://www.w3.org/2000/svg"><text x="48" y="72" font-family="Arial" font-size="28" font-weight="700" fill="#17202a">Property inspection</text><text x="48" y="114" font-family="Arial" font-size="17" fill="#46515c">Prepared for review · 14 November 2026</text><line x1="48" y1="142" x2="552" y2="142" stroke="#d5d9dd"/><text x="48" y="190" font-family="Arial" font-size="19" font-weight="700" fill="#17202a">Summary</text><text x="48" y="226" font-family="Arial" font-size="16" fill="#29333d">The document is ready for visual review.</text><rect x="48" y="270" width="504" height="150" rx="4" fill="#f2f4f5"/><text x="72" y="315" font-family="Arial" font-size="15" fill="#46515c">Rendered page image</text><text x="72" y="350" font-family="Arial" font-size="22" font-weight="700" fill="#17202a">Exact source version 3</text></svg>') }]).png().toBuffer();
  await page.route('**/preview-page-*.png', route => route.fulfill({ contentType: 'image/png', body: renderedPage }));
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => { if (event.source === frame.contentWindow && event.origin === location.origin && (event.data as { type?: string } | null)?.type === 'dsh-office:panel-ready') frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    frame.id = 'office-panel-proof'; frame.src = '/office-panel#work/files'; frame.style.width = '1100px'; frame.style.height = '760px'; frame.style.border = '0'; document.body.replaceChildren(frame);
  });
  const office = page.frameLocator('#office-panel-proof');
  const opener = office.getByRole('button', { name: `Preview ${filename}`, exact: true });
  await opener.press('Enter');
  const preview = office.getByRole('dialog', { name: filename });
  await expect(preview).toBeVisible();
  await expect(preview.getByRole('alert')).toHaveText('The renderer was temporarily unavailable.');
  await preview.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(preview.getByRole('alert')).toHaveCount(0);
  await expect(preview.getByText('Converted preview')).toBeVisible();
  await expect(preview.getByRole('link', { name: 'Download original' })).toHaveAttribute('href', '/api/files/artifact-proof');
  await expect(preview.getByRole('img', { name: 'Page 1' })).toBeVisible();
  const viewport = preview.getByRole('region', { name: 'Document pages' });
  expect(await viewport.ariaSnapshot()).toContain('The document is ready for visual review.');
  const pager = preview.getByRole('navigation', { name: 'Preview page navigation' });
  const firstPage = pager.getByRole('button', { name: 'Page 1', exact: true });
  const lastPage = pager.getByRole('button', { name: 'Page 8', exact: true });
  await expect(pager.getByText('Page 1 of 8')).toBeVisible();
  await expect(firstPage).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => firstPage.locator('img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(600);
  const width = await preview.locator('.document-preview-shell').evaluate(element => element.getBoundingClientRect().width);
  expect(width).toBeCloseTo(715, 0);
  await preview.screenshot({ path: '.data/document-preview-qa/desktop-panel.png' });
  const close = preview.getByRole('button', { name: 'Close preview' });
  const zoomToggle = preview.getByRole('button', { name: 'Zoom options' });
  const zoom = preview.getByRole('slider', { name: 'Zoom' });
  await zoomToggle.click();
  for (const size of [820, 768, 390, 320]) {
    await page.locator('#office-panel-proof').evaluate((frame: HTMLIFrameElement, width) => { frame.style.width = `${String(width)}px`; }, size);
    await expect.poll(() => close.evaluate(element => element.getBoundingClientRect().right)).toBeLessThanOrEqual(size);
    await zoom.press('End');
    await expect(preview.getByText('200%')).toBeVisible();
    const { leftVisible, rightVisible } = await viewport.evaluate(element => {
      const canvas = element.querySelector('.document-preview-page__canvas');
      const bounds = element.getBoundingClientRect();
      element.scrollLeft = 0;
      const leftVisible = (canvas?.getBoundingClientRect().left ?? 0) >= bounds.left;
      element.scrollLeft = element.scrollWidth;
      const rightVisible = (canvas?.getBoundingClientRect().right ?? Infinity) <= bounds.left + element.clientWidth + 1;
      return { leftVisible, rightVisible };
    });
    expect({ leftVisible, rightVisible }, `Page edges at ${String(size)}px`).toEqual({ leftVisible: true, rightVisible: true });
    await preview.getByRole('button', { name: 'Fit width' }).click();
  }
  await expect.poll(() => preview.locator('.document-preview-shell').evaluate(element => element.getBoundingClientRect().width)).toBe(320);
  await zoom.press('Escape');
  await expect(zoom).toBeHidden();
  await expect(zoomToggle).toBeFocused();
  await preview.screenshot({ path: '.data/document-preview-qa/mobile-panel.png' });
  await firstPage.press('End');
  await expect(lastPage).toBeFocused();
  await expect(lastPage).toBeInViewport();
  await expect(lastPage).toHaveAttribute('aria-current', 'page');
  await expect(preview.getByRole('img', { name: 'Page 8' })).toBeInViewport();

  const rail = pager.locator('.document-preview-strip__rail');
  await rail.evaluate(element => { element.scrollLeft = 0; });
  await pager.getByRole('button', { name: 'Page 3', exact: true }).click();
  await expect(pager.getByText('Page 3 of 8')).toBeVisible();
  await expect(preview.getByRole('img', { name: 'Page 3' })).toBeInViewport();
  await zoomToggle.click();
  await zoom.press('End');
  await expect(pager.getByText('Page 3 of 8')).toBeVisible();
  await expect(preview.getByRole('img', { name: 'Page 3' })).toBeInViewport();
  await preview.getByRole('button', { name: 'Fit width' }).click();
  await zoomToggle.click();
  await viewport.evaluate(element => { element.scrollTop = 0; });
  await expect(firstPage).toHaveAttribute('aria-current', 'page');
  await close.press('Escape');
  await expect(preview).toBeHidden();
  await expect(opener).toBeFocused();
  await expect(office.getByRole('heading', { name: 'All files' })).toBeVisible();
});

test('a failing or stalled document status replaces the spinner on mobile and can be retried', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 670 });
  await page.clock.install();
  const filename = 'draft-valuation-report.docx';
  const downloadUrl = '/api/document-previews/preview-proof/original';
  const manifest = { previewId: 'preview-proof', filename, converted: true, spreadsheetLayout: false, downloadUrl,
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  const headers = { 'x-office-organisation': 'proof-org' };
  let submissions = 0;
  await page.route('**/api/me', route => route.fulfill({ json: profile() }));
  await page.route('**/api/document-previews', async route => {
    submissions += 1;
    expect(route.request().postDataJSON()['retry']).toBe(submissions > 1 ? true : undefined);
    await route.fulfill({ status: 202, headers, json: { ...manifest, status: 'preparing' } });
  });
  await page.route('**/api/document-previews/preview-proof', async route => {
    if (submissions === 1) {
      await route.fulfill({ status: 503, json: { error: 'The preview status is temporarily unavailable.' } });
    } else if (submissions === 3) {
      await route.fulfill({ headers, json: { ...manifest, status: 'ready', pageCount: 1,
        pages: [{ page: 1, width: 600, height: 800, url: '/valuation-preview.png' }] } });
    }
  });
  const image = await sharp({ create: { width: 6, height: 8, channels: 3, background: 'white' } }).png().toBuffer();
  await page.route('**/valuation-preview.png', route => route.fulfill({ contentType: 'image/png', body: image }));
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.id = 'office-panel-proof';
    frame.src = '/office-panel#settings';
    frame.style.cssText = 'display:block;width:100%;height:100dvh;border:0';
    document.body.style.margin = '0';
    document.body.replaceChildren(frame);
  });
  const office = page.frameLocator('#office-panel-proof');
  const settings = office.getByRole('heading', { name: 'Settings', exact: true });
  await settings.evaluate((element, { filename, downloadUrl }) => {
    const window = element.ownerDocument.defaultView;
    if (!window) throw new Error('Office panel not loaded.');
    window.dispatchEvent(new CustomEvent('dsh-office:document-preview', { detail: {
      filename, downloadUrl, source: { owner: 'workspace-file', artifactId: 'artifact-proof', artifactVersion: 3 },
    } }));
  }, { filename, downloadUrl });
  const preview = office.getByRole('dialog', { name: filename });
  const spinner = preview.getByText('Preparing preview…', { exact: true });
  const retry = preview.getByRole('button', { name: 'Retry', exact: true });
  const alert = preview.getByRole('alert');
  await expect(alert).toHaveText('The preview status is temporarily unavailable.');
  await expect(retry).toBeInViewport();
  await expect(spinner).toHaveCount(0);

  const polled = page.waitForRequest('**/api/document-previews/preview-proof');
  await retry.click();
  await polled;
  await expect(spinner).toBeVisible();
  await page.clock.fastForward(180_000);
  await expect(alert).toHaveText('The document preview took too long to prepare.');
  await expect(retry).toBeInViewport();
  await expect(spinner).toHaveCount(0);
  await expect(preview.getByRole('link', { name: 'Download original' })).toHaveAttribute('href', downloadUrl);

  await retry.click();
  await expect(preview.getByRole('img', { name: 'Page 1' })).toBeVisible();
  await expect(preview.getByText('Page 1 of 1', { exact: true })).toBeVisible();
  await expect(preview.getByRole('navigation', { name: 'Preview page navigation' })).toHaveCount(0);
  await expect(alert).toHaveCount(0);
});

test('standalone entry canonicalises a saved link and launches the workspace once under StrictMode', async ({ page }) => {
  let launches = 0;
  let input: unknown;
  await page.route('**/api/me', route => route.fulfill({ json: profile({ modelConfigured: false, crmScope: 'full' }) }));
  await page.route('**/api/workspace/launch', async route => {
    launches += 1;
    input = route.request().postDataJSON();
    expect(route.request().headers()['x-office-organisation']).toBe('proof-org');
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { url: '/workspace-proof' } });
  });
  await page.goto('/');
  await page.goto('/account-proof#files');
  await expect(page).toHaveURL(/\/workspace-proof$/u);
  expect(launches).toBe(1);
  expect(input).toEqual({ intent: 'account', section: 'work', destination: '#work/files' });
  await page.goBack();
  await expect(page).toHaveURL(/\/$/u);
  expect(launches).toBe(1);
});

test('standalone exact conversation handoff launches only that browser-authorised session and remains retryable', async ({ page }) => {
  const route = `work/conversation/${Buffer.from('proof-org').toString('base64url')}/${Buffer.from('work/session-one').toString('base64url')}`;
  const inputs: unknown[] = [];
  await page.route('**/api/me', request => request.fulfill({ json: profile() }));
  await page.route('**/api/workspace/launch', async request => {
    inputs.push(request.request().postDataJSON());
    if (inputs.length === 1) {
      await request.fulfill({ status: 404, headers: { 'x-office-organisation': 'proof-org' }, json: { error: 'This conversation is no longer available' } });
      return;
    }
    await request.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { url: '/exact-conversation' } });
  });

  await page.goto(`/account-proof#${route}`);
  await expect(page.getByRole('alert')).toContainText('This conversation is no longer available');
  expect(inputs).toEqual([{ sessionId: 'work/session-one' }]);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page).toHaveURL(/\/exact-conversation$/u);
  expect(inputs).toEqual([{ sessionId: 'work/session-one' }, { sessionId: 'work/session-one' }]);
});

test('signed-out exact conversation handoff survives the Google sign-in start', async ({ page }) => {
  const route = `work/conversation/${Buffer.from('proof-org').toString('base64url')}/${Buffer.from('work/session-one').toString('base64url')}`;
  await page.route('**/api/me', request => request.fulfill({ json: { authenticated: false } }));
  await page.goto(`/account-proof#${route}`);
  const href = await page.getByRole('link', { name: 'Continue with Google' }).getAttribute('href');
  const signIn = new URL(href!, 'https://reagent.example');
  expect(signIn.searchParams.get('returnTo')).toBe(route);
});

test('exact conversation handoff never posts from a different active organisation', async ({ page }) => {
  const route = `work/conversation/${Buffer.from('another-org').toString('base64url')}/${Buffer.from('work/session-one').toString('base64url')}`;
  let launches = 0;
  await page.route('**/api/me', request => request.fulfill({ json: profile() }));
  await page.route('**/api/workspace/launch', request => {
    launches += 1;
    return request.fulfill({ json: { url: '/must-not-open' } });
  });
  await page.goto(`/account-proof#${route}`);
  await expect(page.getByRole('alert')).toContainText('belongs to another organisation');
  expect(launches).toBe(0);
});

test('signed-out account accepts the real minimal profile shape', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: false } }));
  await page.goto('/account-proof');
  await expect(page.getByRole('link', { name: 'Continue with Google' })).toHaveAttribute('href', '/auth/login?provider=google');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('no-organisation state stays recoverable without rendering a second signed-in shell', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: profile({ organisationId: null, organisations: [] }) }));
  await page.goto('/account-proof');
  await expect(page.getByRole('heading', { name: 'An invitation is required' })).toBeVisible();
  await expect(page.locator('.sidebar')).toHaveCount(0);
});

test('a user without an active organisation can choose one before workspace entry', async ({ page }) => {
  let selected: string | null = null;
  await page.route('**/api/me', route => route.fulfill({ json: profile({
    organisationId: selected,
    organisations: [{ id: 'org-a', name: 'Agency A', role: 'owner' }, { id: 'org-b', name: 'Agency B', role: 'member' }],
  }) }));
  await page.route('**/api/organisation', async route => {
    selected = (route.request().postDataJSON() as { organisationId: string }).organisationId;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/workspace/launch', async route => {
    expect(selected).toBe('org-b');
    await route.fulfill({ headers: { 'x-office-organisation': 'org-b' }, json: { url: '/workspace-proof' } });
  });
  await page.goto('/account-proof');
  await expect(page.getByRole('heading', { name: 'Choose an organisation' })).toBeVisible();
  await page.getByRole('button', { name: 'Agency B' }).click();
  await expect(page).toHaveURL(/\/workspace-proof$/u);
});

test('workspace launch failure does not loop and retries only when requested', async ({ page }) => {
  let launches = 0;
  await page.route('**/api/me', route => route.fulfill({ json: profile({ modelConfigured: false }) }));
  await page.route('**/api/workspace/launch', async route => {
    launches += 1;
    if (launches === 1) {
      await route.fulfill({ status: 503, headers: { 'x-office-organisation': 'proof-org' }, json: { error: 'Workspace startup failed.' } });
      return;
    }
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { url: '/workspace-proof' } });
  });
  await page.goto('/account-proof#settings');
  await expect(page.getByRole('alert')).toContainText('Workspace startup failed.');
  await page.waitForTimeout(150);
  expect(launches).toBe(1);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page).toHaveURL(/\/workspace-proof$/u);
  expect(launches).toBe(2);
});

test('embedded account main uses the full iframe width without reserving a sidebar column', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: profile() }));
  await routeToday(page, 'Embedded property');
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready')
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    });
    frame.id = 'office-panel-proof'; frame.src = '/office-panel#today';
    frame.style.width = '720px'; frame.style.height = '700px'; frame.style.border = '0';
    document.body.replaceChildren(frame);
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  await expect(office.locator('.sidebar')).toHaveCount(0);
  const geometry = await office.locator('main').evaluate(element => ({ left: element.getBoundingClientRect().left, width: element.getBoundingClientRect().width, viewport: innerWidth }));
  expect(geometry.left).toBe(0);
  expect(geometry.width).toBe(geometry.viewport);
});

test('Today remains readable in the selected light and dark appearances', async ({ page }) => {
  let appearance: 'light' | 'dark' = 'light';
  await page.route('**/api/me', route => route.fulfill({ json: profile({ theme: { appearance } }) }));
  await routeToday(page, 'Theme proof property');
  for (appearance of ['light', 'dark'] as const) {
    await page.goto('/');
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready')
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    });
      frame.id = 'office-panel-proof'; frame.src = '/office-panel#today';
      document.body.replaceChildren(frame);
    });
    const office = page.frameLocator('#office-panel-proof');
    await expect(office.locator(`html[data-appearance="${appearance}"]`)).toBeAttached();
    await expect(office.getByText('Theme proof property')).toBeVisible();
    const contrast = await office.locator('.today-section').first().evaluate(element => {
      const luminance = (colour: string) => {
        const channels = colour.match(/[\d.]+/gu)?.slice(0, 3).map(Number) ?? [];
        if (channels.length !== 3) throw new Error(`Invalid theme colour: ${colour}`);
        const linear = channels.map(value => { const channel = value / 255; return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4; });
        return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
      };
      const heading = element.querySelector('h2');
      if (!heading) throw new Error('Today section has no heading');
      const colours = [luminance(getComputedStyle(heading).color), luminance(getComputedStyle(element).backgroundColor)].sort((a, b) => b - a);
      return (colours[0]! + 0.05) / (colours[1]! + 0.05);
    });
    expect(contrast).toBeGreaterThanOrEqual(4.5);
  }
});

test('Today keeps a primary work queue and compact mobile rows', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: profile({ theme: { appearance: 'light' } }) }));
  await routeToday(page, 'Long property address, Dublin 2, Ireland');
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready')
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    });
    frame.id = 'office-panel-proof';
    frame.src = '/office-panel#today';
    frame.style.width = '1100px';
    frame.style.height = '760px';
    frame.style.border = '0';
    document.body.replaceChildren(frame);
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  const desktop = await office.locator('.today-grid').evaluate(element => {
    const attention = element.querySelector<HTMLElement>('.today-section--attention')?.getBoundingClientRect();
    const secondary = element.querySelector<HTMLElement>('.today-secondary')?.getBoundingClientRect();
    if (!attention || !secondary) throw new Error('Today columns are missing');
    return { attentionWidth: attention.width, secondaryWidth: secondary.width, secondaryDisplay: getComputedStyle(element.querySelector('.today-secondary')!).display };
  });
  expect(desktop.attentionWidth).toBeGreaterThan(desktop.secondaryWidth);
  expect(desktop.secondaryDisplay).toBe('grid');
  await office.locator('.today-dashboard').screenshot({ path: '/tmp/dsh-today-desktop.png' });

  await page.locator('#office-panel-proof').evaluate((frame: HTMLIFrameElement) => { frame.style.width = '390px'; });
  await expect.poll(() => office.locator('.today-grid').evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').length)).toBe(1);
  const mobile = await office.locator('.today-dashboard').evaluate(element => {
    const row = element.querySelector<HTMLElement>('.today-section--attention .work-list a');
    const action = element.querySelector<HTMLElement>('.today-section--attention .today-section__action');
    const meta = element.querySelector<HTMLElement>('.today-property-address');
    if (!row || !action || !meta) throw new Error('Today mobile controls are missing');
    return {
      actionHeight: action.getBoundingClientRect().height,
      metaFontSize: getComputedStyle(meta).fontSize,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      rowHeight: row.getBoundingClientRect().height,
    };
  });
  expect(mobile.actionHeight).toBeGreaterThanOrEqual(44);
  expect(mobile.rowHeight).toBeGreaterThanOrEqual(48);
  expect(mobile.metaFontSize).toBe('16px');
  expect(mobile.overflow).toBeLessThanOrEqual(0);
  await office.locator('.today-dashboard').screenshot({ path: '/tmp/dsh-today-mobile.png' });
  for (const width of [1440, 1024, 768, 320]) {
    await page.locator('#office-panel-proof').evaluate((frame: HTMLIFrameElement, value) => { frame.style.width = `${String(value)}px`; }, width);
    await expect.poll(() => office.locator('body').evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  }

});

test('embedded account shows its destination while checking access', async ({ page }) => {
  let releaseProfile: (() => void) | undefined;
  const profileReady = new Promise<void>(resolve => { releaseProfile = resolve; });
  await page.route('**/api/me', async route => {
    await profileReady;
    await route.fulfill({ json: profile() });
  });
  await routeToday(page, 'Embedded property');
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready')
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    });
    frame.id = 'office-panel-proof'; frame.src = '/office-panel#today';
    document.body.replaceChildren(frame);
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  await expect(office.getByRole('heading', { name: 'Opening DSH Office' })).toHaveCount(0);
  await expect(office.locator('main')).toHaveAttribute('aria-busy', 'true');
  await expect(office.getByText('Embedded property')).toHaveCount(0);
  releaseProfile?.();
  await expect(office.getByText('Embedded property')).toBeVisible();
  await expect(office.locator('main')).not.toHaveAttribute('aria-busy', 'true');
});

test('a verified embedded profile skips the duplicate initial read and still handles an explicit refresh', async ({ page }) => {
  let profileReads = 0;
  const encoded = Buffer.from(JSON.stringify(profile())).toString('base64url');
  await page.route('**/office-panel*', async route => {
    const response = await route.fetch();
    const html = (await response.text()).replace('<html ', `<html data-office-profile="${encoded}" `);
    await route.fulfill({ response, body: html });
  });
  await page.route('**/api/me', async route => {
    profileReads += 1;
    await route.fulfill({ json: profile({ organisations: [{ id: 'proof-org', name: 'Updated agency', role: 'owner' }] }) });
  });
  await routeToday(page, 'Embedded property');
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready')
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    });
    frame.id = 'office-panel-proof'; frame.src = '/office-panel#today';
    document.body.replaceChildren(frame);
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByText('Embedded property')).toBeVisible();
  await expect(office.getByText('Proof agency')).toBeVisible();
  expect(profileReads).toBe(0);
  await page.locator('#office-panel-proof').evaluate((frame: HTMLIFrameElement) => {
    frame.contentWindow?.postMessage({ type: 'dsh-office:refresh-profile' }, location.origin);
  });
  await expect(office.getByText('Updated agency')).toBeVisible();
  expect(profileReads).toBe(1);
});

test('a successful profile downgrade removes privileged controls and disabled destinations from a retained panel', async ({ page }) => {
  let currentProfile = profile({ crmScope: 'full', crmPeopleEnabled: true });
  let profileReads = 0;
  await page.route('**/api/me', route => {
    profileReads += 1;
    return route.fulfill({ json: currentProfile });
  });
  await page.route('**/connections', route => route.fulfill({
    headers: { 'x-office-organisation': 'proof-org' }, json: { connections: [] },
  }));
  await page.route('**/api/workspace', route => route.fulfill({
    headers: { 'x-office-organisation': 'proof-org' }, json: { conversations: [] },
  }));
  await page.route('**/api/members', route => route.fulfill({
    headers: { 'x-office-organisation': 'proof-org' }, json: { organisationId: 'proof-org', members: [] },
  }));
  await routeToday(page, 'Downgraded account property');
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.id = 'office-panel-proof';
    frame.src = '/office-panel#settings/team';
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready') {
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
      }
    });
    document.body.replaceChildren(frame);
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByRole('heading', { name: 'Your team' })).toBeVisible();
  await office.getByLabel('Settings section', { exact: true }).selectOption('agency');
  await expect(office.getByRole('heading', { name: 'Office logo' })).toBeVisible();
  await office.getByLabel('Settings section', { exact: true }).selectOption('team');
  await expect(office.getByRole('heading', { name: 'Your team' })).toBeVisible();

  const reads = profileReads;
  currentProfile = profile({
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'member' }],
    crmScope: null,
    crmPeopleEnabled: false,
  });
  await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('#office-panel-proof');
    if (!frame) throw new Error('Account panel missing');
    frame.contentWindow?.postMessage({ type: 'dsh-office:refresh-profile' }, location.origin);
  });
  await expect.poll(() => profileReads).toBe(reads + 1);
  await expect.poll(() => office.locator('html').evaluate(() => location.hash)).toBe('#/settings/account');
  await expect(office.getByRole('heading', { name: 'Your team' })).toHaveCount(0);
  await expect(office.getByRole('heading', { name: 'Office logo' })).toHaveCount(0);
  await expect(office.getByRole('link', { name: 'Team', exact: true })).toHaveCount(0);

  await office.locator('html').evaluate(() => { location.hash = '#people'; });
  await expect.poll(() => office.locator('html').evaluate(() => location.hash)).toBe('#/today');
  await expect(office.getByRole('heading', { name: 'People', exact: true })).toHaveCount(0);
  await expect(office.getByText('Downgraded account property')).toBeVisible();
});

test('Today keeps a same-account snapshot visible while its return refresh is pending', async ({ page }) => {
  let holdAttention = false;
  let releaseAttention: (() => void) | undefined;
  const attentionReleased = new Promise<void>(resolve => { releaseAttention = resolve; });
  let markRefreshStarted: (() => void) | undefined;
  const refreshStarted = new Promise<void>(resolve => { markRefreshStarted = resolve; });
  await page.route('**/api/me', route => route.fulfill({ json: profile() }));
  await page.route('**/api/workspace', route => route.fulfill({
    headers: { 'x-office-organisation': 'proof-org' },
    json: { runtime: 'stopped', run: null, conversations: [], artifacts: [] },
  }));
  await page.route('**/api/today?*', async route => {
    const section = new URL(route.request().url()).searchParams.get('section');
    if (section === 'attention' && holdAttention) {
      markRefreshStarted?.();
      await attentionReleased;
    }
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
      section,
      updatedAt: '2026-11-13T09:00:00.000Z',
      items: section === 'attention'
        ? [{ propertyId: 'property-proof', address: holdAttention ? 'Refreshed property' : 'Cached property', action: 'Review details', stage: 'details' }]
        : [],
    } });
  });
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready')
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    });
    frame.id = 'office-panel-proof'; frame.src = '/office-panel#today';
    document.body.replaceChildren(frame);
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByText('Cached property')).toBeVisible();
  await office.locator('html').evaluate(() => { location.hash = '#settings'; });
  await expect(office.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();

  holdAttention = true;
  await office.locator('html').evaluate(() => { location.hash = '#today'; });
  await refreshStarted;
  await expect(office.getByText('Cached property')).toBeVisible();
  await expect(office.locator('.today-section--attention')).toHaveAttribute('aria-busy', 'true');

  releaseAttention?.();
  await expect(office.getByText('Refreshed property')).toBeVisible();
  await expect(office.getByText('Cached property')).toHaveCount(0);
});

test('an authorised People deep link selects its organisation before launching the exact record', async ({ page }) => {
  let activeOrganisation = 'org-a';
  let launchInput: unknown;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: activeOrganisation,
    organisations: [{ id: 'org-a', name: 'Agency A', role: 'owner' }, { id: 'org-b', name: 'Agency B', role: 'owner' }],
    agencyExperience: true, crmScope: activeOrganisation === 'org-b' ? 'full' : null, crmPeopleEnabled: activeOrganisation === 'org-b',
  } }));
  await page.route('**/api/organisation', async route => {
    const body = route.request().postDataJSON() as { organisationId: string };
    expect(body.organisationId).toBe('org-b');
    activeOrganisation = body.organisationId;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/workspace/launch', async route => {
    expect(route.request().headers()['x-office-organisation']).toBe('org-b');
    launchInput = route.request().postDataJSON();
    await route.fulfill({ headers: { 'x-office-organisation': 'org-b' }, json: { url: '/workspace-proof' } });
  });
  await page.goto('/account-proof#people/org-b/person-b');
  await expect(page).toHaveURL(/\/workspace-proof$/u);
  expect(launchInput).toEqual({ intent: 'account', section: 'people', destination: '#people/org-b/person-b' });
});

test('a newer deep-link profile read waits for an older organisation POST and selects only its route', async ({ page }) => {
  let activeOrganisation = 'org-a';
  let releaseFirstSelection: (() => void) | undefined;
  const firstSelection = new Promise<void>(resolve => { releaseFirstSelection = resolve; });
  let firstSelectionStarted: (() => void) | undefined;
  const started = new Promise<void>(resolve => { firstSelectionStarted = resolve; });
  const selections: string[] = [];
  let launchInput: unknown;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: activeOrganisation,
    organisations: ['org-a', 'org-b', 'org-c'].map(id => ({ id, name: id.toUpperCase(), role: 'owner' })),
    agencyExperience: true, crmScope: 'full', crmPeopleEnabled: true,
  } }));
  await page.route('**/api/organisation', async route => {
    const body = route.request().postDataJSON() as { organisationId: string };
    selections.push(body.organisationId);
    if (body.organisationId === 'org-b') { firstSelectionStarted?.(); await firstSelection; }
    activeOrganisation = body.organisationId;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/workspace/launch', async route => {
    expect(route.request().headers()['x-office-organisation']).toBe('org-c');
    launchInput = route.request().postDataJSON();
    await route.fulfill({ headers: { 'x-office-organisation': 'org-c' }, json: { url: '/workspace-proof' } });
  });
  const navigation = page.goto('/account-proof#people/org-b/person-b');
  await started;
  await page.evaluate(() => { location.hash = '#people/org-c/person-c'; });
  releaseFirstSelection?.();
  await navigation;
  await expect(page).toHaveURL(/\/workspace-proof$/u);
  expect(selections).toEqual(['org-b', 'org-c']);
  expect(launchInput).toEqual({ intent: 'account', section: 'people', destination: '#people/org-c/person-c' });
});

test('Work refreshes once when visible and suspends refresh during a mutation', async ({ page }) => {
  let workspaceReads = 0;
  let releaseStop: (() => void) | undefined;
  const stopResponse = new Promise<void>(resolve => { releaseStop = resolve; });
  let stopStarted: (() => void) | undefined;
  const started = new Promise<void>(resolve => { stopStarted = resolve; });
  await page.route('**/api/me', route => route.fulfill({ json: profile({ agencyExperience: false, modelConfigured: true }) }));
  await page.route('**/api/workspace/stop', async route => {
    stopStarted?.(); await stopResponse;
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { ok: true } });
  });
  await page.route('**/api/workspace', async route => {
    workspaceReads += 1;
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
      runtime: 'running', run: { id: 'run-1' }, conversations: [], artifacts: [],
    } });
  });
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready')
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    });
    frame.id = 'office-panel-proof'; frame.src = '/office-panel#work';
    document.body.replaceChildren(frame);
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByRole('heading', { name: 'What would you like to get done?' })).toBeVisible();
  await expect.poll(() => workspaceReads).toBeGreaterThanOrEqual(1);
  const baseline = workspaceReads;
  await office.locator('html').evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect.poll(() => workspaceReads).toBe(baseline + 1);
  await page.waitForTimeout(100);
  expect(workspaceReads).toBe(baseline + 1);

  await office.getByRole('button', { name: 'Stop task' }).click();
  await started;
  const duringMutation = workspaceReads;
  await office.locator('html').evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await page.waitForTimeout(100);
  expect(workspaceReads).toBe(duringMutation);
  releaseStop?.();
  await expect.poll(() => workspaceReads).toBe(duringMutation + 1);
});

test('All files keeps complete work, source upload and confirmed deletion reachable from legacy links', async ({ page }) => {
  let files = [
    ...Array.from({ length: 5 }, (_, index) => ({ id: `deliverable-${String(index + 1)}`, filename: `Deliverable ${String(index + 1)}.pdf`, bytes: 2048, kind: 'generated', version: index + 1, created_at: 1_794_484_800 + index })),
    { id: 'source-1', filename: 'source-data.json', bytes: 512, kind: 'source', version: 6, created_at: 1_794_484_900 },
    { id: 'attachment-1', filename: '__attachments__/private-chat.txt', bytes: 128, kind: 'attachment', version: 8, created_at: 1_794_484_950 },
  ];
  const deleted: string[] = [];
  await page.route('**/api/me', route => route.fulfill({ json: profile({ agencyExperience: true, modelConfigured: true, crmScope: 'full' }) }));
  await page.route('**/api/workspace', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
    runtime: 'stopped', run: null, conversations: [], artifacts: files,
  } }));
  await page.route('**/api/workspace/upload', async route => {
    const body = route.request().postDataBuffer() ?? Buffer.alloc(0);
    const filename = decodeURIComponent(route.request().headers()['x-filename'] ?? '');
    files = [...files, { id: 'uploaded-source', filename, bytes: body.byteLength, kind: 'source', version: 7, created_at: 1_794_485_000 }];
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: files.at(-1) });
  });
  await page.route('**/api/files/*', async route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    expect(route.request().headers()['x-file-version']).toBe('6');
    deleted.push(id); files = files.filter(file => file.id !== id);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { ok: true } });
  });

  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready')
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    });
    frame.id = 'office-panel-proof'; frame.src = '/office-panel#work/files';
    document.body.replaceChildren(frame);
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByRole('heading', { name: 'All files' })).toBeVisible();
  await expect(office.getByText('Deliverable 5.pdf', { exact: true })).toBeVisible();
  await expect(office.getByText('source-data.json', { exact: true })).toBeVisible();
  await expect(office.getByText('__attachments__/private-chat.txt', { exact: true })).toHaveCount(0);

  const upload = office.locator('input[type="file"]');
  await upload.focus();
  expect(await office.locator('label.button').evaluate(element => getComputedStyle(element).outlineStyle)).toBe('solid');
  await upload.setInputFiles({ name: 'supporting notes.txt', mimeType: 'text/plain', buffer: Buffer.from('supporting material') });
  await expect(office.getByText('supporting notes.txt', { exact: true })).toBeVisible();

  const sourceRow = office.getByRole('listitem').filter({ hasText: 'source-data.json' });
  await sourceRow.getByRole('button', { name: 'Delete source-data.json', exact: true }).click();
  const confirmation = office.getByRole('alertdialog', { name: 'Delete source-data.json?' });
  await expect(confirmation).toBeVisible();
  expect(deleted).toEqual([]);
  await confirmation.getByRole('button', { name: 'Delete file' }).click();
  await expect(office.getByText('source-data.json', { exact: true })).toHaveCount(0);
  expect(deleted).toEqual(['source-1']);
});

test('a stale launch response cannot redirect after the requested destination changes', async ({ page }) => {
  const inputs: unknown[] = [];
  let releaseFirst: (() => void) | undefined;
  const firstResponse = new Promise<void>(resolve => { releaseFirst = resolve; });
  let markStarted: (() => void) | undefined;
  const firstStarted = new Promise<void>(resolve => { markStarted = resolve; });
  await page.route('**/api/me', route => route.fulfill({ json: profile() }));
  await page.route('**/api/workspace/launch', async route => {
    inputs.push(route.request().postDataJSON());
    if (inputs.length === 1) {
      markStarted?.();
      await firstResponse;
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { url: '/stale-workspace' } }).catch(() => undefined);
      return;
    }
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { url: '/email-workspace' } });
  });
  const navigation = page.goto('/account-proof#settings');
  await firstStarted;
  await page.evaluate(() => { location.hash = '#email'; });
  releaseFirst?.();
  await navigation;
  await expect(page).toHaveURL(/\/email-workspace$/u);
  expect(inputs).toEqual([
    { intent: 'account', section: 'settings', destination: '#settings' },
    { intent: 'account', section: 'email', destination: '#email' },
  ]);
});

for (const { destination, section } of [
  { destination: 'email', section: 'email' },
  { destination: 'scheduled', section: 'scheduled' },
] as const) test(`embedded ${destination} hands off through the account bridge without launching a workspace`, async ({ page }) => {
  let launches = 0;
  await page.route('**/api/me', route => route.fulfill({ json: profile({ modelConfigured: true }) }));
  await page.route('**/api/workspace/launch', route => {
    launches += 1;
    return route.fulfill({ json: { url: '/workspace-proof' } });
  });
  await page.goto('/');
  await page.evaluate(value => {
    const state = window as unknown as { emailMessages: unknown[] };
    state.emailMessages = [];
    addEventListener('message', event => { state.emailMessages.push(event.data); });
    const frame = document.createElement('iframe');
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready')
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    });
    frame.src = `/office-panel#${value}`;
    document.body.append(frame);
  }, destination);
  await expect.poll(() => page.evaluate(expected => (window as unknown as { emailMessages: Array<{ type?: string; value?: string }> }).emailMessages
    .some(message => message.type === 'dsh-office:section' && message.value === expected), section)).toBe(true);
  expect(launches).toBe(0);
});

test('embedded account accepts sign-out requests only from its authorised parent', async ({ page }) => {
  let logoutCalls = 0;
  let releaseProfile: (() => void) | undefined;
  const profileReleased = new Promise<void>(resolve => { releaseProfile = resolve; });
  let markLogoutStarted: (() => void) | undefined;
  const logoutStarted = new Promise<void>(resolve => { markLogoutStarted = resolve; });
  let releaseLogout: (() => void) | undefined;
  const logoutReleased = new Promise<void>(resolve => { releaseLogout = resolve; });
  await page.route('**/api/me', async route => {
    await profileReleased;
    await route.fulfill({ json: profile() }).catch(() => undefined);
  });
  await page.route('**/auth/logout', async route => {
    logoutCalls += 1;
    markLogoutStarted?.();
    await logoutReleased;
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { url: '/account-proof' } }).catch(() => undefined);
  });
  await page.goto('/');
  await page.evaluate(() => {
    const state = window as unknown as { signoutReady: number };
    state.signoutReady = 0;
    const frame = document.createElement('iframe');
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready')
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    });
    frame.id = 'office-panel-proof';
    frame.src = '/office-panel#settings';
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const data = event.data as { type?: unknown; value?: unknown } | null;
      if (data?.type === 'dsh-office:signout-ready') state.signoutReady += 1;
      if (data?.type === 'dsh-office:signed-out' && typeof data.value === 'string') {
        frame.contentWindow?.postMessage({ type: 'dsh-office:signed-out-ack', value: data.value }, location.origin);
      }
    });
    document.body.append(frame);
  });
  await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('#office-panel-proof');
    frame?.contentWindow?.postMessage({ type: 'dsh-office:request-signout' }, location.origin);
  });
  await page.waitForTimeout(50);
  expect(logoutCalls).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { signoutReady: number }).signoutReady)).toBe(0);
  releaseProfile?.();
  await expect.poll(() => page.evaluate(() => (window as unknown as { signoutReady: number }).signoutReady)).toBeGreaterThan(0);
  const account = page.frameLocator('#office-panel-proof');
  await account.locator('html').evaluate(element => {
    const parent = (element.ownerDocument.defaultView as Window).parent;
    dispatchEvent(new MessageEvent('message', {
      data: { type: 'dsh-office:request-signout' }, origin: 'https://attacker.example', source: parent,
    }));
    dispatchEvent(new MessageEvent('message', {
      data: { type: 'dsh-office:request-signout' }, origin: location.origin, source: null,
    }));
  });
  await page.waitForTimeout(50);
  expect(logoutCalls).toBe(0);

  const readyBeforePing = await page.evaluate(() => (window as unknown as { signoutReady: number }).signoutReady);
  await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('#office-panel-proof');
    frame?.contentWindow?.postMessage({ type: 'dsh-office:signout-ping' }, location.origin);
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as { signoutReady: number }).signoutReady)).toBeGreaterThan(readyBeforePing);
  await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('#office-panel-proof');
    frame?.contentWindow?.postMessage({ type: 'dsh-office:request-signout' }, location.origin);
  });
  await logoutStarted;
  expect(logoutCalls).toBe(1);
  releaseLogout?.();
  await expect(page).toHaveURL(/\/account-proof$/u);
});

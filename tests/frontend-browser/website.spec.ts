import { expect, test, type Page } from '@playwright/test';

const organisationId = 'proof-org';
const siteId = 'proof-site';

async function mountWebsite(page: Page, section: string, width?: string) {
  await page.goto('/');
  await page.evaluate(({ section, width }) => {
    const frame = document.createElement('iframe');
    frame.id = 'office-panel-proof';
    frame.src = `/office-panel#website${section ? `/${section}` : ''}`;
    if (width) frame.style.width = width;
    frame.style.height = '820px';
    frame.style.border = '0';
    document.body.replaceChildren(frame);
    addEventListener('message', event => {
      if (event.source === frame.contentWindow && event.origin === location.origin
        && (event.data as { type?: string } | null)?.type === 'dsh-office:panel-ready') {
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
      }
    });
  }, { section, width });
  return page.frameLocator('#office-panel-proof');
}

async function routeOwner(page: Page) {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'owner@example.test' }, organisationId,
    organisations: [{ id: organisationId, name: 'Proof agency', role: 'owner' }],
    agencyExperience: true, crmScope: 'full', modelConfigured: true,
  } }));
}

test('enabled Pages and News tabs hand off to the website editor without calling the retired editorial UI API', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  let legacyEditorialCalls = 0;
  await routeOwner(page);
  await page.route('**/api/crm/website-public-configuration', route => route.fulfill({ headers, json: { result: {
    siteId, configuration: null, configurationSha256: null, publicOrigin: 'https://example.com', editorAreas: { news: true, pages: true, settings: true },
  } } }));
  await page.route('**/api/website-pages**', route => {
    legacyEditorialCalls += 1;
    return route.fulfill({ headers, json: { siteId, pages: [], articles: [], nextCursor: null } });
  });
  const office = await mountWebsite(page, 'pages');
  const pagesDestination = 'https://example.com/staff/editor/pages';
  const newsDestination = 'https://example.com/staff/editor/news';
  await expect(office.getByRole('link', { name: 'Pages', exact: true })).toHaveAttribute('href', '#website/pages');
  await expect(office.getByRole('link', { name: 'News', exact: true })).toHaveAttribute('href', '#website/news');
  await expect(office.getByRole('link', { name: /Open website editor.*opens in a new tab/iu })).toHaveAttribute('href', pagesDestination);
  await office.getByRole('link', { name: 'News', exact: true }).click();
  await expect(office.getByRole('link', { name: /Open website editor.*opens in a new tab/iu })).toHaveAttribute('href', newsDestination);
  expect(legacyEditorialCalls).toBe(0);
});

test('disabled Pages and News bookmarks fail closed without calling the retired editorial UI API', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  let legacyEditorialCalls = 0;
  await routeOwner(page);
  await page.route('**/api/crm/website-public-configuration', route => route.fulfill({ headers, json: { result: {
    siteId, configuration: null, configurationSha256: null, publicOrigin: 'https://example.com', editorAreas: { news: false, pages: false, settings: false },
  } } }));
  await page.route('**/api/website-pages**', route => {
    legacyEditorialCalls += 1;
    return route.fulfill({ headers, json: { siteId, pages: [], articles: [], nextCursor: null } });
  });
  const office = await mountWebsite(page, 'pages');
  const unavailable = 'Website editing is not enabled for this site.';
  await expect(office.getByText(unavailable, { exact: true })).toBeVisible();
  await office.getByRole('link', { name: 'News', exact: true }).click();
  await expect(office.getByText(unavailable, { exact: true })).toBeVisible();
  expect(legacyEditorialCalls).toBe(0);
});

test('Website Settings hands public details to the site while keeping request assignment in Reagent', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  let publicSettingsWrites = 0;
  await routeOwner(page);
  await page.route('**/api/crm/website-public-configuration', route => {
    if (route.request().method() !== 'GET') publicSettingsWrites += 1;
    return route.fulfill({ headers, json: { result: {
    siteId, configuration: { name: 'Proof agency', offices: [{ id: 'main', name: 'Main office', address: 'Main Street' }] },
    configurationSha256: 'a'.repeat(64), publicOrigin: 'https://example.com', editorAreas: { pages: true, news: true, settings: true },
  } } });
  });
  await page.route('**/api/crm/website-routing', route => route.fulfill({ headers, json: { result: {
    siteId, revision: 0, assignees: { enquiry: null, valuation_request: null, viewing_request: null },
  } } }));
  await page.route('**/api/members', route => route.fulfill({ headers, json: { organisationId, members: [
    { id: 'proof-user', name: 'Owner', email: 'owner@example.test', role: 'owner', status: 'active' },
  ] } }));
  const office = await mountWebsite(page, 'settings', '390px');
  await expect(office.getByRole('link', { name: /Open website settings.*opens in a new tab/iu }))
    .toHaveAttribute('href', 'https://example.com/staff/editor/settings');
  await expect(office.getByRole('button', { name: 'Publish website details' })).toHaveCount(0);
  await expect(office.getByRole('heading', { name: 'Request assignment' })).toBeVisible();
  expect(publicSettingsWrites).toBe(0);
  await expect.poll(() => office.locator('main').evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test('Submissions remains available to staff after the editorial hand-off', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'staff@example.test' }, organisationId,
    organisations: [{ id: organisationId, name: 'Proof agency', role: 'member' }],
    agencyExperience: true, crmScope: 'full', modelConfigured: true,
  } }));
  await page.route('**/api/crm/website-intake-availability', route => route.fulfill({ headers, json: { enabled: true } }));
  await page.route('**/api/crm/website-intake-submissions/list', route => route.fulfill({ headers, json: { result: { items: [], next: null } } }));
  const office = await mountWebsite(page, '', '320px');
  await expect(office.getByRole('heading', { name: 'Website submissions' })).toBeVisible();
  await expect(office.getByText('No website submissions found.')).toBeVisible();
  await expect(office.getByRole('heading', { name: 'Online submissions' })).toHaveCount(0);
  await expect(office.getByRole('link', { name: 'News', exact: true })).toHaveCount(0);
  await expect.poll(() => office.locator('main').evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test('privacy export downloads the confirmed document', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  await routeOwner(page);
  await page.route('**/api/crm/website-intake-availability', route => route.fulfill({ headers, json: { enabled: true } }));
  await page.route('**/api/crm/website-intake-submissions/list', route => route.fulfill({ headers, json: { result: {
    items: [{
      id: 'privacy-enquiry', revision: 1, updatedAt: '2026-11-19T12:00:00Z', receivedAt: '2026-11-19T12:00:00Z',
      requestKind: 'enquiry', status: 'new', contact: { displayName: 'Example owner', email: null, telephone: null },
      propertyId: null, instructionId: null, assignedAgentId: null, assignedAgentName: null,
      extractedRequest: 'Privacy export proof', nextAction: null,
    }],
    next: null,
  } } }));
  await page.route('**/api/crm/website-intake-submissions/privacy-enquiry/privacy-proposals', route => route.fulfill({
    headers, json: { result: { proposalId: 'proposal-proof', expiresAt: '2030-01-01T00:00:00Z' } },
  }));
  await page.route('**/api/crm/website-intake-privacy/proposal-proof/confirm', route => route.fulfill({
    headers,
    json: { result: { operationId: 'operation-proof', status: 'completed', restrictions: [], result: { exportDocuments: [{ id: 'document-proof', filename: 'export-proof.json' }] } } },
  }));
  const contentBase64 = Buffer.from(JSON.stringify({ proof: true })).toString('base64');
  await page.route('**/api/crm/website-intake-privacy/operation-proof/documents/document-proof', route => route.fulfill({
    headers, json: { result: { document: { filename: 'export-proof.json', contentType: 'application/json' }, contentBase64 } },
  }));
  const office = await mountWebsite(page, 'submissions');
  await expect(office.getByRole('heading', { name: 'Example owner' })).toBeVisible();
  await office.getByText('Privacy', { exact: true }).click();
  await office.getByLabel(/Reason for the audit record/u).fill('Subject access proof');
  await office.getByRole('button', { name: 'Review privacy operation' }).click();
  await expect(office.getByText('Confirm personal data export')).toBeVisible();
  await office.getByRole('button', { name: 'Confirm', exact: true }).click();
  const downloadButton = office.getByRole('button', { name: 'Download export-proof.json' });
  await expect(downloadButton).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    downloadButton.click(),
  ]);
  expect(download.suggestedFilename()).toBe('export-proof.json');
});

for (const crmScope of ['full', 'catalogue_demo'] as const) {
  test(`website valuation requests preserve the ${crmScope} agency workflow`, async ({ page }) => {
    const headers = { 'x-office-organisation': organisationId };
    await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'staff@example.test' },
      organisationId, organisations: [{ id: organisationId, name: 'Proof agency', role: 'member' }], agencyExperience: true, crmScope, modelConfigured: true } }));
    await page.route('**/api/crm/website-intake-availability', route => route.fulfill({ headers, json: { enabled: true } }));
    await page.route('**/api/crm/website-intake-submissions/list', route => route.fulfill({ headers, json: { result: {
      items: [{
        id: 'valuation-enquiry', revision: 1, updatedAt: '2026-11-19T12:00:00Z', receivedAt: '2026-11-19T12:00:00Z',
        requestKind: 'valuation_request', status: 'new', contact: { displayName: 'Example owner', email: null, telephone: null },
        propertyId: null, instructionId: null, assignedAgentId: null, assignedAgentName: null,
        extractedRequest: 'Valuation requested for an off-file house', nextAction: null,
      }],
      next: null,
    } } }));
    const office = await mountWebsite(page, 'submissions');
    await expect(office.getByRole('heading', { name: 'Example owner' })).toBeVisible();
    const prospect = office.getByRole('link', { name: 'Open prospect' });
    if (crmScope === 'full') await expect(prospect).toHaveAttribute('href', '#properties/prospects/proof-org/valuation-enquiry');
    else {
      await expect(prospect).toHaveCount(0);
      await expect(office.getByText('No linked property')).toBeVisible();
    }
  });
}

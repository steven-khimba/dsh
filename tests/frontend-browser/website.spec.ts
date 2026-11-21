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

test('enabled Pages and News tabs link to the website editor without calling the legacy editorial API', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  let legacyEditorialCalls = 0;
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'owner@example.test' },
    organisationId, organisations: [{ id: organisationId, name: 'Proof agency', role: 'owner' }], agencyExperience: true, crmScope: 'full', modelConfigured: true } }));
  await page.route('**/api/crm/website-public-configuration', route => route.fulfill({ headers, json: { result: {
    siteId, configuration: null, configurationSha256: null, publicOrigin: 'https://example.com', editorAreas: { news: true, pages: true },
  } } }));
  await page.route('**/api/website-pages**', route => {
    legacyEditorialCalls += 1;
    return route.fulfill({ headers, json: { siteId, pages: [], articles: [], nextCursor: null } });
  });
  const office = await mountWebsite(page, 'pages');
  const pagesDestination = 'https://example.com/staff/editor/pages';
  const newsDestination = 'https://example.com/staff/editor/news';
  await expect(office.getByRole('link', { name: 'Pages', exact: true })).toHaveAttribute('href', pagesDestination);
  await expect(office.getByRole('link', { name: 'News', exact: true })).toHaveAttribute('href', newsDestination);
  await expect(office.getByRole('link', { name: 'Open website editor' })).toHaveAttribute('href', pagesDestination);
  expect(legacyEditorialCalls).toBe(0);
});

test('disabled Pages and News bookmarks explain that website editing is unavailable without calling the legacy editorial API', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  let legacyEditorialCalls = 0;
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'owner@example.test' },
    organisationId, organisations: [{ id: organisationId, name: 'Proof agency', role: 'owner' }], agencyExperience: true, crmScope: 'full', modelConfigured: true } }));
  await page.route('**/api/crm/website-public-configuration', route => route.fulfill({ headers, json: { result: {
    siteId, configuration: null, configurationSha256: null, publicOrigin: 'https://example.com', editorAreas: { news: false, pages: false },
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

test('Website Settings keeps edits across sections and publishes the complete configuration', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  const loads = { routing: 0, members: 0 };
  let published: { confirmed: boolean; input: { configuration: { name: string; offices: { id: string; name: string; address: string }[] } } } | undefined;
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'owner@example.test' },
    organisationId, organisations: [{ id: organisationId, name: 'Proof agency', role: 'owner' }], agencyExperience: true, crmScope: 'full', modelConfigured: true } }));
  await page.route('**/api/crm/website-public-configuration', route => {
    if (route.request().method() === 'PUT') published = route.request().postDataJSON() as typeof published;
    return route.fulfill({ headers, json: { result: { siteId,
      configuration: published?.input.configuration ?? { name: 'Proof agency', offices: [{ id: 'main', name: 'Main office', address: 'Main Street' }] },
      configurationSha256: 'a'.repeat(64), publicOrigin: 'https://example.com', editorAreas: { pages: true, news: true } } } });
  });
  await page.route('**/api/crm/website-routing', route => { loads.routing += 1; return route.fulfill({ headers, json: { result: { siteId, revision: 0,
    assignees: { enquiry: null, valuation_request: null, viewing_request: null } } } }); });
  await page.route('**/api/members', route => { loads.members += 1; return route.fulfill({ headers, json: { organisationId, members: [
    { id: 'proof-user', name: 'Owner', email: 'owner@example.test', role: 'owner', status: 'active' },
  ] } }); });
  const office = await mountWebsite(page, 'settings', '390px');
  const index = office.getByRole('navigation', { name: 'Public website settings' });
  await expect(index.getByRole('button')).toHaveCount(4);
  expect(loads.routing).toBeGreaterThan(0);
  expect(loads.members).toBeGreaterThan(0);
  await index.getByRole('button', { name: /Website details/u }).click();
  await office.getByLabel('Website name').fill('Updated agency');
  await office.getByRole('button', { name: /All website settings/u }).click();
  await expect(office.getByText(/You have unpublished changes/u)).toBeVisible();
  await index.getByRole('button', { name: /Social links/u }).click();
  await office.getByRole('button', { name: 'Add social link' }).click();
  await expect(office.getByRole('button', { name: 'Return to social links', exact: true })).toBeVisible();
  await office.getByRole('button', { name: /All website settings/u }).click();
  await index.getByRole('button', { name: /Public team/u }).click();
  await office.getByRole('button', { name: '+ Add team member' }).click();
  await office.getByRole('button', { name: 'Return to team', exact: true }).click();
  await expect(office.getByRole('button', { name: /New team member/u })).toBeVisible();
  await office.getByRole('button', { name: /All website settings/u }).click();
  await index.getByRole('button', { name: /Offices/u }).click();
  await expect(office.getByRole('button', { name: /Main office.*Main Street/u })).toBeVisible();
  await office.getByRole('button', { name: /Main office.*Main Street/u }).click();
  await expect(office.locator('[data-configuration-section=offices] textarea').first()).toHaveValue('Main Street');
  const confirmation = office.getByLabel('I reviewed these public details and want to publish them for this organisation’s website');
  await confirmation.check();
  await office.getByRole('button', { name: 'Publish website details' }).click();
  await expect(office.getByRole('heading', { name: 'Social links', exact: true })).toBeVisible();
  await office.getByLabel('Label', { exact: true }).fill('Website');
  await office.getByLabel('HTTPS address').fill('https://example.com');
  await confirmation.check();
  await office.getByRole('button', { name: 'Publish website details' }).click();
  await expect(office.getByRole('heading', { name: 'Public team', exact: true })).toBeVisible();
  await office.locator('[data-configuration-section=team]').getByLabel('Name', { exact: true }).fill('Alina Duggan');
  await office.getByLabel('Public title').fill('Negotiator');
  await office.getByRole('button', { name: 'Return to team', exact: true }).click();
  await expect(office.getByRole('button', { name: /Alina Duggan.*Negotiator/u })).toBeVisible();
  await confirmation.check();
  await office.getByRole('button', { name: 'Publish website details' }).click();
  await expect(office.getByText('Public website details saved.')).toBeVisible();
  expect(published?.confirmed).toBe(true);
  expect(published?.input.configuration.name).toBe('Updated agency');
  await expect(office.getByRole('heading', { name: 'Request assignment' })).toBeHidden();
  await office.getByRole('button', { name: /All website settings/u }).click();
  await expect(office.getByRole('heading', { name: 'Request assignment' })).toBeVisible();
  await expect.poll(() => office.locator('main').evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test('Submissions is available on Website to staff and its controls fit a narrow screen', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'staff@example.test' },
    organisationId, organisations: [{ id: organisationId, name: 'Proof agency', role: 'member' }], agencyExperience: true, crmScope: 'full', modelConfigured: true } }));
  await page.route('**/api/crm/website-intake-availability', route => route.fulfill({ headers, json: { enabled: true } }));
  await page.route('**/api/crm/website-intake-submissions/list', route => route.fulfill({ headers, json: { result: { items: [], next: null } } }));
  const office = await mountWebsite(page, '', '320px');
  await expect(office.getByRole('heading', { name: 'Website submissions' })).toBeVisible();
  await expect(office.getByText('No website submissions found.')).toBeVisible();
  await expect(office.getByRole('heading', { name: 'Online submissions' })).toHaveCount(0);
  await expect(office.getByRole('link', { name: 'News', exact: true })).toHaveCount(0);
  await expect.poll(() => office.locator('main').evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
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

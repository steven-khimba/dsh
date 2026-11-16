import { expect, test } from '@playwright/test';

const organisationId = 'proof-org';
const siteId = 'proof-site';
const about = {
  id: '5c78f22b-1d9a-4e7e-a8c2-c32faf1b80e5', siteId, type: 'about', slug: 'about', revision: 3,
  publishedVersionId: null, publishedAt: null,
  latestVersion: { id: '03683ed9-6eab-420e-8385-cdd741bf7515', version: 2, createdAt: 1_700_000_000,
    content: { title: 'About our agency', sections: [{ id: 'overview', heading: 'Our work', body: ['We help people move.'] }] } },
};
const newsArticle = {
  id: 'da688c86-2a38-46e6-aa87-e2135a53970f', siteId, type: 'news', slug: 'current-update', revision: 1,
  publishedVersionId: null, publishedAt: null,
  latestVersion: { id: 'c1547520-f676-45c3-b807-6f00190a6310', version: 1, createdAt: 1_700_000_000,
    content: { kind: 'news', title: 'Current update', summary: 'Current summary.', sourcePublishedAt: 1_699_000_000,
      blocks: [{ type: 'paragraph', text: 'Current article.' }] } },
};

test('Website keeps unsaved edits across sections and previews only the saved version', async ({ page }) => {
  const scopedHeaders = { 'x-office-organisation': organisationId };
  const loads = { pages: 0, news: 0, routing: 0, members: 0 };
  let published: { confirmed: boolean; input: { configuration: { name: string; offices: { id: string; name: string; address: string }[] } } } | undefined;
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'owner@example.test' },
    organisationId, organisations: [{ id: organisationId, name: 'Proof agency', role: 'owner' }], agencyExperience: true, crmScope: 'full', modelConfigured: true } }));
  await page.route('**/api/website-pages', route => { loads.pages += 1; return route.fulfill({ headers: scopedHeaders, json: { siteId, pages: [about] } }); });
  await page.route('**/api/website-pages/news*', route => { loads.news += 1; return route.fulfill({ headers: scopedHeaders, json: { siteId, articles: [], nextCursor: null } }); });
  await page.route('**/api/crm/website-public-configuration', route => {
    if (route.request().method() === 'PUT') published = route.request().postDataJSON() as typeof published;
    return route.fulfill({ headers: scopedHeaders, json: { result: { siteId,
      configuration: published?.input.configuration ?? { name: 'Proof agency', offices: [{ id: 'main', name: 'Main office', address: 'Main Street' }] }, configurationSha256: 'a'.repeat(64),
      publicOrigin: 'https://example.com' } } });
  });
  await page.route('**/api/crm/website-routing', route => { loads.routing += 1; return route.fulfill({ headers: scopedHeaders, json: { result: { siteId, revision: 0,
    assignees: { enquiry: null, valuation_request: null, viewing_request: null } } } }); });
  await page.route('**/api/members', route => { loads.members += 1; return route.fulfill({ headers: scopedHeaders, json: { organisationId, members: [
    { id: 'proof-user', name: 'Owner', email: 'owner@example.test', role: 'owner', status: 'active' },
  ] } }); });
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe'); frame.id = 'office-panel-proof'; frame.src = '/office-panel#website/pages';
    frame.style.width = '390px'; frame.style.height = '820px'; frame.style.border = '0'; document.body.replaceChildren(frame);
    addEventListener('message', event => { if (event.source === frame.contentWindow && event.origin === location.origin
      && (event.data as { type?: string } | null)?.type === 'dsh-office:panel-ready') frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
  });
  const office = page.frameLocator('#office-panel-proof');
  const title = office.getByLabel('Page title');
  await expect(title).toHaveValue('About our agency');
  expect(loads.pages).toBeGreaterThan(0);
  expect(loads.news).toBe(0);
  expect(loads.routing).toBe(0);
  expect(loads.members).toBe(0);
  await office.getByRole('button', { name: 'Add section' }).click();
  await expect(office.locator('.website-page-section-editor:visible')).toHaveCount(1);
  const addedSection = office.locator('.website-page-section-editor:visible');
  await addedSection.getByLabel('Heading').fill('Next steps');
  await addedSection.getByLabel(/Copy/u).fill('Talk to our team.');
  await office.getByRole('navigation', { name: 'Page sections' }).getByRole('button').first().click();
  const copy = office.locator('.website-page-section-editor:visible').getByLabel(/Copy/u);
  await copy.fill('First paragraph');
  await copy.pressSequentially('\n\nSecond paragraph');
  await expect(copy).toHaveValue('First paragraph\n\nSecond paragraph');
  await expect(office.getByText(/Draft only · Unsaved changes/u).first()).toBeVisible();
  await title.fill('Unsaved draft');
  await office.getByRole('button', { name: 'Preview saved draft' }).click();
  await expect(office.getByLabel('Preview of saved draft version 2')).toContainText('About our agency');
  await expect(office.getByLabel('Preview of saved draft version 2')).not.toContainText('Unsaved draft');
  await office.getByLabel('Website page').selectOption('buying');
  const dialog = office.getByRole('alertdialog', { name: 'Discard unsaved changes?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(title).toHaveValue('Unsaved draft');
  await office.getByRole('link', { name: 'News', exact: true }).click();
  await expect(office.getByRole('heading', { name: 'News', exact: true })).toBeVisible();
  await expect.poll(() => loads.news).toBeGreaterThan(0);
  expect(loads.routing).toBe(0);
  expect(loads.members).toBe(0);
  await office.getByRole('link', { name: 'Pages', exact: true }).click();
  await expect(title).toHaveValue('Unsaved draft');
  await office.getByRole('link', { name: 'Settings', exact: true }).click();
  const index = office.getByRole('navigation', { name: 'Public website settings' });
  await expect(index.getByRole('button')).toHaveCount(4);
  await index.getByRole('button', { name: /Website details/u }).click();
  await office.getByLabel('Website name').fill('Updated agency');
  await office.getByRole('button', { name: /Website settings/u }).click();
  await expect(office.getByText(/You have unpublished changes/u)).toBeVisible();
  await index.getByRole('button', { name: /Social links/u }).click();
  await office.getByRole('button', { name: 'Add social link' }).click();
  await expect(office.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
  await office.getByRole('button', { name: /Website settings/u }).click();
  await index.getByRole('button', { name: /Public team/u }).click();
  await office.getByRole('button', { name: '+ Add team member' }).click();
  await office.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(office.getByRole('button', { name: /New team member/u })).toBeVisible();
  await office.getByRole('button', { name: /Website settings/u }).click();
  await index.getByRole('button', { name: /Offices/u }).click();
  await expect(office.getByRole('button', { name: /Main office.*Main Street/u })).toBeVisible();
  await office.getByRole('button', { name: /Main office.*Main Street/u }).click();
  await expect(office.locator('[data-configuration-section=offices] textarea').first()).toHaveValue('Main Street');
  const confirmation = office.getByLabel('I reviewed these public details and want to publish them for this organisation’s website');
  await confirmation.check();
  await office.getByRole('button', { name: 'Save public website details' }).click();
  await expect(office.getByRole('heading', { name: 'Social links', exact: true })).toBeVisible();
  await office.getByLabel('Label', { exact: true }).fill('Website');
  await office.getByLabel('HTTPS address').fill('https://example.com');
  await confirmation.check();
  await office.getByRole('button', { name: 'Save public website details' }).click();
  await expect(office.getByRole('heading', { name: 'Public team', exact: true })).toBeVisible();
  await office.locator('[data-configuration-section=team]').getByLabel('Name', { exact: true }).fill('Alina Duggan');
  await office.getByLabel('Public title').fill('Negotiator');
  await office.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(office.getByRole('button', { name: /Alina Duggan.*Negotiator/u })).toBeVisible();
  await confirmation.check();
  await office.getByRole('button', { name: 'Save public website details' }).click();
  await expect(office.getByText('Public website details saved.')).toBeVisible();
  expect(published?.confirmed).toBe(true);
  expect(published?.input.configuration.name).toBe('Updated agency');
  await expect(office.getByRole('heading', { name: 'Request assignment' })).toBeVisible();
  await expect.poll(() => loads.routing).toBeGreaterThan(0);
  await expect.poll(() => loads.members).toBeGreaterThan(0);
  await expect.poll(() => office.locator('main').evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test('News search explains loaded scope and loads older matching articles beside the results', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  const older = { ...newsArticle, id: '10a62b59-c0d4-46df-8f24-42134bcb1cb0', slug: 'older-market-note',
    latestVersion: { ...newsArticle.latestVersion, id: '71fc0f50-3c5f-4c5a-9ab3-d8e623c605e2', content: {
      ...newsArticle.latestVersion.content, title: 'Older market note', summary: 'An older update.',
    } } };
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'owner@example.test' },
    organisationId, organisations: [{ id: organisationId, name: 'Proof agency', role: 'owner' }], agencyExperience: true, crmScope: 'full', modelConfigured: true } }));
  await page.route('**/api/website-pages/news*', route => {
    const paged = new URL(route.request().url()).searchParams.has('cursor');
    return route.fulfill({ headers, json: { siteId, articles: paged ? [older] : [newsArticle], nextCursor: paged ? null : 'next-page' } });
  });
  await page.route('**/api/crm/website-public-configuration', route => route.fulfill({ headers, json: { result: { siteId,
    configuration: null, configurationSha256: null } } }));
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe'); frame.id = 'office-panel-proof'; frame.src = '/office-panel#website/news';
    frame.style.width = '390px'; frame.style.height = '820px'; frame.style.border = '0'; document.body.replaceChildren(frame);
    addEventListener('message', event => { if (event.source === frame.contentWindow && event.origin === location.origin
      && (event.data as { type?: string } | null)?.type === 'dsh-office:panel-ready') frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
  });
  const office = page.frameLocator('#office-panel-proof');
  await office.getByText('Saved articles (1)').click();
  await office.getByLabel('Search articles').fill('Older');
  await expect(office.getByText('No saved articles match that search.')).toBeVisible();
  await expect(office.getByText('Search covers the articles loaded so far.')).toBeVisible();
  await office.getByRole('button', { name: 'Load more articles' }).click();
  await expect(office.getByRole('button', { name: /Older market note/u })).toBeVisible();
  await expect.poll(() => office.locator('main').evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test('saving a draft locks the editor and retries an uncertain response with the same key', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  const keys: string[] = [];
  let releaseFirst: () => void = () => undefined;
  let firstStarted: () => void = () => undefined;
  const started = new Promise<void>(resolve => { firstStarted = resolve; });
  const release = new Promise<void>(resolve => { releaseFirst = resolve; });
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'owner@example.test' },
    organisationId, organisations: [{ id: organisationId, name: 'Proof agency', role: 'owner' }], agencyExperience: true, crmScope: 'full', modelConfigured: true } }));
  await page.route('**/api/website-pages', route => route.fulfill({ headers, json: { siteId, pages: [about] } }));
  await page.route('**/api/website-pages/about/draft', async route => {
    keys.push(route.request().headers()['x-idempotency-key'] ?? '');
    if (keys.length === 1) { firstStarted(); await release; await route.abort('failed'); return; }
    const payload = route.request().postDataJSON() as { content: typeof about.latestVersion.content };
    await route.fulfill({ headers, json: { page: { ...about, revision: keys.length + 2,
      latestVersion: { ...about.latestVersion, content: payload.content, version: keys.length + 1 } }, replayed: keys.length === 2 } });
  });
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe'); frame.id = 'office-panel-proof'; frame.src = '/office-panel#website/pages';
    frame.style.width = '900px'; frame.style.height = '820px'; document.body.replaceChildren(frame);
    addEventListener('message', event => { if (event.source === frame.contentWindow && event.origin === location.origin
      && (event.data as { type?: string } | null)?.type === 'dsh-office:panel-ready') frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
  });
  const office = page.frameLocator('#office-panel-proof');
  const title = office.getByLabel('Page title');
  await expect(title).toHaveValue('About our agency');
  await title.fill('First saved version');
  await office.getByRole('button', { name: 'Save draft' }).click();
  await started;
  await expect(title).toBeDisabled();
  await expect(office.getByRole('button', { name: 'Add section' })).toBeDisabled();
  releaseFirst();
  await expect(office.getByRole('alert')).toBeVisible();
  await expect(title).toBeEnabled();
  await office.getByRole('button', { name: 'Save draft' }).click();
  await expect(office.getByText('Draft saved. Review it, then confirm publication when it is ready.')).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  await title.fill('A changed version');
  await office.getByRole('button', { name: 'Save draft' }).click();
  await expect.poll(() => keys.length).toBe(3);
  expect(keys[2]).not.toBe(keys[1]);
});

test('opening News directly does not load unvisited Pages or request-routing settings', async ({ page }) => {
  const counts = { pages: 0, news: 0, routing: 0 };
  const headers = { 'x-office-organisation': organisationId };
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'owner@example.test' },
    organisationId, organisations: [{ id: organisationId, name: 'Proof agency', role: 'owner' }], agencyExperience: true, crmScope: 'full', modelConfigured: true } }));
  await page.route('**/api/website-pages', route => { counts.pages += 1; return route.fulfill({ headers, json: { siteId, pages: [about] } }); });
  await page.route('**/api/website-pages/news*', route => { counts.news += 1; return route.fulfill({ headers, json: { siteId, articles: [], nextCursor: null } }); });
  await page.route('**/api/crm/website-routing', route => { counts.routing += 1; return route.fulfill({ headers, json: { result: { siteId, revision: 0,
    assignees: { enquiry: null, valuation_request: null, viewing_request: null } } } }); });
  await page.route('**/api/crm/website-public-configuration', route => route.fulfill({ headers, json: { result: { siteId,
    configuration: null, configurationSha256: null } } }));
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe'); frame.id = 'office-panel-proof'; frame.src = '/office-panel#website/news';
    document.body.replaceChildren(frame);
    addEventListener('message', event => { if (event.source === frame.contentWindow && event.origin === location.origin
      && (event.data as { type?: string } | null)?.type === 'dsh-office:panel-ready') frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByRole('heading', { name: 'News', exact: true })).toBeVisible();
  await expect.poll(() => counts.news).toBeGreaterThan(0);
  expect(counts.pages).toBe(0);
  expect(counts.routing).toBe(0);
  await office.getByRole('link', { name: 'Pages', exact: true }).click();
  await expect(office.getByLabel('Page title')).toHaveValue('About our agency');
  expect(counts.pages).toBeGreaterThan(0);
  expect(counts.routing).toBe(0);
});

test('Submissions is available on Website to staff and its controls fit a narrow screen', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'staff@example.test' },
    organisationId, organisations: [{ id: organisationId, name: 'Proof agency', role: 'member' }], agencyExperience: true, crmScope: 'full', modelConfigured: true } }));
  await page.route('**/api/crm/website-intake-availability', route => route.fulfill({ headers, json: { enabled: true } }));
  await page.route('**/api/crm/website-intake-submissions/list', route => route.fulfill({ headers, json: { result: { items: [], next: null } } }));
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe'); frame.id = 'office-panel-proof'; frame.src = '/office-panel#website';
    frame.style.width = '320px'; frame.style.height = '820px'; frame.style.border = '0'; document.body.replaceChildren(frame);
    addEventListener('message', event => { if (event.source === frame.contentWindow && event.origin === location.origin
      && (event.data as { type?: string } | null)?.type === 'dsh-office:panel-ready') frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
  });
  const office = page.frameLocator('#office-panel-proof');
  await expect(office.getByRole('heading', { name: 'Website submissions' })).toBeVisible();
  await expect(office.getByText('No website submissions found.')).toBeVisible();
  await expect(office.getByRole('heading', { name: 'Online submissions' })).toHaveCount(0);
  await expect(office.getByRole('link', { name: 'News', exact: true })).toHaveCount(0);
  await expect.poll(() => office.locator('main').evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test('News guides a saved draft through preview and explicit publication', async ({ page }) => {
  const headers = { 'x-office-organisation': organisationId };
  let saves = 0;
  let publishes = 0;
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'owner@example.test' },
    organisationId, organisations: [{ id: organisationId, name: 'Proof agency', role: 'owner' }], agencyExperience: true, crmScope: 'full', modelConfigured: true } }));
  await page.route('**/api/website-pages/news*', route => route.fulfill({ headers, json: { siteId, articles: [newsArticle], nextCursor: null } }));
  await page.route('**/api/website-pages/news/current-update/draft', route => {
    saves += 1;
    const payload = route.request().postDataJSON() as { content: typeof newsArticle.latestVersion.content };
    return route.fulfill({ headers, json: { article: { ...newsArticle, revision: 2,
      latestVersion: { ...newsArticle.latestVersion, version: 2, content: payload.content } } } });
  });
  await page.route(`**/api/website-pages/${newsArticle.id}/publish`, route => {
    publishes += 1;
    return route.fulfill({ headers, json: { article: { ...newsArticle, revision: 3, publishedVersionId: newsArticle.latestVersion.id,
      publishedAt: 1_700_000_000, latestVersion: { ...newsArticle.latestVersion, version: 2,
        content: { ...newsArticle.latestVersion.content, title: 'Unsaved title' } } } } });
  });
  await page.route('**/api/crm/website-public-configuration', route => route.fulfill({ headers, json: { result: { siteId,
    configuration: null, configurationSha256: null } } }));
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe'); frame.id = 'office-panel-proof'; frame.src = '/office-panel#website/news';
    frame.style.width = '390px'; frame.style.height = '820px'; frame.style.border = '0'; document.body.replaceChildren(frame);
    addEventListener('message', event => { if (event.source === frame.contentWindow && event.origin === location.origin
      && (event.data as { type?: string } | null)?.type === 'dsh-office:panel-ready') frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
  });
  const office = page.frameLocator('#office-panel-proof');
  await office.getByText('Saved articles (1)').click();
  await office.getByRole('button', { name: /Current update/u }).click();
  await office.getByLabel('Title', { exact: true }).fill('Updated title');
  await office.getByRole('button', { name: 'Continue to preview' }).click();
  await expect(office.getByLabel('Preview of saved draft version 2')).toContainText('Updated title');
  expect(saves).toBe(1);
  await office.getByRole('button', { name: 'Back to writing' }).click();
  await office.getByLabel('Title', { exact: true }).fill('Unsaved title');
  await office.getByRole('button', { name: 'Continue to preview' }).click();
  await expect(office.getByLabel('Preview of saved draft version 2')).toContainText('Unsaved title');
  expect(saves).toBe(2);
  await office.getByRole('button', { name: 'Continue to publish' }).click();
  const publish = office.getByRole('button', { name: 'Publish saved draft' });
  await expect(publish).toBeDisabled();
  expect(publishes).toBe(0);
  await office.getByLabel('I reviewed the saved News draft and want to publish it on the consumer website').check();
  await expect(publish).toBeEnabled();
  await publish.click();
  await expect(office.getByText('News article published to the consumer website.')).toBeVisible();
  expect(publishes).toBe(1);
  await expect.poll(() => office.locator('main').evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

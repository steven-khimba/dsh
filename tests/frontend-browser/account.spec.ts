import { expect, test, type Page } from '@playwright/test';

const profile = (overrides: Record<string, unknown> = {}) => ({
  authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' },
  organisationId: 'proof-org', organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }],
  agencyExperience: true, ...overrides,
});

async function routeToday(page: Page, item = 'Proof property'): Promise<void> {
  await page.route('**/api/today?*', route => {
    const section = new URL(route.request().url()).searchParams.get('section');
    return route.fulfill({ headers: { 'x-office-organisation': route.request().headers()['x-office-organisation'] ?? 'proof-org' }, json: {
      section, updatedAt: '2026-11-12T12:00:00.000Z', items: section === 'attention'
        ? [{ propertyId: `property-${item}`, address: item, action: 'Review details', stage: 'details' }] : [],
    } });
  });
}

test('account bootstrap survives StrictMode effect replay and scopes Today requests', async ({ page }, info) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' },
    organisationId: 'proof-org', organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }],
    agencyExperience: true,
  } }));
  await page.route('**/api/today?*', route => {
    expect(route.request().headers()['x-office-organisation']).toBe('proof-org');
    const section = new URL(route.request().url()).searchParams.get('section');
    return route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
      section, updatedAt: '2026-11-12T12:00:00.000Z', items: section === 'attention'
        ? [{ propertyId: 'proof-property', address: 'Proof property', action: 'Review details', stage: 'details' }] : [],
    } });
  });
  await page.goto('/account-proof');
  await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  await expect(page.getByText('Proof property', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: info.outputPath('today-phone.png'), fullPage: true });
});

test('signed-out account accepts the real minimal profile shape', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: false } }));
  await page.goto('/account-proof');
  await expect(page.getByRole('link', { name: 'Continue with Google' })).toHaveAttribute('href', '/auth/login?provider=google');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('embedded account main uses the full iframe width without reserving a sidebar column', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: profile() }));
  await routeToday(page, 'Embedded property');
  await page.goto('/');
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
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

test('mobile navigation keeps Today, the second destination, More, Settings and sign out reachable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/me', route => route.fulfill({ json: profile({ crmScope: 'full', crmPeopleEnabled: true }) }));
  await routeToday(page);
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    const result = operation === 'property.catalogue.list' ? { properties: [] } : {};
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });
  await page.route('**/connections', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { connections: [] } }));
  await page.route('**/api/workspace', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { conversations: [] } }));
  await page.route('**/api/members', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { organisationId: 'proof-org', members: [] } }));
  await page.route('**/api/crm/brochure-style', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { revision: 1, style: { name: 'Proof', colour: '#155ea8', logo: null } } }));
  const logout = page.waitForRequest('**/auth/logout');
  await page.route('**/auth/logout', route => route.fulfill({ json: { url: '/account' } }));
  await page.goto('/account-proof');
  const mobile = page.locator('.mobile-navigation');
  await expect(mobile.getByRole('link', { name: 'Today', exact: true })).toBeVisible();
  await expect(mobile.getByRole('link', { name: 'Properties', exact: true })).toBeVisible();
  await mobile.getByRole('link', { name: 'Properties', exact: true }).click();
  await expect(page).toHaveURL(/#\/properties$/u);
  await mobile.getByRole('link', { name: 'Today', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  await mobile.getByRole('button', { name: 'More' }).click();
  const more = page.getByRole('dialog', { name: 'More' });
  await expect(more).toBeVisible();
  await more.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Account and workspace settings' })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await logout;
});

test('an authorised People deep link selects its organisation before applying the People gate', async ({ page }) => {
  let activeOrganisation = 'org-a';
  let organisationSelected = false;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: activeOrganisation,
    organisations: [{ id: 'org-a', name: 'Agency A', role: 'owner' }, { id: 'org-b', name: 'Agency B', role: 'owner' }],
    agencyExperience: true, crmScope: activeOrganisation === 'org-b' ? 'full' : null, crmPeopleEnabled: activeOrganisation === 'org-b',
  } }));
  await page.route('**/api/organisation', async route => {
    const body = route.request().postDataJSON() as { organisationId: string };
    expect(body.organisationId).toBe('org-b');
    activeOrganisation = body.organisationId; organisationSelected = true;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/crm/operations/*', async route => {
    expect(organisationSelected).toBe(true);
    expect(route.request().headers()['x-office-organisation']).toBe('org-b');
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    const result = operation === 'party.detail.get'
      ? { record: { id: 'person-b', kind: 'person', revision: 1, name: 'Organisation B person', data: { displayName: 'Organisation B person', emails: [], telephones: [], addresses: [] } }, linkedParties: [], archiveBlockedReason: null }
      : operation === 'relationship.listFor' ? { records: [] } : operation === 'party.activity.list' ? { activities: [] } : [];
    await route.fulfill({ headers: { 'x-office-organisation': 'org-b' }, json: { result } });
  });
  await page.goto('/account-proof#people/org-b/person-b');
  await expect(page.getByRole('heading', { name: 'Organisation B person' })).toBeVisible();
  await expect(page.getByText('People is not enabled for this agency.')).toHaveCount(0);
  expect(organisationSelected).toBe(true);
});

test('focus refresh replaces the signed-in identity and unmounts its stale Today tree', async ({ page }) => {
  let identity: 'old' | 'new' = 'old';
  await page.route('**/api/me', route => route.fulfill({ json: profile({
    user: { id: identity === 'old' ? 'user-old' : 'user-new', email: `${identity}@example.test` },
  }) }));
  await page.route('**/api/today?*', route => {
    const section = new URL(route.request().url()).searchParams.get('section');
    return route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
      section, updatedAt: '2026-11-12T12:00:00.000Z', items: section === 'attention'
        ? [{ propertyId: identity, address: identity === 'old' ? 'Old identity property' : 'New identity property', action: 'Review', stage: 'details' }] : [],
    } });
  });
  await page.goto('/account-proof');
  await expect(page.getByText('Old identity property', { exact: true })).toBeVisible();
  identity = 'new';
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect(page.getByText('New identity property', { exact: true })).toBeVisible();
  await expect(page.getByText('Old identity property', { exact: true })).toHaveCount(0);
  await expect(page.locator('.account-summary')).toContainText('new@example.test');
});

test('a 401 profile refresh unmounts the stale People identity', async ({ page }) => {
  let signedOut = false;
  await page.route('**/api/me', route => route.fulfill({ json: signedOut ? { authenticated: false } : profile({ crmScope: 'full', crmPeopleEnabled: true }) }));
  await page.route('**/api/crm/operations/*', async route => {
    signedOut = true;
    await route.fulfill({ status: 401, json: { error: { code: 'unauthorised', message: 'Session expired.' } } });
  });
  await page.goto('/account-proof#people/proof-org/person-1');
  await expect(page.getByRole('heading', { name: 'Your private workspace' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'People' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Continue with Google' })).toBeVisible();
});

test('a newer deep-link profile read waits for an older organisation POST and selects only its route', async ({ page }) => {
  let activeOrganisation = 'org-a';
  let releaseFirstSelection: (() => void) | undefined;
  const firstSelection = new Promise<void>(resolve => { releaseFirstSelection = resolve; });
  let firstSelectionStarted: (() => void) | undefined;
  const started = new Promise<void>(resolve => { firstSelectionStarted = resolve; });
  const selections: string[] = [];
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
  await page.route('**/api/crm/operations/*', async route => {
    expect(route.request().headers()['x-office-organisation']).toBe('org-c');
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    const result = operation === 'party.detail.get'
      ? { record: { id: 'person-c', kind: 'person', revision: 1, name: 'Current route person', data: { displayName: 'Current route person', emails: [], telephones: [], addresses: [] } }, linkedParties: [], archiveBlockedReason: null }
      : operation === 'relationship.listFor' ? { records: [] } : operation === 'party.activity.list' ? { activities: [] } : [];
    await route.fulfill({ headers: { 'x-office-organisation': 'org-c' }, json: { result } });
  });
  const navigation = page.goto('/account-proof#people/org-b/person-b');
  await started;
  await page.evaluate(() => { location.hash = '#people/org-c/person-c'; });
  releaseFirstSelection?.();
  await navigation;
  await expect(page.getByRole('heading', { name: 'Current route person' })).toBeVisible();
  expect(selections).toEqual(['org-b', 'org-c']);
  await expect(page).toHaveURL(/#people\/org-c\/person-c$/u);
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
  await page.goto('/account-proof#work');
  await expect(page.getByRole('heading', { name: 'What would you like to get done?' })).toBeVisible();
  await expect.poll(() => workspaceReads).toBeGreaterThanOrEqual(1);
  const baseline = workspaceReads;
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect.poll(() => workspaceReads).toBe(baseline + 1);
  await page.waitForTimeout(100);
  expect(workspaceReads).toBe(baseline + 1);

  await page.getByRole('button', { name: 'Stop task' }).click();
  await started;
  const duringMutation = workspaceReads;
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await page.waitForTimeout(100);
  expect(workspaceReads).toBe(duringMutation);
  releaseStop?.();
  await expect.poll(() => workspaceReads).toBe(duringMutation + 1);
});

test('Work suspends visible refresh while a destructive confirmation is open', async ({ page }) => {
  let workspaceReads = 0;
  await page.route('**/api/me', route => route.fulfill({ json: profile({ agencyExperience: false, modelConfigured: true }) }));
  await page.route('**/api/workspace', async route => {
    workspaceReads += 1;
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
      runtime: 'stopped', run: null, conversations: [], artifacts: [{ id: 'file-1', filename: 'report.pdf', bytes: 2000, kind: 'generated', created_at: 1_800_000_000 }],
    } });
  });
  await page.goto('/account-proof#files');
  await expect(page.getByText('report.pdf', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('alertdialog', { name: 'Delete report.pdf?' })).toBeVisible();
  const baseline = workspaceReads;
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await page.waitForTimeout(100);
  expect(workspaceReads).toBe(baseline);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(() => workspaceReads).toBe(baseline + 1);
});

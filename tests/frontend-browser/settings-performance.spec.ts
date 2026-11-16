import { expect, type Route } from '@playwright/test';
import { test } from './embedded-office.js';

const organisationHeader = { 'x-office-organisation': 'proof-org' };

function scoped(route: Route, json: unknown): Promise<void> {
  expect(route.request().headers()['x-office-organisation']).toBe('proof-org');
  return route.fulfill({ headers: organisationHeader, json });
}

function scopedFailure(route: Route): Promise<void> {
  expect(route.request().headers()['x-office-organisation']).toBe('proof-org');
  return route.fulfill({ status: 503, headers: organisationHeader, json: { error: 'Temporarily unavailable' } });
}

test('slow members do not delay displaying Connections', async ({ page }) => {
  let releaseMembers: (() => void) | undefined;
  const membersReleased = new Promise<void>(resolve => { releaseMembers = resolve; });
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true,
    user: { id: 'proof-user', email: 'proof@example.test' },
    organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }],
    agencyExperience: true,
    crmScope: 'full',
    providers: { google: true, microsoft: false },
    estateAgents: { enabled: true, voiceEnabled: false },
    theme: { appearance: 'system' },
  } }));
  await page.route('**/connections', route => scoped(route, { connections: [
    { provider: 'google', email: 'agent@example.test', scopes: ['drive.readonly'], status: 'connected' },
  ] }));
  await page.route('**/api/workspace', route => scoped(route, { conversations: [] }));
  await page.route('**/api/members', async route => {
    await membersReleased;
    await scoped(route, { organisationId: 'proof-org', members: [] });
  });

  await page.goto('/account-proof#/settings/connections');
  const google = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Google Workspace' }) });
  await expect(google.getByText('Connected', { exact: true })).toBeVisible();
  await expect(google.getByText('agent@example.test', { exact: true })).toBeVisible();
  const microsoft = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Microsoft 365' }) });
  await expect(microsoft.getByText('Not available', { exact: true })).toBeVisible();
  await expect(microsoft.getByText('Not configured for this deployment.', { exact: true })).toBeVisible();
  await microsoft.getByRole('button', { name: 'View setup instructions' }).click();
  const microsoftSetup = page.locator('details.settings-setup').filter({ hasText: 'Set up Microsoft 365' });
  await expect(page.getByRole('heading', { name: 'Connector setup' })).toBeVisible();
  await expect(microsoftSetup).toHaveAttribute('open', '');
  await expect(microsoftSetup.getByText('MICROSOFT_CLIENT_SECRET')).toBeVisible();
  await expect(page.getByText('Changes to designated calendars require separate consent when Estate CRM requests them.', { exact: true })).toHaveCount(1);
  releaseMembers?.();
});

test('failed Connections and team reads recover independently in place', async ({ page }) => {
  let connectionRequests = 0;
  let memberRequests = 0;
  let brochureRequests = 0;
  let connectionsAvailable = false;
  let membersAvailable = false;
  let releaseWorkspace: (() => void) | undefined;
  const workspaceReleased = new Promise<void>(resolve => { releaseWorkspace = resolve; });
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true,
    user: { id: 'proof-user', email: 'proof@example.test' },
    organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }],
    agencyExperience: true,
    crmScope: 'full',
    providers: { google: true, microsoft: false },
    estateAgents: { enabled: true, voiceEnabled: false },
    theme: { appearance: 'system' },
  } }));
  await page.route('**/connections', route => {
    connectionRequests += 1;
    return !connectionsAvailable ? scopedFailure(route) : scoped(route, { connections: [
      { provider: 'google', email: 'agent@example.test', scopes: ['drive.readonly'], status: 'connected' },
    ] });
  });
  await page.route('**/api/members', route => {
    memberRequests += 1;
    return !membersAvailable ? scopedFailure(route) : scoped(route, { organisationId: 'proof-org', members: [
      { id: 'proof-member', email: 'colleague@example.test', role: 'member', status: 'active' },
    ] });
  });
  await page.route('**/api/workspace', async route => {
    await workspaceReleased;
    await scoped(route, { conversations: [] });
  });
  await page.route('**/api/crm/brochure-style', route => {
    brochureRequests += 1;
    return scoped(route, { revision: 1, style: { name: 'Proof agency', colour: '#006385', logo: null } });
  });

  await page.goto('/account-proof#/settings/connections');
  const connections = page.getByRole('heading', { name: 'Connections' }).locator('..').locator('..');
  await expect(connections.getByRole('alert')).toContainText('Connections couldn’t be loaded.');
  await expect(connections.getByText('Available', { exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Team', exact: true }).click();
  const team = page.getByRole('heading', { name: 'Your team' }).locator('..').locator('..');
  await expect(team.getByRole('alert')).toContainText('Team members couldn’t be loaded.');
  await expect(team.getByText('colleague@example.test', { exact: true })).toHaveCount(0);
  expect(brochureRequests).toBe(0);

  const failedConnections = connectionRequests;
  const failedMembers = memberRequests;
  connectionsAvailable = true;
  await page.getByRole('link', { name: 'Connections', exact: true }).click();
  await connections.getByRole('button', { name: 'Try again' }).click();
  await expect(connections.getByText('Connected', { exact: true })).toBeVisible();
  await expect(connections.getByText('agent@example.test', { exact: true })).toBeVisible();
  expect(memberRequests).toBe(failedMembers);

  membersAvailable = true;
  await page.getByRole('link', { name: 'Team', exact: true }).click();
  await expect(team.getByRole('alert')).toBeVisible();
  await team.getByRole('button', { name: 'Try again' }).click();
  await expect(team.getByText('colleague@example.test', { exact: true })).toBeVisible();
  expect(connectionRequests).toBeGreaterThan(failedConnections);
  expect(brochureRequests).toBe(0);
  releaseWorkspace?.();
});

test('a committed organisation switch retries only the profile refresh', async ({ page }) => {
  let phase: 'initial' | 'first-failure' | 'second-failure' | 'ready' = 'initial';
  let organisationPosts = 0;
  const organisations = [
    { id: 'proof-org', name: 'Proof agency', role: 'owner' },
    { id: 'org-b', name: 'Agency B', role: 'owner' },
  ];
  await page.route('**/api/me', route => {
    if (phase === 'first-failure') return route.fulfill({ status: 503, json: { error: 'Profile refresh failed.' } });
    if (phase === 'second-failure') return route.fulfill({ status: 500, json: { error: 'Profile refresh failed twice.' } });
    const organisationId = phase === 'initial' ? 'proof-org' : 'org-b';
    return route.fulfill({ json: {
      authenticated: true,
      user: { id: 'proof-user', email: 'proof@example.test' },
      organisationId,
      organisations,
      agencyExperience: true,
      crmScope: 'full',
      providers: { google: true, microsoft: false },
      estateAgents: { enabled: true, voiceEnabled: false },
      theme: { appearance: 'system' },
    } });
  });
  await page.route('**/api/organisation', route => {
    organisationPosts += 1;
    phase = 'first-failure';
    expect(route.request().postDataJSON()).toEqual({ organisationId: 'org-b' });
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/connections', route => scoped(route, { connections: [] }));
  await page.route('**/api/workspace', route => scoped(route, { conversations: [] }));
  await page.route('**/api/members', route => scoped(route, { organisationId: 'proof-org', members: [] }));
  await page.route('**/api/workspace/launch', route => {
    expect(route.request().headers()['x-office-organisation']).toBe('org-b');
    return route.fulfill({ headers: { 'x-office-organisation': 'org-b' }, json: { url: '/workspace-org-b' } });
  });

  await page.goto('/account-proof#/settings');
  await page.getByLabel('Organisation').selectOption('org-b');
  await expect(page.getByRole('heading', { name: 'Opening Agency B' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Profile refresh failed.');
  await expect(page.locator('.settings-page')).toHaveAttribute('inert', '');
  await expect(page.getByRole('button', { name: 'Create mobile sign-in link' })).toHaveCount(0);
  expect(organisationPosts).toBe(1);

  phase = 'second-failure';
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('alert')).toContainText('Profile refresh failed twice.');
  expect(organisationPosts).toBe(1);

  phase = 'ready';
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page).toHaveURL(/\/workspace-org-b$/u);
  expect(organisationPosts).toBe(1);
});

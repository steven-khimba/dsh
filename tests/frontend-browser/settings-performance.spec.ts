import { expect, type Route } from '@playwright/test';
import { test } from './embedded-office.js';

const organisationHeader = { 'x-office-organisation': 'proof-org' };

function scoped(route: Route, json: unknown): Promise<void> {
  expect(route.request().headers()['x-office-organisation']).toBe('proof-org');
  return route.fulfill({ headers: organisationHeader, json });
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

  await page.goto('/account-proof#/settings');
  const google = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Google Workspace' }) });
  await expect(google.getByText('Connected', { exact: true })).toBeVisible();
  await expect(google.getByText('agent@example.test', { exact: true })).toBeVisible();
  releaseMembers?.();
});

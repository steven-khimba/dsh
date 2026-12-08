import { expect, type Page, type Route } from '@playwright/test';
import { test } from './embedded-office.js';

type OrganisationRole = 'owner' | 'admin' | 'member';
type Profile = Record<string, unknown>;

const organisationHeader = { 'x-office-organisation': 'proof-org' };

function profile(role: OrganisationRole, overrides: Profile = {}): Profile {
  return {
    authenticated: true,
    user: { id: 'proof-user', email: 'proof@example.test' },
    organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role }],
    agencyExperience: true,
    crmScope: 'full',
    crmPeopleEnabled: true,
    providers: { google: true, microsoft: false },
    estateAgents: { enabled: true, voiceEnabled: false },
    theme: { appearance: 'system' },
    ...overrides,
  };
}

function scoped(route: Route, json: unknown): Promise<void> {
  expect(route.request().headers()['x-office-organisation']).toBe('proof-org');
  return route.fulfill({ headers: organisationHeader, json });
}

async function routeSettings(page: Page, currentProfile: () => Profile, options: {
  readonly connections?: readonly Record<string, unknown>[];
  readonly conversations?: readonly Record<string, unknown>[];
  readonly members?: readonly Record<string, unknown>[];
  readonly brochure?: Record<string, unknown>;
  readonly usage?: Record<string, unknown>;
} = {}): Promise<void> {
  await page.route('**/api/me', route => route.fulfill({ json: currentProfile() }));
  await page.route('**/connections', route => scoped(route, { connections: options.connections ?? [] }));
  await page.route('**/api/workspace', route => scoped(route, { conversations: options.conversations ?? [] }));
  await page.route('**/api/members', route => scoped(route, {
    organisationId: 'proof-org',
    members: options.members ?? [],
  }));
  await page.route('**/api/crm/brochure-style', route => scoped(route, options.brochure ?? {
    revision: 7,
    style: { name: 'Proof', colour: '#155ea8', priceColour: '#006385', textColour: '#363b38', logo: null },
  }));
  await page.route('**/api/usage**', route => scoped(route, { ...(options.usage ?? {
    organisationId: 'proof-org', period: 'month', startDay: '2026-12-01', endDay: '2026-12-08',
    dailyRequestLimit: 100, todayRequests: 2,
    totals: { requests: 2, inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 8, totalTokens: 175 },
    users: [
      { userId: 'proof-user', name: 'Proof User', email: 'proof@example.test', role: 'owner', status: 'active', requests: 2, inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 8, totalTokens: 175 },
      { userId: 'system', name: 'Automation', email: null, role: 'system', status: 'system', requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 },
    ],
    dailySeries: [{ day: '2026-12-08', requests: 2, inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 8, totalTokens: 175 }],
  }), period: new URL(route.request().url()).searchParams.get('period') ?? 'month' }));
}

async function expectNoHorizontalOverflow(page: Page, context: string): Promise<void> {
  const geometry = await page.evaluate(() => {
    const viewport = window.innerWidth;
    const controls = document.querySelectorAll<HTMLElement>(
      '.settings-page button, .settings-page input:not([type="file"]), .settings-page select, .settings-page summary, .settings-page a, .office-dialog button, .mobile-navigation a, .mobile-navigation button',
    );
    const offenders = [...controls].flatMap(element => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0) return [];
      const scrollNavigation = element.closest<HTMLElement>('.settings-navigation');
      if (scrollNavigation && scrollNavigation.scrollWidth > scrollNavigation.clientWidth) return [];
      return rect.left < -0.5 || rect.right > viewport + 0.5
        ? [{ label: element.textContent?.trim() || element.getAttribute('aria-label') || element.tagName, left: rect.left, right: rect.right }]
        : [];
    });
    return { viewport, scrollWidth: document.documentElement.scrollWidth, offenders };
  });
  expect(geometry.scrollWidth, `${context} document width`).toBeLessThanOrEqual(geometry.viewport);
  expect(geometry.offenders, `${context} controls outside the viewport`).toEqual([]);
}

for (const access of [
  { role: 'owner', elevated: true, brochure: true, adminInvite: true },
  { role: 'admin', elevated: true, brochure: false, adminInvite: false },
  { role: 'member', elevated: false, brochure: false, adminInvite: false },
] as const) {
  test(`${access.role} sees only the settings allowed by the current role`, async ({ page }) => {
    await routeSettings(page, () => profile(access.role));
    await page.goto('/account-proof#/settings');
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Agency', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Office logo' })).toHaveCount(access.elevated ? 1 : 0);
    await expect(page.getByRole('button', { name: 'Enable voice notes' })).toHaveCount(access.elevated ? 1 : 0);
    await expect(page.getByText('Brochure style', { exact: true })).toHaveCount(access.brochure ? 1 : 0);
    await expect(page.getByText('Valuation rules', { exact: true })).toHaveCount(access.elevated ? 1 : 0);
    if (access.elevated) {
      await page.getByRole('link', { name: 'Team', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Your team' })).toHaveCount(1);
      await expect(page.getByLabel('Role').getByRole('option', { name: 'Administrator' })).toHaveCount(access.adminInvite ? 1 : 0);
      await page.getByRole('link', { name: 'Usage', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Model usage' })).toBeVisible();
      await expect(page.getByRole('row', { name: /Automation/ })).toBeVisible();
      await page.getByRole('button', { name: 'Week', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Week', exact: true })).toHaveAttribute('aria-pressed', 'true');
    } else {
      await expect(page.getByRole('link', { name: 'Team', exact: true })).toHaveCount(0);
      await expect(page.getByRole('link', { name: 'Usage', exact: true })).toHaveCount(0);
    }
    await page.getByRole('link', { name: 'History & audit', exact: true }).click();
    await expect(page.getByText('CRM audit history', { exact: true })).toHaveCount(access.elevated ? 1 : 0);
    await expect(page.getByText('No saved conversations yet', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Advanced', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Connector setup' })).toHaveCount(0);
    await expect(page.getByText('GOOGLE_CLIENT_SECRET')).toHaveCount(0);
    await expect(page.getByText('MICROSOFT_CLIENT_SECRET')).toHaveCount(0);
    if (!access.elevated) {
      await page.getByRole('link', { name: 'Connections', exact: true }).click();
      await expect(page.getByText('Your administrator has not enabled this provider.')).toBeVisible();
    }
  });
}

test('valuation rule decisions are explicit, revision-checked and limited to eligible trials', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await routeSettings(page, () => profile('admin', { agencyExperience: false, crmScope: null }));
  const baseRule = { id: 'rule-proposal', category: 'organisation', propertyType: 'residential', section: 'evidence', instruction: 'Summarise the inspection sequence in a short table.' };
  let rules = [{ ...baseRule, status: 'pending', positiveReports: 0, adverseReports: 0 }];
  let revision = 7;
  const actions: string[] = [];
  const operationIds = new Set<string>();
  let reads = 0;
  await page.route('**/api/estate-agents/valuations/learning/review', route => {
    reads += 1;
    return scoped(route, { revision, learningEnabled: true, rules, history: [] });
  });
  await page.route('**/api/estate-agents/valuations/learning/control', async route => {
    const request = route.request();
    expect(request.method()).toBe('POST');
    expect(request.headers()['x-office-organisation']).toBe('proof-org');
    const body = request.postDataJSON() as { operationId: string; action: string; expectedRevision: number; ruleId: string };
    expect(body.ruleId).toBe(baseRule.id);
    expect(body.operationId).toMatch(/^[a-f0-9-]{36}$/u);
    expect(operationIds.has(body.operationId)).toBe(false);
    operationIds.add(body.operationId);
    actions.push(body.action);
    if (actions.length === 1) {
      expect(body.expectedRevision).toBe(7);
      revision += 1;
      await route.fulfill({ status: 409, headers: organisationHeader, json: { error: 'Valuation rules changed.' } });
      return;
    }
    expect(body.expectedRevision).toBe(revision);
    revision += 1;
    if (body.action === 'start_trial') rules = [{ ...baseRule, status: 'trial', positiveReports: 4, adverseReports: 1 }];
    else if (body.action === 'activate_rule') rules = [{ ...baseRule, status: 'active', positiveReports: 5, adverseReports: 1 }];
    else if (body.action === 'disable_rule') rules = [];
    else throw new Error('Unexpected valuation decision.');
    await scoped(route, { revision });
  });

  await page.goto('/account-proof#/settings/agency');
  await expect(page.getByText('Valuation rules', { exact: true })).toBeVisible();
  expect(reads).toBe(0);
  await page.getByText('Valuation rules', { exact: true }).click();
  const section = page.locator('details').filter({ has: page.locator('summary').getByText('Valuation rules', { exact: true }) });
  await expect(section.getByText(baseRule.instruction)).toBeVisible();
  expect(actions).toEqual([]);
  await section.getByRole('button', { name: 'Start trial' }).click();
  await expect(section.getByRole('alert')).toContainText('Review the latest rules');
  expect(actions).toEqual(['start_trial']);
  expect(reads).toBe(2);
  await section.getByRole('button', { name: 'Start trial' }).click();
  await expect(section.getByRole('status')).toHaveText('Valuation trial started.');
  await expect(section.getByText('Submitted, unverified reviews · 4 positive · 1 adverse')).toBeVisible();
  await expect(section.getByRole('button', { name: 'Activate rule' })).toBeDisabled();

  revision += 1;
  rules = [{ ...baseRule, status: 'trial', positiveReports: 5, adverseReports: 1 }];
  await section.getByText('Valuation rules', { exact: true }).click();
  await section.getByText('Valuation rules', { exact: true }).click();
  await expect(section.getByText('Submitted, unverified reviews · 5 positive · 1 adverse')).toBeVisible();
  await expectNoHorizontalOverflow(page, 'valuation review at phone width');
  await section.getByRole('button', { name: 'Activate rule' }).click();
  const activation = page.getByRole('alertdialog', { name: 'Activate this valuation rule?' });
  await expect(activation).toContainText('Confirm that you checked the supporting reviews');
  await activation.getByRole('button', { name: 'Confirm activation' }).click();
  await expect(section.getByRole('status')).toHaveText('Valuation rule activated.');
  await section.getByRole('button', { name: 'Disable rule' }).click();
  await expect(section.getByRole('status')).toHaveText('Valuation rule disabled.');
  await expect(section.getByText('No rules to review.')).toBeVisible();
  expect(actions).toEqual(['start_trial', 'start_trial', 'activate_rule', 'disable_rule']);
});

test('valuation policy controls confirm pause, resume, restore and erasure', async ({ page }) => {
  await routeSettings(page, () => profile('owner'));
  let revision = 7;
  let learningEnabled = true;
  let history = [{ version: 3, createdAt: 1_800_000_000 }, { version: 4, createdAt: 1_810_000_000 }];
  const actions: Array<{ action: string; expectedRevision: number; version?: number }> = [];
  await page.route('**/api/estate-agents/valuations/learning/review', route => scoped(route, { revision, learningEnabled, rules: [], history }));
  await page.route('**/api/estate-agents/valuations/learning/control', route => {
    const { operationId, ...change } = route.request().postDataJSON() as { operationId: string; action: string; expectedRevision: number; version?: number };
    expect(operationId).toMatch(/^[a-f0-9-]{36}$/u);
    expect(change.expectedRevision).toBe(revision);
    actions.push(change);
    revision += 1;
    learningEnabled = change.action !== 'pause' && change.action !== 'rollback';
    if (change.action === 'erase') history = [{ version: 1, createdAt: 1_820_000_000 }];
    return scoped(route, { revision });
  });

  await page.goto('/account-proof#/settings/agency');
  await page.getByText('Valuation rules', { exact: true }).click();
  await page.getByRole('button', { name: 'Pause learning', exact: true }).click();
  const pause = page.getByRole('alertdialog', { name: 'Pause valuation learning?' });
  await pause.getByRole('button', { name: 'Cancel' }).click();
  expect(actions).toEqual([]);
  await page.getByRole('button', { name: 'Pause learning', exact: true }).click();
  await pause.getByRole('button', { name: 'Pause learning', exact: true }).click();
  await expect(page.getByText('Valuation learning is paused.', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Resume learning', exact: true }).click();
  await page.getByRole('alertdialog', { name: 'Resume valuation learning?' }).getByRole('button', { name: 'Resume learning', exact: true }).click();
  await expect(page.getByText('Valuation learning is on.', { exact: true })).toBeVisible();

  await page.getByText('Policy history and erasure', { exact: true }).click();
  const restore = page.getByRole('button', { name: 'Restore version' });
  await expect(restore).toBeDisabled();
  await page.getByLabel('Policy version').selectOption('3');
  await restore.click();
  await page.getByRole('alertdialog', { name: 'Restore valuation policy version 3?' }).getByRole('button', { name: 'Restore version', exact: true }).click();
  await expect(page.getByText('Valuation policy restored.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Policy version')).toHaveValue('');

  await page.getByRole('button', { name: 'Erase valuation learning', exact: true }).click();
  const erase = page.getByRole('alertdialog', { name: 'Erase valuation learning?' });
  await erase.getByRole('button', { name: 'Cancel' }).click();
  expect(actions.map(change => change.action)).toEqual(['pause', 'resume', 'rollback']);
  await page.getByRole('button', { name: 'Erase valuation learning', exact: true }).click();
  await erase.getByRole('button', { name: 'Erase valuation learning', exact: true }).click();
  await expect(page.getByText('Valuation learning erased.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Policy version')).toHaveValue('');
  await expect(page.getByRole('option', { name: /Version 3/u })).toHaveCount(0);
  expect(actions).toEqual([
    { action: 'pause', expectedRevision: 7 }, { action: 'resume', expectedRevision: 8 },
    { action: 'rollback', expectedRevision: 9, version: 3 }, { action: 'erase', expectedRevision: 10 },
  ]);
});

test('administrators can search CRM audit history from the account surface', async ({ page }) => {
  await routeSettings(page, () => profile('admin'));
  let auditCalls = 0;
  await page.route('**/api/crm/operations/audit.search', route => {
    auditCalls += 1;
    expect(route.request().postDataJSON()).toEqual({ input: {
      actor: 'staff-1', kind: 'person', limit: 50,
      ...(auditCalls === 2 ? { before: { at: '2026-11-14T09:30:00.000Z', key: 'history-1' } } : {}),
    } });
    return scoped(route, { result: auditCalls === 1 ? { events: [{
      id: 'history-1', source: 'history', action: 'updated', kind: 'person', recordId: 'person-1', actor: 'staff-1',
      at: '2026-11-14T09:30:00.000Z', details: { changes: [{ field: 'displayName', before: 'Ada', after: 'Ada Lovelace' }] },
    }], next: { at: '2026-11-14T09:30:00.000Z', key: 'history-1' } } : { events: [{
      id: 'audit-1', source: 'audit', action: 'operation.failed', kind: 'person', recordId: 'person-1', actor: 'staff-1',
      at: '2026-11-13T09:30:00.000Z', details: { operation: 'person.update', code: 'conflict', requestId: 'request-1' },
    }], next: null } });
  });
  await page.goto('/account-proof#/settings/history');
  await page.getByText('CRM audit history', { exact: true }).click();
  await page.getByLabel('Record type').fill('person');
  await page.getByLabel('Staff ID').fill('staff-1');
  await page.getByRole('button', { name: 'Search audit history' }).click();
  const audit = page.locator('details.settings-audit');
  await expect(audit.getByText('Updated')).toBeVisible();
  await expect(audit.getByText('staff-1 · person · person-1')).toBeVisible();
  await expect(audit.getByText('Ada Lovelace')).toBeVisible();
  await page.getByLabel('Staff ID').fill('staff-2');
  await page.getByRole('button', { name: 'Load earlier events' }).click();
  await expect(audit.getByText('Operation failed')).toBeVisible();
  await expect(audit.getByText('Operation: person.update · Code: conflict · Request ID: request-1')).toBeVisible();
  expect(auditCalls).toBe(2);
  await page.screenshot({ path: '/tmp/dsh-admin-audit-search.png', fullPage: true });
});

test('provider consent is explicit and disconnect requires confirmation', async ({ page }) => {
  let connected = true;
  let disconnectCalls = 0;
  await routeSettings(page, () => profile('owner'), {
    connections: [{ provider: 'google', email: 'agent@example.test', scopes: ['drive.readonly'], status: 'connected' }],
  });
  await page.unroute('**/connections');
  await page.route('**/connections', route => scoped(route, {
    connections: connected ? [{ provider: 'google', email: 'agent@example.test', scopes: ['drive.readonly'], status: 'connected' }] : [],
  }));
  await page.route('**/connections/google/disconnect', route => {
    disconnectCalls += 1;
    connected = false;
    expect(route.request().method()).toBe('POST');
    return scoped(route, { ok: true, providerRevocation: 'Provider access revoked.' });
  });
  await page.goto('/account-proof#/settings/connections');

  const google = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Google Workspace' }) });
  await expect(google.getByText('Connected', { exact: true })).toBeVisible();
  await expect(google.getByText('agent@example.test', { exact: true })).toBeVisible();
  await google.getByRole('button', { name: 'Disconnect' }).click();
  const disconnect = page.getByRole('alertdialog', { name: 'Disconnect this account?' });
  await expect(disconnect).toContainText('Files already saved remain until you delete them.');
  await disconnect.getByRole('button', { name: 'Cancel' }).click();
  expect(disconnectCalls).toBe(0);
  await google.getByRole('button', { name: 'Disconnect' }).click();
  await page.getByRole('alertdialog', { name: 'Disconnect this account?' }).getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Provider access revoked.' })).toBeVisible();
  expect(disconnectCalls).toBe(1);

  await google.getByRole('button', { name: 'Connect' }).click();
  const consent = page.getByRole('dialog', { name: 'Connect Google Workspace' });
  await expect(consent.getByLabel('Files')).toBeChecked();
  await expect(consent.getByLabel('Email')).not.toBeChecked();
  await expect(consent.getByLabel('Google Calendar changes for Estate CRM')).not.toBeChecked();
  await consent.getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('link', { name: 'Advanced', exact: true }).click();
  await expect(page.getByText('GOOGLE_CLIENT_SECRET')).toHaveCount(0);
  await expect(page.getByText('MICROSOFT_CLIENT_SECRET')).toHaveCount(0);
});

test('provider connection submits only the consent choices selected by the user', async ({ page }) => {
  await routeSettings(page, () => profile('owner'), { connections: [] });
  const connectRequest = page.waitForRequest('**/connections/google/connect');
  await page.route('**/connections/google/connect', route => scoped(route, { url: 'http://localhost:4387/account-proof#/settings' }));
  await page.goto('/account-proof#/settings/connections');
  const google = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Google Workspace' }) });
  await google.getByRole('button', { name: 'Connect' }).click();
  const consent = page.getByRole('dialog', { name: 'Connect Google Workspace' });
  await consent.getByLabel('Email').check();
  await consent.getByRole('button', { name: 'Continue to sign in' }).click();
  const request = await connectRequest;
  expect(request.method()).toBe('POST');
  expect(request.headers()['x-office-organisation']).toBe('proof-org');
  const body = request.postDataJSON() as { capabilities: string[] };
  expect(body.capabilities).toHaveLength(2);
  expect(body.capabilities).toEqual(expect.arrayContaining(['mail', 'files']));
});

test('appearance is persisted only after the server accepts the preference', async ({ page }) => {
  let appearance: 'system' | 'dark' = 'system';
  await routeSettings(page, () => profile('member', {
    theme: { appearance },
  }));
  await page.route('**/api/preferences/theme', async route => {
    expect(route.request().headers()['x-office-organisation']).toBeUndefined();
    expect(route.request().postDataJSON()).toEqual({ appearance: 'dark' });
    appearance = 'dark';
    await route.fulfill({ json: { theme: { appearance } } });
  });
  await page.goto('/account-proof#/settings/account');
  await page.getByLabel('Colour scheme').selectOption('dark');
  await expect(page.getByRole('status').filter({ hasText: 'Appearance saved.' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset['appearance'])).toBe('dark');
  expect(await page.evaluate(() => localStorage.getItem('dsh.office.appearance.v1'))).toBe('dark');
  await page.reload();
  await expect(page.getByLabel('Colour scheme')).toHaveValue('dark');
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset['appearance'])).toBe('dark');
});

test('conversation and workspace deletion remain behind explicit confirmation and organisation context', async ({ page }) => {
  let conversations = [{ header: { id: 'conversation/one', createdAt: 1_800_000_000 }, title: 'Proof conversation' }];
  let conversationDeletes = 0;
  let workspaceDeletes = 0;
  await routeSettings(page, () => profile('member'));
  await page.unroute('**/api/workspace');
  await page.route('**/api/workspace', route => {
    if (route.request().method() === 'DELETE') {
      workspaceDeletes += 1;
      return scoped(route, { ok: true });
    }
    return scoped(route, { conversations });
  });
  await page.route('**/api/conversations/*', route => {
    conversationDeletes += 1;
    expect(route.request().method()).toBe('DELETE');
    expect(new URL(route.request().url()).pathname).toBe('/api/conversations/conversation%2Fone');
    conversations = [];
    return scoped(route, { ok: true });
  });
  await page.goto('/account-proof#/settings/history');

  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  const conversationDialog = page.getByRole('alertdialog', { name: 'Delete this conversation?' });
  await expect(conversationDialog).toContainText('permanently removed');
  await conversationDialog.getByRole('button', { name: 'Cancel' }).click();
  expect(conversationDeletes).toBe(0);
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('alertdialog', { name: 'Delete this conversation?' }).getByRole('button', { name: 'Delete conversation', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Conversation deleted.' })).toBeVisible();
  expect(conversationDeletes).toBe(1);

  await page.getByRole('link', { name: 'Advanced', exact: true }).click();
  await page.getByRole('button', { name: 'Delete workspace data' }).click();
  const workspaceDialog = page.getByRole('alertdialog', { name: 'Delete all saved work?' });
  await workspaceDialog.getByRole('button', { name: 'Cancel' }).click();
  expect(workspaceDeletes).toBe(0);
  await page.getByRole('button', { name: 'Delete workspace data' }).click();
  await page.getByRole('alertdialog', { name: 'Delete all saved work?' }).getByRole('button', { name: 'Delete all saved work', exact: true }).click();
  await expect.poll(() => workspaceDeletes).toBe(1);
});

test('office logo upload and brochure style save preserve type, organisation and revision', async ({ page }) => {
  let officeLogoURL: string | null = null;
  let logoUploads = 0;
  await routeSettings(page, () => profile('owner', { officeLogoURL }));
  await page.route('**/api/office-logo', async route => {
    logoUploads += 1;
    expect(route.request().method()).toBe('PUT');
    expect(route.request().headers()['content-type']).toBe('image/png');
    officeLogoURL = 'https://assets.example.test/proof.png';
    await scoped(route, { officeLogoURL });
  });
  await page.unroute('**/api/crm/brochure-style');
  await page.route('**/api/crm/brochure-style', route => {
    if (route.request().method() === 'PUT') {
      expect(route.request().postDataJSON()).toEqual({
        revision: 7,
        style: { name: 'Proof updated', colour: '#155ea8', priceColour: '#006385', textColour: '#363b38', logo: null },
      });
      return scoped(route, { revision: 8, style: { name: 'Proof updated', colour: '#155ea8', priceColour: '#006385', textColour: '#363b38', logo: null } });
    }
    return scoped(route, { revision: 7, style: { name: 'Proof', colour: '#155ea8', priceColour: '#006385', textColour: '#363b38', logo: null } });
  });
  await page.goto('/account-proof#/settings/agency');

  const officeLogoInput = page.getByLabel('Choose office logo');
  await officeLogoInput.focus();
  await expect(officeLogoInput).toBeFocused();
  await officeLogoInput.setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer: Buffer.from([137, 80, 78, 71]) });
  await expect(page.getByRole('status').filter({ hasText: 'Office logo saved.' })).toBeVisible();
  expect(logoUploads).toBe(1);
  await expect(page.getByAltText('Proof agency office logo')).toHaveAttribute('src', officeLogoURL ?? '');

  await page.getByText('Brochure style', { exact: true }).click();
  await page.getByLabel('Brand name').fill('Proof updated');
  const brochureLogoInput = page.getByLabel('Choose brochure logo');
  await brochureLogoInput.focus();
  await expect(brochureLogoInput).toBeFocused();
  await expect(page.getByText('No brochure logo is saved.')).toBeVisible();
  await page.getByRole('button', { name: 'Save brochure style' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Brochure style saved.' })).toBeVisible();
});

test('a failed lazy brochure read stops loading and can be retried in place', async ({ page }) => {
  await routeSettings(page, () => profile('owner'));
  let reads = 0;
  await page.route('**/api/crm/brochure-style', route => {
    reads += 1;
    if (reads === 1) return route.fulfill({ status: 503, headers: organisationHeader, json: { error: 'Style service unavailable.' } });
    return scoped(route, { revision: 7, style: { name: 'Recovered style', colour: '#155ea8', priceColour: '#006385', textColour: '#363b38', logo: null } });
  });
  await page.goto('/account-proof#/settings/agency');
  expect(reads).toBe(0);
  await page.getByText('Brochure style', { exact: true }).click();
  const panel = page.locator('details').filter({ has: page.locator('summary').getByText('Brochure style', { exact: true }) });
  await expect(panel.getByRole('alert')).toHaveText('Style service unavailable.');
  await expect(panel.getByText('Loading brochure style…')).toHaveCount(0);
  await panel.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByLabel('Brand name')).toHaveValue('Recovered style');
  expect(reads).toBe(2);
});

test('organisation transition leaves the old panel and reopens settings in the selected workspace', async ({ page }) => {
  let serverOrganisation = 'proof-org';
  let releaseProfile: (() => void) | undefined;
  const profileRelease = new Promise<void>(resolve => { releaseProfile = resolve; });
  let profileReadStarted: (() => void) | undefined;
  const profileRead = new Promise<void>(resolve => { profileReadStarted = resolve; });
  let selectionAccepted: (() => void) | undefined;
  const selection = new Promise<void>(resolve => { selectionAccepted = resolve; });
  const brochureWrites: string[] = [];
  const currentProfile = () => profile('owner', {
    organisationId: serverOrganisation,
    organisations: [
      { id: 'proof-org', name: 'Proof agency', role: 'owner' },
      { id: 'org-b', name: 'Agency B', role: 'owner' },
    ],
  });

  await page.route('**/api/me', async route => {
    if (serverOrganisation === 'org-b') { profileReadStarted?.(); await profileRelease; }
    await route.fulfill({ json: currentProfile() });
  });
  await page.route('**/api/organisation', async route => {
    expect(route.request().headers()['x-office-organisation']).toBeUndefined();
    expect(route.request().postDataJSON()).toEqual({ organisationId: 'org-b' });
    serverOrganisation = 'org-b';
    selectionAccepted?.();
    await route.fulfill({ json: { ok: true } });
  });
  for (const endpoint of ['connections', 'api/workspace', 'api/members'] as const) {
    await page.route(`**/${endpoint}`, route => {
      const requestOrganisation = route.request().headers()['x-office-organisation'];
      expect(['proof-org', 'org-b']).toContain(requestOrganisation);
      const json = endpoint === 'connections' ? { connections: [] }
        : endpoint === 'api/members' ? { organisationId: requestOrganisation, members: [] }
          : { conversations: [] };
      return route.fulfill({ headers: { 'x-office-organisation': requestOrganisation ?? '' }, json });
    });
  }
  await page.route('**/api/crm/brochure-style', route => {
    const requestOrganisation = route.request().headers()['x-office-organisation'];
    expect(['proof-org', 'org-b']).toContain(requestOrganisation);
    const name = requestOrganisation === 'proof-org' ? 'Proof brochure' : 'Agency B brochure';
    if (route.request().method() === 'PUT') brochureWrites.push(requestOrganisation ?? 'missing');
    return route.fulfill({ headers: { 'x-office-organisation': requestOrganisation ?? '' }, json: {
      revision: 7, style: { name, colour: '#155ea8', priceColour: '#006385', textColour: '#363b38', logo: null },
    } });
  });
  let workspaceLaunch: unknown;
  await page.route('**/api/workspace/launch', route => {
    expect(route.request().headers()['x-office-organisation']).toBe('org-b');
    workspaceLaunch = route.request().postDataJSON();
    return route.fulfill({ headers: { 'x-office-organisation': 'org-b' }, json: { url: '/workspace-org-b' } });
  });

  await page.goto('/account-proof#/settings/agency');
  await page.getByText('Brochure style', { exact: true }).click();
  await page.getByLabel('Brand name').fill('Stale proof brochure');
  await page.getByRole('link', { name: 'Account & appearance', exact: true }).click();
  await page.getByLabel('Organisation').selectOption('org-b');
  await selection;
  await profileRead;

  const settingsPage = page.locator('.settings-page');
  await expect(settingsPage).toHaveAttribute('inert', '');
  await expect(settingsPage).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.settings-select select')).toBeDisabled();
  expect(serverOrganisation).toBe('org-b');

  // Exercise the handler even if a script bypasses the inert interaction lock.
  await settingsPage.evaluate(element => { element.removeAttribute('inert'); });
  await page.getByRole('button', { name: 'Save brochure style', includeHidden: true }).evaluate(element => { (element as HTMLButtonElement).click(); });
  await page.waitForTimeout(100);
  expect(brochureWrites).toEqual([]);

  releaseProfile?.();
  await expect(page).toHaveURL(/\/workspace-org-b$/u);
  expect(workspaceLaunch).toEqual({ intent: 'account', section: 'settings', destination: '#settings' });
  expect(brochureWrites).toEqual([]);
});

test('owner settings and native confirmation dialogs remain usable at phone widths', async ({ page }, testInfo) => {
  const logo = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="180" height="48"><rect width="180" height="48" rx="6" fill="#155ea8"/><text x="16" y="31" fill="white" font-family="sans-serif" font-size="18">Proof agency</text></svg>')}`;
  await routeSettings(page, () => profile('owner', { officeLogoURL: logo }), {
    connections: [{ provider: 'google', email: 'owner@example.test', scopes: ['drive.readonly', 'calendar.readonly'], status: 'connected' }],
    members: [{ id: 'member-1', email: 'colleague@example.test', role: 'member', status: 'active' }],
    brochure: { revision: 7, style: { name: 'Proof agency', colour: '#155ea8', priceColour: '#006385', textColour: '#363b38', logo } },
  });

  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/account-proof#/settings');
    await expect(page.getByText('Manage your organisation, team and saved data.')).toHaveCount(0);
    const build = page.getByText(/Frontend build:/u).locator('time');
    await expect(build).toBeInViewport();
    await expect(build).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T.*Z$/u);
    await expect(build).toContainText('UTC');
    await expectNoHorizontalOverflow(page, `${String(width)}px account settings`);

    await page.getByLabel('Settings section', { exact: true }).selectOption('agency');
    await page.getByText('Brochure style', { exact: true }).click();
    await expect(page.getByAltText('Proof agency office logo')).toBeVisible();
    await expect(page.getByLabel('Brand name')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove office logo' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove brochure logo' })).toBeVisible();
    await expectNoHorizontalOverflow(page, `${String(width)}px agency settings`);

    await page.getByLabel('Settings section', { exact: true }).selectOption('connections');
    const google = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Google Workspace' }) });
    await google.getByText('Granted access', { exact: true }).click();
    await expect(google.getByText('owner@example.test', { exact: true })).toBeVisible();
    await expectNoHorizontalOverflow(page, `${String(width)}px connection settings`);

    await page.getByLabel('Settings section', { exact: true }).selectOption('team');
    await expect(page.getByText('colleague@example.test', { exact: true })).toBeVisible();
    await page.getByLabel('Settings section', { exact: true }).selectOption('advanced');
    await expect(page.getByText('GOOGLE_CLIENT_SECRET')).toHaveCount(0);
    await expect(page.getByText('MICROSOFT_CLIENT_SECRET')).toHaveCount(0);
    await expectNoHorizontalOverflow(page, `${String(width)}px advanced settings`);
    await page.getByLabel('Settings section', { exact: true }).selectOption('team');
    const roleSelect = page.getByLabel('Role');
    await expect(roleSelect).toBeVisible();
    expect(await roleSelect.evaluate(element => element.getBoundingClientRect().height), `${String(width)}px role select height`).toBeGreaterThanOrEqual(44);

    if (width === 320) {
      const navigation = page.getByLabel('Settings section', { exact: true });
      await expect(navigation).toBeVisible();
      expect(await navigation.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
      for (const [label, route] of [
        ['Account & appearance', 'account'], ['Agency', 'agency'], ['Connections', 'connections'],
        ['Team', 'team'], ['History & audit', 'history'], ['Advanced', 'advanced'],
      ] as const) {
        await navigation.selectOption({ label });
        await expect(navigation).toHaveValue(route);
        await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#settings/${route}`);
      }
    }
    await expectNoHorizontalOverflow(page, `${String(width)}px owner settings`);
    await page.screenshot({ path: testInfo.outputPath(`settings-owner-${String(width)}.png`), fullPage: true });
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/account-proof#/settings/agency');
  await page.getByText('Brochure style', { exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible();
  await expectNoHorizontalOverflow(page, '1440px agency settings');
  await page.screenshot({ path: testInfo.outputPath('settings-owner-1440.png'), fullPage: true });

  await page.setViewportSize({ width: 320, height: 667 });
  await page.getByLabel('Settings section', { exact: true }).selectOption('connections');
  const google = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Google Workspace' }) });
  await google.getByRole('button', { name: 'Manage access' }).click();
  const consent = page.getByRole('dialog', { name: 'Connect Google Workspace' });
  await expect(consent).toBeVisible();
  await expect(consent.getByText('Already granted', { exact: true })).toHaveCount(2);
  await expect(consent.getByRole('button', { name: 'Request additional access' })).toBeDisabled();
  for (const target of [consent.getByRole('button', { name: 'Cancel' }), consent.getByRole('button', { name: 'Request additional access' })])
    expect(await target.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  await expectNoHorizontalOverflow(page, '320px provider consent dialog');
  await page.screenshot({ path: testInfo.outputPath('settings-provider-dialog-320-short.png') });
  await consent.getByRole('button', { name: 'Cancel' }).click();

  await page.getByLabel('Settings section', { exact: true }).selectOption('advanced');
  await page.getByRole('button', { name: 'Delete workspace data' }).click();
  const destructive = page.getByRole('alertdialog', { name: 'Delete all saved work?' });
  await expect(destructive).toBeVisible();
  await expect(destructive.getByRole('button', { name: 'Delete all saved work', exact: true })).toBeVisible();
  for (const target of [destructive.getByRole('button', { name: 'Cancel' }), destructive.getByRole('button', { name: 'Delete all saved work', exact: true })])
    expect(await target.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  await expectNoHorizontalOverflow(page, '320px destructive dialog');
  await page.screenshot({ path: testInfo.outputPath('settings-destructive-dialog-320-short.png') });
  await destructive.getByRole('button', { name: 'Cancel' }).click();
});

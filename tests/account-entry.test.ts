import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error The account UI is shipped as a browser-native JavaScript module.
import { todayPage } from '../apps/gateway/public/today.js';
// @ts-expect-error The account UI is shipped as a browser-native JavaScript module.
import { ghostIcon, bindGhostIconTooltips } from '../apps/gateway/public/ghost-icons.js';

const source = readFileSync(new URL('../apps/gateway/public/app.js', import.meta.url), 'utf8')
  .replace(/^import .*\n/gm, '');

async function accountPage(path = '/account', overrides: Record<string, unknown> = {}, failLaunch = false, failures: {
  workspace?: number;
  upload?: () => Promise<Response>;
} = {}) {
  const me = {
    authenticated: true, loginConfigured: true, modelConfigured: true,
    user: { email: 'member@example.com' }, organisationId: 'org-a',
    organisations: [{ id: 'org-a', name: 'Example', role: 'member' }], providers: {},
    ...overrides,
  };
  const elements = new Map<string, any>();
  function element(selector: string): any {
    if (!elements.has(selector)) elements.set(selector, {
      innerHTML: '', dataset: {}, open: false, listeners: {},
      setAttribute: vi.fn(),
      getAttribute(name: string) { return this[name] ?? null; },
      removeAttribute(name: string) { delete this[name]; },
      addEventListener(event: string, callback: unknown) { this.listeners[event] = callback; },
    });
    return elements.get(selector);
  }
  const location = Object.assign(new URL(path, 'https://office.example.com'), { replace: vi.fn(), assign: vi.fn() });
  const poll = vi.fn<(callback: () => void, interval: number) => void>();
  const listeners = new Map<string, () => void>();
  const estate = { reset: vi.fn(), bind: vi.fn(), page: () => '<h1>Properties</h1>' };
  const crmProperties = { reset: vi.fn(), bind: vi.fn(), page: () => '' };
  let crmPropertiesOptions: Record<string, unknown> | undefined;
  const fetch = vi.fn(async (path: string, options: RequestInit = {}) => {
    if (path === '/api/me') return Response.json(me);
    if (path === '/api/organisation') {
      me.organisationId = JSON.parse(options.body as string).organisationId;
      return Response.json({ ok: true });
    }
    const headers = { 'x-office-organisation': me.organisationId ?? '' };
    if (path === '/api/workspace/launch') return failLaunch
      ? Response.json({ error: 'Workspace is temporarily unavailable' }, { status: 503, headers })
      : Response.json({ url: 'https://agency.example.com/__office/enter?ticket=private' }, { headers });
    if (path === '/api/workspace') return failures.workspace
      ? Response.json({ error: 'Workspace unavailable' }, { status: failures.workspace, headers })
      : Response.json({ conversations: [], artifacts: [] }, { headers });
    if (path === '/api/workspace/upload' && failures.upload) return failures.upload();
    if (path === '/connections') return Response.json({ connections: [] }, { headers });
    throw new Error(`Unexpected request: ${path}`);
  });
  await runInNewContext(`(async () => { ${source}\n })()`, {
    URL, Headers, location, fetch,
    window: {},
    history: { replaceState: (_state: unknown, _title: string, url: string) => { location.href = new URL(url, location.href).href; } },
    document: { querySelector: element, querySelectorAll: () => [], documentElement: element('html'), addEventListener: vi.fn(), visibilityState: 'visible' },
    addEventListener: (event: string, callback: () => void) => listeners.set(event, callback),
    setInterval: poll, setTimeout: vi.fn(), clearTimeout: vi.fn(),
    createEstateAgentsUI: () => estate,
    createTodayController: () => ({ reset: vi.fn(), bind: vi.fn(), refresh: vi.fn() }),
    todayPage, ghostIcon, bindGhostIconTooltips,
    createEmailController: ({ launch, navigate }: { launch: (options: unknown, organisationId: string) => Promise<{ url: string }>; navigate: (url: string) => void }) => ({
      reset: vi.fn(),
      bind: vi.fn(async (_element: unknown, context: { organisationId: string }) => {
        const result = await launch({ intent: 'email' }, context.organisationId);
        navigate(result.url);
      }),
    }),
    emailPage: () => '<h1>Opening Email…</h1><section id="email-launch"></section>',
    clearLocalDrafts: vi.fn(async () => undefined),
    clearNativeComposerDrafts: vi.fn(),
    purgeExpiredLocalDrafts: vi.fn(async () => undefined),
    clearEstateVoiceLocal: vi.fn(async () => undefined),
    checkpointEstateVoiceDraft: vi.fn(async () => undefined),
    createCrmPropertiesUI: (options: Record<string, unknown>) => { crmPropertiesOptions = options; return crmProperties; },
    bindBrochureStyleEditor: vi.fn(),
    createCrmPeopleUI: () => ({ reset: vi.fn(), bind: vi.fn(), page: () => '<h1>People</h1>' }),
  });
  return {
    fetch, location, element, estate, crmProperties, crmPropertiesOptions, profile: me, focus: () => listeners.get('focus')?.(), poll: () => poll.mock.calls[0]![0](),
    navigate(hash: string) { location.hash = hash; listeners.get('hashchange')?.(); },
  };
}

describe('default account entry', () => {
  it('opens Email in the native workspace workbench', async () => {
    const page = await accountPage('/account#email');
    expect(page.element('#primary-nav').innerHTML).toContain('href="#email" aria-current="page"');
    expect(page.element('#main').innerHTML).toContain('<h1>Opening Email…</h1>');
    await vi.waitFor(() => expect(page.location.assign).toHaveBeenCalledWith('https://agency.example.com/__office/enter?ticket=private'));
    expect(page.fetch.mock.calls.find(([path]) => path === '/api/workspace/launch')?.[1]?.body).toBe('{"intent":"email"}');
  });

  it('keeps Email in the agency navigation', async () => {
    const page = await accountPage('/account#email', { agencyExperience: true, estateAgents: { enabled: true } });
    expect(page.element('#primary-nav').innerHTML).toContain('href="#email" aria-current="page"');
    expect(page.element('#main').innerHTML).toContain('<h1>Opening Email…</h1>');
    await vi.waitFor(() => expect(page.location.assign).toHaveBeenCalledWith('https://agency.example.com/__office/enter?ticket=private'));
  });

  it('replaces private page state when a different account signs into the same agency', async () => {
    const page = await accountPage('/account#today', {
      agencyExperience: true, estateAgents: { enabled: true },
    });
    page.estate.reset.mockClear();
    page.profile.user = { email: 'another@example.com' };
    page.focus();
    await vi.waitFor(() => expect(page.element('#account').innerHTML).toContain('another@example.com'));
    expect(page.estate.reset).toHaveBeenCalledOnce();
  });

  it('disposes the property controller when session expiry switches the page to sign-in', async () => {
    const page = await accountPage('/account#properties', {
      agencyExperience: true, estateAgents: { enabled: true },
    });
    page.estate.reset.mockClear();
    page.profile.authenticated = false;
    page.focus();
    await vi.waitFor(() => expect(page.element('#main').innerHTML).toContain('Continue with Google'));
    expect(page.estate.reset).toHaveBeenCalledOnce();
  });

  it('keeps Settings and restart controls available when conversation metadata cannot load', async () => {
    const { fetch, element } = await accountPage('/account#settings', {
      agencyExperience: true, estateAgents: { enabled: true },
    }, false, { workspace: 503 });
    const html = element('#main').innerHTML;
    expect(html).toContain('Account and workspace settings');
    expect(html).toContain('id="restart-workspace"');
    expect(html).toContain('id="retry-workspace-history"');
    expect(html).not.toContain('We couldn’t load your account');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me', '/api/workspace', '/connections']);
  });

  it('blocks organisation switching during a file upload and allows retrying the same file after failure', async () => {
    let finish: (response: Response) => void = () => {};
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const { fetch, element } = await accountPage('/account#files', {
      agencyExperience: true, estateAgents: { enabled: true },
    }, false, { upload: () => pending });
    const input = element('#upload');
    input.files = [{ name: 'source.pdf', size: 12, type: 'application/pdf' }];
    input.value = 'source.pdf';
    const upload = input.listeners.change({ currentTarget: input });
    expect(input.disabled).toBe(true);
    const select = element('#organisation');
    select.value = 'org-b';
    await select.listeners.change({ currentTarget: select });
    expect(select.value).toBe('org-a');
    expect(fetch.mock.calls.some(([path]) => path === '/api/organisation')).toBe(false);
    finish(Response.json({ error: 'Upload failed' }, { status: 503 }));
    await upload;
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('');
  });

  it('renders each guided navigation destination once and marks the current page', async () => {
    const page = await accountPage('/account#today', {
      agencyExperience: true, estateAgents: { enabled: true }, crmPeopleEnabled: true,
    });
    const nav = page.element('#primary-nav');
    expect(nav.hidden).toBe(false);
    expect(Array.from(nav.innerHTML.matchAll(/href="#([^"]+)"/g), (match: RegExpMatchArray) => match[1]))
      .toEqual(['today', 'properties', 'people', 'email', 'scheduled', 'settings']);
    expect(nav.innerHTML).toContain('href="#today" aria-current="page"');
    expect(nav.innerHTML).not.toContain('<details');
    expect(page.element('#account').innerHTML).toContain('<a href="#settings">Account settings</a>');
  });

  it('opens Today without loading or launching the private workspace for a pilot agency', async () => {
    const { fetch, element, location } = await accountPage('/account', {
      estateAgents: { enabled: true }, agencyExperience: true,
    });
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me']);
    expect(location.replace).not.toHaveBeenCalled();
    expect(element('#main').innerHTML).toContain('<h1>Today</h1>');
    expect(element('#main').innerHTML).toContain('href="#properties/new"');
    expect(element('#primary-nav').innerHTML).not.toContain('href="#chats"');
  });

  it('redirects legacy Chats links to Today for guided agencies', async () => {
    const { fetch, location, element } = await accountPage('/account#chats', {
      estateAgents: { enabled: true }, agencyExperience: true,
    });
    expect(location.hash).toBe('#today');
    expect(element('#main').innerHTML).toContain('<h1>Today</h1>');
    expect(element('#primary-nav').innerHTML).not.toContain('href="#chats"');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me']);
  });

  it('redirects legacy Chats links to Work for other accounts', async () => {
    const { fetch, location, element } = await accountPage('/account#chats');
    expect(location.hash).toBe('#work');
    expect(element('#main').innerHTML).toContain('What would you like to get done?');
    expect(element('#main').innerHTML).not.toContain('<h1>Chats</h1>');
    expect(element('#primary-nav').innerHTML).not.toContain('href="#chats"');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me', '/api/workspace', '/connections']);
  });

  it('keeps one Properties destination for CRM-enabled guided agencies', async () => {
    const { fetch, element, location, crmPropertiesOptions } = await accountPage('/account', {
      estateAgents: { enabled: true }, agencyExperience: true, crmScope: 'catalogue_demo', crmPeopleEnabled: true,
    });
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me']);
    expect(location.replace).not.toHaveBeenCalled();
    expect(element('#main').innerHTML).toContain('<h1>Today</h1>');
    expect(element('#primary-nav').innerHTML).toContain('href="#properties"');
    expect(element('#primary-nav').innerHTML).not.toContain('href="#catalogue"');
    expect(element('#primary-nav').innerHTML).toContain('href="#people"');
    expect(crmPropertiesOptions).not.toHaveProperty('getEstateProperties');
  });

  it('normalises a non-guided CRM Today link to the unified Properties collection', async () => {
    const { fetch, location, estate, crmProperties } = await accountPage('/account#today', {
      crmScope: 'catalogue_demo', modelConfigured: false,
    });
    expect(location.hash).toBe('#properties');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me']);
    expect(crmProperties.bind).toHaveBeenCalledOnce();
    expect(estate.bind).not.toHaveBeenCalled();
  });

  it('moves the pilot logo editor into agency settings with voice management for administrators', async () => {
    const { element } = await accountPage('/account#settings', {
      estateAgents: { enabled: true, voiceEnabled: true }, agencyExperience: true,
      organisations: [{ id: 'org-a', name: 'Example', role: 'admin' }],
    });
    expect(element('#edit-office-logo').hidden).toBe(true);
    expect(element('#main').innerHTML).toContain('id="settings-edit-office-logo"');
    expect(element('#main').innerHTML).toContain('Disable voice notes');
  });

  it('shows the organisation logo to members and offers editing to administrators', async () => {
    const officeLogoURL = '/api/office-logo/org-a/version';
    const member = await accountPage('/account#properties', { officeLogoURL });
    expect(member.element('#office-logo').src).toBe(officeLogoURL);
    expect(member.element('#office-logo').alt).toBe('Example');
    expect(member.element('.office-brand-default').hidden).toBe(true);
    expect(member.element('#edit-office-logo').hidden).toBe(true);

    const admin = await accountPage('/account#properties', { organisations: [{ id: 'org-a', name: 'Example', role: 'admin' }] });
    expect(admin.element('.office-brand-default').hidden).toBeFalsy();
    expect(admin.element('#edit-office-logo').hidden).toBe(false);
  });

  it('opens the private workspace without loading the dashboard or creating a new task', async () => {
    const { fetch, location } = await accountPage();
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me', '/api/workspace/launch']);
    const launch = fetch.mock.calls[1]![1]!;
    expect(launch.method).toBe('POST');
    expect(launch.body).toBe('{}');
    expect(new Headers(launch.headers).get('x-office-organisation')).toBe('org-a');
    expect(location.replace).toHaveBeenCalledWith('https://agency.example.com/__office/enter?ticket=private');
  });

  it.each(['/', '/#properties', '/account', '/account#properties'])('opens Properties inside the agency workspace from %s', async path => {
    const { fetch, location } = await accountPage(path, { estateAgents: { enabled: true } });
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me', '/api/workspace/launch']);
    expect(fetch.mock.calls[1]?.[1]?.body).toBe('{"intent":"properties"}');
    expect(location.replace).toHaveBeenCalledExactlyOnceWith('https://agency.example.com/__office/enter?ticket=private');
  });

  it('opens the agency workspace when Properties is chosen from account settings', async () => {
    const { fetch, location, navigate } = await accountPage('/account#settings', { estateAgents: { enabled: true } });
    expect(location.replace).not.toHaveBeenCalled();
    navigate('#properties');
    await vi.waitFor(() => expect(location.replace).toHaveBeenCalledOnce());
    expect(fetch.mock.calls.find(([path]) => path === '/api/workspace/launch')?.[1]?.body).toBe('{"intent":"properties"}');
  });

  it('keeps Properties accessible when the workspace model is unconfigured', async () => {
    const { fetch, location, element, navigate } = await accountPage('/account#properties', { estateAgents: { enabled: true }, modelConfigured: false });
    expect(element('#main').innerHTML).toContain('<h1>Properties</h1>');
    expect(element('#primary-nav').innerHTML).not.toContain('href="#work"');
    expect(element('#primary-nav').innerHTML).not.toContain('href="#files"');
    expect(element('.wordmark').href).toBe('#properties');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me']);
    expect(location.replace).not.toHaveBeenCalled();

    navigate('#files');
    await vi.waitFor(() => expect(element('#main').innerHTML).toContain('<h1>Your files</h1>'));
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me', '/api/me', '/api/workspace', '/connections']);
  });

  it.each(['/account#settings', '/account#files', '/account#work', '/account#properties', '/account#legacy-properties', '/account?connected=google', '/account?workspaceRestart=pending'])(
    'keeps intentional account visits accessible at %s', async path => {
      const { fetch, location } = await accountPage(path);
      expect(fetch.mock.calls.some(([path]) => path === '/api/workspace/launch')).toBe(false);
      expect(location.replace).not.toHaveBeenCalled();
    },
  );

  it('waits for organisation selection and then opens the selected workspace', async () => {
    const { fetch, location, element } = await accountPage('/account', {
      organisationId: null,
      organisations: [
        { id: 'org-a', name: 'Example', role: 'member' },
        { id: 'org-b', name: 'Second', role: 'member' },
      ],
    });
    expect(element('#main').innerHTML).toContain('Choose a workspace');
    expect(location.replace).not.toHaveBeenCalled();
    const select = element('#organisation');
    select.value = 'org-a';
    await select.listeners.change({ currentTarget: select });
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me', '/api/organisation', '/api/me', '/api/workspace/launch']);
    expect(location.replace).toHaveBeenCalledOnce();
  });

  it('selects the only available workspace when the session has no selection', async () => {
    const { fetch, location } = await accountPage('/account', {
      organisationId: null, estateAgents: { enabled: true },
    });
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me', '/api/organisation', '/api/me', '/api/workspace/launch']);
    expect(fetch.mock.calls[1]?.[1]?.body).toBe('{"organisationId":"org-a"}');
    expect(fetch.mock.calls[3]?.[1]?.body).toBe('{"intent":"properties"}');
    expect(location.replace).toHaveBeenCalledOnce();
  });

  it.each([{ authenticated: false }, { modelConfigured: false }])('does not launch when entry is unavailable: %j', async overrides => {
    const { fetch, location } = await accountPage('/account', overrides);
    expect(fetch.mock.calls.some(([path]) => path === '/api/workspace/launch')).toBe(false);
    expect(location.replace).not.toHaveBeenCalled();
  });

  it('preserves invitation sign-in even when the visitor is already authenticated', async () => {
    const { fetch, element, location } = await accountPage('/account?invite=private-invite');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(element('#main').innerHTML).toContain('/auth/login?provider=google&amp;invite=private-invite');
    expect(location.pathname).toBe('/account');
    expect(location.search).toBe('');
  });

  it.each(['files', 'settings'])('carries the %s destination into sign-in', async destination => {
    const { element } = await accountPage(`/account#${destination}`, { authenticated: false });
    expect(element('#main').innerHTML).toContain(`href="/auth/login?provider=google&amp;returnTo=${destination}"`);
  });

  it('preserves a linked person for signed-out visitors', async () => {
    const { element, fetch } = await accountPage('/account#people/org-a/person-1', { authenticated: false });
    expect(element('#main').innerHTML).toContain('returnTo=people%2Forg-a%2Fperson-1');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me']);
  });

  it('hides People navigation and contact records from catalogue-only users', async () => {
    const { element } = await accountPage('/account#people/org-a/person-1', { crmScope: 'catalogue_demo' });
    expect(element('#main').innerHTML).toContain('Person unavailable');
    expect(element('#primary-nav').innerHTML).not.toContain('href="#people"');
  });

  it.each([
    { crmScope: 'full' },
    { crmScope: 'catalogue_demo', crmPeopleEnabled: true },
  ])('opens a linked person and shows People navigation with %o', async access => {
    const { element, fetch } = await accountPage('/account#people/org-a/person-1', access);
    expect(element('#main').innerHTML).toContain('<h1>People</h1>');
    expect(element('#primary-nav').innerHTML).toContain('href="#people"');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me']);
  });

  it('preserves a linked property for signed-out visitors', async () => {
    const { element, fetch } = await accountPage('/account#properties/org-a/property:one', { authenticated: false });
    expect(element('#main').innerHTML).toContain('returnTo=properties%2Forg-a%2Fproperty%3Aone');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me']);
  });

  it('selects the workspace linked by a property when the account belongs to it', async () => {
    const { fetch, location } = await accountPage('/account#properties/org-b/property-1', {
      crmScope: 'catalogue_demo',
      organisations: [{ id: 'org-a', name: 'Example', role: 'member' }, { id: 'org-b', name: 'Other', role: 'member' }],
    });
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me', '/api/organisation', '/api/me']);
    expect(fetch.mock.calls[1]?.[1]?.body).toBe('{"organisationId":"org-b"}');
    expect(location.hash).toBe('#properties/org-b/property-1');
  });

  it('shows a generic unavailable page for a property in another workspace', async () => {
    const { element, fetch } = await accountPage('/account#properties/org-b/property-1', { crmScope: 'catalogue_demo' });
    expect(element('#main').innerHTML).toContain('Property unavailable');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me']);
  });

  it('shows a fresh Google sign-in link after an expired browser callback', async () => {
    const { element } = await accountPage('/account?signIn=expired', { authenticated: false });
    const html = element('#main').innerHTML;
    expect(html).toContain('Your Google sign-in attempt expired');
    expect(html).toContain('href="/auth/login?provider=google"');
  });

  it('offers Google sign-in and a disabled Microsoft placeholder', async () => {
    const { element } = await accountPage('/account?invite=private-invite#settings', {
      authenticated: false,
      loginProviders: { google: true, microsoft: false },
    });
    const html = element('#main').innerHTML;
    expect(html).toContain('Continue with Google');
    expect(html).toContain('/auth/login?provider=google&amp;invite=private-invite&amp;returnTo=settings');
    expect(html).toContain('<button class="secondary" disabled>Continue with Microsoft');
    expect(html).toContain('Coming soon');
    expect(html).not.toContain('Auth0');
    expect(html).not.toContain('legacy');
  });

  it('keeps organisation selection and mobile pairing in Settings without account-linking controls', async () => {
    const { element } = await accountPage('/account#settings', {
      organisations: [
        { id: 'org-a', name: 'Example', role: 'member' },
        { id: 'org-b', name: 'Second', role: 'member' },
      ],
      loginProviders: { google: true, microsoft: false },
    });
    const html = element('#main').innerHTML;
    expect(html).toContain('<h2>Organisation</h2>');
    expect(html).toContain('id="organisation"');
    expect(html).toContain('Create mobile sign-in link');
    expect(html).not.toContain('Link Google sign-in');
    expect(html).not.toContain('Auth0');
  });

  it('keeps provider connections inside Settings and out of the primary navigation', async () => {
    const { fetch, element } = await accountPage('/account#settings', {
      agencyExperience: true,
      estateAgents: { enabled: true },
      providers: { google: true, microsoft: true },
    });
    const html = element('#main').innerHTML;
    expect(html).toContain('<h2>Connections</h2>');
    expect(html).toContain('Google Workspace');
    expect(html).toContain('Microsoft 365');
    const nav = element('#primary-nav').innerHTML;
    expect(nav).not.toContain('href="#connections"');
    expect(nav).not.toContain('href="#files"');
    expect(nav).not.toContain('href="#catalogue"');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me', '/api/workspace', '/connections']);
  });

  it('renders legacy Connections links as Settings', async () => {
    const { element } = await accountPage('/account#connections', {
      providers: { google: true, microsoft: false },
    });
    expect(element('#main').innerHTML).toContain('Account and workspace settings');
    expect(element('#main').innerHTML).toContain('<h2>Connections</h2>');
    expect(element('#main').innerHTML).not.toContain('Bring your sources together');
  });

  it('lands successful connector callbacks in Settings with provider cards loaded', async () => {
    const { fetch, location, element } = await accountPage('/account?connected=google', {
      providers: { google: true, microsoft: true },
    });
    expect(location.hash).toBe('#settings');
    expect(location.search).toBe('?connected=google');
    expect(element('#main').innerHTML).toContain('<h2>Connections</h2>');
    expect(element('#main').innerHTML).toContain('Google Workspace');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me', '/api/workspace', '/connections']);
  });

  it('preserves an explicit callback destination', async () => {
    const { fetch, location, element } = await accountPage('/account?connected=google#today', {
      agencyExperience: true, estateAgents: { enabled: true },
    });
    expect(location.hash).toBe('#today');
    expect(element('#main').innerHTML).toContain('<h1>Today</h1>');
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me']);
  });

  it('polls when the Work dashboard is rendered', async () => {
    const { fetch, poll } = await accountPage('/account#work');
    poll();
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/me', '/api/workspace', '/connections', '/api/workspace']);
  });

  it('offers retry and account settings after startup fails without a redirect loop', async () => {
    const { fetch, location, element, poll } = await accountPage('/account', {}, true);
    poll();
    expect(element('#main').innerHTML).toContain('Workspace is temporarily unavailable');
    expect(element('#main').innerHTML).toContain('href="/account#settings"');
    expect(location.replace).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
    await element('#retry').onclick();
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});

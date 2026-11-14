import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extname, join, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';

const root = resolve('.');
const require = createRequire(import.meta.url);
const createProxyServer = require('http-proxy').createProxyServer;
const frontend = join(root, 'dist/frontend');
const shellPath = join(frontend, 'workspace-shell.html');
/** @type {{ resources: Array<{ kind: string; asset: string; source: string }> }} */
const manifest = JSON.parse(await readFile(join(root, 'dist/frontend-build/workspace-shell.json'), 'utf8'));
const lazyChunks = manifest.resources.filter(resource => resource.kind === 'chunk');
assert.equal(lazyChunks.length, 4, 'Workspace shell lazy-chunk roster changed');
const output = join(root, 'output/playwright/workspace-startup');
const workspaceId = '0123456789abcdef0123456789abcdef';
const organisationId = 'startup-org';
const userId = 'startup-user';
/** @type {Array<{ method?: string; path: string }>} */
const nativeRequests = [];
/** @type {Array<{ method?: string; path: string }>} */
const accountRequests = [];
/** @type {Array<{ method?: string; path: string }>} */
const staticRequests = [];
/** @type {Set<import('node:net').Socket>} */
const openSockets = new Set();
/** @type {Set<import('node:http').ServerResponse>} */
const pendingNativeResponses = new Set();
const nativeOrigin = process.env['OFFICE_STARTUP_NATIVE_ORIGIN'];
const nativeTarget = nativeOrigin === undefined ? undefined : new URL(nativeOrigin).origin;
/** @type {string[]} */
const proxyErrors = [];
const proxy = nativeTarget === undefined ? undefined : createProxyServer({ target: nativeTarget, ws: true, changeOrigin: true });
proxy?.on('error', (/** @type {unknown} */ error, /** @type {unknown} */ _request, /** @type {any} */ response) => {
  proxyErrors.push(error instanceof Error ? error.message : String(error));
  if (response && 'writeHead' in response && !response.headersSent) {
    response.writeHead(502, { 'content-type': 'text/plain' });
    response.end('Native startup proxy failed');
  } else if (response && 'destroy' in response) response.destroy();
});
/** @type {() => void} */
let releaseNative = () => {};
let nativeReleased = false;
let proxyNative = false;
const nativeGate = new Promise(resolvePromise => { releaseNative = () => { nativeReleased = true; resolvePromise(undefined); }; });

const profile = {
  authenticated: true,
  user: { id: userId, email: 'startup@example.test', name: 'Startup Test' },
  organisationId,
  organisations: [{ id: organisationId, name: 'Startup Test Agency', role: 'owner' }],
  agencyExperience: true,
  crmScope: 'full',
  crmPeopleEnabled: true,
  modelConfigured: true,
  providers: { google: false, microsoft: false },
  estateAgents: { enabled: true, voiceEnabled: false },
  theme: { appearance: 'light' },
};

const contentTypes = new Map([
  ['.css', 'text/css; charset=utf-8'], ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'], ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.woff2', 'font/woff2'],
]);

/** @param {import('node:http').ServerResponse} response @param {unknown} value @param {Record<string, string>} [headers] */
function json(response, value, headers = {}) {
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  response.end(JSON.stringify(value));
}

/** @param {unknown} value */
function bootstrapAttribute(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** @param {string} origin */
async function panelDocument(origin) {
  const source = await readFile(join(frontend, 'index.html'), 'utf8');
  const attributes = [
    `data-office-parent-origin="${origin}"`,
    `data-office-user-id="${userId}"`,
    `data-office-organisation-id="${organisationId}"`,
    `data-office-profile="${bootstrapAttribute(profile)}"`,
    'data-appearance-preference="light"',
    'data-appearance="light"',
  ].join(' ');
  return source.replace(/<html\b/iu, `<html ${attributes}`);
}

/** @param {string} pathname @param {import('node:http').ServerResponse} response */
async function serveStatic(pathname, response) {
  const relative = pathname === '/workspace-shell' || pathname === '/' ? 'workspace-shell.html' : pathname.slice(1);
  const target = resolve(frontend, relative);
  if (target !== frontend && !target.startsWith(`${frontend}/`)) return false;
  try {
    const bytes = await readFile(target);
    response.writeHead(200, {
      'content-type': contentTypes.get(extname(target)) ?? 'application/octet-stream',
      'cache-control': 'no-store',
    });
    response.end(bytes);
    return true;
  } catch {
    return false;
  }
}

/** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response @param {URL} url */
async function holdNative(request, response, url) {
  nativeRequests.push({ method: request.method, path: url.pathname });
  pendingNativeResponses.add(response);
  await nativeGate;
  pendingNativeResponses.delete(response);
  if (proxyNative && proxy && !response.destroyed) {
    request.headers.origin = nativeTarget;
    proxy.web(request, response);
    return;
  }
  if (!response.destroyed) {
    response.writeHead(503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'Native runtime intentionally gated by startup qualification' }));
  }
}

await mkdir(output, { recursive: true });
await readFile(shellPath);
/** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response */
const handleRequest = async (request, response) => {
  const origin = `http://${request.headers.host}`;
  const url = new URL(request.url ?? '/', origin);
  /** @param {unknown} value @param {Record<string, string>} [headers] */
  const account = (value, headers) => { accountRequests.push({ method: request.method, path: url.pathname }); json(response, value, headers); };
  try {
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/workspace-shell'
      || url.pathname === '/appearance.js' || url.pathname.startsWith('/office-assets/'))) {
      if (await serveStatic(url.pathname, response)) {
        staticRequests.push({ method: request.method, path: url.pathname });
        return;
      }
    }
    if (url.pathname === '/office-context' && request.method === 'GET') {
      account({
        accountURL: origin, workspaceId, userId, organisationId,
        agencyExperience: true, crmScope: 'full', crmPeopleEnabled: true,
        estateAgents: { enabled: true, voiceEnabled: false },
        capabilities: { webSearch: false, webFetch: false }, theme: { appearance: 'light' },
      });
      return;
    }
    if (url.pathname === '/office-launch-intent' && request.method === 'POST') {
      account({ intent: { intent: 'account', section: 'today', destination: '#today' }, receipt: 'startup-account-receipt' });
      return;
    }
    if (url.pathname === '/office-launch-intent' && request.method === 'DELETE') {
      accountRequests.push({ method: request.method, path: url.pathname });
      response.writeHead(204, { 'cache-control': 'no-store' });
      response.end();
      return;
    }
    if (url.pathname === '/office-panel' && request.method === 'GET') {
      accountRequests.push({ method: request.method, path: url.pathname });
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store' });
      response.end(await panelDocument(origin));
      return;
    }
    if (url.pathname === '/api/me' && request.method === 'GET') { account(profile); return; }
    if (url.pathname === '/api/today' && request.method === 'GET') {
      const section = url.searchParams.get('section');
      assert.ok(section !== null && ['attention', 'work', 'schedule'].includes(section));
      account({ section, items: [], updatedAt: new Date(0).toISOString(), ...(section === 'work' ? { drafts: [] } : {}) }, {
        'x-office-organisation': organisationId,
      });
      return;
    }
    if (url.pathname === '/api/calendar-mock/sources' && request.method === 'GET') {
      account({ sources: [{
        id: 'startup-calendar', name: 'Agency calendar', provider: 'google',
        account: 'startup@example.test', color: '#2563eb', readOnly: false, mock: true,
      }] }, { 'x-office-organisation': organisationId });
      return;
    }
    if (url.pathname === '/api/calendar-mock/events' && request.method === 'GET') {
      account({ events: [] }, { 'x-office-organisation': organisationId });
      return;
    }
    await holdNative(request, response, url);
  } catch (error) {
    if (response.destroyed) return;
    if (response.headersSent) { response.destroy(); return; }
    response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(error instanceof Error ? error.message : String(error));
  }
};
const server = createServer((request, response) => {
  handleRequest(request, response).catch(error => {
    if (response.destroyed) return;
    if (response.headersSent) { response.destroy(error instanceof Error ? error : undefined); return; }
    response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(error instanceof Error ? error.message : String(error));
  });
});
server.on('connection', socket => {
  openSockets.add(socket);
  socket.once('close', () => { openSockets.delete(socket); });
});
server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
  nativeRequests.push({ method: 'WEBSOCKET', path: url.pathname });
  // Intentionally leave the handshake pending behind the same explicit gate.
  nativeGate.then(() => {
    if (socket.destroyed) return;
    if (proxyNative && proxy) {
      request.headers.origin = nativeTarget;
      proxy.ws(request, socket, head);
    } else socket.destroy();
  }).catch(error => {
    if (!socket.destroyed) socket.destroy(error instanceof Error ? error : undefined);
  });
});

await new Promise((resolvePromise, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { resolvePromise(undefined); });
});
const address = server.address();
assert.ok(address && typeof address === 'object');
const origin = `http://127.0.0.1:${address.port}`;

/** @type {Array<[string, import('playwright').BrowserType]>} */
const browsers = [['chromium', chromium], ['webkit', webkit]];
/** @type {Array<[string, { width: number; height: number }]>} */
const viewports = [['desktop', { width: 1440, height: 960 }], ['mobile', { width: 390, height: 844 }]];
/** @type {Array<Record<string, unknown>>} */
const results = [];
/** @type {Record<string, unknown> | undefined} */
let eventual;

/** @param {import('playwright').Page} page */
async function openCalendar(page) {
  const labelled = page.getByRole('button', { name: 'Calendar', exact: true }).first();
  if (!await labelled.isVisible().catch(() => false)) {
    const toggles = page.locator('button[aria-label*="sidebar" i]');
    for (let index = 0; index < await toggles.count(); index += 1) {
      const toggle = toggles.nth(index);
      if (await toggle.isVisible().catch(() => false)) { await toggle.click(); break; }
    }
  }
  if (await labelled.isVisible().catch(() => false)) {
    await labelled.click();
    return;
  }
  const more = page.getByRole('button', { name: 'More', exact: true }).first();
  if (await more.isVisible().catch(() => false)) {
    await more.click();
    const menuItem = page.getByRole('menuitem').filter({ hasText: 'Calendar' }).first();
    await menuItem.click();
    return;
  }
  const controls = await page.locator('button').evaluateAll(buttons => buttons.map(button => ({
    label: button.getAttribute('aria-label'), text: button.textContent?.trim(),
    visible: Boolean(button.getClientRects().length),
  })));
  throw new Error(`Calendar navigation is unavailable: ${JSON.stringify(controls)}`);
}

try {
  for (const [browserName, browserType] of browsers) {
    const browser = await browserType.launch({ headless: true });
    try {
      for (const [viewportName, viewport] of viewports) {
        const context = await browser.newContext({ viewport });
        const page = await context.newPage();
        /** @type {string[]} */
        const pageErrors = [];
        page.on('pageerror', error => { pageErrors.push(error.message); });
        const startedAt = performance.now();
        await page.goto(`${origin}/workspace-shell`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        const today = page.frameLocator('iframe[title="Today"]');
        await today.getByRole('heading', { name: 'Today', exact: true }).waitFor({ state: 'visible', timeout: 5_000 });
        const todayMs = Math.round(performance.now() - startedAt);
        assert.ok(todayMs < 5_000, `${browserName}/${viewportName} Today took ${todayMs}ms`);
        const status = page.locator('.dsh-office-startup-status');
        await status.waitFor({ state: 'visible', timeout: 1_000 });
        await assert.doesNotReject(() => status.getByText('Connecting to your workspace…', { exact: true }).waitFor());
        assert.equal(nativeReleased, false);
        /** @type {string[] | undefined} */
        let lazyAssets;
        if (viewportName === 'desktop') {
          const staticOffset = staticRequests.length;
          await page.evaluate(async sources => {
            const transport = /** @type {typeof globalThis & { __DSH_TRANSPORT__?: { loadBundle?: (source: string) => Promise<unknown> } }} */ (globalThis).__DSH_TRANSPORT__;
            if (!transport || typeof transport.loadBundle !== 'function') throw new Error('Static transport bundle loader is unavailable');
            const loadBundle = transport.loadBundle.bind(transport);
            await Promise.all(sources.map(source => loadBundle(source)));
          }, lazyChunks.map(resource => resource.source));
          lazyAssets = staticRequests.slice(staticOffset).map(request => request.path);
          assert.deepEqual(new Set(lazyAssets), new Set(lazyChunks.map(resource => resource.asset)),
            `${browserName} lazy chunks did not resolve to the exported static assets`);
          assert.ok(lazyAssets.every(path => !path.startsWith('/plugins/')), `${browserName} requested a live plugin route`);
        }

        await openCalendar(page);
        const calendar = page.frameLocator('iframe[title="Calendar"]');
        await calendar.getByRole('heading', { name: 'Calendar', exact: true }).waitFor({ state: 'visible', timeout: 5_000 });
        await calendar.getByText('Agency calendar', { exact: true }).first().waitFor({ state: 'visible', timeout: 5_000 });
        assert.equal(nativeReleased, false, 'Account navigation released the native gate');
        const shellGeometry = await page.evaluate(() => ({
          clientWidth: globalThis.document.documentElement.clientWidth,
          scrollWidth: globalThis.document.documentElement.scrollWidth,
          clientHeight: globalThis.document.documentElement.clientHeight,
          scrollHeight: globalThis.document.documentElement.scrollHeight,
        }));
        assert.ok(shellGeometry.scrollWidth <= shellGeometry.clientWidth + 1,
          `${browserName}/${viewportName} shell overflowed horizontally: ${JSON.stringify(shellGeometry)}`);
        const statusBox = await status.boundingBox();
        assert.ok(statusBox && statusBox.x >= -1 && statusBox.x + statusBox.width <= viewport.width + 1
          && statusBox.y >= -1 && statusBox.y + statusBox.height <= viewport.height + 1,
        `${browserName}/${viewportName} startup status is outside the viewport: ${JSON.stringify(statusBox)}`);
        const frameGeometry = await calendar.locator('html').evaluate(element => ({
          clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
        }));
        assert.ok(frameGeometry.scrollWidth <= frameGeometry.clientWidth + 1,
          `${browserName}/${viewportName} Calendar overflowed horizontally: ${JSON.stringify(frameGeometry)}`);
        assert.deepEqual(pageErrors, [], `${browserName}/${viewportName} page errors: ${pageErrors.join('; ')}`);
        const screenshot = join(output, `${browserName}-${viewportName}.png`);
        await page.screenshot({ path: screenshot, fullPage: true });
        results.push({ browser: browserName, viewport: viewportName, viewportSize: viewport, todayMs, screenshot,
          ...(lazyAssets === undefined ? {} : { lazyAssets }), shellGeometry, statusBox, frameGeometry });
        await context.close();
      }
    } finally {
      await browser.close();
    }
  }

  if (nativeTarget !== undefined) {
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
      const page = await context.newPage();
      /** @type {string[]} */
      const pageErrors = [];
      page.on('pageerror', error => { pageErrors.push(error.message); });
      await page.goto(`${origin}/workspace-shell`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      await page.frameLocator('iframe[title="Today"]').getByRole('heading', { name: 'Today', exact: true })
        .waitFor({ state: 'visible', timeout: 5_000 });
      await openCalendar(page);
      const calendar = page.frameLocator('iframe[title="Calendar"]');
      await calendar.getByText('Agency calendar', { exact: true }).first().waitFor({ state: 'visible', timeout: 5_000 });
      const status = page.locator('.dsh-office-startup-status');
      await status.waitFor({ state: 'visible', timeout: 1_000 });

      proxyNative = true;
      releaseNative();
      await status.waitFor({ state: 'detached', timeout: 60_000 });
      assert.equal(await page.locator('[data-shell-bottom]').count(), 1, 'Native readiness created a duplicate shell');
      assert.equal(await page.locator('iframe[title="Calendar"]').count(), 1, 'Native readiness duplicated the selected account panel');
      await calendar.getByRole('heading', { name: 'Calendar', exact: true }).waitFor({ state: 'visible', timeout: 2_000 });
      const calendarNavigation = page.getByRole('button', { name: 'Calendar', exact: true }).first();
      assert.equal(await calendarNavigation.getAttribute('aria-current'), 'page', 'Native hydration stole the selected account screen');

      // Blank retained Sessions are intentionally omitted from the tree until
      // opened. Native New chat must reconnect that hydrated blank without a
      // prompt or model request, then reveal its Conversation.
      await page.getByRole('button', { name: 'New chat', exact: true }).filter({ hasText: 'New chat' }).click();
      await page.locator('[data-composer-input]').first().waitFor({ state: 'visible', timeout: 15_000 });
      await page.locator('iframe[title="Calendar"]').waitFor({ state: 'hidden', timeout: 5_000 });
      const retainedChat = page.locator('[role="treeitem"][data-row-key^="session:"][aria-selected="true"]').first();
      await retainedChat.waitFor({ state: 'visible', timeout: 10_000 });
      const retainedKey = await retainedChat.getAttribute('data-row-key');
      assert.match(retainedKey ?? '', /^session:.+/u, 'Native New chat did not reopen a hydrated retained Session');
      assert.deepEqual(pageErrors, [], `Eventual native connection page errors: ${pageErrors.join('; ')}`);
      const screenshot = join(output, 'chromium-eventual-native.png');
      await page.screenshot({ path: screenshot, fullPage: true });
      eventual = { browser: 'chromium', viewport: 'desktop', nativeTarget, retainedKey, screenshot };
      await context.close();
    } finally {
      await browser.close();
    }
    assert.deepEqual(proxyErrors, [], `Native startup proxy errors: ${proxyErrors.join('; ')}`);
  }

  const modelRequests = [...accountRequests, ...nativeRequests].filter(({ path }) =>
    /(?:chat\/completions|model-request|responses|session\/prompt|sessions\/[^/]+\/prompt)/iu.test(path));
  assert.deepEqual(modelRequests, [], `Startup made a model request: ${JSON.stringify(modelRequests)}`);
  const incorrectlyRebased = [...accountRequests, ...nativeRequests].filter(({ path }) =>
    /^\/office-assets\/native\/[^/]+\/(?:api|office-|workspace)/u.test(path));
  assert.deepEqual(incorrectlyRebased, [],
    `Runtime or account requests were incorrectly resolved beneath the static asset base: ${JSON.stringify(incorrectlyRebased)}`);
  assert.ok(nativeRequests.every(request => /^\/(?:api|sessions|office-drafts)(?:\/|$)/u.test(request.path)),
    `Native runtime requests were not root-relative: ${JSON.stringify(nativeRequests)}`);
  assert.ok(nativeRequests.some(request => request.method === 'WEBSOCKET'), 'The native transport was not exercised behind the gate');
  assert.ok(accountRequests.some(request => request.path === '/office-panel'), 'The owned account iframe was not exercised');
  assert.ok(accountRequests.some(request => request.path === '/api/today'), 'The Today account API was not exercised');
  assert.ok(accountRequests.some(request => request.path === '/api/calendar-mock/events'), 'The Calendar account API was not exercised');
  const receipt = {
    verifiedAt: new Date().toISOString(), origin, nativeGateReleased: nativeReleased,
    results, ...(eventual === undefined ? {} : { eventual }), accountRequests, nativeRequests, modelRequests,
  };
  await writeFile(join(output, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify(receipt, null, 2));
} finally {
  releaseNative();
  for (const response of pendingNativeResponses) response.destroy();
  for (const socket of openSockets) socket.destroy();
  await new Promise(resolvePromise => { server.close(() => resolvePromise(undefined)); });
}

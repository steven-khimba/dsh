import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, webkit } from 'playwright';
import { assertBrowserPolicyUnpatched, patchBrowserPolicy } from '../runtime/patch-browser-policy.mjs';
import { fixtureEnvironment } from './fixture-environment.mjs';

/** @param {Record<string, any>} env */
export async function verifyWorkspaceSetup(env) {
  const {
    lifecycle, run, policyEnabled, gatewayPath, connectionPath, authenticationPath, gatewayBackupPath,
    connectionBackupPath, authenticationBackupPath, recoveryMarkerPath, startRecoveryGuardian, freePort, capture,
    projectRoot, dataRoot, waitFor, webkitBrowser, helpOnly, agencyShellEnabled,
    valuationIntakeOnly, verifyValuationIntakeResume, valuationRegisterOnly, verifyValuationRegister, verifyOfficeHelp, mobileOnly,
    verifyMobileShell, verifyAgencyMobileShellHeader,
    emailAction, uploadFixture,
  } = env;
  await run(process.execPath, ['scripts/build-packages.mjs'], 240_000);
  if (policyEnabled) {
    const policyPaths = { gatewayPath, connectionPath, authenticationPath };
    await assertBrowserPolicyUnpatched(policyPaths);
    [lifecycle.originalGateway, lifecycle.originalConnection, lifecycle.originalAuthentication] = await Promise.all([
      readFile(gatewayPath), readFile(connectionPath), readFile(authenticationPath),
    ]);
    await Promise.all([
      writeFile(gatewayBackupPath, lifecycle.originalGateway, { mode: 0o600 }),
      writeFile(connectionBackupPath, lifecycle.originalConnection, { mode: 0o600 }),
      writeFile(authenticationBackupPath, lifecycle.originalAuthentication, { mode: 0o600 }),
    ]);
    await writeFile(recoveryMarkerPath, 'active\n', { mode: 0o600 });
    startRecoveryGuardian();
    await patchBrowserPolicy(policyPaths);
  }

  lifecycle.runtimePort = await freePort();
  lifecycle.fixturePort = await freePort();
  const nativePort = await freePort();
  lifecycle.smoke = capture(spawn(process.execPath, ['scripts/smoke.mjs'], {
    cwd: projectRoot,
    env: {
      ...fixtureEnvironment(),
      ...(policyEnabled ? { DSH_ENABLE_BROWSER_PRODUCT_POLICY: '1' } : {}),
      OFFICE_SMOKE_DATA: dataRoot,
      OFFICE_BRIDGE_PORT: String(lifecycle.runtimePort),
      OFFICE_NATIVE_PORT: String(nativePort),
      OFFICE_SMOKE_GATEWAY_PORT: String(lifecycle.fixturePort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const runtimeBase = `http://127.0.0.1:${lifecycle.runtimePort}`;
  await waitFor('assembled Harness runtime readiness', async () => (await fetch(`${runtimeBase}/__bridge/ready`)).ok);

  lifecycle.browser = await (webkitBrowser ? webkit : chromium).launch({
    headless: true,
    ...(webkitBrowser ? {} : { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }),
  });
  const context = await lifecycle.browser.newContext({
    acceptDownloads: true,
    hasTouch: helpOnly,
    viewport: { width: 1440, height: 960 },
  });
  if (!webkitBrowser) await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: runtimeBase });
  const page = await context.newPage();
  if (process.env.DSH_VERIFY_TODO_NAVIGATION === '1') await page.addInitScript(() => {
    globalThis.addEventListener('dsh-office:open-chat-message', event => {
      const value = /** @type {CustomEvent<{requestId?: string; sessionId?: string; sequence?: number}>} */ (event).detail;
      const proof = (/** @type {Window & {__dshHeldTodoJump?: {requestId: string; opened: boolean; result?: string}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump;
      if (!proof || value?.requestId !== proof.requestId) return;
      event.stopImmediatePropagation();
      proof.opened = true;
      globalThis.dispatchEvent(new CustomEvent('dsh-office:open-chat-message-result', { detail: { ...value, status: proof.result ?? 'opening' } }));
    }, { capture: true });
  });
  /** @type {string[]} */
  const consoleMessages = [];
  /** @type {string[]} */
  const pageErrors = [];
  /** @type {string[]} */
  const failedResponses = [];
  /** @type {Array<{ method: string; path: string }>} */
  const browserRequests = [];
  /** @type {Array<{ method: string; contentType?: string; bytes: number }>} */
  const emailAttachmentUploads = [];
  page.on('console', message => {
    if (message.type() === 'error' || message.type() === 'warning') consoleMessages.push(`${message.type()}: ${message.text()}`);
  });
  page.on('pageerror', error => { pageErrors.push(error.message); });
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    browserRequests.push({ method: request.method(), path });
    if (path === '/api/dsh-email/drafts/upload') {
      emailAttachmentUploads.push({
        method: request.method(),
        contentType: request.headers()['content-type'],
        bytes: request.postDataBuffer()?.length ?? 0,
      });
    }
  });
  page.on('response', response => {
    if (response.status() >= 400) failedResponses.push(`${response.status()} ${response.url()}`);
  });

  // The production gateway supplies this authenticated endpoint. The local
  // smoke bridge intentionally does not, so fulfil only that host-owned
  // identity contract while leaving the assembled client and all feature APIs real.
  let fixtureIdentity = { workspaceId: 'frontend-proof-workspace', userId: 'frontend-proof-user', organisationId: 'frontend-proof-org', accountName: 'Frontend verifier' };
  await context.route('**/office-context', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      accountURL: `${runtimeBase}/account`,
      accountEmail: 'verifier@example.test',
      ...fixtureIdentity,
      agencyExperience: agencyShellEnabled || helpOnly,
      ...(helpOnly ? { estateAgents: { enabled: true } } : {}),
      crmPeopleEnabled: true,
      capabilities: { webSearch: false, webFetch: false },
      theme: { appearance: 'light' },
    }),
  }));
  if (helpOnly) await context.route('**/office-drafts/chat%3A*', route => {
    const method = route.request().method();
    if (method === 'GET') return route.fulfill({ status: 404, json: { error: 'Private draft not found' } });
    if (method === 'DELETE') return route.fulfill({ status: 204 });
    return route.continue();
  });
  const accountLaunch = { intent: 'account', section: 'work', destination: '#work/files' };
  let launchReceipt = 'frontend-proof-launch';
  let launchReads = 0;
  let launchAcknowledged = false;
  await context.route('**/office-launch-intent', async route => {
    if (route.request().method() === 'POST') {
      launchReads += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(launchAcknowledged
        ? { intent: null }
        : { receipt: launchReceipt, intent: accountLaunch }) });
    }
    launchAcknowledged = true;
    return route.fulfill({ status: 204, body: '' });
  });
  await context.route('**/office-panel*', route => route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: '<!doctype html><html><body><main><h1>Account destination</h1><output id="destination"></output><button id="offer-back">Offer back</button><output id="back-count">0</output></main><script>document.querySelector("#destination").textContent=location.hash;addEventListener("message",e=>{if(e.source!==parent||e.origin!==location.origin)return;if(e.data?.type==="dsh-office:todo-prepare-request")document.body.dataset.todoPrepare=JSON.stringify(e.data);if(e.data?.type==="dsh-office:back"){document.querySelector("#back-count").textContent="1";parent.postMessage({type:"dsh-office:back-state",available:false},location.origin)}if(e.data?.type==="dsh-office:signout-ping")parent.postMessage({type:"dsh-office:signout-ready"},location.origin);if(e.data?.type==="dsh-office:request-signout")parent.postMessage({type:"test:signout-request"},location.origin)});document.querySelector("#offer-back").onclick=()=>parent.postMessage({type:"dsh-office:back-state",available:true},location.origin);parent.postMessage({type:"dsh-office:panel-ready"},location.origin);parent.postMessage({type:"dsh-office:todo-prepare-ready"},location.origin);parent.postMessage({type:"dsh-office:signout-ready"},location.origin);</script></body></html>',
  }));
  await context.route('**/api/agency-email-addresses', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ organisationId: 'frontend-proof-org', addresses: [] }),
  }));
  /** @type {Array<{ title: string; key: string | undefined; organisation: string | undefined; sources?: Array<{type: string; id: string; parentId: string}> }>} */
  const capturedTodos = [];
  let failNextTodoCapture = false;
  let holdNextTodoCapture = false;
  /** @type {() => void} */
  let releaseTodoCapture = () => {};
  await context.route('**/office-todo/tasks', async route => {
    const request = route.request();
    const body = request.postDataJSON();
    capturedTodos.push({ title: body.title, key: request.headers()['idempotency-key'], organisation: request.headers()['x-office-organisation'], ...(body.sources ? { sources: body.sources } : {}) });
    if (holdNextTodoCapture) { holdNextTodoCapture = false; await new Promise(resolve => { releaseTodoCapture = () => { resolve(undefined); }; }); }
    if (failNextTodoCapture) { failNextTodoCapture = false; return route.abort('failed').catch(() => undefined); }
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ task: { id: 'fixture-task' } }) });
  });
  /** @type {Array<string | null>} */
  const historyPages = [];
  if (process.env.DSH_VERIFY_TODO_HISTORY === '1') await context.route('**/office-todo/messages?*', async route => {
    const url = new URL(route.request().url());
    historyPages.push(url.searchParams.get('before'));
    const response = await fetch(`http://127.0.0.1:${lifecycle.fixturePort}/fixture/todo-messages${url.search}`);
    await route.fulfill({ status: response.status, contentType: 'application/json', body: await response.text() });
  });

  await page.goto(runtimeBase, { waitUntil: 'domcontentloaded' });
  await page.getByRole('treeitem').filter({ hasText: 'My workspace' }).waitFor({ state: 'visible' });
  const accountFrame = page.locator('iframe.dsh-office-account-panel:visible');
  await accountFrame.waitFor({ state: 'visible' }).catch(async error => {
    throw new Error(`The initial account destination did not open: ${error instanceof Error ? error.message : String(error)}\n${(await page.locator('body').innerText()).slice(0, 4_000)}\nConsole: ${consoleMessages.join(' | ')}\nRequests: ${JSON.stringify(browserRequests.slice(-30))}`);
  });
  const accountFrameSource = await accountFrame.getAttribute('src');
  assert(accountFrameSource, 'The account destination panel had no source URL');
  const accountFrameURL = new URL(accountFrameSource);
  assert.equal(accountFrameURL.hash, '#work/files', 'The account launch lost its exact subordinate destination');
  await accountFrame.contentFrame().getByText('#work/files', { exact: true }).waitFor({ state: 'visible' });
  assert.ok(launchReads >= 2, 'The workspace did not recheck the launch under its consumption lock');
  assert.equal(launchAcknowledged, true, 'The workspace did not acknowledge the applied account launch');
  await waitFor('native first-use baseline session', () => browserRequests.some(request => request.method === 'POST' && request.path === '/api/session/create'));
  assert.equal(browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length, 1,
    'The static account launch created an additional native conversation');
  assert.equal(browserRequests.filter(request => request.method === 'POST' && request.path.endsWith('/messages')).length, 0,
    'The static account launch made a model request');

  // The smoke bridge serves the native shell directly, without the gateway's
  // HTML rewriter. Load the same Paper assets that production injects.
  await page.addStyleTag({ path: resolve('apps/frontend/public/paper-tokens.css') });
  await page.addStyleTag({ path: resolve('apps/frontend/public/office-theme.css') });
  if (valuationIntakeOnly) {
    await verifyValuationIntakeResume(page, browserRequests, lifecycle.fixturePort, 'My workspace');
    assert.deepEqual(pageErrors, [], `Valuation intake page errors: ${pageErrors.join(' | ')}`);
    const moduleErrors = consoleMessages.filter(message => /(?:jsx-runtime|invalid hook|react|module not found|cannot find module|referenceerror|typeerror)/iu.test(message));
    assert.deepEqual(moduleErrors, [], `Valuation intake React/module errors: ${moduleErrors.join(' | ')}`);
    console.log(JSON.stringify({ passed: true, valuationIntakeResume: true, pageErrors }));
    return { done: true };
  }
  if (valuationRegisterOnly) {
    await verifyValuationRegister(page, browserRequests, lifecycle.fixturePort, 'My workspace');
    assert.deepEqual(pageErrors, [], `Valuation register page errors: ${pageErrors.join(' | ')}`);
    console.log(JSON.stringify({ passed: true, valuationPriceRegisterSearch: true, valuationEircodeWebFallback: true }));
    return { done: true };
  }
  if (helpOnly) {
    await verifyOfficeHelp(page);
    assert.deepEqual(pageErrors, [], `Help workspace page errors: ${pageErrors.join(' | ')}`);
    return { done: true };
  }
  const screenshotDirectory = process.env.DSH_SIDEBAR_SCREENSHOT_DIR;
  if (mobileOnly) {
    await verifyMobileShell(page, screenshotDirectory);
    assert.deepEqual(pageErrors, []);
    console.log(JSON.stringify({ passed: true, browser: webkitBrowser ? 'webkit' : 'chromium', mobileOnly: true, pageErrors }));
    return { done: true };
  }
  const sidebarFooter = page.locator('[data-slot="sidebar.footer.action"]');
  assert.equal(await sidebarFooter.getByRole('button', { name: 'Add to-do', exact: true }).count(), 0);
  // Mobile More uses this same event, and its menu wiring is exercised below.
  const openPlainTodoCapture = () => page.evaluate(() => globalThis.dispatchEvent(new Event('dsh-office:open-todo-capture')));
  await openPlainTodoCapture();
  const captureDialog = page.getByRole('dialog', { name: 'Add to To-Do' });
  await captureDialog.waitFor({ state: 'visible' });
  const captureInput = captureDialog.getByRole('textbox', { name: 'To-do' });
  await captureInput.fill('Call the vendor');
  const captureScreenshots = process.env.DSH_TODO_SCREENSHOT_DIR;
  if (captureScreenshots) {
    await mkdir(captureScreenshots, { recursive: true });
    await page.screenshot({ path: resolve(captureScreenshots, 'todo-capture-desktop.png'), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const modalGeometry = await captureDialog.evaluate(element => ({ left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right, width: globalThis.innerWidth }));
  assert.ok(modalGeometry.left >= 0 && modalGeometry.right <= modalGeometry.width, `To-Do modal overflows mobile viewport: ${JSON.stringify(modalGeometry)}`);
  if (captureScreenshots) await page.screenshot({ path: resolve(captureScreenshots, 'todo-capture-mobile.png'), animations: 'disabled' });
  holdNextTodoCapture = true;
  await captureDialog.getByRole('button', { name: 'Add to-do', exact: true }).click();
  await waitFor('held plain capture', () => capturedTodos.length === 1);
  assert.equal(await captureInput.isDisabled(), true, 'The capture title remained editable during a pending successful request');
  releaseTodoCapture();
  await captureDialog.waitFor({ state: 'hidden' });
  assert.equal(capturedTodos.length, 1, 'To-Do capture did not submit exactly once');
  assert.equal(capturedTodos[0]?.title, 'Call the vendor');
  assert.equal(capturedTodos[0]?.organisation, 'frontend-proof-org');
  assert.match(capturedTodos[0]?.key ?? '', /^[0-9a-f-]{36}$/u, 'To-Do capture did not include an idempotency key');
  await page.setViewportSize({ width: 1440, height: 960 });
  const messageCapture = { title: 'You: Call the seller', source: { type: 'message', id: '42', parentId: 'conversation-one' } };
  await page.evaluate(input => globalThis.dispatchEvent(new globalThis.CustomEvent('dsh-office:open-todo-capture', { detail: input })), messageCapture);
  await captureDialog.waitFor({ state: 'visible' });
  await captureDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await openPlainTodoCapture();
  await captureDialog.waitFor({ state: 'visible' });
  assert.equal(await captureInput.inputValue(), '', 'A generic capture inherited the cancelled message title');
  assert.equal(await captureDialog.getByText('Linked to the selected conversation message.').count(), 0, 'A generic capture retained the cancelled message source');
  await captureInput.fill('A separate to-do');
  await captureDialog.getByRole('button', { name: 'Add to-do', exact: true }).click();
  await captureDialog.waitFor({ state: 'hidden' });
  assert.equal(capturedTodos[1]?.title, 'A separate to-do');
  assert.equal(capturedTodos[1]?.sources, undefined, 'A generic task acquired a previous message source');
  await page.evaluate(input => globalThis.dispatchEvent(new globalThis.CustomEvent('dsh-office:open-todo-capture', { detail: input })), messageCapture);
  await captureDialog.waitFor({ state: 'visible' });
  await captureInput.fill('Follow up on the seller message');
  failNextTodoCapture = true;
  holdNextTodoCapture = true;
  await captureDialog.getByRole('button', { name: 'Add to-do', exact: true }).click();
  await waitFor('held message capture', () => capturedTodos.length === 3);
  assert.equal(await captureInput.isDisabled(), true, 'The capture title remained editable while its request was pending');
  assert.equal(await captureDialog.getByRole('button', { name: 'Cancel', exact: true }).isDisabled(), true, 'The capture could be cancelled while its request was pending');
  releaseTodoCapture();
  await captureDialog.getByRole('alert').waitFor({ state: 'visible' });
  await captureDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.evaluate(input => globalThis.dispatchEvent(new globalThis.CustomEvent('dsh-office:open-todo-capture', { detail: input })), messageCapture);
  await captureDialog.waitFor({ state: 'visible' });
  assert.equal(await captureInput.inputValue(), 'Follow up on the seller message', 'Reopening a message discarded the uncertain draft');
  await page.evaluate(() => {
    const original = Date.now; const stamp = original();
    Object.defineProperty(globalThis, '__todoCaptureTestClock', { configurable: true, value: {
      expired: () => { Date.now = () => stamp + 30 * 24 * 60 * 60 * 1000; },
      backwards: () => { Date.now = () => stamp - 5000; },
      valid: () => { Date.now = () => stamp + 27 * 24 * 60 * 60 * 1000; },
      restore: () => { Date.now = original; },
    } });
    Reflect.get(globalThis, '__todoCaptureTestClock').backwards();
  });
  await captureDialog.getByRole('button', { name: 'Retry same to-do', exact: true }).click();
  await captureDialog.getByRole('alert').waitFor({ state: 'visible' });
  assert.equal(capturedTodos.length, 3, 'A capture was retried after the clock moved backwards');
  await page.evaluate(() => { Reflect.get(globalThis, '__todoCaptureTestClock').valid(); });
  await captureDialog.getByRole('button', { name: 'Retry same to-do', exact: true }).click();
  await waitFor('valid uncertain capture retry', () => capturedTodos.length === 4);
  await captureDialog.waitFor({ state: 'hidden' });
  await page.evaluate(() => { Reflect.get(globalThis, '__todoCaptureTestClock').restore(); Reflect.deleteProperty(globalThis, '__todoCaptureTestClock'); });
  assert.deepEqual(capturedTodos[2], capturedTodos[3], 'An uncertain message capture retry changed its request identity or payload');
  assert.deepEqual(capturedTodos[3]?.sources, [messageCapture.source]);
  await page.evaluate(input => globalThis.dispatchEvent(new globalThis.CustomEvent('dsh-office:open-todo-capture', { detail: input })), messageCapture);
  await captureDialog.waitFor({ state: 'visible' });
  await captureInput.fill('A request whose outcome is unknown');
  failNextTodoCapture = true;
  await captureDialog.getByRole('button', { name: 'Add to-do', exact: true }).click();
  await captureDialog.getByRole('alert').waitFor({ state: 'visible' });
  assert.equal(await captureInput.isDisabled(), true, 'An uncertain request allowed its title to change');
  await captureDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await openPlainTodoCapture();
  await captureDialog.waitFor({ state: 'visible' });
  assert.equal(await captureInput.inputValue(), 'A request whose outcome is unknown', 'A new capture silently discarded an uncertain request');
  assert.equal(await captureInput.isDisabled(), true, 'Reopening allowed an uncertain request to change');
  await captureDialog.getByText(/may already have been saved/u).waitFor({ state: 'visible' });
  assert.equal(capturedTodos.length, 5, 'Reopening an uncertain capture sent a new request');
  await page.evaluate(() => {
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const key = sessionStorage.key(index);
      if (!key?.startsWith('dsh.todo.create.v1.')) continue;
      const raw = sessionStorage.getItem(key);
      if (raw === null) continue;
      const value = JSON.parse(raw); value.leaseUntil = Date.now() - 1;
      sessionStorage.setItem(key, JSON.stringify(value));
    }
  });
  await captureDialog.getByRole('button', { name: 'Discard pending request', exact: true }).click();
  assert.equal(await captureInput.inputValue(), '', 'Discard did not open the requested plain capture');
  assert.equal(await captureInput.isDisabled(), false, 'Discard did not enable the new capture');
  assert.equal(await captureDialog.getByText('Linked to the selected conversation message.').count(), 0, 'Discard retained the previous message source');
  await captureInput.fill('A reviewed new to-do');
  await captureDialog.getByRole('button', { name: 'Add to-do', exact: true }).click();
  await captureDialog.waitFor({ state: 'hidden' });
  assert.equal(capturedTodos[5]?.title, 'A reviewed new to-do');
  assert.equal(capturedTodos[5]?.sources, undefined);
  assert.notEqual(capturedTodos[4]?.key, capturedTodos[5]?.key, 'Discard did not create a new request identity');
  await page.evaluate(input => globalThis.dispatchEvent(new globalThis.CustomEvent('dsh-office:open-todo-capture', { detail: input })), messageCapture);
  await captureDialog.waitFor({ state: 'visible' });
  await captureInput.fill('A request with a delayed response');
  await page.evaluate(() => {
    const original = globalThis.AbortSignal.timeout; const timeout = new globalThis.AbortController();
    Object.defineProperty(globalThis, '__todoCaptureTestTimeout', { configurable: true, value: {
      fire: () => { timeout.abort(new globalThis.DOMException('Timed out', 'TimeoutError')); },
      restore: () => { globalThis.AbortSignal.timeout = original; },
    } });
    globalThis.AbortSignal.timeout = () => timeout.signal;
  });
  holdNextTodoCapture = true; failNextTodoCapture = true;
  await captureDialog.getByRole('button', { name: 'Add to-do', exact: true }).click();
  await waitFor('held timeout capture', () => capturedTodos.length === 7);
  await page.evaluate(() => { Reflect.get(globalThis, '__todoCaptureTestTimeout').fire(); });
  await captureDialog.getByRole('alert').getByText(/could not be confirmed/u).waitFor({ state: 'visible' });
  assert.equal(await captureInput.isDisabled(), true, 'A timed-out capture allowed the uncertain title to change');
  releaseTodoCapture();
  await waitFor('timed-out fixture request released', () => !failNextTodoCapture);
  await page.evaluate(() => { Reflect.get(globalThis, '__todoCaptureTestTimeout').restore(); Reflect.deleteProperty(globalThis, '__todoCaptureTestTimeout'); });
  await page.evaluate(() => {
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const key = sessionStorage.key(index);
      if (!key?.startsWith('dsh.todo.create.v1.')) continue;
      const raw = sessionStorage.getItem(key);
      if (raw === null) continue;
      const value = JSON.parse(raw); value.leaseUntil = Date.now() - 1;
      sessionStorage.setItem(key, JSON.stringify(value));
    }
  });
  await captureDialog.getByRole('button', { name: 'Retry same to-do', exact: true }).click();
  await captureDialog.waitFor({ state: 'hidden' });
  assert.deepEqual(capturedTodos[6], capturedTodos[7], 'A timed-out capture retry changed its request identity or payload');
  assert.equal(await page.getByRole('navigation', { name: 'Global panels' }).getByRole('button', { name: 'Settings', exact: true }).count(), 0,
    'Settings must only be available through the account menu');
  const firstTab = await accountFrame.elementHandle();
  assert(firstTab, 'The first Office tab was not attached');
  const firstTabDocument = await firstTab.contentFrame();
  assert(firstTabDocument, 'The first Office tab had no document');
  await firstTabDocument.evaluate(() => {
    globalThis.document.documentElement.dataset.retentionProof = 'original-document';
    const input = globalThis.document.createElement('input');
    input.id = 'tab-draft-proof'; input.value = 'Unfinished tab input';
    globalThis.document.body.append(input);
    globalThis.document.body.style.minHeight = '3000px';
    globalThis.scrollTo(0, 500);
  });
  const firstTabScroll = await firstTabDocument.evaluate(() => globalThis.scrollY);
  const calendarButton = page.getByRole('navigation', { name: 'Global panels' }).getByRole('button', { name: 'Calendar', exact: true });
  const urlBeforePrefetch = page.url();
  await calendarButton.hover();
  const warmCalendar = page.locator('iframe.dsh-office-account-panel[data-office-section="calendar"]');
  await warmCalendar.waitFor({ state: 'attached' });
  await warmCalendar.contentFrame().locator('h1').waitFor({ state: 'attached' });
  assert.equal(await warmCalendar.isVisible(), false, 'Hover selected the prefetched tab');
  assert.equal(page.url(), urlBeforePrefetch, 'Hover changed workspace history');
  const calendarLoadsBeforeSelection = browserRequests.filter(request => request.path === '/office-panel').length;
  await page.getByRole('navigation', { name: 'Global panels' }).getByRole('button', { name: 'Calendar', exact: true }).click();
  await waitFor('private calendar panel navigation', async () => {
    const src = await page.locator('iframe.dsh-office-account-panel:visible').getAttribute('src');
    return src && new URL(src).hash === '#calendar';
  });
  await waitFor('calendar screen in workspace URL', () => new URL(page.url()).searchParams.get('screen') === 'calendar');
  assert.equal(browserRequests.filter(request => request.path === '/office-panel').length, calendarLoadsBeforeSelection,
    'Selecting a warm tab reloaded its document');
  await page.goBack();
  await firstTab.waitForElementState('visible');
  assert.equal(await firstTabDocument.evaluate(() => globalThis.document.documentElement.dataset.retentionProof), 'original-document',
    'Returning to an Office tab replaced its document');
  assert.equal(await firstTabDocument.locator('#tab-draft-proof').inputValue(), 'Unfinished tab input');
  assert.equal(await firstTabDocument.evaluate(() => globalThis.scrollY), firstTabScroll, 'Returning reset the tab scroll position');
  await page.goForward();
  await warmCalendar.waitFor({ state: 'visible' });
  console.log('Office navigation: hover prefetch, document reuse, input and scroll retention passed.');
  const createsBeforeCalendarReload = browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitFor('calendar restored after refresh', async () => {
    const src = await page.locator('iframe.dsh-office-account-panel:visible').getAttribute('src');
    return src && new URL(src).hash === '#calendar';
  });
  assert.equal(new URL(page.url()).searchParams.get('screen'), 'calendar');
  // Harness reserves one empty, unretained composer session during startup.
  // Restoring an Office screen must not create anything beyond that baseline.
  assert.ok(browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length <= createsBeforeCalendarReload + 1,
    'Refreshing an account screen created conversations beyond the native bootstrap');
  assert.equal(browserRequests.filter(request => request.method === 'POST' && request.path.endsWith('/messages')).length, 0,
    'Refreshing an account screen made a model request');
  await page.addStyleTag({ path: resolve('apps/frontend/public/paper-tokens.css') });
  await page.addStyleTag({ path: resolve('apps/frontend/public/office-theme.css') });
  await page.getByRole('button', { name: 'People', exact: true }).click();
  await waitFor('People panel before nested navigation', async () => {
    const src = await accountFrame.getAttribute('src');
    return src && new URL(src).hash === '#people';
  });
  await accountFrame.contentFrame().locator('body').evaluate(() => {
    globalThis.parent.postMessage({ type: 'dsh-office:destination', value: 'people', destination: '#people/frontend-proof-org/person-1' }, globalThis.location.origin);
  });
  await waitFor('nested People screen in workspace URL', () => new URL(page.url()).searchParams.get('screen') === 'people/frontend-proof-org/person-1');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitFor('nested People screen restored after refresh', async () => {
    const src = await page.locator('iframe.dsh-office-account-panel:visible').getAttribute('src');
    return src && new URL(src).hash === '#people/frontend-proof-org/person-1';
  });
  await page.addStyleTag({ path: resolve('apps/frontend/public/paper-tokens.css') });
  await page.addStyleTag({ path: resolve('apps/frontend/public/office-theme.css') });
  await page.getByRole('button', { name: 'Calendar', exact: true }).click();
  await waitFor('calendar screen before account menu proof', () => new URL(page.url()).searchParams.get('screen') === 'calendar');
  await accountFrame.contentFrame().locator('body').evaluate(() => {
    globalThis.parent.postMessage({ type: 'dsh-office:destination', value: 'calendar', destination: '#calendar/week/2026-11-13' }, globalThis.location.origin);
  });
  await waitFor('calendar view and date in workspace URL', () => new URL(page.url()).searchParams.get('screen') === 'calendar/week/2026-11-13');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitFor('calendar view and date restored after refresh', async () => {
    const src = await accountFrame.getAttribute('src');
    return src && new URL(src).hash === '#calendar/week/2026-11-13';
  });
  await page.addStyleTag({ path: resolve('apps/frontend/public/paper-tokens.css') });
  await page.addStyleTag({ path: resolve('apps/frontend/public/office-theme.css') });
  const accountSettings = page.getByRole('button', { name: 'Frontend verifier, account menu', exact: true });
  await accountSettings.waitFor({ state: 'visible' });
  await accountSettings.click();
  assert.equal(await page.getByRole('dialog', { name: 'Account', exact: true }).count(), 0,
    'The account control opened a centred dialog');
  const accountMenu = page.getByRole('menu', { name: 'Account', exact: true });
  await accountMenu.waitFor({ state: 'visible' });
  await waitFor('account menu native toggle state', async () => await accountSettings.getAttribute('aria-expanded') === 'true');
  assert.equal(await accountMenu.getByText('verifier@example.test', { exact: true }).count(), 1, 'The account menu did not show the current identity');
  const menuBounds = await accountMenu.boundingBox();
  const avatarBounds = await accountSettings.boundingBox();
  assert(menuBounds && avatarBounds && menuBounds.y + menuBounds.height <= avatarBounds.y + 1, 'The account menu was not anchored above the avatar');
  assert.equal(await accountSettings.getAttribute('aria-expanded'), 'true', 'The account menu did not expose its open state');
  if (screenshotDirectory) {
    await mkdir(screenshotDirectory, { recursive: true });
    await page.screenshot({ path: resolve(screenshotDirectory, 'account-menu-light.png') });
    await page.evaluate(() => { const appearance = /** @type {typeof globalThis & { officeAppearance?: { setPreference(value: string): void } }} */ (globalThis).officeAppearance; if (appearance) appearance.setPreference('dark'); else globalThis.document.documentElement.dataset.appearance = 'dark'; });
    await page.screenshot({ path: resolve(screenshotDirectory, 'account-menu-dark.png') });
    await page.evaluate(() => { const appearance = /** @type {typeof globalThis & { officeAppearance?: { setPreference(value: string): void } }} */ (globalThis).officeAppearance; if (appearance) appearance.setPreference('light'); else globalThis.document.documentElement.dataset.appearance = 'light'; });
  }
  await page.keyboard.press('ArrowDown');
  assert.equal(await accountMenu.getByRole('menuitem', { name: 'Sign out' }).evaluate(element => globalThis.document.activeElement === element), true, 'Arrow keys did not move through the account menu');
  await page.keyboard.press('Escape');
  await accountMenu.waitFor({ state: 'hidden' });
  await waitFor('account menu accessibility state after Escape', async () => await accountSettings.getAttribute('aria-expanded') === 'false');
  await accountSettings.click();
  await accountMenu.getByRole('menuitem', { name: 'Account settings' }).click();
  await waitFor('direct account settings navigation', async () => {
    const src = await page.locator('iframe.dsh-office-account-panel:visible').getAttribute('src');
    return src && new URL(src).hash === '#settings';
  });
  await waitFor('settings screen in workspace URL', () => new URL(page.url()).searchParams.get('screen') === 'settings');
  await page.goBack();
  await waitFor('browser Back restores Calendar', async () => {
    const src = await page.locator('iframe.dsh-office-account-panel:visible').getAttribute('src');
    return src && new URL(src).hash === '#calendar/week/2026-11-13' && new URL(page.url()).searchParams.get('screen') === 'calendar/week/2026-11-13';
  });
  await page.goForward();
  await waitFor('browser Forward restores Settings', async () => {
    const src = await page.locator('iframe.dsh-office-account-panel:visible').getAttribute('src');
    return src && new URL(src).hash === '#settings' && new URL(page.url()).searchParams.get('screen') === 'settings';
  });
  await page.evaluate(() => { globalThis.addEventListener('message', event => { if (event.data?.type === 'test:signout-request') globalThis.document.documentElement.dataset.signoutRequest = 'received'; }); });
  await accountSettings.click();
  await accountMenu.getByRole('menuitem', { name: 'Sign out' }).click();
  await waitFor('account sign-out request', () => page.evaluate(() => globalThis.document.documentElement.dataset.signoutRequest === 'received'));

  await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
  // Harness keeps the expanded controls alive during its collapse animation.
  const rail = page.locator('[data-sidebar-toggle]').locator('xpath=../..');
  await rail.locator('[data-sidebar-scrollport]').waitFor({ state: 'detached' });
  const railBounds = await rail.boundingBox();
  const help = sidebarFooter.getByRole('button', { name: 'Help', exact: true });
  const helpBounds = await help.boundingBox();
  assert(railBounds && helpBounds && helpBounds.x >= railBounds.x && helpBounds.x + helpBounds.width <= railBounds.x + railBounds.width,
    'Collapsed sidebar clips the Help action');
  assert.equal(await help.textContent(), '', 'Collapsed sidebar shows the full Help label');
  assert.equal(await sidebarFooter.getByRole('button', { name: 'Add to-do', exact: true }).count(), 0);
  const peopleButton = page.getByRole('button', { name: 'People', exact: true });
  /** @param {string} foreground @param {string} background */
  const contrast = (foreground, background) => {
    /** @param {string} colour */
    const luminance = colour => {
      const channels = colour.match(/[\d.]+/gu)?.slice(0, 3).map(Number);
      assert.equal(channels?.length, 3, `Unsupported tooltip colour: ${colour}`);
      const linear = channels.map(value => {
        const component = value / 255;
        return component <= 0.04045 ? component / 12.92 : ((component + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    };
    const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return (values[0] + 0.05) / (values[1] + 0.05);
  };
  for (const appearance of ['dark', 'light']) {
    await page.evaluate(value => {
      const officeAppearance = /** @type {typeof globalThis & { officeAppearance?: { setPreference(value: string): void } }} */ (globalThis).officeAppearance;
      if (officeAppearance) officeAppearance.setPreference(value);
      else globalThis.document.documentElement.dataset.appearance = value;
    }, appearance);
    await peopleButton.hover();
    const tooltip = page.getByRole('tooltip').filter({ hasText: 'People' });
    await tooltip.waitFor({ state: 'visible', timeout: 5_000 });
    const colours = await tooltip.evaluate(element => {
      const style = globalThis.getComputedStyle(element);
      return { foreground: style.color, background: style.backgroundColor };
    });
    assert.ok(contrast(colours.foreground, colours.background) >= 4.5,
      `${appearance} sidebar tooltip has insufficient contrast: ${JSON.stringify(colours)}`);
    if (screenshotDirectory) {
      const bounds = await tooltip.boundingBox();
      assert.ok(bounds, 'The visible sidebar tooltip has no bounds');
      await page.screenshot({
        path: resolve(screenshotDirectory, `sidebar-tooltip-${appearance}.png`),
        clip: { x: 0, y: Math.max(0, Math.floor(bounds.y - 40)), width: 280, height: 100 },
      });
    }
    await page.mouse.move(800, 100);
    await tooltip.waitFor({ state: 'hidden' });
  }
  await accountSettings.click();
  assert.equal(await page.getByRole('dialog', { name: 'Account', exact: true }).count(), 0,
    'The collapsed account control opened a centred dialog');
  await accountMenu.waitFor({ state: 'visible' });
  const compactMenuBounds = await accountMenu.boundingBox();
  const compactAvatarBounds = await accountSettings.boundingBox();
  assert(compactMenuBounds && compactAvatarBounds && compactMenuBounds.y + compactMenuBounds.height <= compactAvatarBounds.y + 1,
    'The compact account menu was not anchored above the avatar');
  if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'account-menu-compact.png') });
  await accountMenu.getByRole('menuitem', { name: 'Account settings' }).click();
  await waitFor('collapsed account settings navigation', async () => {
    const src = await page.locator('iframe.dsh-office-account-panel:visible').getAttribute('src');
    return src && new URL(src).hash === '#settings';
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  assert.equal(await page.locator('[data-center-col] [data-global-panel]').evaluate(element => globalThis.getComputedStyle(element).paddingTop), '0px',
    'Embedded pages reserve an empty row above their own mobile header');
  if (agencyShellEnabled) {
    const topbar = page.locator('.dsh-mobile-topbar');
    const nav = page.getByRole('navigation', { name: 'Primary', exact: true });
    await topbar.waitFor({ state: 'visible' });
    await nav.waitFor({ state: 'visible' });
    const [topbarBounds, panelBounds, navBounds, newChatBounds] = await Promise.all([
      topbar.boundingBox(), page.locator('[data-center-col] [data-global-panel]').boundingBox(), nav.boundingBox(),
      topbar.getByRole('button', { name: 'New chat', exact: true }).boundingBox(),
    ]);
    assert(topbarBounds && panelBounds && navBounds && newChatBounds
      && Math.abs(topbarBounds.y + topbarBounds.height - panelBounds.y) <= 1
      && Math.abs(panelBounds.y + panelBounds.height - navBounds.y) <= 1
      && newChatBounds.height >= 44,
    `Mobile shell geometry differs: ${JSON.stringify({ topbarBounds, panelBounds, navBounds, newChatBounds })}`);
    assert.deepEqual(await nav.getByRole('button').allTextContents(), ['Today', 'Properties', 'People', 'More']);
    await nav.getByRole('button', { name: 'More', exact: true }).click();
    const more = page.getByRole('menu', { name: 'More', exact: true });
    await more.waitFor({ state: 'visible' });
    assert.deepEqual(await more.getByRole('menuitem').allTextContents(), ['Add to-do', 'Calendar', 'To-Do', 'Email', 'Scheduled tasks', 'Help', 'Account settings']);
    if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'mobile-shell.png') });
    await more.getByRole('menuitem', { name: 'Add to-do', exact: true }).click();
    await more.waitFor({ state: 'hidden' });
    await captureDialog.waitFor({ state: 'visible' });
    await captureInput.fill('A mobile follow-up');
    if (captureScreenshots) await page.screenshot({ path: resolve(captureScreenshots, 'todo-capture-agency-mobile.png'), animations: 'disabled' });
    await captureDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await captureDialog.waitFor({ state: 'hidden' });
    assert.equal(capturedTodos.length, 8, 'Cancelling mobile capture sent a task');
  } else {
    if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'account-menu-mobile-before.png') });
    const mobileAvatar = await accountSettings.count() ? await accountSettings.boundingBox() : null;
    if (!mobileAvatar || mobileAvatar.x + mobileAvatar.width <= 0 || mobileAvatar.x >= 390) {
      await page.locator('[data-sidebar-opener]').first().click();
      await accountSettings.waitFor({ state: 'visible' });
    }
    await waitFor('closed account menu before mobile test', async () => await accountSettings.getAttribute('aria-expanded') === 'false', 5_000);
    await accountSettings.click();
    await accountMenu.waitFor({ state: 'visible' });
    const mobileMenuBounds = await accountMenu.boundingBox();
    assert(mobileMenuBounds && mobileMenuBounds.x >= 0 && mobileMenuBounds.x + mobileMenuBounds.width <= 390 && mobileMenuBounds.y >= 0,
      'The account menu overflows the mobile viewport');
    if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'account-menu-mobile.png') });
    await page.keyboard.press('Escape');
    await accountMenu.waitFor({ state: 'hidden' });
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();

  await page.getByRole('button', { name: 'Email', exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Email', exact: true }).click();
  const emailRegion = page.getByRole('region', { name: 'Email', exact: true });
  await emailRegion.waitFor({ state: 'visible' });
  const emailFolder = emailRegion.getByRole('combobox', { name: 'Folder', exact: true });
  await emailFolder.waitFor({ state: 'visible' });
  assert.deepEqual(await emailFolder.locator('option').allTextContents(), ['INBOX', 'Sent', 'Starred', 'Archive', 'All', 'Local drafts']);
  await emailRegion.getByRole('button', { name: 'Compose', exact: true }).waitFor({ state: 'visible' });
  if (agencyShellEnabled) {
    await verifyAgencyMobileShellHeader(
      page,
      page.locator('.dsh-mobile-topbar').getByRole('heading', { name: 'Email', exact: true }),
    );
  }

  // Email shares the native workspace's selected appearance, even when it
  // differs from the operating system preference.
  const emailScreenshots = process.env.DSH_EMAIL_SCREENSHOT_DIR;
  if (emailScreenshots) await mkdir(emailScreenshots, { recursive: true });
  for (const appearance of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: appearance === 'light' ? 'dark' : 'light', reducedMotion: 'reduce' });
    await page.evaluate(value => {
      const officeAppearance = /** @type {typeof globalThis & { officeAppearance?: { setPreference(value: string): void } }} */ (globalThis).officeAppearance;
      if (officeAppearance) officeAppearance.setPreference(value);
      else globalThis.document.documentElement.dataset.appearance = value;
    }, appearance);
    const colours = await page.locator('.email-page').evaluate(element => {
      const body = globalThis.getComputedStyle(globalThis.document.body);
      const section = globalThis.getComputedStyle(element);
      return { background: section.backgroundColor, workspace: body.backgroundColor, text: section.color, workspaceText: body.color };
    });
    assert.equal(colours.background, colours.workspace, `${appearance} Email background does not match the workspace`);
    assert.equal(colours.text, colours.workspaceText, `${appearance} Email text does not match the workspace`);
    if (emailScreenshots) await page.screenshot({ path: resolve(emailScreenshots, `email-${appearance}.png`) });
  }
  if (emailScreenshots) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: resolve(emailScreenshots, 'email-mobile-dark.png') });
    await page.setViewportSize({ width: 1440, height: 960 });
  }
  await page.emulateMedia({ colorScheme: null, reducedMotion: null });
  await page.evaluate(() => {
    const officeAppearance = /** @type {typeof globalThis & { officeAppearance?: { setPreference(value: string): void } }} */ (globalThis).officeAppearance;
    if (officeAppearance) officeAppearance.setPreference('light');
    else globalThis.document.documentElement.dataset.appearance = 'light';
  });

  const accounts = await emailAction(page, 'mailbox', { action: 'accounts' });
  assert.equal(accounts.defaultAccount, 'Estate agency demo');
  assert.ok(Array.isArray(accounts.accounts) && accounts.accounts.length === 1);
  const account = accounts.defaultAccount;
  const folders = await emailAction(page, 'mailbox', { action: 'folders', account });
  assert.ok(Array.isArray(folders.folders) && folders.folders.length > 0);
  const folder = folders.folders.find(item => item.specialUse === '\\Inbox')?.path ?? folders.folders[0].path;
  const mailbox = await emailAction(page, 'mailbox', { action: 'list', account, folder, limit: 20, offset: 0 });
  assert.ok(Array.isArray(mailbox.messages) && mailbox.messages.length > 0, 'The demo mailbox returned no messages');
  const message = await emailAction(page, 'mailbox', { action: 'read', account, folder, uid: mailbox.messages[0].uid });
  assert.equal(message.subject, mailbox.messages[0].subject);
  await page.getByRole('button', { name: new RegExp(mailbox.messages[0].subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first().click();
  await page.getByRole('heading', { name: message.subject, exact: true }).waitFor({ state: 'visible' });

  /** @type {Record<string, any> | undefined} */
  let draft;
  /** @type {Record<string, any> | undefined} */
  let copiedDraft;
  /** @type {Record<string, any> | undefined} */
  let replyDraft;
  try {
    draft = await emailAction(page, 'drafts', {
      action: 'create',
      account,
      to: 'frontend-proof@example.com',
      cc: '',
      subject: 'Frontend workspace verification draft',
      text: 'This local draft is reviewed and deleted without sending.',
    });
    assert(draft);
    assert.equal(draft.state, 'draft');
    const priorDraftIds = new Set((await emailAction(page, 'drafts', { action: 'list' })).drafts.map((/** @type {Record<string, any>} */ item) => item.id));
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    replyDraft = await waitFor('reply draft', async () => (await emailAction(page, 'drafts', { action: 'list' })).drafts.find((/** @type {Record<string, any>} */ item) => !priorDraftIds.has(item.id)));
    await page.getByRole('button', { name: 'Refresh drafts', exact: true }).click();
    const draftRow = page.getByRole('button', { name: draft.subject, exact: false });
    await draftRow.waitFor({ state: 'visible' });
    await draftRow.click();
    const draftEditor = page.locator('section[aria-label="Draft editor"]');
    const expectedDraftSubject = draft.subject;
    await draftEditor.getByLabel('Subject', { exact: true }).waitFor({ state: 'visible' });
    await waitFor('selected draft subject', async () => (await draftEditor.getByLabel('Subject', { exact: true }).inputValue()) === expectedDraftSubject);
    if (emailScreenshots) {
      await page.evaluate(() => {
        const officeAppearance = /** @type {typeof globalThis & { officeAppearance?: { setPreference(value: string): void } }} */ (globalThis).officeAppearance;
        if (officeAppearance) officeAppearance.setPreference('dark');
        else globalThis.document.documentElement.dataset.appearance = 'dark';
      });
      await page.screenshot({ path: resolve(emailScreenshots, 'email-draft-dark.png'), animations: 'disabled' });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);
      const mobileOverflow = await page.locator('.email-page').evaluate(element => ({
        width: element.clientWidth, scrollWidth: element.scrollWidth, right: element.getBoundingClientRect().right, viewport: globalThis.innerWidth,
        overflowing: [...element.querySelectorAll('*')].filter(child => child.getBoundingClientRect().right > element.getBoundingClientRect().right + 1)
          .slice(0, 8).map(child => ({ tag: child.tagName, className: child.className, width: child.getBoundingClientRect().width })),
      }));
      assert.ok(mobileOverflow.scrollWidth <= mobileOverflow.width + 1 && mobileOverflow.right <= mobileOverflow.viewport + 1, `Email draft overflows on mobile: ${JSON.stringify(mobileOverflow)}`);
      await page.screenshot({ path: resolve(emailScreenshots, 'email-draft-mobile-dark.png'), animations: 'disabled' });
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.evaluate(() => {
        const officeAppearance = /** @type {typeof globalThis & { officeAppearance?: { setPreference(value: string): void } }} */ (globalThis).officeAppearance;
        if (officeAppearance) officeAppearance.setPreference('light');
        else globalThis.document.documentElement.dataset.appearance = 'light';
      });
    }

    const emailFileInput = draftEditor.locator('input[type="file"]');
    await emailFileInput.setInputFiles(uploadFixture);
    const draftWithAttachment = await waitFor('Email draft attachment metadata', async () => {
      const value = await emailAction(page, 'drafts', { action: 'get', id: draft?.id });
      return value.attachments.length === 1 ? value : undefined;
    });
    assert.equal(draftWithAttachment.attachments[0].filename, 'frontend-proof.txt');
    const uploadedFixtureBytes = await readFile(uploadFixture);
    const binaryUpload = await waitFor('binary Email draft upload request', () => emailAttachmentUploads[0]);
    assert.deepEqual(binaryUpload, {
      method: 'POST', contentType: 'application/octet-stream', bytes: uploadedFixtureBytes.length,
    });

    await draftEditor.getByRole('button', { name: 'Review before sending', exact: true }).click();
    const attachmentReview = draftEditor.locator('section[aria-label="Review before sending"]');
    await attachmentReview.waitFor({ state: 'visible' });
    await attachmentReview.getByText('frontend-proof.txt', { exact: false }).waitFor({ state: 'visible' });
    const attachmentDownloadPromise = page.waitForEvent('download');
    await attachmentReview.getByRole('link', { name: 'Download to check', exact: true }).click();
    const attachmentDownload = await attachmentDownloadPromise;
    const attachmentDownloadPath = await attachmentDownload.path();
    assert(attachmentDownloadPath !== null, 'The Email preview attachment did not produce a downloaded file');
    assert.equal(attachmentDownload.suggestedFilename(), 'frontend-proof.txt');
    assert.deepEqual(await readFile(attachmentDownloadPath), uploadedFixtureBytes);
    await attachmentReview.getByRole('button', { name: 'Cancel review', exact: true }).click();
    await attachmentReview.waitFor({ state: 'hidden' });

    await draftEditor.getByRole('button', { name: 'Remove attachment frontend-proof.txt', exact: true }).click();
    await draftEditor.getByRole('button', { name: 'Save draft', exact: true }).click();
    await waitFor('removed Email draft attachment', async () => {
      const value = await emailAction(page, 'drafts', { action: 'get', id: draft?.id });
      return value.attachments.length === 0;
    });

    await draftEditor.getByRole('button', { name: 'Copy to new draft', exact: true }).click();
    await draftEditor.getByRole('button', { name: 'Confirm copy', exact: true }).click();
    copiedDraft = await waitFor('copied Email draft', async () => {
      const value = await emailAction(page, 'drafts', { action: 'list' });
      return value.drafts.find((/** @type {Record<string, any>} */ item) => item.id !== draft?.id && item.subject === draft?.subject);
    });
    assert.notEqual(copiedDraft?.id, draft?.id, 'The Email copy action reused the source draft identity');

    const futureLocalTime = await page.evaluate(() => {
      const future = new Date(Date.now() + 15 * 60_000);
      return new Date(future.getTime() - future.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    });
    const scheduleInput = draftEditor.getByLabel('Schedule (optional, this device’s timezone)', { exact: true });
    if (!await scheduleInput.isVisible()) await draftEditor.locator('summary', { hasText: 'More options' }).click();
    await scheduleInput.fill(futureLocalTime);
    await draftEditor.getByRole('button', { name: 'Save draft', exact: true }).click();
    const savedForSchedule = await waitFor('saved Email schedule time', async () => {
      const value = await emailAction(page, 'drafts', { action: 'get', id: copiedDraft?.id });
      return value.sendAt ? value : undefined;
    });
    assert.equal(savedForSchedule.state, 'draft');

    await draftEditor.getByRole('button', { name: 'Review before sending', exact: true }).click();
    let review = draftEditor.locator('section[aria-label="Review before sending"]');
    await review.waitFor({ state: 'visible' });
    await review.getByLabel('I checked the sender, recipients, content and attachments', { exact: true }).check();
    await review.getByRole('button', { name: 'Confirm scheduled send', exact: true }).click();
    const scheduledDraft = await waitFor('scheduled Email draft', async () => {
      const value = await emailAction(page, 'drafts', { action: 'get', id: copiedDraft?.id });
      return value.state === 'scheduled' ? value : undefined;
    });
    assert.equal(scheduledDraft.sendAt, savedForSchedule.sendAt);
    assert.ok(scheduledDraft.revision > savedForSchedule.revision, 'Scheduling did not advance the draft revision');

    const cancelSchedule = draftEditor.getByRole('button', { name: 'Cancel schedule and return to draft', exact: true });
    await cancelSchedule.waitFor({ state: 'visible' });
    await cancelSchedule.click();
    const cancelledDraft = await waitFor('cancelled Email schedule', async () => {
      const value = await emailAction(page, 'drafts', { action: 'get', id: copiedDraft?.id });
      return value.state === 'draft' && value.sendAt === undefined ? value : undefined;
    });
    assert.ok(cancelledDraft.revision > scheduledDraft.revision, 'Cancelling the schedule did not advance the draft revision');

    await draftEditor.getByRole('button', { name: 'Review before sending', exact: true }).click();
    review = draftEditor.locator('section[aria-label="Review before sending"]');
    await review.waitFor({ state: 'visible' });
    await review.getByLabel('I checked the sender, recipients, content and attachments', { exact: true }).check();
    await review.getByRole('button', { name: 'Confirm send', exact: true }).click();
    const uncertainDraft = await waitFor('read-only demo send rejection', async () => {
      const value = await emailAction(page, 'drafts', { action: 'get', id: copiedDraft?.id });
      return value.state === 'uncertain' ? value : undefined;
    });
    assert.match(uncertainDraft.error ?? '', /405|read-only/iu, 'The demo send did not retain the read-only transport failure');
    await draftEditor.getByText('Outcome uncertain — check mailbox', { exact: true }).waitFor({ state: 'visible' });
  } finally {
    const currentDrafts = draft ? await emailAction(page, 'drafts', { action: 'list' }).catch(() => ({ drafts: [] })) : { drafts: [] };
    for (const candidate of currentDrafts.drafts.filter((/** @type {Record<string, any>} */ item) => item.id === draft?.id || item.id === copiedDraft?.id || item.id === replyDraft?.id)) {
      await emailAction(page, 'drafts', {
        action: 'delete', id: candidate.id, revision: candidate.revision, confirmed: true,
      }).catch(() => undefined);
    }
  }
  const draftList = await emailAction(page, 'drafts', { action: 'list' });
  assert.ok(
    !draftList.drafts.some((/** @type {Record<string, any>} */ item) => item.id === draft?.id || item.id === copiedDraft?.id),
    'The Email verification drafts were not deleted',
  );

  await page.getByRole('button', { name: 'Scheduled tasks', exact: true }).click();
  return {
    context, page, runtimeBase, consoleMessages, pageErrors, failedResponses,
    browserRequests, emailAttachmentUploads, capturedTodos, historyPages, accountFrame,
    accountLaunch, screenshotDirectory, captureScreenshots, messageCapture, account,
    mailbox, message,
    setLaunch(receipt) { launchReceipt = receipt; launchAcknowledged = false; },
    isLaunchAcknowledged() { return launchAcknowledged; },
    setFixtureIdentity(identity) { fixtureIdentity = identity; },
  };
}

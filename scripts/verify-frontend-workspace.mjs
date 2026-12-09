import assert from 'node:assert/strict';
import { sleep } from './verify-harness.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { verifyWorkspaceSetup } from './verify-frontend-workspace-setup.mjs';
import { verifyWorkspaceChat } from './verify-frontend-workspace-chat.mjs';
import { verifyWorkspaceScope } from './verify-frontend-workspace-scope.mjs';
import { fixtureEnvironment } from './fixture-environment.mjs';

const projectRoot = resolve('.');
const require = createRequire(import.meta.url);
const gatewayPath = require.resolve('@deepseek-ai/dsh-api-gateway');
const connectionPath = require.resolve('@deepseek-ai/dsh-client-connection');
const authenticationPath = require.resolve('@deepseek-ai/dsh-host-authentication-token');
const policyEnabled = process.argv.includes('--browser-policy');
const helpOnly = process.argv.includes('--office-help');
const valuationIntakeOnly = process.argv.includes('--valuation-intake');
const valuationRegisterOnly = process.argv.includes('--valuation-register');
const mobileOnly = process.env.DSH_VERIFY_MOBILE_ONLY === '1';
const webkitBrowser = process.env.DSH_VERIFY_BROWSER === 'webkit';
const agencyShellEnabled = process.env.DSH_VERIFY_AGENCY_SHELL === '1';
const dataParent = resolve('.data');
await mkdir(dataParent, { recursive: true });
const dataRoot = await mkdtemp(resolve(dataParent, 'frontend-workspace-'));
const workspaceRoot = resolve(dataRoot, 'workspace');
await mkdir(workspaceRoot, { recursive: true });
assert.deepEqual(await readdir(workspaceRoot), [], 'The first-use workspace fixture was not empty');
const uploadFixture = resolve(dataRoot, 'frontend-proof.txt');
await writeFile(uploadFixture, 'Local frontend attachment proof.\n');

const lifecycle = {
  /** @type {import('playwright').Browser | undefined} */ browser: undefined,
  /** @type {import('node:child_process').ChildProcess | undefined} */ smoke: undefined,
  /** @type {number | undefined} */ runtimePort: undefined,
  /** @type {number | undefined} */ fixturePort: undefined,
  /** @type {Buffer | undefined} */ originalGateway: undefined,
  /** @type {Buffer | undefined} */ originalConnection: undefined,
  /** @type {Buffer | undefined} */ originalAuthentication: undefined,
};
let smokeOutput = '';
/** @type {Promise<void> | undefined} */
let cleanupPromise;
/** @type {Set<import('node:child_process').ChildProcess>} */
const activeChildren = new Set();
const gatewayBackupPath = resolve(dataRoot, 'dsh-api-gateway.original');
const connectionBackupPath = resolve(dataRoot, 'dsh-client-connection.original');
const authenticationBackupPath = resolve(dataRoot, 'dsh-host-authentication-token.original');
const recoveryMarkerPath = resolve(dataRoot, 'browser-policy-patch-active');
const receiptPath = resolve(dataParent, 'frontend-workspace-receipt.json');

/** @template {import('node:child_process').ChildProcess} T @param {T} child @returns {T} */
function capture(child) {
  activeChildren.add(child);
  child.once('exit', () => { activeChildren.delete(child); });
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => {
    smokeOutput = `${smokeOutput}${chunk}`.slice(-30_000);
  });
  return child;
}

async function freePort() {
  const server = createServer();
  server.unref();
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { resolvePromise(undefined); });
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const port = address.port;
  await new Promise((resolvePromise, reject) => { server.close(error => {
    if (error) reject(error); else resolvePromise(undefined);
  }); });
  return port;
}

/** @param {string} command @param {string[]} args @param {number} [timeoutMs] */
async function run(command, args, timeoutMs = 180_000) {
  const child = spawn(command, args, { cwd: projectRoot, env: fixtureEnvironment(process.env), stdio: ['ignore', 'pipe', 'pipe'] });
  activeChildren.add(child);
  child.once('exit', () => { activeChildren.delete(child); });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => {
    output = `${output}${chunk}`.slice(-50_000);
  });
  const timer = setTimeout(() => { child.kill('SIGTERM'); }, timeoutMs);
  const [code, signal] = await once(child, 'exit');
  clearTimeout(timer);
  assert.equal(code, 0, `Command failed (${String(code ?? signal)}): ${command} ${args.join(' ')}\n${output}`);
}

/** @template T @param {string} name @param {() => T | Promise<T>} operation @param {number} [timeoutMs] @returns {Promise<NonNullable<T>>} */
async function waitFor(name, operation, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await operation();
      if (result) return /** @type {NonNullable<T>} */ (result);
    } catch (error) {
      lastError = error;
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${name}${lastError instanceof Error ? `: ${lastError.message}` : ''}\n${smokeOutput}`);
}

async function stopSmoke() {
  if (!lifecycle.smoke || lifecycle.smoke.exitCode !== null || lifecycle.smoke.signalCode !== null) return;
  const active = lifecycle.smoke;
  const stopped = once(active, 'exit', { signal: AbortSignal.timeout(10_000) });
  if (lifecycle.runtimePort !== undefined) {
    await fetch(`http://127.0.0.1:${lifecycle.runtimePort}/__bridge/stop`, {
      method: 'POST', signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }
  active.kill('SIGTERM');
  await stopped.catch(() => { active.kill('SIGKILL'); });
}

async function cleanup() {
  cleanupPromise ??= (async () => {
    await lifecycle.browser?.close().catch(() => undefined);
    await stopSmoke();
    for (const child of activeChildren) child.kill('SIGTERM');
    let restored = lifecycle.originalGateway === undefined && lifecycle.originalConnection === undefined
      && lifecycle.originalAuthentication === undefined;
    try {
      if (!restored) {
        const gateway = lifecycle.originalGateway ?? await readFile(gatewayBackupPath);
        const connection = lifecycle.originalConnection ?? await readFile(connectionBackupPath);
        const authentication = lifecycle.originalAuthentication ?? await readFile(authenticationBackupPath);
        await Promise.all([writeFile(gatewayPath, gateway), writeFile(connectionPath, connection), writeFile(authenticationPath, authentication)]);
        assert.deepEqual(await readFile(gatewayPath), gateway, 'Gateway bundle was not restored after the workspace proof');
        assert.deepEqual(await readFile(connectionPath), connection, 'Connection bundle was not restored after the workspace proof');
        assert.deepEqual(await readFile(authenticationPath), authentication, 'Authentication bundle was not restored after the workspace proof');
        restored = true;
      }
    } finally {
      assert.ok(dataRoot.startsWith(`${dataParent}/frontend-workspace-`));
      if (restored) {
        await rm(recoveryMarkerPath, { force: true });
        await rm(dataRoot, { recursive: true, force: true });
      }
    }
  })();
  return cleanupPromise;
}

function startRecoveryGuardian() {
  const source = `
const fs = require('node:fs');
const [ownerText, marker, gatewayBackup, connectionBackup, authenticationBackup, gateway, connection, authentication] = process.argv.slice(1);
const owner = Number(ownerText);
const timer = setInterval(() => {
  if (!fs.existsSync(marker)) { clearInterval(timer); process.exit(0); }
  try { process.kill(owner, 0); return; } catch {}
  try {
    fs.copyFileSync(gatewayBackup, gateway);
    fs.copyFileSync(connectionBackup, connection);
    fs.copyFileSync(authenticationBackup, authentication);
    if (!fs.readFileSync(gatewayBackup).equals(fs.readFileSync(gateway))) throw new Error('gateway recovery mismatch');
    if (!fs.readFileSync(connectionBackup).equals(fs.readFileSync(connection))) throw new Error('connection recovery mismatch');
    if (!fs.readFileSync(authenticationBackup).equals(fs.readFileSync(authentication))) throw new Error('authentication recovery mismatch');
    fs.rmSync(marker, { force: true });
    clearInterval(timer);
    process.exit(0);
  } catch {
    process.exit(1);
  }
}, 100);
`;
  const guardian = spawn(process.execPath, [
    '--eval', source, String(process.pid), recoveryMarkerPath,
    gatewayBackupPath, connectionBackupPath, authenticationBackupPath, gatewayPath, connectionPath, authenticationPath,
  ], { detached: true, stdio: 'ignore' });
  guardian.unref();
}

/** @type {Array<[NodeJS.Signals, number]>} */
const terminationSignals = [['SIGINT', 130], ['SIGTERM', 143]];
for (const [signal, exitCode] of terminationSignals) {
  process.once(signal, () => {
    void cleanup().then(() => { process.exit(exitCode); }, error => {
      console.error(error);
      process.exit(1);
    });
  });
}

/** @param {import('playwright').Page} page @param {string} route @param {Record<string, unknown>} body @returns {Promise<Record<string, any>>} */
async function emailAction(page, route, body) {
  return page.evaluate(async ({ requestedRoute, requestedBody }) => {
    const response = await fetch(`/api/dsh-email/${requestedRoute}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        'x-office-organisation': 'frontend-proof-org',
        [requestedRoute === 'mailbox' ? 'x-dsh-email-mailbox' : 'x-dsh-email-draft']: '1',
      },
      body: JSON.stringify(requestedBody),
    });
    /** @type {any} */
    const envelope = await response.json();
    if (!response.ok || envelope?.ok !== true) throw new Error(JSON.stringify(envelope?.error ?? envelope));
    return envelope.value;
  }, { requestedRoute: route, requestedBody: body });
}

/** @param {string | URL} path */
async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

/**
 * Qualify a CRM miss, manual intake and a late answer through the assembled
 * native question UI. The final question deliberately becomes pending before
 * it is answered, which proves that a turn and its run lease can finish first.
 * @param {import('playwright').Page} page
 * @param {Array<{ method: string, path: string }>} browserRequests
 * @param {number} fixturePort
 * @param {string} workspaceName
 */
async function verifyValuationIntakeResume(page, browserRequests, fixturePort, workspaceName) {
  const workspaceItem = page.getByRole('treeitem').filter({ hasText: workspaceName });
  const createCount = browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length;
  const selectedSession = page.locator('[role="treeitem"][aria-selected="true"][data-row-key^="session:"]');
  const previousKey = await selectedSession.count() ? await selectedSession.getAttribute('data-row-key') : null;
  await workspaceItem.hover();
  await workspaceItem.getByRole('button', { name: `New session in ${workspaceName}`, exact: true }).click();
  await waitFor('valuation intake session creation', () => browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length > createCount);
  let session = page.locator('[role="treeitem"][aria-selected="true"][data-row-key^="session:"]');
  const sessionKey = await waitFor('valuation intake session selection', async () => {
    const key = await session.getAttribute('data-row-key');
    return key !== null && key !== previousKey ? key : undefined;
  });
  const sessionId = sessionKey.slice('session:'.length);
  const composer = page.getByRole('textbox').last();
  await composer.fill('/property-valuation VALUATION_INTAKE_RESUME_FIXTURE W91 X0T2, Example House, Sampletown, BER A2.');
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  await waitFor('valuation intake composer readiness', async () => send.isEnabled());
  await send.click();

  const detailsQuestion = 'What inspection scope should the draft use for Example House?';
  await page.getByRole('heading', { name: detailsQuestion, exact: true }).waitFor({ state: 'visible', timeout: 30_000 });

  const history = async () => {
    const response = await fetch(`http://127.0.0.1:${fixturePort}/sessions/${encodeURIComponent(sessionId)}/events?offset=0&limit=1000`);
    if (!response.ok) return [];
    const events = await response.json();
    return /** @type {Array<{type?: string, data?: unknown}>} */ (events);
  };
  const pendingHistory = await waitFor('durable pending valuation question', async () => {
    const events = await history();
    const pending = events.some(event => {
      const result = JSON.stringify(event.data);
      return event.type === 'tool/result' && result.includes('pending') && result.includes('callId');
    });
    const completed = events.some(event => event.type === 'turn/end' && JSON.stringify(event.data).includes('"kind":"completed"'));
    return pending && completed ? events : undefined;
  });
  assert.equal(pendingHistory.some(event => JSON.stringify(event.data).includes('15 minute task limit')), false,
    'The timed valuation question reached the global task limit');
  const intakeTools = pendingHistory.filter(event => event.type === 'tool/call')
    .map(event => (/** @type {{ name?: string }} */ (event.data)).name);
  assert.deepEqual(intakeTools, ['estate_valuation_property_search', 'ask_user_question']);
  await waitFor('valuation run lease release while awaiting details', async () => {
    const response = await fetch(`http://127.0.0.1:${fixturePort}/fixture/run-leases`);
    return response.ok && !(/** @type {string[]} */ (await response.json())).includes(sessionId);
  });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.addStyleTag({ path: resolve('apps/frontend/public/paper-tokens.css') });
  await page.addStyleTag({ path: resolve('apps/frontend/public/office-theme.css') });
  session = page.locator(`[role="treeitem"][data-row-key="${sessionKey}"]`);
  await session.waitFor({ state: 'visible' });
  await session.click();
  const continuedQuestion = page.locator('[data-question-key]').filter({ hasText: detailsQuestion }).last();
  await continuedQuestion.waitFor({ state: 'visible', timeout: 30_000 });
  await continuedQuestion.getByRole('textbox').fill('Desktop review only');
  await continuedQuestion.getByRole('button', { name: 'Submit', exact: true }).click();
  await page.getByText('VALUATION_INTAKE_RESUMED', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 });
  const resumedHistory = await history();
  assert(resumedHistory.some(event => event.type === 'user/message'
    && JSON.stringify(event.data).includes('answer_to_pending_question')
    && JSON.stringify(event.data).includes('Desktop review only')),
  'The late valuation answer was not admitted as a resumed user turn');
  const resumedHeader = resumedHistory.filter(event => event.type === 'request/header').at(-1);
  const resumedTools = /** @type {{ header?: { tools?: Array<{ name?: string }> } } | undefined} */ (resumedHeader?.data)?.header?.tools ?? [];
  const resumedToolNames = resumedTools.map(tool => tool.name).filter(name => name !== undefined);
  for (const required of ['ask_user_question', 'estate_valuation_property_search']) assert(resumedToolNames.includes(required));
  for (const forbidden of ['estate_brochure_context', 'email_search', 'calendar_events', 'todo_list']) {
    assert.equal(resumedToolNames.includes(forbidden), false, `Resumed valuation exposed ${forbidden}`);
  }
}

/**
 * Exercise the real valuation register tool through the native browser shell.
 * The smoke model only selects a fixed tool sequence. The tool itself reads
 * the bundled register checker and its snapshot-shaped local object store.
 * @param {import('playwright').Page} page
 * @param {Array<{ method: string, path: string }>} browserRequests
 * @param {number} fixturePort
 * @param {string} workspaceName
 */
async function verifyValuationRegister(page, browserRequests, fixturePort, workspaceName) {
  const workspaceItem = page.getByRole('treeitem').filter({ hasText: workspaceName });
  const created = browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length;
  const selectedSession = page.locator('[role="treeitem"][aria-selected="true"][data-row-key^="session:"]');
  const previousKey = await selectedSession.count() ? await selectedSession.getAttribute('data-row-key') : null;
  await workspaceItem.hover();
  await workspaceItem.getByRole('button', { name: `New session in ${workspaceName}`, exact: true }).click();
  await waitFor('valuation register session creation', () => browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length > created);
  const session = page.locator('[role="treeitem"][aria-selected="true"][data-row-key^="session:"]');
  const sessionKey = await waitFor('valuation register session selection', async () => {
    const key = await session.getAttribute('data-row-key');
    return key !== null && key !== previousKey ? key : undefined;
  });
  const composer = page.getByRole('textbox').last();
  await composer.fill('/property-valuation VALUATION_REGISTER_BROWSER_FIXTURE Find completed Naas sales in the local register snapshot.');
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  await waitFor('valuation register composer readiness', async () => send.isEnabled());
  await send.click();
  await page.getByText('The register records 7 The Paddocks at €656,000 on 12 September 2025.', { exact: true })
    .waitFor({ state: 'visible', timeout: 30_000 });
  await page.getByText('VALUATION_REGISTER_BROWSER_COMPLETE', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 });

  const sessionId = sessionKey.slice('session:'.length);
  const trace = await waitFor('valuation register tool trace', async () => {
    const response = await fetch(`http://127.0.0.1:${fixturePort}/sessions/${encodeURIComponent(sessionId)}/events?offset=0&limit=1000`);
    if (!response.ok) return undefined;
    const history = /** @type {Array<{ type?: string, data?: { name?: string, callId?: string, message?: { toolCallId?: string, content?: Array<{ type?: string, text?: string }> } } }>} */ (await response.json());
    const call = history.find(event => event.type === 'tool/call' && event.data?.name === 'estate_valuation_search_price_register');
    if (!call?.data?.callId) return undefined;
    const text = history.find(event => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data?.callId)
      ?.data?.message?.content?.find(block => block.type === 'text')?.text;
    return text ? { text } : undefined;
  });
  const register = JSON.parse(trace.text);
  assert.match(register.snapshot?.id ?? '', /^[a-f0-9]{64}$/u);
  assert.equal(register.outcome, 'matched');
  assert.equal(register.sales?.[0]?.address, '7 THE PADDOCKS, TIPPER RD, NAAS');
  assert.equal(register.sales?.[0]?.price_eur, 656000);
  assert.equal(register.sales?.[0]?.not_full_market_price, false);
  assert.match(register.source_url ?? '', /PPR-ALL\.zip/u);

  const fallbackCreated = browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length;
  await workspaceItem.hover();
  await workspaceItem.getByRole('button', { name: `New session in ${workspaceName}`, exact: true }).click();
  await waitFor('Eircode fallback session creation', () => browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length > fallbackCreated);
  const fallbackSession = page.locator('[role="treeitem"][aria-selected="true"][data-row-key^="session:"]');
  const fallbackSessionKey = await waitFor('Eircode fallback session selection', async () => {
    const key = await fallbackSession.getAttribute('data-row-key');
    return key !== null && key !== sessionKey ? key : undefined;
  });
  await composer.fill('/property-valuation VALUATION_EIRCODE_FALLBACK_FIXTURE Value the property at W91 X0T2.');
  await waitFor('Eircode fallback composer readiness', async () => send.isEnabled());
  await send.click();
  await page.getByText('Web search requested…', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 });
  await page.getByText('No Eircode-specific match was found in the local register, so I searched the public web using W91 X0T2 without asking you to confirm the address.', { exact: true })
    .waitFor({ state: 'visible', timeout: 30_000 });
  await page.getByText('VALUATION_EIRCODE_WEB_FALLBACK_COMPLETE', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 });

  const fallbackSessionId = fallbackSessionKey.slice('session:'.length);
  const fallbackTrace = await waitFor('Eircode lookup and web fallback trace', async () => {
    const response = await fetch(`http://127.0.0.1:${fixturePort}/sessions/${encodeURIComponent(fallbackSessionId)}/events?offset=0&limit=1000`);
    if (!response.ok) return undefined;
    const history = /** @type {Array<{ type?: string, data?: { name?: string, callId?: string, message?: { toolCallId?: string, content?: Array<{ type?: string, text?: string }> } } }>} */ (await response.json());
    const call = history.find(event => event.type === 'tool/call' && event.data?.name === 'lookup_eircode');
    if (!call?.data?.callId) return undefined;
    const text = history.find(event => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data?.callId)
      ?.data?.message?.content?.find(block => block.type === 'text')?.text;
    if (!text) return undefined;
    return { history, text };
  });
  const webSearchStateResponse = await fetch(`http://127.0.0.1:${fixturePort}/fixture/valuation-eircode-state`);
  assert.equal(webSearchStateResponse.ok, true);
  const webSearchState = /** @type {{ hostedWebSearches?: number }} */ (await webSearchStateResponse.json());
  assert.equal(webSearchState.hostedWebSearches, 1, 'The register miss must fall back to one hosted web search');
  const eircodeLookup = JSON.parse(fallbackTrace.text);
  assert.equal(eircodeLookup.outcome, 'unavailable');
  assert.equal(String(eircodeLookup.eircode).replace(/\s/gu, ''), 'W91X0T2');
  assert.equal(eircodeLookup.match, null);
  assert.match(eircodeLookup.snapshot?.id ?? '', /^[a-f0-9]{64}$/u);
  assert.equal(fallbackTrace.history.some(event => event.type === 'tool/call' && event.data?.name === 'ask_user_question'), false,
    'A supplied Eircode must not trigger an address confirmation question');
}

/** @param {import('playwright').Page} page @param {import('playwright').Locator} heading */
async function verifyMobilePageHeader(page, heading) {
  await page.setViewportSize({ width: 390, height: 844 });
  await waitFor('compact mobile page header', async () => {
    const panel = await page.locator('[data-center-col] [data-global-panel]').boundingBox();
    const title = await heading.boundingBox();
    assert(panel && title && Math.abs(title.y - panel.y - 10) < 1
      && Math.abs(title.x - panel.x - 52) < 1 && title.height === 28,
    `Mobile header geometry differs: ${JSON.stringify({ panel, title })}`);
    return true;
  }, 5_000);
  const opener = page.locator('[data-sidebar-opener]').first();
  const title = await heading.boundingBox();
  const control = await opener.boundingBox();
  assert(control && title && control.x + control.width <= title.x,
    'The mobile title overlaps the native sidebar control');
  await page.setViewportSize({ width: 1440, height: 960 });
}

/** @param {import('playwright').Page} page @param {import('playwright').Locator} heading */
async function verifyAgencyMobileShellHeader(page, heading) {
  await page.setViewportSize({ width: 390, height: 844 });
  await heading.waitFor({ state: 'visible' });
  const header = await page.locator('.dsh-mobile-topbar').boundingBox();
  const panel = await page.locator('[data-center-col] [data-global-panel]').boundingBox();
  const title = await heading.boundingBox();
  assert(header && panel && title && Math.abs(panel.y - (header.y + header.height)) < 1
    && title.y >= header.y && title.y + title.height <= header.y + header.height,
  `Agency mobile shell header geometry differs: ${JSON.stringify({ header, panel, title })}`);
  await page.setViewportSize({ width: 1440, height: 960 });
}

/** @param {import('playwright').Page} page @param {string | undefined} screenshotDirectory */
async function verifyMobileShell(page, screenshotDirectory) {
  assert(agencyShellEnabled, 'Mobile qualification requires the agency shell');
  await page.evaluate(() => {
    globalThis.document.documentElement.dataset.officeTheme = 'dsh';
    globalThis.document.querySelector('meta[name="viewport"]')?.setAttribute('content', 'width=device-width, initial-scale=1, viewport-fit=cover');
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('navigation', { name: 'Primary', exact: true }).getByRole('button', { name: 'Properties', exact: true }).click();
  await page.locator('.dsh-mobile-topbar').getByRole('heading', { name: 'Properties', exact: true }).waitFor({ state: 'visible' });
  if (screenshotDirectory) {
    await mkdir(screenshotDirectory, { recursive: true });
    for (const appearance of ['dark', 'light']) {
      await page.evaluate(value => { globalThis.document.documentElement.dataset.appearance = value; }, appearance);
      await page.screenshot({ path: resolve(screenshotDirectory, `properties-shell-${appearance}.png`) });
    }
  }
  for (const width of [320, 375, 390, 430]) {
    for (const height of [667, 844, 740]) {
      await page.setViewportSize({ width, height });
      const header = await page.locator('.dsh-mobile-topbar').boundingBox();
      const nav = await page.locator('.dsh-mobile-nav').boundingBox();
      assert(header && nav && Math.abs(header.y) <= 1 && Math.abs(nav.y + nav.height - height) <= 1,
        `Fixed mobile chrome outside viewport: ${JSON.stringify({ width, height, header, nav })}`);
      const headerHit = await page.locator('.dsh-mobile-topbar').getByRole('button', { name: 'New chat', exact: true }).evaluate(element => {
        const bounds = element.getBoundingClientRect();
        return element.contains(element.ownerDocument.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
      });
      assert(headerHit, 'Mobile header is geometrically present but clipped or covered');
      const targets = await page.locator('.dsh-mobile-nav__item').evaluateAll(elements => elements.map(element => {
        const bounds = element.getBoundingClientRect();
        return { left: bounds.left, right: bounds.right, height: bounds.height, width: bounds.width };
      }));
      assert(targets.every(target => target.left >= 0 && target.right <= width && target.width >= 44 && target.height >= 44),
        `Mobile navigation targets are too small or clipped: ${JSON.stringify({ width, height, targets })}`);
      assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true, 'Mobile shell overflows horizontally');
      const people = page.locator('.dsh-mobile-nav').getByRole('button', { name: 'People', exact: true });
      await people.click();
      assert.equal(await page.locator('.dsh-mobile-nav [aria-current="page"]').count(), 1);
      assert.equal(await page.locator('.dsh-mobile-nav').getByRole('button', { name: 'More', exact: true }).getAttribute('aria-current'), null);
      assert.equal(await page.locator('.dsh-mobile-nav').getByRole('button', { name: 'More', exact: true }).evaluate(element => globalThis.getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)');

      if (width === 320 && height === 667) {
        const title = page.locator('.dsh-mobile-topbar h1');
        const before = await title.boundingBox();
        assert.equal(await page.locator('.dsh-mobile-topbar').getByRole('button', { name: 'Back', exact: true }).count(), 0);
        const frame = page.frameLocator('iframe.dsh-office-account-panel:visible');
        await frame.getByRole('button', { name: 'Offer back' }).click();
        const back = page.locator('.dsh-mobile-topbar').getByRole('button', { name: 'Back', exact: true });
        await back.waitFor({ state: 'visible' });
        const after = await title.boundingBox();
        const backBounds = await back.boundingBox();
        assert(before && after && backBounds && Math.abs(before.x - 18) <= 1 && after.x >= backBounds.x + backBounds.width
          && backBounds.width >= 44 && backBounds.height >= 44,
        `Mobile title does not align at the root or clear Back on detail: ${JSON.stringify({ before, after, backBounds })}`);
        await back.click();
        await waitFor('mobile back action', async () => await frame.locator('#back-count').textContent() === '1');
        await back.waitFor({ state: 'hidden' });
      }
      if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, `mobile-${width}-${height}.png`) });
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  // Desktop WebKit has no system cut-outs. Exercise the same CSS with
  // non-zero safe-area values to check both bars and the embedded panel.
  const simulatedInsets = await page.addStyleTag({ content: ':root{--dsh-mobile-safe-top:59px;--dsh-mobile-safe-bottom:34px;--dsh-mobile-safe-left:12px;--dsh-mobile-safe-right:16px}' });
  const [header, panel, nav, newChat, today] = await Promise.all([
    page.locator('.dsh-mobile-topbar').boundingBox(),
    page.locator('[data-center-col] [data-global-panel]').boundingBox(),
    page.locator('.dsh-mobile-nav').boundingBox(),
    page.locator('.dsh-mobile-topbar').getByRole('button', { name: 'New chat', exact: true }).boundingBox(),
    page.locator('.dsh-mobile-nav').getByRole('button', { name: 'Today', exact: true }).boundingBox(),
  ]);
  assert(header && panel && nav && newChat && today
    && Math.abs(header.y) <= 1 && Math.abs(nav.y + nav.height - 844) <= 1
    && Math.abs(panel.y - (header.y + header.height)) <= 1
    && Math.abs(panel.y + panel.height - nav.y) <= 1
    && panel.x >= 12 && panel.x + panel.width <= 390 - 16
    && newChat.y >= 59 && newChat.x + newChat.width <= 390 - 16
    && today.x >= 12 && today.y + today.height <= 844 - 34,
  `Mobile shell controls or panel overlap the safe area: ${JSON.stringify({ header, panel, nav, newChat, today })}`);
  if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'mobile-safe-area.png') });
  await simulatedInsets.evaluate(style => { style.parentNode?.removeChild(style); });
  await page.locator('.dsh-mobile-nav').getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Scheduled tasks', exact: true }).click();
  const schedule = page.getByTestId('office-schedule-page');
  await schedule.getByRole('button', { name: 'New task', exact: true }).click();
  const editor = page.locator('aside[aria-label="New scheduled task"]');
  await editor.waitFor({ state: 'visible' });
  const scheduleBack = page.locator('.dsh-mobile-topbar').getByRole('button', { name: 'Back', exact: true });
  await scheduleBack.waitFor({ state: 'visible' });
  await scheduleBack.click();
  await editor.waitFor({ state: 'hidden' });
  await scheduleBack.waitFor({ state: 'hidden' });
  await page.locator('.dsh-mobile-nav').getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Email', exact: true }).click();
  await page.getByRole('region', { name: 'Email', exact: true }).waitFor({ state: 'visible' });
  const accounts = await emailAction(page, 'mailbox', { action: 'accounts' });
  const folders = await emailAction(page, 'mailbox', { action: 'folders', account: accounts.defaultAccount });
  const folder = folders.folders.find(item => item.specialUse === '\\Inbox')?.path ?? folders.folders[0].path;
  const messages = await emailAction(page, 'mailbox', { action: 'list', account: accounts.defaultAccount, folder, limit: 20, offset: 0 });
  const subject = messages.messages[0].subject;
  await page.getByRole('button', { name: new RegExp(subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first().click();
  const emailBack = page.locator('.dsh-mobile-topbar').getByRole('button', { name: 'Back', exact: true });
  await emailBack.waitFor({ state: 'visible' });
  await emailBack.click();
  await emailBack.waitFor({ state: 'hidden' });
  await page.locator('.email-list').waitFor({ state: 'visible' });
}

/** @param {import('playwright').Page} page */
async function verifyOfficeHelp(page) {
  const panel = page.getByRole('dialog', { name: 'DSH Help' });
  const desktopHelp = page.getByRole('button', { name: 'Help', exact: true });
  const screenshots = process.env.DSH_HELP_SCREENSHOTS;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  await desktopHelp.click();
  await panel.waitFor();
  const search = panel.getByRole('searchbox', { name: 'Search guides' });
  await search.fill('xyzzy');
  await panel.getByText('No guides match that search.').waitFor();
  assert.equal(await panel.locator('[data-help-guide]').count(), 0);
  await search.fill('approve brochure');
  const brochure = panel.locator('[data-help-guide="prepare-approve-marketing-pack"]');
  await brochure.waitFor();
  await brochure.locator('[data-help-flow]').getByRole('button', { name: 'Confirm the property details' }).press('Enter');
  await brochure.locator('[data-help-step="confirm-facts"]').waitFor();
  assert.match(await brochure.locator('[data-help-screen="desktop"]').getAttribute('aria-label') ?? '', /Confirm the property details/u);
  await brochure.locator('[data-help-video-placeholder]').waitFor();
  if (screenshots) await page.screenshot({ path: resolve(screenshots, 'panel-desktop.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });
  await waitFor('desktop Help trigger focus restoration', () => desktopHelp.evaluate(button => button === button.ownerDocument.activeElement), 5_000);

  await page.setViewportSize({ width: 390, height: 844 });
  const more = page.getByRole('button', { name: 'More', exact: true });
  await more.tap();
  await page.getByRole('menuitem', { name: 'Help', exact: true }).tap();
  await panel.locator('[data-help-screen="phone"]').waitFor();
  const phoneBounds = await panel.boundingBox();
  assert(phoneBounds && phoneBounds.x === 0 && phoneBounds.width === 390, `Unexpected phone Help panel size: ${JSON.stringify(phoneBounds)}`);
  if (screenshots) await page.screenshot({ path: resolve(screenshots, 'panel-phone.png'), animations: 'disabled' });
  await panel.getByRole('button', { name: 'Close Help' }).click();
  await panel.waitFor({ state: 'hidden' });
  await waitFor('mobile More trigger focus restoration', () => more.evaluate(button => button === button.ownerDocument.activeElement), 5_000);

  await page.setViewportSize({ width: 1440, height: 960 });
  const newChat = page.getByRole('button', { name: 'New chat', exact: true }).last();
  await newChat.click();
  const composer = page.getByRole('textbox').last();
  await composer.click();
  await page.keyboard.type('/');
  const slashMenu = page.getByRole('listbox', { name: 'Trigger suggestions' });
  await slashMenu.getByRole('option', { name: /^help\b/u }).click();
  await page.keyboard.type('Why can’t I approve this brochure? OFFICE_HELP_SLASH_PROOF');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await page.getByText('OFFICE_HELP_SLASH_COMPLETE', { exact: true }).waitFor();
  const card = page.locator('[data-help-card]');
  await card.locator('[data-help-screen="desktop"]').waitFor();
  await page.setViewportSize({ width: 900, height: 780 });
  await card.locator('[data-help-screen="tablet"]').waitFor();
  await card.getByRole('button', { name: 'Phone', exact: true }).click();
  await card.locator('[data-help-screen="phone"]').waitFor();
  await card.getByRole('button', { name: 'Auto', exact: true }).click();
  await card.locator('[data-help-screen="tablet"]').waitFor();
  if (screenshots) await page.screenshot({ path: resolve(screenshots, 'chat-tablet.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await card.locator('[data-help-screen="phone"]').waitFor();
  if (screenshots) {
    await card.getByRole('heading', { name: 'Prepare and approve a brochure' }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(screenshots, 'chat-phone.png'), animations: 'disabled' });
  }
  const guideLink = card.getByRole('link', { name: 'Open full guide' });
  const href = await guideLink.getAttribute('href');
  assert(href);
  assert.equal(new URL(href).searchParams.get('help'), 'prepare-approve-marketing-pack');
  assert.equal(new URL(href).hash, '', 'Shared Help link contains private conversation location');
  await guideLink.click();
  await panel.locator('[data-help-guide="prepare-approve-marketing-pack"]').waitFor();
  await panel.getByRole('button', { name: 'Close Help' }).click();

  await page.setViewportSize({ width: 1440, height: 960 });
  await newChat.click();
  await card.waitFor({ state: 'hidden' });
  await page.locator('[data-conversation-content][data-content-phase="hero"]').waitFor();
  await composer.fill('How do I start a valuation for this property? OFFICE_HELP_NATURAL_PROOF');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await page.getByText('OFFICE_HELP_NATURAL_COMPLETE', { exact: true }).waitFor();
  await card.locator('[data-help-step="start-valuation"]').waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.dsh-mobile-topbar').getByRole('button', { name: 'New chat', exact: true }).click();
  await card.waitFor({ state: 'hidden' });
  await page.locator('[data-conversation-content][data-content-phase="hero"]').waitFor();
  await composer.click();
  await page.keyboard.type('/help ');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const catalogue = page.locator('[data-help-index]');
  await catalogue.getByRole('heading', { name: 'Help guides' }).waitFor({ timeout: 30_000 });
  await page.locator('[data-dsh-help-catalogue-tail]').waitFor();
  const guideRows = catalogue.getByRole('link');
  assert.deepEqual(await guideRows.allTextContents(), [
    'Prepare and approve a brochure',
    'Start a property valuation',
    'Set up the agency brand',
    'Connect work email',
  ]);
  const header = page.locator('header:has(> [data-conversation-header-leading])');
  const compactComposer = page.locator('[data-composer-card]:visible');
  const compactInput = compactComposer.locator('[data-composer-input]');
  await header.getByText('Workspace', { exact: true }).waitFor();
  await page.locator('.dsh-mobile-topbar').waitFor({ state: 'hidden' });
  assert.equal(await compactInput.getAttribute('aria-multiline'), 'true');
  await page.getByText('Choose a guide.', { exact: true }).waitFor({ state: 'hidden' });
  await page.locator('[data-dsh-help-run-summary]').waitFor({ state: 'hidden' });
  for (const size of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
    await page.setViewportSize(size);
    const formBounds = await compactComposer.boundingBox();
    const navBounds = await page.getByRole('navigation', { name: 'Primary' }).boundingBox();
    const headerBounds = await header.boundingBox();
    const chatStart = await header.getByRole('button', { name: 'New chat', exact: true }).boundingBox();
    assert(formBounds && navBounds && formBounds.height <= 60 && formBounds.y + formBounds.height <= navBounds.y);
    assert(headerBounds && chatStart && headerBounds.height <= 60
      && chatStart.x + chatStart.width <= size.width);
    const titleFits = await header.getByRole('heading', { name: 'Workspace', exact: true }).evaluate(title => {
      const cluster = title.closest('div:has(> nav)');
      return !!cluster && title.getBoundingClientRect().right <= cluster.getBoundingClientRect().right + 1;
    });
    assert(titleFits, `Mobile Help title is clipped at ${size.width}px`);
    const formActions = await Promise.all(['Attach files', 'Record voice note', 'Send message'].map(name =>
      compactComposer.getByRole('button', { name, exact: true }).boundingBox()));
    const inputBounds = await compactInput.boundingBox();
    for (const button of formActions) {
      assert(button && inputBounds && button.height >= 43 && button.width >= 43
        && (button.x + button.width <= inputBounds.x || inputBounds.x + inputBounds.width <= button.x),
      `Composer control size or position is wrong at ${size.width}px: ${JSON.stringify({ button, inputBounds })}`);
    }
    assert(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth),
      `Help catalogue overflows at ${size.width}px`);
    const rowBounds = await guideRows.last().boundingBox();
    assert(rowBounds && rowBounds.height >= 44 && rowBounds.y + rowBounds.height <= formBounds.y,
      `Help guide rows are clipped at ${size.width}px`);
    if (screenshots) await page.screenshot({ path: resolve(screenshots, `chat-help-catalogue-${size.width}.png`), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const attachmentPicker = page.waitForEvent('filechooser', { timeout: 5_000 });
  await compactComposer.getByRole('button', { name: 'Attach files' }).click();
  assert.equal((await attachmentPicker).isMultiple(), true);
  await compactComposer.getByRole('button', { name: 'Record voice note' }).click();
  const voiceDialog = page.getByRole('dialog', { name: 'Record voice note' });
  await voiceDialog.waitFor();
  await voiceDialog.getByRole('button', { name: /^(Cancel|Close)$/u }).click();
  await voiceDialog.waitFor({ state: 'hidden' });
  const emailGuide = guideRows.getByText('Connect work email', { exact: true });
  await emailGuide.click();
  await panel.locator('[data-help-guide="connect-work-email"]').waitFor();
  await panel.getByRole('button', { name: 'Close Help' }).click();
  await waitFor('Help guide link focus restoration', () => catalogue.getByRole('link', { name: 'Connect work email' })
    .evaluate(link => link === link.ownerDocument.activeElement), 5_000);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await catalogue.getByRole('heading', { name: 'Help guides' }).waitFor();
  await header.getByRole('button', { name: 'New chat', exact: true }).click();
  await catalogue.waitFor({ state: 'hidden' });
  await page.locator('.dsh-mobile-topbar').waitFor({ state: 'visible' });

  const emailLink = new URL(href);
  emailLink.searchParams.set('help', 'connect-work-email');
  await page.goto(emailLink.href, { waitUntil: 'domcontentloaded' });
  await panel.locator('[data-help-guide="connect-work-email"]').waitFor();
  await panel.getByRole('button', { name: 'Open in DSH' }).click();
  await panel.waitFor({ state: 'hidden' });
  await page.frameLocator('iframe.dsh-office-account-panel:visible').getByText('#settings/connections', { exact: true }).waitFor();
  console.log('Office Help passed in the native workspace on desktop, tablet and phone.');
}

const verificationEnvironment = {
  lifecycle, run, policyEnabled, gatewayPath, connectionPath, authenticationPath, gatewayBackupPath,
  connectionBackupPath, authenticationBackupPath, recoveryMarkerPath, startRecoveryGuardian, freePort, capture,
  projectRoot, dataRoot, waitFor, webkitBrowser, helpOnly, agencyShellEnabled,
  valuationIntakeOnly, verifyValuationIntakeResume, valuationRegisterOnly, verifyValuationRegister, verifyOfficeHelp, mobileOnly,
  verifyMobileShell, verifyAgencyMobileShellHeader, verifyMobilePageHeader,
  emailAction, uploadFixture, sha256, receiptPath, verifierURL: new URL(import.meta.url),
};

try {
  const state = await verifyWorkspaceSetup(verificationEnvironment);
  if (!state.done) {
    await verifyWorkspaceChat(verificationEnvironment, state);
    await verifyWorkspaceScope(verificationEnvironment, state);
  }
} finally {
  await cleanup();
}

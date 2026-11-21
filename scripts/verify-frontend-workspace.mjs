import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { chromium, webkit } from 'playwright';
import { assertBrowserPolicyUnpatched, patchBrowserPolicy } from '../runtime/patch-browser-policy.mjs';

const projectRoot = resolve('.');
const require = createRequire(import.meta.url);
const gatewayPath = require.resolve('@deepseek-ai/dsh-api-gateway');
const connectionPath = require.resolve('@deepseek-ai/dsh-client-connection');
const policyEnabled = process.argv.includes('--browser-policy');
const helpOnly = process.argv.includes('--office-help');
const valuationIntakeOnly = process.argv.includes('--valuation-intake');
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

/** @type {import('playwright').Browser | undefined} */
let browser;
/** @type {import('node:child_process').ChildProcess | undefined} */
let smoke;
let smokeOutput = '';
/** @type {number | undefined} */
let runtimePort;
/** @type {number | undefined} */
let fixturePort;
/** @type {Buffer | undefined} */
let originalGateway;
/** @type {Buffer | undefined} */
let originalConnection;
/** @type {Promise<void> | undefined} */
let cleanupPromise;
/** @type {Set<import('node:child_process').ChildProcess>} */
const activeChildren = new Set();
const gatewayBackupPath = resolve(dataRoot, 'dsh-api-gateway.original');
const connectionBackupPath = resolve(dataRoot, 'dsh-client-connection.original');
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
  const child = spawn(command, args, { cwd: projectRoot, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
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
    await new Promise(resolvePromise => { setTimeout(resolvePromise, 50); });
  }
  throw new Error(`Timed out waiting for ${name}${lastError instanceof Error ? `: ${lastError.message}` : ''}\n${smokeOutput}`);
}

async function stopSmoke() {
  if (!smoke || smoke.exitCode !== null || smoke.signalCode !== null) return;
  const active = smoke;
  const stopped = once(active, 'exit', { signal: AbortSignal.timeout(10_000) });
  if (runtimePort !== undefined) {
    await fetch(`http://127.0.0.1:${runtimePort}/__bridge/stop`, {
      method: 'POST', signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }
  active.kill('SIGTERM');
  await stopped.catch(() => { active.kill('SIGKILL'); });
}

async function cleanup() {
  cleanupPromise ??= (async () => {
    await browser?.close().catch(() => undefined);
    await stopSmoke();
    for (const child of activeChildren) child.kill('SIGTERM');
    let restored = originalGateway === undefined && originalConnection === undefined;
    try {
      if (!restored) {
        const gateway = originalGateway ?? await readFile(gatewayBackupPath);
        const connection = originalConnection ?? await readFile(connectionBackupPath);
        await Promise.all([writeFile(gatewayPath, gateway), writeFile(connectionPath, connection)]);
        assert.deepEqual(await readFile(gatewayPath), gateway, 'Gateway bundle was not restored after the workspace proof');
        assert.deepEqual(await readFile(connectionPath), connection, 'Connection bundle was not restored after the workspace proof');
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
const [ownerText, marker, gatewayBackup, connectionBackup, gateway, connection] = process.argv.slice(1);
const owner = Number(ownerText);
const timer = setInterval(() => {
  if (!fs.existsSync(marker)) { clearInterval(timer); process.exit(0); }
  try { process.kill(owner, 0); return; } catch {}
  try {
    fs.copyFileSync(gatewayBackup, gateway);
    fs.copyFileSync(connectionBackup, connection);
    if (!fs.readFileSync(gatewayBackup).equals(fs.readFileSync(gateway))) throw new Error('gateway recovery mismatch');
    if (!fs.readFileSync(connectionBackup).equals(fs.readFileSync(connection))) throw new Error('connection recovery mismatch');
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
    gatewayBackupPath, connectionBackupPath, gatewayPath, connectionPath,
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
  await composer.fill('/property-valuation VALUATION_INTAKE_RESUME_FIXTURE W91 X0T2, Example House, Sampletown. I confirm the address and report a BER A2.');
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  await waitFor('valuation intake composer readiness', async () => send.isEnabled());
  await send.click();

  await page.getByRole('heading', { name: 'No CRM property matched W91 X0T2. How would you like to proceed?', exact: true })
    .waitFor({ state: 'visible', timeout: 30_000 }).catch(async error => {
      throw new Error(`The CRM no-match question did not open: ${error instanceof Error ? error.message : String(error)}\n${(await page.locator('body').innerText()).slice(0, 4_000)}\nRuntime: ${smokeOutput}`);
    });
  assert.equal(await page.getByRole('radio', { name: 'Use a property from CRM', exact: true }).count(), 0);
  await page.getByRole('radio', { name: 'Enter property details manually (unlinked)', exact: true }).last().click();
  await page.getByRole('button', { name: 'Submit', exact: true }).last().click();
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
  assert.deepEqual(intakeTools, ['estate_valuation_property_search', 'ask_user_question', 'ask_user_question']);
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

try {
  await (async () => {
  await run(process.execPath, ['scripts/build-packages.mjs'], 240_000);
  if (policyEnabled) {
    await assertBrowserPolicyUnpatched({ gatewayPath, connectionPath });
    [originalGateway, originalConnection] = await Promise.all([readFile(gatewayPath), readFile(connectionPath)]);
    await Promise.all([
      writeFile(gatewayBackupPath, originalGateway, { mode: 0o600 }),
      writeFile(connectionBackupPath, originalConnection, { mode: 0o600 }),
    ]);
    await writeFile(recoveryMarkerPath, 'active\n', { mode: 0o600 });
    startRecoveryGuardian();
    await patchBrowserPolicy({ gatewayPath, connectionPath });
  }

  runtimePort = await freePort();
  fixturePort = await freePort();
  const nativePort = await freePort();
  smoke = capture(spawn(process.execPath, ['scripts/smoke.mjs'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...(policyEnabled ? { DSH_ENABLE_BROWSER_PRODUCT_POLICY: '1' } : {}),
      OFFICE_SMOKE_DATA: dataRoot,
      OFFICE_BRIDGE_PORT: String(runtimePort),
      OFFICE_NATIVE_PORT: String(nativePort),
      OFFICE_SMOKE_GATEWAY_PORT: String(fixturePort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const runtimeBase = `http://127.0.0.1:${runtimePort}`;
  await waitFor('assembled Harness runtime readiness', async () => (await fetch(`${runtimeBase}/__bridge/ready`)).ok);

  browser = await (webkitBrowser ? webkit : chromium).launch({
    headless: true,
    ...(webkitBrowser ? {} : { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }),
  });
  const context = await browser.newContext({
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
    const response = await fetch(`http://127.0.0.1:${fixturePort}/fixture/todo-messages${url.search}`);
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
    await verifyValuationIntakeResume(page, browserRequests, fixturePort, 'My workspace');
    assert.deepEqual(pageErrors, [], `Valuation intake page errors: ${pageErrors.join(' | ')}`);
    const moduleErrors = consoleMessages.filter(message => /(?:jsx-runtime|invalid hook|react|module not found|cannot find module|referenceerror|typeerror)/iu.test(message));
    assert.deepEqual(moduleErrors, [], `Valuation intake React/module errors: ${moduleErrors.join(' | ')}`);
    console.log(JSON.stringify({ passed: true, valuationIntakeResume: true, pageErrors }));
    return;
  }
  if (helpOnly) {
    await verifyOfficeHelp(page);
    assert.deepEqual(pageErrors, [], `Help workspace page errors: ${pageErrors.join(' | ')}`);
    return;
  }
  const screenshotDirectory = process.env.DSH_SIDEBAR_SCREENSHOT_DIR;
  if (mobileOnly) {
    await verifyMobileShell(page, screenshotDirectory);
    assert.deepEqual(pageErrors, []);
    console.log(JSON.stringify({ passed: true, browser: webkitBrowser ? 'webkit' : 'chromium', mobileOnly: true, pageErrors }));
    return;
  }
  // Exercise the native shell modal, not a replica inside the account fixture.
  const captureButton = page.getByRole('button', { name: 'Add to-do', exact: true });
  await captureButton.click();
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
  await captureButton.click();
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
  await captureButton.click();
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
  await page.waitForTimeout(250);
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
    assert.deepEqual(await more.getByRole('menuitem').allTextContents(), ['Add to-do', 'Calendar', 'To-Do', 'Email', 'Scheduled tasks', 'Frontend verifier']);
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
  await page.getByRole('region', { name: 'Email', exact: true }).waitFor({ state: 'visible' });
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
  await page.waitForTimeout(1_000);
  const scheduleHeading = page.getByRole('heading', { name: 'Scheduled tasks', exact: true });
  const scheduleButton = page.getByRole('button', { name: 'Scheduled tasks', exact: true });
  const scheduleMarkup = await scheduleButton.evaluate(element => element.outerHTML);
  assert.equal(await scheduleHeading.count(), 1, `Scheduled tasks view did not mount:\n${(await page.locator('body').innerText()).slice(0, 4_000)}\nButton: ${scheduleMarkup}\nPage errors: ${pageErrors.join(' | ')}\nConsole: ${consoleMessages.join(' | ')}`);
  if (agencyShellEnabled) {
    await verifyAgencyMobileShellHeader(
      page,
      page.locator('.dsh-mobile-topbar').getByRole('heading', { name: 'Scheduled tasks', exact: true }),
    );
  } else {
    await verifyMobilePageHeader(page, scheduleHeading);
  }

  await waitFor('native schedule screen in workspace URL', () => new URL(page.url()).searchParams.get('screen') === 'scheduled');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Scheduled tasks', exact: true }).waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).searchParams.get('screen'), 'scheduled', 'Refreshing lost the native scheduled-task screen');
  await page.addStyleTag({ path: resolve('apps/frontend/public/paper-tokens.css') });
  await page.addStyleTag({ path: resolve('apps/frontend/public/office-theme.css') });
  await page.getByTestId('office-schedule-page').getByRole('button', { name: 'New task', exact: true }).click();
  const createTaskPanel = page.locator('aside[aria-label="New scheduled task"]');
  await createTaskPanel.getByText('Send results to', { exact: true }).waitFor({ state: 'visible' });
  await createTaskPanel.getByRole('textbox', { name: 'Name', exact: true }).fill('Frontend schedule proof');
  await createTaskPanel.getByRole('textbox', { name: 'Instructions', exact: true }).fill('Return one brief local fixture response for the assembled schedule proof.');
  if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'schedule-details.png') });
  await createTaskPanel.getByRole('button', { name: 'Next', exact: true }).click();
  await createTaskPanel.getByRole('heading', { name: 'Schedule', exact: true }).waitFor({ state: 'visible' });
  if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'schedule-schedule.png') });
  await createTaskPanel.getByRole('button', { name: 'Details', exact: true }).click();
  assert.equal(await createTaskPanel.getByRole('textbox', { name: 'Name', exact: true }).inputValue(), 'Frontend schedule proof');
  await createTaskPanel.getByRole('button', { name: 'Next', exact: true }).click();
  await createTaskPanel.getByRole('button', { name: 'Create a task', exact: true }).click();
  const taskDetail = page.locator('aside[aria-label="Task details"]');
  await taskDetail.getByRole('heading', { name: 'Frontend schedule proof', exact: true }).waitFor({ state: 'visible' });
  await taskDetail.getByRole('textbox', { name: 'Name', exact: true }).fill('Frontend schedule proof edited');
  await taskDetail.getByRole('textbox', { name: 'Instructions', exact: true }).fill('Return the edited brief local fixture response for the assembled schedule proof.');
  await taskDetail.getByRole('button', { name: 'Next', exact: true }).click();
  const saveSchedule = taskDetail.getByRole('button', { name: 'Save changes', exact: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await waitFor('phone schedule editor to fill the workspace', async () => {
    const bounds = await taskDetail.boundingBox();
    return bounds !== null && bounds.x < 1 && bounds.width >= 389;
  });
  await waitFor('desktop sidebar to clear the agency phone editor', async () => (
    !await page.locator('[data-sidebar-mask] + div').isVisible()
  ));
  assert.equal(await page.locator('.office-schedule__toolbar').isVisible(), false,
    'The phone schedule editor did not replace the list controls');
  const scheduleDetailBounds = await page.locator('.office-schedule__detail-pane').boundingBox();
  const scheduleSaveBounds = await saveSchedule.boundingBox();
  assert(scheduleDetailBounds && scheduleSaveBounds && scheduleSaveBounds.height >= 44
    && scheduleSaveBounds.y + scheduleSaveBounds.height <= scheduleDetailBounds.y + scheduleDetailBounds.height,
  `The phone schedule actions are not persistent 44px controls: ${JSON.stringify({ scheduleDetailBounds, scheduleSaveBounds })}`);
  if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'schedule-editor-mobile.png') });
  await saveSchedule.click();
  await taskDetail.getByRole('heading', { name: 'Frontend schedule proof edited', exact: true }).waitFor({ state: 'visible' });
  if (agencyShellEnabled) {
    const back = page.locator('.dsh-mobile-topbar').getByRole('button', { name: 'Back', exact: true });
    await back.waitFor({ state: 'visible' });
    await back.click();
    await taskDetail.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Frontend schedule proof edited', exact: true }).click();
    await taskDetail.waitFor({ state: 'visible' });
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await taskDetail.getByRole('button', { name: 'Scheduled task actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Run now', exact: true }).click();
  await waitFor('native schedule run request', () => browserRequests.some(request => request.method === 'POST' && request.path === '/api/schedule/run'));
  await taskDetail.getByRole('tab', { name: 'Records', exact: true }).click();
  await taskDetail.locator('section[aria-label="Saved delivery record"]').first().waitFor({ state: 'visible', timeout: 60_000 });
  await taskDetail.getByRole('tab', { name: 'Rules', exact: true }).click();
  await waitFor('schedule actions after local delivery', async () => taskDetail.getByRole('button', { name: 'Scheduled task actions', exact: true }).isEnabled());
  await page.setViewportSize({ width: 390, height: 844 });
  await waitFor('phone schedule detail to fill the workspace', async () => {
    const bounds = await taskDetail.boundingBox();
    return bounds !== null && bounds.x < 1 && bounds.width >= 389;
  });
  await taskDetail.getByRole('button', { name: 'Scheduled task actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete task', exact: true }).click();
  const deleteTaskDialog = page.getByRole('dialog', { name: 'Delete this scheduled task?', exact: true });
  await deleteTaskDialog.waitFor({ state: 'visible' });
  await page.waitForTimeout(200);
  const keepSchedule = deleteTaskDialog.getByRole('button', { name: 'Keep scheduled task', exact: true });
  const deleteSchedule = deleteTaskDialog.getByRole('button', { name: 'Delete scheduled task', exact: true });
  const [keepBounds, deleteBounds] = await Promise.all([keepSchedule.boundingBox(), deleteSchedule.boundingBox()]);
  assert(keepBounds && deleteBounds && keepBounds.height >= 44 && deleteBounds.height >= 44,
    `The phone schedule dialog actions are below 44px: ${JSON.stringify({ keepBounds, deleteBounds })}`);
  if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'schedule-delete-dialog-mobile.png') });
  await deleteSchedule.click();
  await page.getByRole('button', { name: 'Frontend schedule proof edited', exact: true }).waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1440, height: 960 });

  await page.waitForTimeout(1_000);
  const sessionItems = page.getByRole('treeitem');
  let sessionTexts = await sessionItems.allTextContents();
  if (!sessionTexts.some(text => !text.includes('My workspace'))) {
    await sessionItems.filter({ hasText: 'My workspace' }).click();
    await page.waitForTimeout(500);
    sessionTexts = await sessionItems.allTextContents();
  }
  if (!sessionTexts.some(text => !text.includes('My workspace'))) {
    await page.getByRole('button', { name: agencyShellEnabled ? 'New chat' : 'New task', exact: true }).last().click();
    await page.waitForTimeout(1_000);
    sessionTexts = await sessionItems.allTextContents();
  }
  assert.ok(sessionTexts.some(text => !text.includes('My workspace')), `Native session did not appear in the tree: ${JSON.stringify(sessionTexts)}\n${(await page.locator('body').innerText()).slice(0, 4_000)}`);
  const sessionItem = sessionItems.filter({ hasNotText: 'My workspace' }).last();
  await sessionItem.click();
  const composer = page.getByRole('textbox').last();
  await composer.waitFor({ state: 'visible' });
  await composer.fill('');
  await composer.click();
  await page.keyboard.type('/');
  const slashMenu = page.getByRole('listbox', { name: 'Trigger suggestions' });
  const valuationOption = slashMenu.getByRole('option', { name: /^property-valuation\b/u });
  await valuationOption.waitFor({ state: 'visible' });
  assert.equal(await slashMenu.getByRole('option').count(), 2);
  await slashMenu.getByRole('option', { name: /^help\b/u }).waitFor({ state: 'visible' });
  await valuationOption.click();
  await waitFor('valuation command in the draft', async () => (await composer.textContent())?.trim() === '/property-valuation');
  await page.keyboard.type('Verify the assembled workspace UI with one brief response. SCROLL_TABLE_PROOF VALUATION_SLASH_PROOF');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await page.getByText('The local integration test completed successfully.', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 });
  await page.getByText('The model received the valuation skill instructions.', { exact: true }).waitFor({ state: 'visible' });

  const tableScroll = page.locator('.md-table-wide[tabindex]').last();
  await tableScroll.waitFor({ state: 'visible' });
  const tableGeometry = await tableScroll.evaluate(element => ({
    overflow: globalThis.getComputedStyle(element).overflowX,
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  assert.equal(tableGeometry.overflow, 'auto', `Wide chat table cannot scroll without hover: ${JSON.stringify(tableGeometry)}`);
  assert.ok(tableGeometry.scrollWidth > tableGeometry.clientWidth, `Chat table fixture did not overflow: ${JSON.stringify(tableGeometry)}`);
  await tableScroll.focus();
  await page.keyboard.press('ArrowRight');
  await waitFor('keyboard scrolling of a wide chat table', async () => (await tableScroll.evaluate(element => element.scrollLeft)) > 0);
  if (process.env.DSH_CHAT_SCREENSHOT) await page.screenshot({ path: resolve(process.env.DSH_CHAT_SCREENSHOT) });

  const goodResponse = page.getByRole('button', { name: 'Good response', exact: true });
  await goodResponse.last().click();
  const feedbackDialog = page.getByRole('dialog', { name: 'Submit feedback', exact: true });
  await feedbackDialog.getByRole('button', { name: 'Submit', exact: true }).click();
  const removeRating = page.getByRole('button', { name: 'Remove rating', exact: true });
  await removeRating.waitFor({ state: 'visible' });
  assert.equal(await removeRating.getAttribute('aria-pressed'), 'true');
  await removeRating.click();
  await goodResponse.last().waitFor({ state: 'visible' });

  const moreActions = page.getByRole('button', { name: 'More actions', exact: true });
  await moreActions.click();
  await page.getByRole('menuitem', { name: 'Copy Session as Markdown', exact: true }).click();
  await page.getByText('Session copied as Markdown.', { exact: true }).waitFor({ state: 'visible' });
  const markdown = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(markdown, /Verify the assembled workspace UI with one brief response\./u);
  assert.match(markdown, /The local integration test completed successfully\./u);

  await moreActions.click();
  const exportedSessionKey = await sessionItem.getAttribute('data-row-key');
  assert(typeof exportedSessionKey === 'string' && exportedSessionKey.startsWith('session:'), 'The exported conversation had no native session identity');
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Download session log', exact: true }).click();
  const downloadDialog = page.getByRole('dialog', { name: 'Session download started', exact: true });
  await downloadDialog.waitFor({ state: 'visible' }).catch(async error => {
    throw new Error(`Session export UI did not complete: ${error instanceof Error ? error.message : String(error)}\n${(await page.locator('body').innerText()).slice(-4_000)}\nRequests: ${JSON.stringify(browserRequests.slice(-30))}\nFailures: ${JSON.stringify(failedResponses.slice(-10))}`);
  });
  const sessionDownload = await downloadPromise;
  const downloadedPath = await sessionDownload.path();
  assert(downloadedPath !== null, 'The session export did not produce a downloaded file');
  assert.equal(sessionDownload.suggestedFilename(), `dsh-session-${exportedSessionKey.slice('session:'.length)}.zip`);
  const downloadedArchive = await readFile(downloadedPath);
  assert(downloadedArchive.length > 0, 'The downloaded session export was empty');
  assert.equal(downloadedArchive.subarray(0, 2).toString('ascii'), 'PK', 'The session export was not a ZIP archive');
  await downloadDialog.getByRole('button', { name: 'Close', exact: true }).last().click();

  if (!webkitBrowser) {
    const uploads = () => browserRequests.filter(({ method, path }) => method === 'POST' && path.endsWith('/uploadFileBinary')).length;
    await page.setViewportSize({ width: 390, height: 844 });
    const microphone = page.getByRole('button', { name: 'Record voice note', exact: true });
    const microphoneBounds = await microphone.boundingBox();
    assert(microphoneBounds && microphoneBounds.width >= 44 && microphoneBounds.height >= 44, 'The native microphone is too small on a phone');
    const uploadCount = uploads();
    await microphone.click();
    const recording = page.getByRole('dialog', { name: 'Record voice note', exact: true });
    const stopRecording = recording.getByRole('button', { name: 'Stop recording', exact: true });
    await stopRecording.waitFor({ state: 'visible' });
    await recording.getByRole('button', { name: 'Cancel', exact: true }).click();
    await recording.waitFor({ state: 'hidden' });
    assert.equal(uploads(), uploadCount, 'Cancelling voice capture uploaded audio');
    await microphone.click();
    await stopRecording.waitFor({ state: 'visible' });
    // Collect audio from Chromium's synthetic input before stopping the native recorder.
    await page.waitForTimeout(300);
    await stopRecording.click();
    const review = page.getByRole('dialog', { name: 'Review voice note', exact: true });
    const playback = review.locator('audio[controls]');
    await playback.waitFor({ state: 'visible' });
    await waitFor('native voice playback', () => playback.evaluate(audio => audio instanceof HTMLAudioElement && audio.readyState >= 1));
    assert.equal(uploads(), uploadCount, 'Voice capture uploaded audio before attachment was confirmed');
    await review.getByRole('button', { name: 'Attach recording', exact: true }).click();
    await page.getByText(/^Voice note .*\.(?:m4a|webm)$/u).waitFor({ state: 'visible' });
    await waitFor('native voice attachment upload', () => uploads() === uploadCount + 1);
    await page.setViewportSize({ width: 1440, height: 960 });
  }

  const chooserEvent = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach files', exact: true }).click();
  await (await chooserEvent).setFiles(uploadFixture);
  await page.getByText('frontend-proof.txt', { exact: true }).waitFor({ state: 'visible' });
  await composer.fill('Confirm that the attached local fixture reached the assembled conversation.');
  const sendMessage = page.getByRole('button', { name: 'Send message', exact: true });
  await sendMessage.waitFor({ state: 'visible' });
  await waitFor('attachment upload readiness', async () => sendMessage.isEnabled());
  await sendMessage.click();
  await page.getByText('The local integration test completed successfully.', { exact: true }).nth(1).waitFor({ state: 'visible', timeout: 30_000 });

  let workspaceItem = page.getByRole('treeitem').filter({ hasText: 'My workspace' });
  await workspaceItem.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  const renameWorkspaceDialog = page.getByRole('dialog', { name: 'Rename workspace', exact: true });
  await renameWorkspaceDialog.getByRole('textbox', { name: 'Workspace name', exact: true }).fill('Frontend proof workspace');
  await renameWorkspaceDialog.getByRole('button', { name: 'Rename', exact: true }).click();
  workspaceItem = page.getByRole('treeitem').filter({ hasText: 'Frontend proof workspace' });
  await workspaceItem.waitFor({ state: 'visible' });

  const mutableSessionKey = exportedSessionKey;
  let mutableSession = page.locator(`[role="treeitem"][data-row-key="${mutableSessionKey}"]`);
  await mutableSession.hover();
  await mutableSession.getByRole('button', { name: 'Pin session', exact: true }).click();
  await mutableSession.getByRole('button', { name: 'Unpin session', exact: true }).waitFor({ state: 'visible' });
  await mutableSession.getByRole('button', { name: 'Unpin session', exact: true }).click();
  await mutableSession.getByRole('button', { name: 'Pin session', exact: true }).waitFor({ state: 'visible' });
  await mutableSession.getByRole('button', { name: 'Archive session', exact: true }).click();
  await mutableSession.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'undo', exact: true }).click();
  mutableSession = page.locator(`[role="treeitem"][data-row-key="${mutableSessionKey}"]`);
  await mutableSession.waitFor({ state: 'visible' });
  await mutableSession.click();
  await page.getByRole('textbox').last().waitFor({ state: 'visible' });

  /** @param {string} prompt */
  const createCompletedWorkspaceSession = async prompt => {
    const createCount = browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length;
    const previousKey = await page.locator('[role="treeitem"][aria-selected="true"][data-row-key^="session:"]').getAttribute('data-row-key');
    await workspaceItem.hover();
    await workspaceItem.getByRole('button', { name: 'New session in Frontend proof workspace', exact: true }).click();
    await waitFor('same-workspace session creation', () => browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length > createCount);
    const selected = page.locator('[role="treeitem"][aria-selected="true"][data-row-key^="session:"]');
    await waitFor('same-workspace session selection', async () => {
      const key = await selected.getAttribute('data-row-key');
      return key !== null && key !== previousKey;
    });
    const composer = page.getByRole('textbox').last();
    await composer.fill(prompt);
    const send = page.getByRole('button', { name: 'Send message', exact: true });
    await waitFor('same-workspace composer readiness', async () => send.isEnabled());
    await send.click();
    await page.getByText('The local integration test completed successfully.', { exact: true }).last().waitFor({ state: 'visible', timeout: 30_000 });
    const key = await selected.getAttribute('data-row-key');
    assert(key?.startsWith('session:'), 'The completed workspace session had no native row key');
    const row = page.locator(`[role="treeitem"][data-row-key="${key}"]`);
    await waitFor('completed reorderable workspace session', async () => row.getAttribute('draggable').then(value => value === 'true'));
    return { key: /** @type {string} */ (key), row };
  };

  await verifyValuationIntakeResume(page, browserRequests, fixturePort, 'Frontend proof workspace');

  // Exercise the real native tool/result projection, card and parent-to-panel
  // intent. The model is a local fixture and the task is created and read via
  // the real To-Do owner on a temporary store; no customer data is involved.
  // The account iframe intentionally remains a
  // minimal host fixture, so its receipt is not proof of task linking.
  const todoProofResponse = await fetch(`http://127.0.0.1:${fixturePort}/fixture/todo-proof`);
  assert(todoProofResponse.ok, 'The local To-Do owner fixture was unavailable');
  const todoProof = /** @type {{ taskId: string }} */ (await todoProofResponse.json());
  const preparedSession = await createCompletedWorkspaceSession('TODO_PREPARE_NATIVE_PROOF');
  const prepareAction = page.getByRole('button', { name: 'Prepare conversation', exact: true });
  await prepareAction.waitFor({ state: 'visible', timeout: 30_000 });
  const promptsBeforePrepare = browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/prompt').length;
  await prepareAction.click();
  const todoFrame = page.locator('iframe.dsh-office-account-panel[data-office-section="todo"]');
  await todoFrame.waitFor({ state: 'visible' });
  await waitFor('To-Do prepare intent in account panel', async () => {
    const raw = await todoFrame.contentFrame().locator('body').getAttribute('data-todo-prepare');
    if (!raw) return false;
    const intent = JSON.parse(raw);
    assert.equal(intent.taskId, todoProof.taskId);
    assert.match(intent.requestId, /^[0-9a-f-]{36}$/u);
    return true;
  });
  assert.equal(browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/prompt').length,
    promptsBeforePrepare, 'Preparing a To-Do conversation sent a prompt');
  if (process.env.DSH_VERIFY_TODO_NAVIGATION === '1' && !agencyShellEnabled) {
    const panels = page.getByRole('navigation', { name: 'Global panels' });
    const todoPanel = panels.getByRole('button', { name: 'To-Do', exact: true });
    const calendarPanel = panels.getByRole('button', { name: 'Calendar', exact: true });
    const targetSession = preparedSession.key.slice('session:'.length);
    // Reserve and commit a real native draft, then simulate navigation away
    // between commit and open. A rejected open must acknowledge the same
    // identity and retain the reservation for an exact retry.
    const openRetry = await todoFrame.contentFrame().locator('body').evaluate(async () => {
      const value = { requestId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
      /** @param {string} type @param {string} expected @param {object} payload */
      const request = (type, expected, payload) => new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); reject(new Error(`${expected} timed out`)); }, 10000);
        /** @param {MessageEvent} event */
        const receive = event => {
          if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== expected
            || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
          clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data);
        };
        globalThis.addEventListener('message', receive);
        globalThis.parent.postMessage({ type, value: payload }, globalThis.location.origin);
      });
      const prepared = await request('dsh-office:prepare-todo-chat', 'dsh-office:todo-chat-prepared', value);
      if (/** @type {{error?: string}} */ (prepared).error) throw new Error('Native To-Do reservation failed');
      const committed = await request('dsh-office:commit-todo-chat', 'dsh-office:todo-chat-committed', { ...value, prompt: 'Review the prepared task.' });
      if (/** @type {{error?: string}} */ (committed).error) throw new Error('Native To-Do draft commit failed');
      return value;
    });
    // Let the native reservation lease expire, then reacquire the same durable
    // session and recreate its draft using the original request identity.
    await page.waitForTimeout(31_000);
    await todoFrame.contentFrame().locator('body').evaluate(async (_body, value) => {
      /** @param {string} type @param {string} expected @param {object} payload */
      const request = (type, expected, payload) => new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); reject(new Error(`${expected} timed out`)); }, 10000);
        /** @param {MessageEvent} event */
        const receive = event => {
          if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== expected
            || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
          clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data);
        };
        globalThis.addEventListener('message', receive);
        globalThis.parent.postMessage({ type, value: payload }, globalThis.location.origin);
      });
      const expired = await request('dsh-office:open-todo-chat', 'dsh-office:todo-chat-opened', value);
      if (!/** @type {{error?: string}} */ (expired).error) throw new Error('Idle native reservation did not expire');
      const prepared = await request('dsh-office:prepare-todo-chat', 'dsh-office:todo-chat-prepared', value);
      if (/** @type {{error?: string}} */ (prepared).error) throw new Error('Expired reservation could not be reacquired');
      const committed = await request('dsh-office:commit-todo-chat', 'dsh-office:todo-chat-committed', { ...value, prompt: 'Review the prepared task.' });
      if (/** @type {{error?: string}} */ (committed).error) throw new Error('Reacquired draft could not be committed');
    }, openRetry);
    await calendarPanel.click();
    await page.locator('iframe.dsh-office-account-panel[data-office-section="calendar"]:visible').waitFor();
    const openInactive = await todoFrame.contentFrame().locator('body').evaluate(async (_body, value) => new Promise(resolvePromise => {
      const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); resolvePromise({ error: 'timeout' }); }, 5000);
      /** @param {MessageEvent} event */
      const receive = event => {
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-chat-opened'
          || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
        clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data);
      };
      globalThis.addEventListener('message', receive);
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-chat', value }, globalThis.location.origin);
    }), openRetry);
    assert.match(String(/** @type {{ error?: string }} */ (openInactive).error), /could not be opened/iu, 'Inactive To-Do must receive a prompt open failure');
    await todoPanel.click();
    await todoFrame.waitFor({ state: 'visible' });
    const openAcknowledgement = await todoFrame.contentFrame().locator('body').evaluate(async (_body, value) => new Promise(resolvePromise => {
      const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); resolvePromise({ error: 'timeout' }); }, 10000);
      /** @param {MessageEvent} event */
      const receive = event => {
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-chat-opened'
          || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
        clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data);
      };
      globalThis.addEventListener('message', receive);
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-chat', value }, globalThis.location.origin);
    }), openRetry);
    assert.equal(/** @type {{ error?: string }} */ (openAcknowledgement).error, undefined, 'Retry did not acknowledge the same reserved conversation');
    await page.locator('[contenteditable="true"]').filter({ hasText: 'Review the prepared task.' }).waitFor({ state: 'visible', timeout: 10000 });
    await todoPanel.click();
    await todoFrame.waitFor({ state: 'visible' });
    const alreadyOpened = await todoFrame.contentFrame().locator('body').evaluate(async (_body, value) => new Promise(resolvePromise => {
      const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); resolvePromise({ error: 'timeout' }); }, 5000);
      /** @param {MessageEvent} event */
      const receive = event => {
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-chat-opened'
          || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
        clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data);
      };
      globalThis.addEventListener('message', receive);
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-chat', value }, globalThis.location.origin);
    }), openRetry);
    assert.match(String(/** @type {{ error?: string }} */ (alreadyOpened).error), /could not be opened/iu, 'A completed conversation reservation remained active');
    const abandonedRetry = await todoFrame.contentFrame().locator('body').evaluate(async () => {
      const value = { requestId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
      return new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); reject(new Error('To-Do reservation timed out')); }, 10000);
        /** @param {MessageEvent} event */
        const receive = event => {
          if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-chat-prepared'
            || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
          clearTimeout(timer); globalThis.removeEventListener('message', receive);
          if (event.data.error) reject(new Error('To-Do reservation failed')); else resolvePromise(value);
        };
        globalThis.addEventListener('message', receive);
        globalThis.parent.postMessage({ type: 'dsh-office:prepare-todo-chat', value }, globalThis.location.origin);
      });
    });
    await calendarPanel.click();
    await page.locator('iframe.dsh-office-account-panel[data-office-section="calendar"]:visible').waitFor();
    await todoFrame.contentFrame().locator('body').evaluate(async (_body, value) => new Promise(resolvePromise => {
      const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); resolvePromise(undefined); }, 5000);
      /** @param {MessageEvent} event */
      const receive = event => {
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-chat-opened'
          || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
        clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(undefined);
      };
      globalThis.addEventListener('message', receive);
      globalThis.parent.postMessage({ type: 'dsh-office:abandon-todo-chat', value }, globalThis.location.origin);
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-chat', value }, globalThis.location.origin);
    }), abandonedRetry);
    await todoPanel.click();
    await todoFrame.waitFor({ state: 'visible' });
    const abandonedOpen = await todoFrame.contentFrame().locator('body').evaluate(async (_body, value) => new Promise(resolvePromise => {
      const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); resolvePromise({ error: 'timeout' }); }, 5000);
      /** @param {MessageEvent} event */
      const receive = event => {
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-chat-opened'
          || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
        clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data);
      };
      globalThis.addEventListener('message', receive);
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-chat', value }, globalThis.location.origin);
    }), abandonedRetry);
    assert.match(String(/** @type {{ error?: string }} */ (abandonedOpen).error), /could not be opened/iu, 'An inactive panel failed to abandon its exact reservation');
    await calendarPanel.click();
    await page.locator('iframe.dsh-office-account-panel[data-office-section="calendar"]:visible').waitFor();
    const inactive = await todoFrame.contentFrame().locator('body').evaluate(async (_body, sessionId) => new Promise(resolvePromise => {
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); resolvePromise('timeout'); }, 5000);
      /** @param {MessageEvent} event */
      const receive = event => {
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-message-opened' || event.data?.requestId !== requestId) return;
        clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data.error ?? 'success');
      };
      globalThis.addEventListener('message', receive);
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-message', value: { requestId, sessionId, sequence: 0 } }, globalThis.location.origin);
    }), targetSession);
    assert.match(String(inactive), /interrupted/u, 'An inactive To-Do panel must get an immediate interrupted response');
    await todoPanel.click();
    await todoFrame.waitFor({ state: 'visible' });

    // Hold one native request after its opening acknowledgement so that the
    // shell's expected and later navigation transitions can be observed.
    const held = await page.evaluate(() => {
      const requestId = crypto.randomUUID();
      const proof = { requestId, opened: false, cancelled: false, statuses: /** @type {string[]} */ ([]) };
      /** @param {Event} event */
      const cancel = event => {
        if ((/** @type {CustomEvent<{requestId?: string}>} */ (event)).detail?.requestId === requestId) proof.cancelled = true;
      };
      globalThis.addEventListener('dsh-office:cancel-chat-message', cancel);
      globalThis.addEventListener('dsh-office:open-chat-message-result', event => {
        const value = /** @type {CustomEvent<{requestId?: string; status?: string}>} */ (event).detail;
        if (value?.requestId === requestId && value.status) proof.statuses.push(value.status);
      });
      Object.assign(globalThis, { __dshHeldTodoJump: proof });
      return requestId;
    });
    await todoFrame.contentFrame().locator('body').evaluate((_body, input) => {
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-message', value: { requestId: input.requestId, sessionId: input.sessionId, sequence: 0 } }, globalThis.location.origin);
    }, { requestId: held, sessionId: targetSession });
    await waitFor('held message jump opening', () => page.evaluate(() => Boolean((/** @type {Window & {__dshHeldTodoJump?: {opened: boolean}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump?.opened)));
    await preparedSession.row.click();
    await todoFrame.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => Boolean((/** @type {Window & {__dshHeldTodoJump?: {cancelled: boolean}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump?.cancelled)), false,
      'The expected switch to the requested conversation cancelled the jump');
    await calendarPanel.click();
    await waitFor('message jump cancellation after later panel navigation', () => page.evaluate(() => Boolean((/** @type {Window & {__dshHeldTodoJump?: {cancelled: boolean}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump?.cancelled))).catch(async error => {
      throw new Error(`${String(error)}\nJump proof: ${JSON.stringify(await page.evaluate(() => (/** @type {Window & {__dshHeldTodoJump?: unknown}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump))}\nVisible frames: ${JSON.stringify(await page.locator('iframe.dsh-office-account-panel:visible').allTextContents())}\nConsole: ${consoleMessages.slice(-20).join(' | ')}`);
    });

    await todoPanel.click();
    await todoFrame.waitFor({ state: 'visible' });
    const switched = await page.evaluate(() => {
      const requestId = crypto.randomUUID();
      const proof = { requestId, opened: false, cancelled: false };
      globalThis.addEventListener('dsh-office:cancel-chat-message', event => {
        if ((/** @type {CustomEvent<{requestId?: string}>} */ (event)).detail?.requestId === requestId) proof.cancelled = true;
      });
      Object.assign(globalThis, { __dshHeldTodoJump: proof });
      return requestId;
    });
    await todoFrame.contentFrame().locator('body').evaluate((_body, input) => {
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-message', value: { requestId: input.requestId, sessionId: input.sessionId, sequence: 0 } }, globalThis.location.origin);
    }, { requestId: switched, sessionId: targetSession });
    await waitFor('second held message jump opening', () => page.evaluate(() => Boolean((/** @type {Window & {__dshHeldTodoJump?: {opened: boolean}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump?.opened)));
    await preparedSession.row.click();
    await todoFrame.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => Boolean((/** @type {Window & {__dshHeldTodoJump?: {cancelled: boolean}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump?.cancelled)), false,
      'Selecting the requested conversation cancelled the jump');
    await page.locator(`[role="treeitem"][data-row-key="${exportedSessionKey}"]`).click();
    await waitFor('message jump cancellation after a different conversation', () => page.evaluate(() => Boolean((/** @type {Window & {__dshHeldTodoJump?: {cancelled: boolean}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump?.cancelled)));

    await todoPanel.click();
    await todoFrame.waitFor({ state: 'visible' });
    await page.evaluate(() => {
      const requestId = crypto.randomUUID();
      Object.assign(globalThis, { __dshAnnouncedTodoJump: requestId });
      Object.assign(globalThis, { __dshHeldTodoJump: { requestId, opened: false, result: 'landed' } });
    });
    const announcedId = await page.evaluate(() => /** @type {Window & {__dshAnnouncedTodoJump: string}} */ (/** @type {unknown} */ (globalThis)).__dshAnnouncedTodoJump);
    await todoFrame.contentFrame().locator('body').evaluate((_body, input) => {
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-message', value: { requestId: input.requestId, sessionId: input.sessionId, sequence: 0 } }, globalThis.location.origin);
    }, { requestId: announcedId, sessionId: targetSession });
    await waitFor('linked message screen-reader announcement', async () => await page.locator('[data-office-message-announcement][role="status"][aria-live="polite"]').textContent() === 'Linked conversation message opened.');
  }
  await preparedSession.row.click();
  if (process.env.DSH_VERIFY_TODO_HISTORY === '1') {
    // Generate genuine native turns against the local fake model, then reload
    // the shell so the picker must request older persisted session history.
    const sessionId = preparedSession.key.slice('session:'.length);
    const historyPath = `http://127.0.0.1:${fixturePort}/sessions/${encodeURIComponent(sessionId)}/events?offset=0&limit=1000`;
    for (let index = 0; index < 55; index += 1) {
      const marker = `To-Do history proof ${String(index).padStart(2, '0')}`;
      const input = page.getByRole('textbox').last();
      await input.fill(marker);
      const send = page.getByRole('button', { name: 'Send message', exact: true });
      await waitFor('history proof composer ready', async () => send.isEnabled());
      await send.click();
      await waitFor(`persisted history turn ${index}`, async () => {
        const response = await fetch(historyPath);
        if (!response.ok) return false;
        const events = /** @type {Array<{seq: number; type: string; data?: unknown}>} */ (await response.json());
        const message = events.find(event => event.type === 'user/message' && JSON.stringify(event.data).includes(marker));
        return Boolean(message && events.some(event => event.type === 'turn/end' && event.seq > message.seq));
      }, 30_000);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    const historySession = page.locator(`[role="treeitem"][data-row-key="${preparedSession.key}"]`);
    await historySession.waitFor({ state: 'visible' });
    await historySession.click();
    const chatScroll = page.locator('[data-conversation-scroll]').last();
    await chatScroll.waitFor({ state: 'visible' });
    const scrollBefore = await chatScroll.evaluate(element => { element.scrollTop = Math.floor(element.scrollHeight / 2); return element.scrollTop; });
    await page.getByRole('button', { name: 'Add a message to To-Do', exact: true }).click();
    const picker = page.getByRole('dialog', { name: 'Choose a conversation message' });
    await picker.waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await picker.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Add a message to To-Do', exact: true }).click();
    await picker.waitFor({ state: 'visible' });
    const oldest = picker.getByRole('button', { name: 'You: To-Do history proof 00', exact: true });
    let pages = 0;
    while (!await oldest.isVisible()) {
      assert.ok(pages++ < 50, 'The oldest message could not be reached in the native picker');
      const older = picker.getByRole('button', { name: 'Older messages', exact: true });
      await older.waitFor({ state: 'visible' });
      await waitFor('older message page ready', async () => older.isEnabled());
      await older.click();
      await waitFor('older message page settled', async () => (await picker.getByText('Loading messages…', { exact: true }).count()) === 0);
    }
    assert.ok(pages > 0, 'The native proof did not navigate beyond the first message page');
    assert.ok(historyPages.some(before => before !== null), 'The native picker did not request an older owner page');
    assert.equal(await chatScroll.evaluate(element => element.scrollTop), scrollBefore, 'Paging To-Do messages changed the native chat scroll position');
    await oldest.click();
    const capture = page.getByRole('dialog', { name: 'Add to To-Do' });
    await capture.getByRole('button', { name: 'Add to-do', exact: true }).click();
    await capture.waitFor({ state: 'hidden' });
    const latest = capturedTodos.at(-1);
    assert.equal(latest?.title, 'You: To-Do history proof 00');
    assert.equal(latest?.sources?.[0]?.type, 'message');
    assert.equal(latest?.sources?.[0]?.parentId, sessionId);
    assert.match(latest?.sources?.[0]?.id ?? '', /^\d+$/u);
    const savedEvents = /** @type {Array<{seq: number; type: string; data?: unknown}>} */ (await (await fetch(historyPath)).json());
    const capturedEvent = savedEvents.find(event => String(event.seq) === latest?.sources?.[0]?.id);
    assert.ok(capturedEvent && capturedEvent.type === 'user/message');
    assert.ok(JSON.stringify(capturedEvent.data).includes('To-Do history proof 00'), 'The captured sequence does not identify the selected message');
    const assistantEvent = savedEvents.find(event => event.seq > capturedEvent.seq && event.type === 'assistant/message');
    assert.ok(assistantEvent, 'The oldest test turn did not contain an assistant message');
    const interimAssistant = savedEvents.find(event => event.type === 'assistant/message' && JSON.stringify(event.data).includes('First assistant note before tool call.'));
    assert.ok(interimAssistant, 'The tool-use turn did not persist its interim assistant message');
    // Exercise native Chat's own older-history action before the exact jump.
    const loadEarlier = page.getByRole('button', { name: 'Load earlier', exact: true });
    await loadEarlier.click();
    /** @param {number} sequence */
    const navigateMessage = sequence => page.evaluate(async ({ requestedSession, requestedSequence }) => {
      return new Promise(resolvePromise => {
        const requestId = crypto.randomUUID();
        const timeout = setTimeout(() => { globalThis.removeEventListener('dsh-office:open-chat-message-result', receive); resolvePromise({ status: 'timeout' }); }, 15_000);
        /** @param {Event} event */
        const receive = event => {
          const value = /** @type {CustomEvent<{requestId?: string; status?: string}>} */ (event).detail;
          if (value?.requestId !== requestId || value.status === 'opening') return;
          clearTimeout(timeout); globalThis.removeEventListener('dsh-office:open-chat-message-result', receive); resolvePromise(value);
        };
        globalThis.addEventListener('dsh-office:open-chat-message-result', receive);
        globalThis.dispatchEvent(new CustomEvent('dsh-office:open-chat-message', { detail: { requestId, sessionId: requestedSession, sequence: requestedSequence } }));
      });
    }, { requestedSession: sessionId, requestedSequence: sequence });
    assert.equal((/** @type {{status: string}} */ (await navigateMessage(capturedEvent.seq))).status, 'landed', 'The old user message did not open');
    const target = page.locator('[data-chat-node-key][data-dsh-office-message-target]');
    await target.waitFor({ state: 'visible' });
    assert.match(await target.innerText(), /To-Do history proof 00/u, 'The user message marker selected the wrong chat node');
    assert.equal((/** @type {{status: string}} */ (await navigateMessage(assistantEvent.seq))).status, 'landed', 'The old assistant message did not open');
    await target.waitFor({ state: 'visible' });
    assert.match(await target.innerText(), /The local integration test completed successfully/u, 'The assistant marker selected the wrong chat node');
    assert.equal((/** @type {{status: string}} */ (await navigateMessage(interimAssistant.seq))).status, 'landed', 'The interim assistant message did not open');
    await target.waitFor({ state: 'visible' });
    assert.match(await target.innerText(), /First assistant note before tool call/u, 'The interim assistant marker selected the wrong chat node');
    assert.equal((/** @type {{status: string}} */ (await navigateMessage(49_999))).status, 'unavailable', 'A missing message must not resolve to another chat node');
    const cancelled = await page.evaluate(async ({ requestedSession, sequence }) => {
      return new Promise(resolvePromise => {
        const requestId = crypto.randomUUID();
        /** @type {string[]} */
        const statuses = [];
        /** @param {Event} event */
        const receive = event => {
          const value = /** @type {CustomEvent<{requestId?: string; status?: string}>} */ (event).detail;
          if (value?.requestId === requestId && value.status && value.status !== 'opening') statuses.push(value.status);
        };
        globalThis.addEventListener('dsh-office:open-chat-message-result', receive);
        globalThis.dispatchEvent(new CustomEvent('dsh-office:open-chat-message', { detail: { requestId, sessionId: requestedSession, sequence } }));
        globalThis.dispatchEvent(new CustomEvent('dsh-office:cancel-chat-message', { detail: { requestId } }));
        setTimeout(() => { globalThis.removeEventListener('dsh-office:open-chat-message-result', receive); resolvePromise(statuses); }, 300);
      });
    }, { requestedSession: sessionId, sequence: capturedEvent.seq });
    assert.deepEqual(cancelled, ['interrupted'], 'A cancelled jump must not land or issue another terminal result');
    const superseded = await page.evaluate(async ({ requestedSession, firstSequence, secondSequence }) => {
      return new Promise(resolvePromise => {
        const firstId = crypto.randomUUID(); const secondId = crypto.randomUUID();
        /** @type {Record<string, string>} */
        const statuses = {};
        const timeout = setTimeout(() => { globalThis.removeEventListener('dsh-office:open-chat-message-result', receive); resolvePromise(statuses); }, 15_000);
        /** @param {Event} event */
        const receive = event => {
          const value = /** @type {CustomEvent<{requestId?: string; status?: string}>} */ (event).detail;
          if (!value.requestId || !value.status || value.status === 'opening' || (value.requestId !== firstId && value.requestId !== secondId)) return;
          statuses[value.requestId === firstId ? 'first' : 'second'] = value.status;
          if (statuses.first && statuses.second) { clearTimeout(timeout); globalThis.removeEventListener('dsh-office:open-chat-message-result', receive); resolvePromise(statuses); }
        };
        globalThis.addEventListener('dsh-office:open-chat-message-result', receive);
        globalThis.dispatchEvent(new CustomEvent('dsh-office:open-chat-message', { detail: { requestId: firstId, sessionId: requestedSession, sequence: firstSequence } }));
        globalThis.dispatchEvent(new CustomEvent('dsh-office:open-chat-message', { detail: { requestId: secondId, sessionId: requestedSession, sequence: secondSequence } }));
      });
    }, { requestedSession: sessionId, firstSequence: capturedEvent.seq, secondSequence: assistantEvent.seq });
    assert.deepEqual(superseded, { first: 'superseded', second: 'landed' }, 'A newer jump must safely supersede the earlier one');
  }
  const reorderFirst = await createCompletedWorkspaceSession('Create the first local session for the native reorder proof.');
  const reorderSecond = await createCompletedWorkspaceSession('Create the second local session for the native reorder proof.');
  const renderedReorderFacts = await page.evaluate(([firstKey, secondKey]) => {
    /** @param {string} key */
    const describe = key => {
      const row = globalThis.document.querySelector(`[data-row-key="${key}"]`);
      const ancestors = [];
      let node = row?.parentElement ?? null;
      /** @type {string | null} */
      let groupKey = null;
      while (node !== null && ancestors.length < 8) {
        const header = node.querySelector(':scope [data-row-key^="workspace:"]');
        ancestors.push({
          tag: node.tagName.toLowerCase(),
          className: typeof node.className === 'string' ? node.className : '',
          directRowKeys: [...node.children].map(child => child.getAttribute('data-row-key')).filter(value => value !== null),
        });
        if (header !== null) {
          groupKey = header.getAttribute('data-row-key');
          break;
        }
        node = node.parentElement;
      }
      return { key, groupKey, ancestors };
    };
    const first = globalThis.document.querySelector(`[data-row-key="${firstKey}"]`);
    const second = globalThis.document.querySelector(`[data-row-key="${secondKey}"]`);
    return {
      first: describe(firstKey),
      second: describe(secondKey),
      firstBeforeSecond: first !== null && second !== null
        && Boolean(first.compareDocumentPosition(second) & 4),
    };
  }, [reorderFirst.key, reorderSecond.key]);
  assert(renderedReorderFacts.first.groupKey?.startsWith('workspace:'), `The first reorder fixture had no rendered workspace group: ${JSON.stringify(renderedReorderFacts)}`);
  assert.equal(renderedReorderFacts.second.groupKey, renderedReorderFacts.first.groupKey, `Reorder fixtures were not members of one rendered workspace group: ${JSON.stringify(renderedReorderFacts)}`);
  await reorderFirst.row.hover();
  await reorderFirst.row.getByRole('button', { name: 'Pin session', exact: true }).waitFor({ state: 'visible' });
  await reorderSecond.row.hover();
  await reorderSecond.row.getByRole('button', { name: 'Pin session', exact: true }).waitFor({ state: 'visible' });
  const dragSource = renderedReorderFacts.firstBeforeSecond ? reorderSecond : reorderFirst;
  const dragTarget = renderedReorderFacts.firstBeforeSecond ? reorderFirst : reorderSecond;
  await dragSource.row.dragTo(dragTarget.row, { targetPosition: { x: 10, y: 2 } });
  await waitFor('native same-workspace row order', async () => {
    return page.evaluate(([sourceKey, targetKey]) => {
      const source = globalThis.document.querySelector(`[data-row-key="${sourceKey}"]`);
      const target = globalThis.document.querySelector(`[data-row-key="${targetKey}"]`);
      return source !== null && target !== null
        && Boolean(source.compareDocumentPosition(target) & 4);
    }, [dragSource.key, dragTarget.key]);
  });
  await reorderSecond.row.click();
  await page.getByRole('textbox').last().waitFor({ state: 'visible' });
  await waitFor('native chat clears account URL', () => !new URL(page.url()).searchParams.has('screen'));
  const sessionCreatesBeforeSavedLayoutLaunch = browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length;
  const modelRequestsBeforeSavedLayoutLaunch = browserRequests.filter(request => request.method === 'POST' && request.path.endsWith('/messages')).length;
  launchReceipt = 'frontend-proof-saved-session-launch';
  launchAcknowledged = false;
  await page.evaluate(() => {
    const url = new URL(globalThis.location.href);
    url.searchParams.set('screen', 'calendar');
    globalThis.history.replaceState(globalThis.history.state, '', url);
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await accountFrame.waitFor({ state: 'visible' });
  const savedLayoutFrameSource = await accountFrame.getAttribute('src');
  assert(savedLayoutFrameSource, 'The saved-session account destination panel had no source URL');
  assert.equal(new URL(savedLayoutFrameSource).hash, '#work/files', 'A persisted native session overrode the exact account destination');
  assert.equal(new URL(page.url()).searchParams.get('screen'), 'work/files', 'A stale URL overrode the explicit server launch');
  await accountFrame.contentFrame().getByText('#work/files', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(launchAcknowledged, true, 'The account launch over a persisted native session was not acknowledged');
  assert.equal(browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length, sessionCreatesBeforeSavedLayoutLaunch,
    'The account launch over a persisted native session created a conversation');
  assert.equal(browserRequests.filter(request => request.method === 'POST' && request.path.endsWith('/messages')).length, modelRequestsBeforeSavedLayoutLaunch,
    'The account launch over a persisted native session made a model request');
  const persistedSource = page.locator(`[role="treeitem"][data-row-key="${dragSource.key}"]`);
  const searchSessions = page.getByRole('button', { name: 'Search sessions', exact: true });
  await waitFor('workspace browser after reload', async () => await persistedSource.isVisible() || await searchSessions.isVisible());
  if (!await persistedSource.isVisible()) {
    await searchSessions.click();
    const searchInput = page.getByPlaceholder('Search session names', { exact: true });
    await searchInput.waitFor({ state: 'visible' });
    await searchInput.press('Escape');
  }
  await waitFor('persisted native Manual session order', async () => {
    return page.evaluate(([sourceKey, targetKey]) => {
      const source = globalThis.document.querySelector(`[data-row-key="${sourceKey}"]`);
      const target = globalThis.document.querySelector(`[data-row-key="${targetKey}"]`);
      return source !== null && target !== null
        && Boolean(source.compareDocumentPosition(target) & 4);
    }, [dragSource.key, dragTarget.key]);
  });

  const scopePage = await context.newPage();
  /** @type {Array<Record<string, any>>} */
  const trashPreviewRequests = [];
  /** @type {Array<Record<string, any>>} */
  const folderMutationRequests = [];
  /** @type {Array<Record<string, any>>} */
  const imageRequests = [];
  /** @type {Array<Record<string, any>>} */
  const scopedMailboxActions = [];
  scopePage.on('pageerror', error => { pageErrors.push(error.message); });
  scopePage.on('console', message => {
    if (message.type() === 'error' || message.type() === 'warning') consoleMessages.push(`${message.type()}: ${message.text()}`);
  });
  scopePage.on('response', response => {
    if (response.status() >= 400) failedResponses.push(`${response.status()} ${response.url()}`);
  });
  await scopePage.route('**/api/dsh-email/mailbox', async route => {
    const body = JSON.parse(route.request().postData() ?? '{}');
    scopedMailboxActions.push(body);
    let value;
    if (body.action === 'accounts') value = {
      accounts: [
        { name: 'old-account', user: 'old@example.test', api: false, incoming: 'imap', trashSupported: true },
        { name: 'new-account', user: 'new@example.test', api: false, incoming: 'imap', trashSupported: true },
      ],
      defaultAccount: 'old-account',
    };
    else if (body.action === 'folders') value = { account: body.account, folders: [{ name: 'Inbox', path: 'INBOX', specialUse: '\\Inbox', subscribed: true }, { name: 'Tenders', path: 'Tenders', specialUse: '', subscribed: true }] };
    else if (body.action === 'list') {
      const subject = body.folder === 'Tenders' ? 'Tenders message' : body.account === 'new-account' ? 'New account message' : 'Old account message';
      value = { account: body.account, folder: body.folder, count: 1, uidValidity: 77, messages: [{ uid: 42, date: '2026-11-12T10:00:00.000Z', from: [{ address: `${body.account}@example.test` }], subject, seen: false, flagged: false, size: 100, hasAttachments: false }], hasMore: false };
    } else if (body.action === 'trashPreview') {
      trashPreviewRequests.push(body);
      value = { id: 'new-account-preview', expires: Date.now() + 60_000, account: body.account, folder: body.folder, target: 'Trash', uidValidity: body.uidValidity, messages: [{ uid: 42, subject: body.folder === 'Tenders' ? 'Tenders message' : 'Old account message' }] };
    } else if (body.action === 'read') {
      const subject = body.folder === 'Tenders' ? 'Tenders message' : 'Old account message';
      value = { uid: 42, date: '2026-11-12T10:00:00.000Z', from: [{ address: `${body.account}@example.test` }], subject, account: body.account, folder: body.folder, to: [{ address: 'agent@example.test' }], cc: [], text: 'Plain mailbox alternative', truncated: false, uidValidity: 77, attachments: [], rich: { nodes: [{ tag: 'p', children: ['Formatted mailbox body'] }, { tag: 'img', image: 0 }, { tag: 'img', image: 1 }], images: [{ id: 'inline-ticket', kind: 'inline', alt: 'Inline signature' }, { id: 'remote-ticket', kind: 'remote', alt: 'Remote newsletter' }], limited: false } };
    } else if (body.action === 'image') {
      imageRequests.push(body);
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      await route.fulfill({ status: 200, contentType: 'image/png', body: png });
      return;
    } else if (body.action === 'folderPreview') {
      folderMutationRequests.push(body);
      value = { receipt: 'folder-receipt', expires: Date.now() + 90_000, account: body.account, path: body.path, operation: body.operation, count: 2 };
    } else if (body.action === 'folderPurge') {
      folderMutationRequests.push(body);
      value = { ok: true, action: 'purge', path: body.path, count: 2 };
    } else throw new Error(`Unexpected scoped mailbox action: ${String(body.action)}`);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, value }) });
  });
  await scopePage.goto(runtimeBase, { waitUntil: 'domcontentloaded' });
  await scopePage.getByRole('button', { name: 'Email', exact: true }).click();
  await scopePage.getByRole('region', { name: 'Email', exact: true }).waitFor({ state: 'visible' });
  const folderSelect = scopePage.getByRole('combobox', { name: 'Folder', exact: true });
  await folderSelect.waitFor({ state: 'attached' });
  const accountSelect = scopePage.getByRole('combobox', { name: 'Account', exact: true });
  await accountSelect.waitFor({ state: 'visible' });
  assert.equal(await accountSelect.inputValue(), 'old-account', 'The configured default mailbox account was not selected');
  assert.deepEqual(await accountSelect.locator('option').evaluateAll(options => options.map(option => ({ value: option.getAttribute('value'), label: option.textContent }))), [
    { value: 'old-account', label: 'old@example.test' },
    { value: 'new-account', label: 'new@example.test' },
  ], 'The assembled workspace did not expose all configured mailbox accounts');
  await scopePage.waitForTimeout(1_000);
  assert.equal(await scopePage.getByLabel('Select Old account message').count(), 1, `Old mailbox did not render:\n${(await scopePage.locator('body').innerText()).slice(0, 4_000)}\nActions: ${JSON.stringify(scopedMailboxActions)}`);
  await scopePage.getByRole('button', { name: 'Old account message', exact: false }).click();
  await scopePage.getByRole('heading', { name: 'Old account message', exact: true }).waitFor({ state: 'visible' });
  await waitFor('inline mailbox image proxy request', () => imageRequests.length === 1);
  assert.deepEqual(imageRequests, [{ action: 'image', account: 'old-account', folder: 'INBOX', uid: 42, image: 'inline-ticket', allowRemote: false }]);
  assert.equal(await scopePage.locator('img[alt="Remote newsletter"]').count(), 0, 'Remote image loaded before consent');
  await scopePage.getByRole('button', { name: 'Load external images (1)', exact: true }).click();
  await waitFor('consented remote mailbox image proxy request', () => imageRequests.some(request => request.image === 'remote-ticket'));
  assert.deepEqual(imageRequests.find(request => request.image === 'remote-ticket'), { action: 'image', account: 'old-account', folder: 'INBOX', uid: 42, image: 'remote-ticket', allowRemote: true });
  await scopePage.getByRole('img', { name: 'Remote newsletter' }).waitFor({ state: 'visible' });

  await scopePage.getByRole('button', { name: 'Manage folders', exact: true }).click();
  let folderDialog = scopePage.getByRole('dialog', { name: 'Manage folders', exact: true });
  await folderDialog.waitFor({ state: 'visible' });
  await scopePage.keyboard.press('Escape');
  await folderDialog.waitFor({ state: 'hidden' });
  await scopePage.getByRole('button', { name: 'Manage folders', exact: true }).click();
  folderDialog = scopePage.getByRole('dialog', { name: 'Manage folders', exact: true });
  const inboxFolder = folderDialog.locator('li').filter({ hasText: 'INBOX' });
  await inboxFolder.getByText('System folder', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await inboxFolder.getByRole('button', { name: 'Rename', exact: true }).count(), 0, 'System Inbox exposed a rename action');
  const customFolder = folderDialog.locator('li').filter({ hasText: 'Tenders' });
  await customFolder.getByRole('button', { name: 'Empty', exact: true }).click();
  let folderConfirm = scopePage.getByRole('alertdialog', { name: 'Empty Tenders?', exact: true });
  await folderConfirm.waitFor({ state: 'visible' });
  await scopePage.keyboard.press('Escape');
  await folderConfirm.waitFor({ state: 'hidden' });
  await folderDialog.waitFor({ state: 'visible' });
  await customFolder.getByRole('button', { name: 'Empty', exact: true }).click();
  folderConfirm = scopePage.getByRole('alertdialog', { name: 'Empty Tenders?', exact: true });
  await folderConfirm.getByText('Tenders contains 2 messages.', { exact: true }).waitFor({ state: 'visible' });
  assert.deepEqual(folderMutationRequests, [
    { action: 'folderPreview', account: 'old-account', path: 'Tenders', operation: 'purge' },
    { action: 'folderPreview', account: 'old-account', path: 'Tenders', operation: 'purge' },
  ]);
  await folderConfirm.getByRole('button', { name: 'Confirm empty', exact: true }).click();
  await waitFor('confirmed folder purge request', () => folderMutationRequests.length === 3);
  assert.deepEqual(folderMutationRequests[2], { action: 'folderPurge', account: 'old-account', path: 'Tenders', receipt: 'folder-receipt', confirmed: true });
  await folderDialog.getByRole('button', { name: 'Close folder manager', exact: true }).click();

  await scopePage.getByLabel('Select Old account message').check();
  const moveSelected = scopePage.getByRole('button', { name: 'Move selected to Trash', exact: true });
  assert.equal(await moveSelected.isEnabled(), true);
  await folderSelect.selectOption('Tenders');
  const newAccountCheckbox = scopePage.getByLabel('Select Tenders message');
  await newAccountCheckbox.waitFor({ state: 'visible' });
  assert.equal(await newAccountCheckbox.isChecked(), false);
  assert.equal(await moveSelected.isDisabled(), true, 'The old account UID remained selected after the folder changed');
  await moveSelected.evaluate(element => { if (element instanceof HTMLElement) element.click(); });
  assert.equal(trashPreviewRequests.length, 0, 'A disabled stale selection reached trash preview');
  await newAccountCheckbox.check();
  await moveSelected.click();
  const trashDialog = scopePage.getByRole('alertdialog');
  await trashDialog.getByText('Move 1 selected message from Tenders?', { exact: true }).waitFor({ state: 'visible' });
  await trashDialog.getByText('Tenders message', { exact: true }).waitFor({ state: 'visible' });
  assert.deepEqual(trashPreviewRequests, [{ action: 'trashPreview', account: 'old-account', folder: 'Tenders', uids: [42], uidValidity: 77 }]);
  await trashDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await accountSelect.selectOption('new-account');
  await scopePage.getByLabel('Select New account message').waitFor({ state: 'visible' });
  assert.equal(await folderSelect.inputValue(), 'folder:INBOX', 'Switching account did not reset the folder');
  assert.equal(await moveSelected.isDisabled(), true, 'The old account selection survived an account switch');
  await scopePage.close();

  // A retained contextual capture must not survive a workspace identity
  // change, including when the next account happens to use the same source ID.
  const identityPage = await context.newPage();
  await identityPage.setViewportSize({ width: 1440, height: 960 });
  await identityPage.goto(runtimeBase, { waitUntil: 'domcontentloaded' });
  await identityPage.getByText('Frontend verifier', { exact: true }).first().waitFor({ state: 'visible' });
  const identityCapture = identityPage.getByRole('dialog', { name: 'Add to To-Do' });
  const identityInput = identityCapture.getByRole('textbox', { name: 'To-do' });
  await identityPage.evaluate(input => globalThis.dispatchEvent(new globalThis.CustomEvent('dsh-office:open-todo-capture', { detail: input })), messageCapture);
  await identityCapture.waitFor({ state: 'visible' });
  await identityInput.fill('Private draft from the first workspace');
  await identityCapture.getByRole('button', { name: 'Cancel', exact: true }).click();
  fixtureIdentity = { workspaceId: 'frontend-proof-workspace-2', userId: 'frontend-proof-user-2', organisationId: 'frontend-proof-org-2', accountName: 'Frontend verifier 2' };
  const identityReload = identityPage.waitForEvent('load');
  await identityPage.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('dsh-office:refresh-context')));
  await identityReload;
  await identityPage.getByText('Frontend verifier 2', { exact: true }).first().waitFor({ state: 'visible' });
  await identityPage.evaluate(input => globalThis.dispatchEvent(new globalThis.CustomEvent('dsh-office:open-todo-capture', { detail: input })), messageCapture);
  await identityCapture.waitFor({ state: 'visible' });
  assert.equal(await identityInput.inputValue(), messageCapture.title, 'A contextual capture draft crossed a workspace identity change');
  await identityPage.close();
  fixtureIdentity = { workspaceId: 'frontend-proof-workspace', userId: 'frontend-proof-user', organisationId: 'frontend-proof-org', accountName: 'Frontend verifier' };

  assert.deepEqual(pageErrors, [], `Browser page errors: ${pageErrors.join('\n')}`);
  const moduleErrors = consoleMessages.filter(message => /(?:jsx-runtime|invalid hook|react|module not found|cannot find module|referenceerror|typeerror)/iu.test(message));
  assert.deepEqual(moduleErrors, [], `React/module errors: ${moduleErrors.join('\n')}`);
  const policyDenials = consoleMessages.filter(message => /(?:remote-access\/denied|browser product policy denied)/iu.test(message));
  assert.deepEqual(policyDenials, [], `Unexpected browser policy denials: ${policyDenials.join('\n')}`);
  const unexpectedFailedResponses = failedResponses.filter(response => {
    if (/\/sessions\/[^/]+\/property-binding$/u.test(response)) return false;
    // The assembled workspace smoke server does not own the gateway's private
    // draft endpoint. Opening a new agency-shell chat therefore exercises the
    // client's offline fallback and cleanup paths against 404/405 responses.
    if (agencyShellEnabled && /^(?:404|405) .*\/office-drafts\/chat%3A/u.test(response)) return false;
    return true;
  });
  assert.deepEqual(unexpectedFailedResponses, [], `Unexpected failed browser responses: ${unexpectedFailedResponses.join('\n')}`);

  const [verifierSHA256, policySHA256, clientBundleSHA256] = await Promise.all([
    sha256(new URL(import.meta.url)),
    sha256(resolve('runtime/browser-policy.mjs')),
    sha256(resolve('packages/hosted-office/dist/client/index.js')),
  ]);
  const receipt = {
    passed: true,
    createdAt: new Date().toISOString(),
    verifierSHA256,
    policySHA256,
    clientBundleSHA256,
    policyEnabled,
    assembledHarness: true,
    navigation: { hoverPrefetch: true, warmTabDocumentReused: true, inputRetained: true, scrollRetained: true },
    ownedModule: '@dsh-office/frontend',
    sharedReactRuntime: true,
    stagingValidated: false,
    sessionReorder: true,
    accountLaunch: {
      destination: accountLaunch.destination,
      acknowledged: launchAcknowledged,
      persistedSessionOverridden: true,
      conversationCreated: false,
      modelRequested: false,
    },
    views: { email: true, schedules: true, nativeChat: true, todoGlobalCapture: true },
    schedule: { created: true, edited: true, runLocally: true, historyRead: true, deleted: true },
    email: {
      account,
      mailboxMessages: mailbox.messages.length,
      messageRead: message.subject,
      draftPreviewed: true,
      draftDeleted: true,
      draftCopied: true,
      draftScheduledAndCancelled: true,
      emailAttachment: true,
      mailboxSelectionScoped: true,
      folderConfirmationScoped: true,
      remoteImagesRequireConsent: true,
      sendAttempted: true,
      sendSucceeded: false,
      demoReadOnly: true,
      sent: false,
    },
    chat: {
      nativeSessionSelected: true,
      fakeModelCompleted: true,
      valuationSlashCommand: true,
      valuationIntakeResumedAfterPendingQuestion: true,
      todoPrepareAction: true,
      ...(process.env.DSH_VERIFY_TODO_HISTORY === '1' ? { todoHistoryPagingAndMessageJumps: true } : {}),
      firstUseWorkspaceInitialised: true,
      messageFeedbackAddedAndRetracted: true,
      attachmentUploaded: true,
      markdownCopied: true,
      sessionLogDownloaded: true,
      workspaceRenamed: true,
      sessionPinnedAndUnpinned: true,
      sessionArchivedAndRestored: true,
      sessionsReordered: true,
    },
    browser: {
      pageErrors,
      consoleMessages,
      knownFixtureFailures: failedResponses,
      unexpectedFailedResponses,
      policyDenials,
      localIdentityFixture: true,
    },
  };
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify(receipt));
  })();
} finally {
  await cleanup();
}

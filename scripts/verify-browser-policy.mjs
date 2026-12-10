import assert from 'node:assert/strict';
import { sleep } from './verify-harness.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertBrowserPolicyUnpatched, patchBrowserPolicy,
} from '../runtime/patch-browser-policy.mjs';
import { fixtureEnvironment } from './fixture-environment.mjs';

const require = createRequire(import.meta.url);
/** @typedef {import('node:child_process').ChildProcess & { stdout: import('node:stream').Readable, stderr: import('node:stream').Readable }} CapturedChild */
/** @typedef {import('node:events').EventEmitter & { readyState: number, send(data: string): void, close(code?: number): void }} Socket */
/** @typedef {{ new(url: string, options: { origin: string }): Socket, CLOSED: number }} WebSocketConstructor */
/** @typedef {{ type?: string, streamId?: string, value?: { type?: string, event?: string }, error?: { code?: string, details?: { reason?: string } } }} MuxFrame */
/** @typedef {{ rpcId?: string, result?: { ok?: boolean, value?: { sessionId?: string }, error?: { code?: string, details?: { reason?: string } } } }} RpcEnvelope */
const WebSocket = /** @type {WebSocketConstructor} */ (require('ws'));
const gatewayPath = require.resolve('@deepseek-ai/dsh-api-gateway');
const connectionPath = require.resolve('@deepseek-ai/dsh-client-connection');
const authenticationPath = require.resolve('@deepseek-ai/dsh-host-authentication-token');
const installedPolicyPaths = { gatewayPath, connectionPath, authenticationPath };
const runtimePort = 8187;
const fixturePort = 8897;
const runtimeBase = `http://127.0.0.1:${runtimePort}`;
const dataParent = resolve('.data');
await mkdir(dataParent, { recursive: true });
const dataRoot = await mkdtemp(resolve(dataParent, 'browser-policy-'));
const policyRoot = resolve(dataRoot, 'policy-bundles');
const policyPaths = {
  gatewayPath: resolve(policyRoot, 'gateway.mjs'),
  connectionPath: resolve(policyRoot, 'connection.mjs'),
  authenticationPath: resolve(policyRoot, 'authentication.mjs'),
};
const receiptPath = resolve(dataParent, 'browser-policy-receipt.json');
/** @type {CapturedChild | undefined} */
let smoke;
let smokeOutput = '';

/** @param {CapturedChild} child */
function capture(child) {
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (/** @type {Buffer} */ chunk) => {
    smokeOutput = `${smokeOutput}${chunk}`.slice(-20_000);
  });
  return child;
}

/** @param {NodeJS.ProcessEnv} env */
async function startSmoke(env) {
  smokeOutput = '';
  smoke = capture(spawn(process.execPath, ['scripts/smoke.mjs'], {
    cwd: resolve('.'),
    env: {
      ...fixtureEnvironment(env),
      OFFICE_SMOKE_DATA: dataRoot,
      OFFICE_BRIDGE_PORT: String(runtimePort),
      OFFICE_SMOKE_GATEWAY_PORT: String(fixturePort),
      DSH_BROWSER_POLICY_GATEWAY_PATH: policyPaths.gatewayPath,
      DSH_BROWSER_POLICY_CONNECTION_PATH: policyPaths.connectionPath,
      DSH_BROWSER_POLICY_AUTHENTICATION_PATH: policyPaths.authenticationPath,
      NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${pathToFileURL(resolve('scripts/browser-policy-fixture.mjs')).href}`]
        .filter(Boolean).join(' '),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  await waitFor('browser-policy runtime readiness', async () => (await fetch(`${runtimeBase}/__bridge/ready`)).ok);
}

async function stopSmoke() {
  if (smoke?.exitCode !== null || smoke.signalCode !== null) {
    smoke = undefined;
    return;
  }
  const active = smoke;
  const stopped = once(active, 'exit', { signal: AbortSignal.timeout(10_000) });
  await fetch(`${runtimeBase}/__bridge/stop`, { method: 'POST', signal: AbortSignal.timeout(60_000) }).catch(() => {});
  active.kill('SIGTERM');
  await stopped.catch(() => { active.kill('SIGKILL'); });
  smoke = undefined;
}

/**
 * @template T
 * @param {string} name
 * @param {() => Promise<T> | T} operation
 * @param {number} [timeoutMs]
 * @returns {Promise<NonNullable<T>>}
 */
async function waitFor(name, operation, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await operation();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${name}${lastError instanceof Error ? `: ${lastError.message}` : ''}\n${smokeOutput}`);
}

/** @param {string} command @param {string[]} args @param {NodeJS.ProcessEnv} env @param {number} timeoutMs */
async function run(command, args, env, timeoutMs) {
  const child = spawn(command, args, { cwd: resolve('.'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (/** @type {Buffer} */ chunk) => {
    output = `${output}${chunk}`.slice(-40_000);
  });
  const timer = setTimeout(() => { child.kill('SIGTERM'); }, timeoutMs);
  const [code, signal] = await once(child, 'exit');
  clearTimeout(timer);
  assert.equal(code, 0, `Command failed (${String(code ?? signal)}): ${command} ${args.join(' ')}\n${output}`);
  return output;
}

/** @param {string} method @param {Record<string, unknown>} [args] @returns {Promise<RpcEnvelope>} */
async function rawRpc(method, args = { request: {} }) {
  const rpcId = crypto.randomUUID();
  const response = await fetch(`${runtimeBase}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: runtimeBase },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
    signal: AbortSignal.timeout(30_000),
  });
  const raw = await response.text();
  assert.equal(response.status, 200, `${method} returned ${response.status}: ${raw.slice(0, 1000)}`);
  let envelope;
  try { envelope = /** @type {RpcEnvelope} */ (JSON.parse(raw)); }
  catch { throw new Error(`${method} returned a non-JSON response: ${raw.slice(0, 1000)}`); }
  assert.equal(envelope.rpcId, rpcId);
  return envelope;
}

/** @param {string} method @param {Record<string, unknown>} [request] */
async function rpc(method, request = {}) {
  const envelope = await rawRpc(method, { request });
  assert.equal(envelope.result?.ok, true, JSON.stringify(envelope.result?.error));
  assert.ok(envelope.result?.value);
  return envelope.result.value;
}

/** @param {Socket} socket */
function frameReader(socket) {
  /** @type {MuxFrame[]} */
  const frames = [];
  /** @type {Array<{ predicate: (frame: MuxFrame) => boolean, resolve: (frame: MuxFrame) => void }>} */
  const waiters = [];
  socket.on('message', (/** @type {Buffer} */ bytes) => {
    const frame = /** @type {MuxFrame} */ (JSON.parse(bytes.toString()));
    const index = waiters.findIndex(waiter => waiter.predicate(frame));
    if (index === -1) frames.push(frame);
    else waiters.splice(index, 1)[0].resolve(frame);
  });
  return {
    /** @param {(frame: MuxFrame) => boolean} predicate @param {number} [timeoutMs] */
    next(predicate, timeoutMs = 10_000) {
      const index = frames.findIndex(predicate);
      if (index !== -1) return Promise.resolve(frames.splice(index, 1)[0]);
      return new Promise((resolvePromise, reject) => {
        const waiter = { predicate, resolve: resolvePromise };
        waiters.push(waiter);
        setTimeout(() => {
          const active = waiters.indexOf(waiter);
          if (active !== -1) waiters.splice(active, 1);
          reject(new Error(`Timed out waiting for a WebSocket frame; buffered=${JSON.stringify(frames)}`));
        }, timeoutMs).unref();
      });
    },
  };
}

async function openMux() {
  const socket = new WebSocket(`ws://127.0.0.1:${runtimePort}/api/remote.mux`, { origin: runtimeBase });
  await once(socket, 'open', { signal: AbortSignal.timeout(10_000) });
  return { socket, reader: frameReader(socket) };
}

/** @param {Socket} socket */
async function closeMux(socket) {
  if (socket.readyState === WebSocket.CLOSED) return;
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(5_000) });
  socket.close(1000);
  await closed;
}

async function verifyEventGeneration() {
  const { socket, reader } = await openMux();
  const streamId = crypto.randomUUID();
  socket.send(JSON.stringify({ type: 'open', streamId, endpoint: '$events', payload: { args: {} } }));
  await reader.next(frame => frame.type === 'item' && frame.streamId === streamId && frame.value?.type === 'ready');
  const added = reader.next(frame => frame.type === 'item' && frame.streamId === streamId
    && frame.value?.type === 'emit' && frame.value.event === 'api-session/added');
  await rpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
  await added;
  await closeMux(socket);
}

async function verifyDeniedEventAndChat() {
  const { socket, reader } = await openMux();
  const streamId = crypto.randomUUID();
  socket.send(JSON.stringify({ type: 'open', streamId, endpoint: '$events', payload: { args: {} } }));
  await reader.next(frame => frame.type === 'item' && frame.streamId === streamId && frame.value?.type === 'ready');
  const denied = reader.next(frame => frame.type === 'item' && frame.streamId === streamId
    && frame.value?.type === 'emit' && frame.value.event === 'api-session/added', 1_500)
    .then(() => 'delivered', error => {
      if (error instanceof Error && error.message.startsWith('Timed out waiting for a WebSocket frame')) return 'filtered';
      throw error;
    });
  const created = await rpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
  await rpc('session/prompt', {
    sessionId: created.sessionId,
    requestId: crypto.randomUUID(),
    mode: 'queue',
    content: [{ type: 'text', text: 'Verify the controlled event-filter fixture.' }],
  });
  await waitFor('chat completion while the controlled event is denied', async () => {
    const response = await fetch(`http://127.0.0.1:${fixturePort}/sessions/${created.sessionId}/events?offset=0&limit=1000`);
    const events = /** @type {Array<Record<string, unknown> & { type?: string }>} */ (await response.json());
    return events.some(event => event.type === 'assistant/message'
      && JSON.stringify(event).includes('The local integration test completed successfully.'));
  });
  assert.equal(await denied, 'filtered', 'The controlled denied event reached the browser owner stream');
  await closeMux(socket);
}

await assertBrowserPolicyUnpatched(installedPolicyPaths);
const [originalGateway, originalConnection, originalAuthentication] = await Promise.all([
  readFile(gatewayPath), readFile(connectionPath), readFile(authenticationPath),
]);

try {
  await mkdir(policyRoot);
  await Promise.all([
    writeFile(policyPaths.gatewayPath, originalGateway),
    writeFile(policyPaths.connectionPath, originalConnection),
    writeFile(policyPaths.authenticationPath, originalAuthentication),
  ]);
  await patchBrowserPolicy(policyPaths);
  const proofEnv = { ...process.env, DSH_ENABLE_BROWSER_PRODUCT_POLICY: '1' };

  await run(process.execPath, ['scripts/verify-session-recovery.mjs'], proofEnv, 6 * 60_000);

  await startSmoke(proofEnv);

  const allowed = await rpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
  assert.equal(typeof allowed.sessionId, 'string');

  const statusMux = await openMux();
  try {
    const streamId = crypto.randomUUID();
    statusMux.socket.send(JSON.stringify({ type: 'open', streamId, endpoint: 'sessionStatus/follow', payload: { args: {} } }));
    const first = await statusMux.reader.next(frame => frame.streamId === streamId);
    assert.equal(first.type, 'item');
    assert.equal(first.value?.type, 'baseline');
    const mark = await rawRpc('sessionStatus/mark', { sessionId: allowed.sessionId, action: { type: 'unread' } });
    assert.equal(mark.result?.ok, true, JSON.stringify(mark.result?.error));
    const changed = await statusMux.reader.next(frame => frame.type === 'item' && frame.streamId === streamId);
    assert.deepEqual(changed.value, {
      type: 'changed', state: { sessionId: allowed.sessionId, completedTurn: 0, failed: false, readTurn: 0, manualUnread: true },
    });
  } finally { await closeMux(statusMux.socket); }

  for (const endpoint of ['schedule/view']) {
    const denied = await rawRpc(endpoint);
    assert.equal(denied.result?.ok, false);
    assert.equal(denied.result?.error?.code, 'remote-access/denied');
    assert.equal(denied.result?.error?.details?.reason, 'product-policy');
  }
  const unknown = await fetch(`${runtimeBase}/api/unregisteredProduct/mutate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: runtimeBase },
    body: JSON.stringify({
      type: 'client-request', rpcId: crypto.randomUUID(), method: 'unregisteredProduct/mutate',
      payload: { args: { request: {} } },
    }),
  });
  assert.equal(unknown.status, 404, 'An unregistered unary route must fail closed');

  const drafts = await fetch(`${runtimeBase}/api/dsh-email/drafts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-email-draft': '1' },
    body: JSON.stringify({ action: 'list' }),
  });
  assert.equal(drafts.status, 200, await drafts.text());
  /** @type {Array<[string, { action: string }, string]>} */
  const hiddenEmailRequests = [
    ['/api/dsh-email/mailbox', { action: 'contacts' }, 'x-dsh-email-mailbox'],
    ['/api/dsh-email/mailbox', { action: 'contactSave' }, 'x-dsh-email-mailbox'],
    ['/api/dsh-email/mailbox', { action: 'contactDelete' }, 'x-dsh-email-mailbox'],
    ['/api/dsh-email/drafts', { action: 'saveRules' }, 'x-dsh-email-draft'],
    ['/api/dsh-email/drafts/upload', { action: 'rules' }, 'x-dsh-email-draft'],
    ['/api/dsh-email/drafts/upload', { action: 'saveRules' }, 'x-dsh-email-draft'],
    ['/api/dsh-email/tasks', { action: 'list' }, 'x-dsh-email-tasks'],
  ];
  for (const [path, body, header] of hiddenEmailRequests) {
    const denied = await fetch(`${runtimeBase}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', [header]: '1' }, body: JSON.stringify(body),
    });
    const deniedText = await denied.text();
    assert.equal(denied.status, 403, `${path} ${body.action}: ${deniedText}`);
    assert.equal(JSON.parse(deniedText).error?.code, 'product-policy');
  }

  const deniedMux = await openMux();
  const deniedStreamId = crypto.randomUUID();
  deniedMux.socket.send(JSON.stringify({
    type: 'open', streamId: deniedStreamId, endpoint: 'schedule/view', payload: { args: {} },
  }));
  const deniedFrame = await deniedMux.reader.next(frame => frame.streamId === deniedStreamId);
  assert.equal(deniedFrame.type, 'error');
  assert.equal(deniedFrame.error?.code, 'remote-access/denied');
  assert.equal(deniedFrame.error?.details?.reason, 'product-policy');
  await closeMux(deniedMux.socket);

  // A second generation proves the native owner event stream can disconnect,
  // reopen, and continue receiving an explicitly allowed product event.
  await verifyEventGeneration();
  await verifyEventGeneration();

  // This controlled proof variant changes only the temporary policy bundle's
  // event set. The checked-in product manifest and installed package bytes remain
  // unchanged because every proof mutation targets the isolated bundle copy.
  await stopSmoke();
  const defaultPatchedGateway = await readFile(policyPaths.gatewayPath, 'utf8');
  const eventLiteral = '"api-session/added"';
  assert.equal(defaultPatchedGateway.split(eventLiteral).length - 1, 1,
    'The controlled event proof must replace exactly one injected policy entry');
  await writeFile(policyPaths.gatewayPath, defaultPatchedGateway.replace(eventLiteral, '"api-session/added-proof-denied"'));
  await startSmoke(proofEnv);
  await verifyDeniedEventAndChat();

  const receipt = {
    passed: true,
    realHarness: true,
    recoverySuite: true,
    allowedUnary: 'session/create',
    deniedUnary: ['schedule/view'],
    unknownUnary: { endpoint: 'unregisteredProduct/mutate', status: 404 },
    deniedMux: 'schedule/view',
    allowedEmail: 'drafts:list',
    deniedEmail: hiddenEmailRequests.map(([path, { action }]) => `${path.slice('/api/dsh-email/'.length)}:${action}`),
    eventRecovery: { event: 'api-session/added', generations: 2 },
    deniedEventDelivery: {
      event: 'api-session/added',
      controlledVariant: true,
      ownerPayloadObserved: false,
      chatCompleted: true,
    },
    stagingValidated: false,
  };
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify(receipt));
} finally {
  await stopSmoke();
  await assertBrowserPolicyUnpatched(installedPolicyPaths);
  assert.deepEqual(await readFile(gatewayPath), originalGateway, 'Gateway bundle changed during the isolated proof');
  assert.deepEqual(await readFile(connectionPath), originalConnection, 'Connection bundle changed during the isolated proof');
  assert.deepEqual(await readFile(authenticationPath), originalAuthentication, 'Authentication bundle changed during the isolated proof');
  assert.ok(dataRoot.startsWith(`${dataParent}/browser-policy-`));
  await rm(dataRoot, { recursive: true, force: true });
}

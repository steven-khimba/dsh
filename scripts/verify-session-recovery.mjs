import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixtureEnvironment } from './fixture-environment.mjs';
import { freePort, sleep } from './verify-harness.mjs';

await mkdir('.data', { recursive: true });
const dataRoot = await mkdtemp(resolve('.data/session-recovery-'));
const receiptPath = resolve('.data/session-recovery-receipt.json');
const runtimePort = await freePort();
const fixturePort = await freePort();
const runtimeBase = `http://127.0.0.1:${runtimePort}`;
const fixtureBase = `http://127.0.0.1:${fixturePort}`;
let smokeOutput = '';

/** @typedef {{ type?: string, text?: string }} MessageBlock */
/** @typedef {{ seq: number, type: string, data: { message?: { content?: MessageBlock[] }, failure?: { code?: string }, retry?: number, maxRetries?: number, name?: string, reason?: { kind?: string, reason?: { kind?: string }, error?: { code?: string } } } }} RuntimeEvent */
/** @typedef {{ sessionId: string }} SessionValue */
/** @typedef {{ result?: { ok?: boolean, error?: { code?: string, details?: { endpoint?: string } }, value?: SessionValue } }} RpcEnvelope */
/** @typedef {{ id: string, filename: string }} FixtureFile */
/** @typedef {{ failedRunEnds: number, [key: string]: unknown }} RecoveryState */

const smoke = spawn(process.execPath, ['scripts/smoke.mjs'], {
  cwd: resolve('.'),
  env: {
    ...fixtureEnvironment(),
    OFFICE_SMOKE_DATA: dataRoot, OFFICE_SMOKE_RECOVERY: '1',
    OFFICE_BRIDGE_PORT: String(runtimePort), OFFICE_SMOKE_GATEWAY_PORT: String(fixturePort),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
for (const stream of [smoke.stdout, smoke.stderr]) stream.on('data', chunk => {
  smokeOutput = `${smokeOutput}${chunk}`.slice(-20_000);
});

/**
 * @template T
 * @param {string} name
 * @param {() => Promise<T> | T} fn
 * @param {number} [timeoutMs]
 * @returns {Promise<NonNullable<T>>}
 */
async function waitFor(name, fn, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value; } catch (error) { lastError = error; }
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${name}${lastError instanceof Error ? `: ${lastError.message}` : ''}\n${smokeOutput}`);
}

/** @param {string} method @param {Record<string, unknown>} request @returns {Promise<RpcEnvelope>} */
async function rawRpc(method, request) {
  const response = await fetch(`${runtimeBase}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: runtimeBase },
    body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args: { request } } }),
    signal: AbortSignal.timeout(30_000),
  });
  return /** @type {Promise<RpcEnvelope>} */ (response.json());
}

/** @param {RpcEnvelope} envelope @returns {SessionValue} */
function rpcValue(envelope) {
  assert.equal(envelope.result?.ok, true, JSON.stringify(envelope.result?.error));
  assert.ok(envelope.result?.value);
  return envelope.result.value;
}

/** @param {string} method @param {Record<string, unknown>} request @returns {Promise<SessionValue>} */
async function rpc(method, request) {
  return rpcValue(await rawRpc(method, request));
}

/** @param {string} sessionId */
async function steerSession(sessionId) {
  await rpc('session/prompt', {
    sessionId, requestId: crypto.randomUUID(), mode: 'steer',
    content: [{ type: 'text', text: 'Reply with exactly STEERED_OK. This replaces the earlier requested response.' }],
  });
}

/** @param {string} path @param {string} [method] @returns {Promise<unknown>} */
async function fixtureJson(path, method = 'GET') {
  const response = await fetch(`${fixtureBase}${path}`, { method, signal: AbortSignal.timeout(5_000) });
  assert.equal(response.ok, true);
  return response.json();
}

/** @param {string} sessionId @returns {Promise<RuntimeEvent[]>} */
async function events(sessionId) {
  return /** @type {Promise<RuntimeEvent[]>} */ (fixtureJson(`/sessions/${sessionId}/events?offset=0&limit=1000`));
}

/** @param {string} scenario @param {string} [method] */
async function recoveryStream(scenario, method = 'GET') {
  return /** @type {{ held: boolean }} */ (await fixtureJson(`/fixture/recovery-stream/${scenario}`, method)).held;
}

/** @returns {Promise<string[]>} */
async function runLeases() {
  return /** @type {Promise<string[]>} */ (fixtureJson('/fixture/run-leases'));
}

/** @param {RuntimeEvent | undefined} event */
function messageText(event) {
  return event?.data.message?.content?.filter(block => block.type === 'text').map(block => block.text).join('') ?? '';
}

try {
  await waitFor('hosted runtime readiness', async () => (await fetch(`${runtimeBase}/__bridge/ready`)).ok);

  const initialSession = await waitFor('native session service readiness', async () => {
    const envelope = await rawRpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
    const error = envelope.result?.error;
    if (error?.code === 'gateway/service-unavailable' && error.details?.endpoint === 'session/create') return undefined;
    return { envelope };
  });
  const automatic = rpcValue(initialSession.envelope);
  await rpc('session/prompt', {
    sessionId: automatic.sessionId, requestId: crypto.randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: 'AUTO_RECOVERY: create the marker with bash, then recover automatically if the completion stream closes.' }],
  });
  await waitFor('the open automatic recovery stream', () => recoveryStream('automatic'));
  await rpc('session/prompt', {
    sessionId: automatic.sessionId, requestId: crypto.randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: 'Reply with exactly QUEUED_RECOVERY_OK after the current turn finishes.' }],
  });
  assert.equal(await recoveryStream('automatic', 'POST'), true);
  const automaticEvents = await waitFor('successful automatic interrupted-stream recovery', async () => {
    const history = await events(automatic.sessionId);
    return history.some(event => event.type === 'assistant/message' && messageText(event) === 'QUEUED_RECOVERY_OK') ? history : undefined;
  });
  const automaticReplies = automaticEvents.filter(event => event.type === 'assistant/message').map(messageText).filter(Boolean);
  const retry = automaticEvents.find(event => event.type === 'llm/retry');
  assert.ok(retry, 'Interrupted stream must schedule a durable retry');
  assert.equal(retry.data.failure?.code, 'STREAM_CLOSED');
  assert.equal(retry.data.retry, 1);
  assert.equal(retry.data.maxRetries, 2);
  assert.equal(automaticEvents.filter(event => event.type === 'llm/retry-started').length, 1);
  assert.equal(automaticEvents.filter(event => event.type === 'tool/call' && event.data.name === 'bash').length, 1);
  assert.equal(automaticEvents.filter(event => event.type === 'tool/result').length, 1);
  assert.deepEqual(automaticReplies, ['RECOVERY_OK', 'QUEUED_RECOVERY_OK']);

  const steered = await rpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
  await rpc('session/prompt', {
    sessionId: steered.sessionId, requestId: crypto.randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: 'STEER_RECOVERY: create the marker with bash, then confirm completion.' }],
  });
  const steerRetryEvents = await waitFor('steering fixture interrupted-stream retry', async () => {
    const history = await events(steered.sessionId);
    return history.some(event => event.type === 'llm/retry') ? history : undefined;
  });
  const steerRetry = steerRetryEvents.find(event => event.type === 'llm/retry');
  assert.equal(steerRetry?.data.failure?.code, 'STREAM_CLOSED');

  await steerSession(steered.sessionId);

  const finalEvents = await waitFor('steered completion after recovery', async () => {
    const history = await events(steered.sessionId);
    const replies = history.filter(event => event.type === 'assistant/message');
    return replies.some(event => messageText(event) === 'STEERED_OK') ? history : undefined;
  });
  await sleep(1_300);
  const settledSteeredEvents = await events(steered.sessionId);
  const replies = finalEvents.filter(event => event.type === 'assistant/message');
  assert.equal(messageText(replies.at(-1)), 'STEERED_OK');
  assert.equal(settledSteeredEvents.filter(event => event.type === 'llm/retry').length, 1);
  assert.equal(settledSteeredEvents.filter(event => event.type === 'llm/retry-started').length, 0, 'New user input must cancel the stale retry before it starts');
  assert.equal(settledSteeredEvents.filter(event => event.type === 'tool/call' && event.data.name === 'bash').length, 1);
  assert.equal(settledSteeredEvents.filter(event => event.type === 'tool/result').length, 1);
  assert.ok(settledSteeredEvents.some(event => event.type === 'turn/end'
    && event.data.reason?.kind === 'aborted'
    && event.data.reason.reason?.kind === 'hook'), 'Superseded turn must end as an explicit hook cancellation');
  assert.ok(finalEvents.every((event, index) => event.seq === index), 'Session log must remain contiguous');

  const automaticMarker = await readFile(resolve(dataRoot, 'workspace', 'recovery-auto-side-effect.txt'), 'utf8');
  const steeredMarker = await readFile(resolve(dataRoot, 'workspace', 'recovery-steer-side-effect.txt'), 'utf8');
  assert.deepEqual(automaticMarker.split('\n').filter(Boolean), ['auto-once'], 'Automatic recovery must not replay a completed tool');
  assert.deepEqual(steeredMarker.split('\n').filter(Boolean), ['steer-once'], 'Steering must not replay a completed tool or execute the stale retry tool');

  const earlySteered = await rpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
  await rpc('session/prompt', {
    sessionId: earlySteered.sessionId, requestId: crypto.randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: 'EARLY_STEER_RECOVERY: create the marker with bash, then confirm completion.' }],
  });
  await waitFor('the open early steering stream', () => recoveryStream('early'));
  await steerSession(earlySteered.sessionId);
  assert.equal((await events(earlySteered.sessionId)).some(event => event.type === 'llm/retry'), false);
  assert.equal(await recoveryStream('early', 'POST'), true);
  const earlyEvents = await waitFor('steering received before the retry was recorded', async () => {
    const history = await events(earlySteered.sessionId);
    return history.some(event => event.type === 'assistant/message' && messageText(event) === 'STEERED_OK') ? history : undefined;
  });
  assert.equal(earlyEvents.filter(event => event.type === 'llm/retry').length, 1);
  assert.equal(earlyEvents.filter(event => event.type === 'llm/retry-started').length, 0);
  assert.equal(earlyEvents.filter(event => event.type === 'tool/call' && event.data.name === 'bash').length, 1);
  assert.equal(await readFile(resolve(dataRoot, 'workspace', 'recovery-early-steer-side-effect.txt'), 'utf8'), 'steer-once\n');

  const rateLimited = await rpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
  await rpc('session/prompt', {
    sessionId: rateLimited.sessionId, requestId: crypto.randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: 'RATE_LIMIT_STEER_RECOVERY: create the marker with bash, then confirm completion.' }],
  });
  const rateLimitRetry = await waitFor('rate limit retry', async () => (await events(rateLimited.sessionId)).find(event => event.type === 'llm/retry'));
  assert.equal(rateLimitRetry.data.failure?.code, 'RATE_LIMIT');
  await steerSession(rateLimited.sessionId);
  const rateLimitedEvents = await waitFor('steered completion after a rate limit', async () => {
    const history = await events(rateLimited.sessionId);
    return history.some(event => event.type === 'assistant/message' && messageText(event) === 'STEERED_OK') ? history : undefined;
  });
  assert.equal(rateLimitedEvents.filter(event => event.type === 'llm/retry-started').length, 0);
  assert.equal(rateLimitedEvents.filter(event => event.type === 'tool/call').length, 1);
  assert.equal(await readFile(resolve(dataRoot, 'workspace', 'recovery-rate-limit-side-effect.txt'), 'utf8'), 'steer-once\n');

  const malformed = await rpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
  await rpc('session/prompt', {
    sessionId: malformed.sessionId, requestId: crypto.randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: 'MALFORMED_RECOVERY: create the marker with bash, then recover from one malformed final write call.' }],
  });
  const malformedEvents = await waitFor('one malformed-response retry after a completed tool', async () => {
    const history = await events(malformed.sessionId);
    return history.some(event => event.type === 'assistant/message' && messageText(event) === 'MALFORMED_RECOVERY_OK') ? history : undefined;
  });
  assert.equal(malformedEvents.filter(event => event.type === 'tool/call' && event.data.name === 'bash').length, 1,
    'Malformed response recovery must not replay the completed tool from the preceding step');
  assert.equal(malformedEvents.filter(event => event.type === 'tool/result').length, 1);
  assert.equal(malformedEvents.filter(event => event.type === 'assistant/attempt').length, 1,
    'The malformed provider attempt must be durably recorded exactly once');
  assert.equal(await readFile(resolve(dataRoot, 'workspace', 'recovery-malformed-side-effect.txt'), 'utf8'), 'malformed-once\n');

  const malformedCap = await rpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
  await rpc('session/prompt', {
    sessionId: malformedCap.sessionId, requestId: crypto.randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: 'MALFORMED_CAP: create the marker with bash, then return malformed tool input on every later attempt.' }],
  });
  const malformedCapEvents = await waitFor('the malformed-response retry cap', async () => {
    const history = await events(malformedCap.sessionId);
    return history.some(event => event.type === 'turn/end' && event.data.reason?.kind === 'error') ? history : undefined;
  });
  assert.equal(malformedCapEvents.filter(event => event.type === 'assistant/attempt').length, 2,
    'One malformed response may be retried, while the second must end the turn');
  assert.equal(malformedCapEvents.filter(event => event.type === 'tool/call' && event.data.name === 'bash').length, 1);
  assert.equal(malformedCapEvents.filter(event => event.type === 'tool/result').length, 1);
  // The harness classifies unterminated tool-call JSON as INVALID_TOOL_ARGUMENTS;
  // the contract asserted here is one retry, then a terminal error turn.
  assert.equal(malformedCapEvents.find(event => event.type === 'turn/end')?.data.reason?.error?.code, 'INVALID_TOOL_ARGUMENTS');
  assert.equal(await readFile(resolve(dataRoot, 'workspace', 'recovery-malformed-cap-side-effect.txt'), 'utf8'), 'malformed-cap-once\n');

  const cancelled = await rpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
  await rpc('session/prompt', {
    sessionId: cancelled.sessionId, requestId: crypto.randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: 'CANCEL_RECOVERY: start the cancellable recovery fixture.' }],
  });
  await waitFor('cancellable interrupted-stream retry', async () => {
    const history = await events(cancelled.sessionId);
    return history.some(event => event.type === 'llm/retry') ? history : undefined;
  });
  await rpc('session/cancel', { sessionId: cancelled.sessionId });
  const cancelledEvents = await waitFor('cancelled retry turn', async () => {
    const history = await events(cancelled.sessionId);
    return history.some(event => event.type === 'turn/end' && event.data.reason?.kind === 'aborted') ? history : undefined;
  });
  await sleep(1_300);
  const settledCancelledEvents = await events(cancelled.sessionId);
  assert.equal(cancelledEvents.filter(event => event.type === 'llm/retry').length, 1);
  assert.equal(settledCancelledEvents.filter(event => event.type === 'llm/retry-started').length, 0, 'Cancellation must stop the pending retry');

  const state = /** @type {RecoveryState} */ (await (await fetch(`${fixtureBase}/fixture/recovery-state`)).json());
  assert.deepEqual(state, {
    modelRequests: 20,
    autoPostToolRequests: 2,
    autoInterruptedStreams: 1,
    autoRetryCompletions: 1,
    steerPostToolRequests: 1,
    steerInterruptedStreams: 2,
    earlySteerPostToolRequests: 1,
    rateLimitPostToolRequests: 1,
    malformedPostToolRequests: 2,
    malformedRetryCompletions: 1,
    malformedCapPostToolRequests: 2,
    staleToolResponses: 0,
    steeredRequests: 3,
    queuedRequests: 1,
    cancelRequests: 1,
    cancelInterruptedStreams: 1,
    failedRunEnds: 0,
  });

  const lease = await rpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
  await rpc('session/prompt', {
    sessionId: lease.sessionId, requestId: crypto.randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: 'DETACHED_LEASE_FIXTURE: leave a background job waiting for a signal.' }],
  });
  await waitFor('the owning turn to end with the background job still running', async () => {
    const history = await events(lease.sessionId);
    return history.some(event => event.type === 'turn/end' && event.data.reason?.kind === 'completed');
  });
  // Let the idle checkpoint finish before checking its lease decision.
  await sleep(150);
  assert.ok((await runLeases()).includes(lease.sessionId), 'An idle owner must retain its lease while a detached job is live');
  const failRunEnd = await fetch(`${fixtureBase}/fixture/fail-run-end`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: lease.sessionId }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(failRunEnd.ok, true);
  await writeFile(resolve(dataRoot, 'release-background-lease'), '');
  await waitFor('the detached job to save and retry lease release', async () => {
    if ((await runLeases()).includes(lease.sessionId)) return false;
    const manifest = /** @type {FixtureFile[]} */ (await (await fetch(`${fixtureBase}/files`, { signal: AbortSignal.timeout(5_000) })).json());
    return manifest.some(file => file.filename === 'lease-marker.txt');
  });
  const retryState = /** @type {RecoveryState} */ (await (await fetch(`${fixtureBase}/fixture/recovery-state`, { signal: AbortSignal.timeout(5_000) })).json());
  assert.equal(retryState.failedRunEnds, 1, 'The first lease release must fail before retry succeeds');

  const background = await rpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
  await rpc('session/prompt', {
    sessionId: background.sessionId, requestId: crypto.randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: 'DETACHED_JOB_FIXTURE: start the background marker fixture.' }],
  });
  await waitFor('the detached job and owning turn to start', async () => {
    const history = await events(background.sessionId);
    const started = await readFile(resolve(dataRoot, 'workspace/background-marker.txt'), 'utf8').catch(() => '');
    return started === 'started\n'
      && history.some(event => event.type === 'assistant/message' && messageText(event) === 'BACKGROUND_STARTED');
  });

  const stopping = await rpc('session/create', { cwd: resolve(dataRoot, 'workspace') });
  await rpc('session/prompt', {
    sessionId: stopping.sessionId, requestId: crypto.randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: 'QUIESCENCE_FIXTURE: write a marker, then run a delayed tool.' }],
  });
  await waitFor('the running tool to write its first file', async () =>
    (await readFile(resolve(dataRoot, 'workspace/stop-marker.txt'), 'utf8')) === 'started\n');
  const stopped = await fetch(`${runtimeBase}/__bridge/stop`, { method: 'POST', signal: AbortSignal.timeout(57_000) });
  const stopResult = await stopped.json();
  assert.equal(stopped.status, 200, JSON.stringify(stopResult));
  assert.deepEqual(stopResult, { ok: true, liveJobs: 0 }, 'Stop must not acknowledge while any background job is live');
  const stoppedEvents = await events(stopping.sessionId);
  assert.ok(stoppedEvents.some(event => event.type === 'turn/end' && event.data.reason?.kind === 'aborted'),
    'Stop must persist the terminal event before acknowledging the save');
  assert.equal(await readFile(resolve(dataRoot, 'workspace/background-marker.txt'), 'utf8'), 'started\n',
    'Detached work must not continue after stop begins');
  const manifest = /** @type {FixtureFile[]} */ (await (await fetch(`${fixtureBase}/files`, { signal: AbortSignal.timeout(5_000) })).json());
  const saved = manifest.filter(file => file.filename === 'stop-marker.txt').at(-1);
  assert.ok(saved, 'Stop must persist the tool file before acknowledging the save');
  assert.equal(await (await fetch(`${fixtureBase}/files/${saved.id}`, { signal: AbortSignal.timeout(5_000) })).text(), 'started\n');
  const backgroundMarker = manifest.find(file => file.filename === 'background-marker.txt');
  assert.ok(backgroundMarker, 'Stop must sync the detached-job file before acknowledging the save');
  assert.equal(await (await fetch(`${fixtureBase}/files/${backgroundMarker.id}`, { signal: AbortSignal.timeout(5_000) })).text(), 'started\n');

  const receipt = {
    passed: true, automaticSessionId: automatic.sessionId, steeredSessionId: steered.sessionId,
    durableRetry: true, retryCode: retry.data.failure?.code, retryLimit: retry.data.maxRetries,
    automaticRetryCompleted: automaticReplies[0],
    completedToolCalls: 5, sideEffectLines: 5, latestInstruction: messageText(replies.at(-1)),
    malformedResponseRecoveredOnce: true,
    staleRetryToolPrevented: true, preRetrySteeringHonoured: true, rateLimitSteeringHonoured: true, queuedFollowupPreserved: true,
    cancellationStopsRetry: true, quiescentStopSaved: true,
    detachedJobStoppedAndSaved: true, detachedJobHeldLeaseUntilSaved: true, transientLeaseReleaseRetried: true,
    fixture: { ...state, failedRunEnds: retryState.failedRunEnds },
  };
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify(receipt));
} finally {
  if (smoke.exitCode === null && smoke.signalCode === null) {
    const stopped = once(smoke, 'exit', { signal: AbortSignal.timeout(7_000) });
    smoke.kill('SIGTERM');
    await stopped;
  }
  assert.ok(dataRoot.startsWith(`${resolve('.data')}/session-recovery-`));
  await rm(dataRoot, { recursive: true, force: true });
}

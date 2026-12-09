import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { patchLiveVoicePrivacy } from '../runtime/patch-live-voice-privacy.mjs';
import { withFrontendBuildLock } from './build-lock.mjs';
import { fixtureEnvironment } from './fixture-environment.mjs';
import { freePort } from './verify-harness.mjs';

const bridgePort = await freePort();
const gatewayPort = await freePort();
const nativePort = await freePort();
const host = `http://127.0.0.1:${bridgePort}`;
const fixture = `http://127.0.0.1:${gatewayPort}`;
const voiceId = `voice-${crypto.randomUUID()}`;
const voiceMarker = 'VOICE_TEMPORARY_PROOF';
const savedMarker = 'TYPED_BEFORE_VOICE';
const proofPackages = [
  '@deepseek-ai/dsh-session-query', '@deepseek-ai/dsh-session-query-sqlite',
  '@deepseek-ai/dsh-session-projection-cache', '@deepseek-ai/dsh-api-session-controller',
];

/** @param {string} url @param {object} [body] */
function request(url, body) {
  return fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined ? {} : {
      headers: { origin: host, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),
    signal: AbortSignal.timeout(30_000),
  });
}

/** @param {string} method @param {object} input */
async function native(method, input) {
  const parameter = method === 'session/list' ? '_request' : 'request';
  const response = await request(`${host}/api/${method}`, {
    type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args: { [parameter]: input } },
  });
  assert.equal(response.status, 200);
  return /** @type {Promise<{ result?: { ok: boolean, value?: unknown, error?: { message?: string } } }>} */ (response.json());
}

/** @param {string} operation @param {object} [input] */
async function voice(operation, input = {}) {
  const response = await request(`${host}/__office/live-voice/${operation}`, { voiceId, ...input });
  const text = await response.text();
  assert.equal(response.status, 200, `Voice ${operation} returned ${response.status} ${text}`);
  return /** @type {unknown} */ (JSON.parse(text));
}

await withFrontendBuildLock(async () => {
  const backup = await Promise.all(proofPackages.map(async name => {
    const url = new URL(import.meta.resolve(name));
    return { url, source: await readFile(url) };
  }));
  const dataParent = resolve('.data');
  await mkdir(dataParent, { recursive: true });
  const dataRoot = await mkdtemp(resolve(dataParent, 'temporary-voice-'));
  /** @type {import('node:child_process').ChildProcessWithoutNullStreams | undefined} */
  let child;
  let output = '';
  try {
    await patchLiveVoicePrivacy();
    child = spawn(process.execPath, ['scripts/smoke.mjs'], {
      env: {
        ...fixtureEnvironment(), OFFICE_SMOKE_LIVE_VOICE: '1', OFFICE_SMOKE_DATA: dataRoot,
        OFFICE_SMOKE_GATEWAY_PORT: String(gatewayPort), OFFICE_BRIDGE_PORT: String(bridgePort),
        OFFICE_NATIVE_PORT: String(nativePort),
      },
      stdio: 'pipe',
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => { output = `${output}${chunk}`.slice(-12_000); });
    }
    const deadline = Date.now() + 45_000;
    let ready = false;
    while (Date.now() < deadline && child.exitCode === null) {
      const response = await request(`${host}/__bridge/ready`).catch(() => undefined);
      if (response?.ok) { await response.body?.cancel(); ready = true; break; }
      await delay(100);
    }
    assert.ok(ready, 'The local Harness runtime did not become ready.');

    const valuationId = `ios-${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')}`;
    const workspacePath = resolve(dataRoot, 'workspace');
    const reservation = await request(`${fixture}/sessions`, {
      header: { id: valuationId, version: 4, createdAt: Date.now(), cwd: workspacePath, isSeeded: false }, inheritedEventCount: 0,
    });
    assert.ok(reservation.ok);
    const valuationMarker = 'SYNTHETIC_VALUATION_HANDOFF';
    const valuationRequestId = crypto.randomUUID();
    assert.ok((await request(`${fixture}/sessions/${valuationId}/append`, [
      { seq: 0, time: Date.now(), type: 'session/title', data: { title: 'Synthetic valuation' } },
      { seq: 1, time: Date.now(), type: 'reagent/voice-work-reserved', ignorable: true,
        data: { version: 1, kind: 'valuation', requestId: valuationRequestId, prompt: valuationMarker } },
    ])).ok);
    assert.equal((await request(`${host}/__office/voice-draft-policy`)).status, 204);
    const handedOff = await native('session/prompt', {
      sessionId: valuationId, requestId: `reagent-ios:${valuationRequestId}`, mode: 'queue',
      content: [{ type: 'text', text: valuationMarker }],
    });
    assert.equal(handedOff.result?.ok, true, JSON.stringify(handedOff));
    const valuationStop = Date.now() + 10_000;
    let valuationEvents = '';
    while (Date.now() < valuationStop) {
      valuationEvents = await (await request(`${fixture}/sessions/${valuationId}/events?offset=0&limit=100`)).text();
      if (valuationEvents.includes('"turn/end"')) break;
      await delay(25);
    }
    assert.ok(valuationEvents.includes(valuationMarker) && valuationEvents.includes('"turn/end"'), 'The saved valuation turn did not finish.');

    const transcriptId = `voice-transcript-${crypto.randomUUID()}`;
    const transcriptMarker = 'SYNTHETIC_SAVED_CALL';
    const assistantMarker = 'SYNTHETIC_SAVED_REPLY';
    assert.ok((await request(`${fixture}/fixture/legacy-transcript-index`, { enabled: true })).ok);
    const oldTranscript = await request(`${fixture}/sessions`, {
      header: { id: transcriptId, version: 4, createdAt: Date.now(), isSeeded: false, voiceTranscript: true },
    });
    assert.ok(oldTranscript.ok);
    assert.ok((await request(`${fixture}/sessions/${transcriptId}/append`, [{
      seq: 0, time: Date.now(), type: 'user/message', surfaceOp: 'append', data: {
        id: 'synthetic-transcript-message', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: transcriptMarker }],
      },
    }, {
      seq: 1, time: Date.now(), type: 'assistant/message', surfaceOp: 'append', data: {
        interrupted: false, voiceTranscript: { turn: 1, itemId: 'reply', part: 0, order: 1 },
        message: { id: 'synthetic-transcript-reply', role: 'assistant', source: { kind: 'model', provider: 'openai', model: 'fixture' },
          content: [{ type: 'text', text: assistantMarker }] },
      },
    }])).ok);
    const oldListing = await native('session/list', {});
    assert.equal(oldListing.result?.ok, true);
    assert.ok(!JSON.stringify(oldListing.result?.value).includes(transcriptId));
    assert.ok((await request(`${fixture}/fixture/legacy-transcript-index`, { enabled: false })).ok);
    const callListing = await native('session/list', {});
    assert.ok(JSON.stringify(callListing.result?.value).includes(transcriptId), 'Harness omitted the saved call from its session list.');
    const callHistory = await native('session/page', { address: { kind: 'session', sessionId: transcriptId } });
    assert.equal(callHistory.result?.ok, true);
    assert.ok(JSON.stringify(callHistory.result?.value).includes(transcriptMarker), 'Harness did not return the saved transcript.');
    assert.ok(JSON.stringify(callHistory.result?.value).includes(assistantMarker), 'Harness did not return the saved assistant reply.');

    const created = await native('session/create', { cwd: resolve(dataRoot, 'workspace') });
    assert.equal(created.result?.ok, true);
    const savedSession = /** @type {{ sessionId?: string } | undefined} */ (created.result?.value);
    const sourceSessionId = savedSession?.sessionId;
    assert.ok(sourceSessionId, 'Harness did not return the saved chat identity.');
    const sent = await native('session/prompt', {
      sessionId: sourceSessionId, requestId: crypto.randomUUID(), mode: 'queue',
      content: [{ type: 'text', text: savedMarker }],
    });
    assert.equal(sent.result?.ok, true);
    const savedURL = `${fixture}/sessions/${sourceSessionId}/events?offset=0&limit=100`;
    let savedHistory = '';
    const settleBy = Date.now() + 10_000;
    while (Date.now() < settleBy) {
      savedHistory = await (await request(savedURL)).text();
      if (savedHistory.includes('"turn/end"')) break;
      await delay(25);
    }
    assert.ok(savedHistory.includes(savedMarker) && savedHistory.includes('"turn/end"'), 'The saved turn did not finish.');
    await voice('start', { sourceSessionId });
    const turnId = crypto.randomUUID();
    const expected = {
      text: 'Your to-do is ready to review.',
      handoffs: [{ label: 'Review to-do', destination: '#todo', todoTitle: 'Call the synthetic seller' }],
    };
    assert.deepEqual(await voice('turn', { turnId, text: voiceMarker }), expected);
    assert.deepEqual(await voice('turn', { turnId, text: voiceMarker }), expected);

    for (const [method, input] of [
      ['session/list', {}],
      ['session/search', { query: voiceMarker }],
    ]) {
      const response = await native(/** @type {string} */ (method), /** @type {object} */ (input));
      if (method === 'session/search' && response.result?.ok === false) {
        assert.match(response.result.error?.message ?? '', /session search is disabled/u);
      } else {
        assert.equal(response.result?.ok, true, `${method} failed: ${JSON.stringify(response)}`);
      }
      assert.ok(!JSON.stringify(response).includes(voiceId));
      assert.ok(!JSON.stringify(response).includes(voiceMarker));
    }
    const history = await native('session/page', { address: { kind: 'session', sessionId: voiceId } });
    assert.equal(history.result?.ok, false);
    assert.ok(!JSON.stringify(history).includes(voiceMarker));
    const journal = await request(`${fixture}/sessions`);
    assert.equal(journal.ok, true);
    assert.ok(!(await journal.text()).includes(voiceId));
    assert.equal(await (await request(savedURL)).text(), savedHistory);

    assert.deepEqual(await voice('end'), { ok: true, draining: false });
    assert.equal((await request(`${host}/__office/live-voice/turn`, { voiceId, turnId: crypto.randomUUID(), text: voiceMarker })).status, 404);
    const stored = await request(`${fixture}/fixture/live-voice-storage?id=${encodeURIComponent(voiceId)}`);
    assert.equal(stored.ok, true);
    assert.deepEqual(await stored.json(), { sessions: 0, events: 0, receipts: 0, records: 0 });
    console.log('Harness valuation prompt admission, legacy transcript history, temporary voice isolation, exact Eircode lookup and To-Do handoff verified.');
  } catch (error) {
    console.error(output);
    throw error;
  } finally {
    if (child && child.exitCode === null) {
      const stopped = once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
      child.kill('SIGTERM');
      await stopped.catch(() => { child?.kill('SIGKILL'); });
    }
    await Promise.all(backup.map(({ url, source }) => writeFile(url, source)));
    await rm(dataRoot, { recursive: true, force: true });
  }
});

import { expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { prepareVoiceValuationIntake, readVoiceValuationJob } from '../apps/gateway/src/live-voice-valuation-job.js';
import { hasAdmittedVoiceWorkEvent, readReservedVoiceWork } from '../apps/gateway/src/live-voice-work-job.js';
import { issueNativeSession, refreshNativeSession } from '../apps/gateway/src/native-sessions.js';
import { hash, sha256Hex } from '../apps/gateway/src/security.js';
import type { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

const wordContentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const intake = { subject: 'W91 X0T2', purpose: 'Probate', inspectionScope: 'Desktop review', details: 'No inspection' };

it('durably queues a valuation before cold startup, survives token rotation, and returns its exact Word result', async () => {
  const { workspace, row, env, db } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  const connection = workspace as any;
  connection.ctx.waitUntil = vi.fn();
  let markRuntimeReady!: () => void;
  const ready = new Promise<void>(resolve => { markRuntimeReady = resolve; });
  const launchRuntime = vi.spyOn(workspace, 'launch').mockReturnValue(ready);
  const native = await issueNativeSession(env, 'alice');
  const headers = { authorization: `Bearer ${native.accessToken}`, 'content-type': 'application/json' };
  const preference = `${env.APP_ORIGIN}/api/mobile/v1/preferences/ai`;
  const { disclosure } = await (await app.fetch(new Request(preference, { headers }), env)).json() as { disclosure: { version: string } };
  expect((await app.fetch(new Request(preference, {
    method: 'PUT', headers, body: JSON.stringify({ consent: true, version: disclosure.version }),
  }), env)).status).toBe(200);
  const accessHash = await hash(native.accessToken);
  const sessionHash = (db.raw.prepare('SELECT token_hash FROM sessions WHERE access_hash=?').get(accessHash) as { token_hash: string }).token_hash;
  const authority = { kind: 'ios', workspaceId: row.id, sessionHash, accessHash };
  const owner = (path: string, body?: unknown, extra?: HeadersInit) => workspace.runtimeRequest(new Request(
    `http://office.internal${path}`, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body), headers: extra },
  ), 'current');
  const store = (workspace as unknown as { store: WorkspaceStore }).store;
  const submittedIds = new Set<string>();
  let promptAttempts = 0;
  let admittedPrompts = 0;
  const bridge = vi.fn(async (request: Request) => {
    expect(new URL(request.url).pathname).toBe('/api/session/prompt');
    const { rpcId, payload } = await request.json() as {
      rpcId: string;
      payload: { args: { request: { sessionId: string; requestId: string; mode: string; content: [{ text: string }] } } };
    };
    const saved = payload.args.request;
    submittedIds.add(saved.sessionId);
    expect(store.session(saved.sessionId)).toMatchObject({ header: { cwd: '/workspace', version: 4 }, eventCount: 2 });
    expect(saved.mode).toBe('queue');
    expect(saved.content[0].text).toMatch(/^\/property-valuation\n/u);
    expect(saved.content[0].text).toContain('property-valuation skill');
    expect(saved.content[0].text).toContain(JSON.stringify(intake));
    const receipt = {
      sessionId: saved.sessionId, requestId: saved.requestId, owner: 'valuation-runtime',
      fingerprint: await sha256Hex(new TextEncoder().encode(JSON.stringify(saved))),
    };
    const claimed = await owner('/prompt-receipts/claim', receipt, {
      'X-Office-Prompt-Admission': request.headers.get('X-Office-Prompt-Admission')!,
    });
    expect(claimed.status).toBe(200);
    if ((await claimed.json() as { state: string }).state === 'claimed') {
      admittedPrompts += 1;
      expect((await owner('/prompt-receipts/complete', {
        ...receipt, status: 200, contentType: 'application/json',
        response: JSON.stringify({ result: { ok: true, value: { accepted: true } } }),
      })).status).toBe(200);
    }
    promptAttempts += 1;
    return Response.json({ rpcId, result: { ok: true, value: { accepted: true } } });
  });
  Object.defineProperty(workspace, 'containerFetch', { value: bridge });
  const voiceId = `voice-${crypto.randomUUID()}`;
  await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);
  const lease = connection.liveVoiceRuns.get(voiceId);
  const launch = connection.startVoiceValuation(voiceId, 'valuation-turn', intake, authority) as Promise<{ conversationId: string; status: string }>;
  const repeated = connection.startVoiceValuation(
    voiceId, 'valuation-turn', intake, authority,
  );
  const first = await launch;
  expect(first).toMatchObject({ status: 'queued' });
  await vi.waitFor(() => expect(launchRuntime).toHaveBeenCalledOnce());
  expect(store.listSessions()).toMatchObject([{ header: { cwd: '/workspace', version: 4 }, eventCount: 2 }]);
  expect(bridge).not.toHaveBeenCalled();
  const redialVoiceId = `voice-${crypto.randomUUID()}`;
  await connection.startLiveVoiceRun({
    voiceId: redialVoiceId, workspaceId: row.id, organisationId: row.organisation_id,
  }, async () => true);
  const redialLease = connection.liveVoiceRuns.get(redialVoiceId);
  await expect(connection.startVoiceValuation(redialVoiceId, 'redial-turn', intake, authority)).resolves.toEqual(first);
  expect(store.listSessions()).toHaveLength(1);
  // The call lease follows the device session. Routine access-token rotation
  // while a cold workspace starts must not invalidate its already authorised work.
  await refreshNativeSession(env, native.refreshToken, crypto.randomUUID());
  markRuntimeReady();
  const { conversationId } = await repeated;
  expect(conversationId).toBe(first.conversationId);
  await vi.waitFor(() => expect(bridge).toHaveBeenCalledOnce());
  const reserved = readReservedVoiceWork(store, conversationId)!;
  await vi.waitFor(() => expect(hasAdmittedVoiceWorkEvent(store, conversationId, reserved.requestId)).toBe(true));
  await connection.cancelLiveVoiceWorkAdmission(conversationId);
  const resumedVoiceId = `voice-${crypto.randomUUID()}`;
  await connection.startLiveVoiceRun({
    voiceId: resumedVoiceId, workspaceId: row.id, organisationId: row.organisation_id,
  }, async () => true);
  const resumedLease = connection.liveVoiceRuns.get(resumedVoiceId);
  await expect(connection.startVoiceValuation(resumedVoiceId, 'later-redial', intake, authority)).resolves.toEqual(first);
  expect(submittedIds).toEqual(new Set([conversationId]));
  expect(store.listSessions().map(session => session.header.id)).toEqual([conversationId]);
  expect(promptAttempts).toBe(1);
  expect(admittedPrompts).toBe(1);
  await expect(connection.voiceValuationStatus(voiceId, conversationId)).resolves.toMatchObject({ status: 'queued' });
  await expect(connection.voiceValuationStatus(voiceId, 'unrelated')).rejects.toThrow(/did not start/u);

  // The normal saved workspace run has no dependency on this voice lease.
  connection.retireLiveVoice(voiceId, lease);
  connection.retireLiveVoice(redialVoiceId, redialLease);
  connection.retireLiveVoice(resumedVoiceId, resumedLease);
  expect((await owner('/run/start', { sessionId: conversationId })).status).toBe(200);
  const append = (events: unknown[]) => owner(`/sessions/${conversationId}/append`, events);
  const firstSeq = store.session(conversationId)!.eventCount;
  const noisyEvents = Array.from({ length: 110 }, (_, i) => ({ seq: firstSeq + i + 1, time: 2000, type: 'step/end', data: { turn: 1 } }));
  expect((await append([{ seq: firstSeq, time: 2000, type: 'turn/start', data: { turn: 1 } }, ...noisyEvents])).status).toBe(200);
  expect(readVoiceValuationJob(store, conversationId)).toMatchObject({ status: 'running' });
  const filename = 'reports/draft-valuation.docx';
  const artifact = await workspace.putArtifact(filename, new TextEncoder().encode('Example'), wordContentType, 'generated', 'current');
  expect((await owner('/result-refs/present', {
    sessionId: conversationId, event: {
      seq: firstSeq + 111, time: 2001, type: 'deliverables/presented',
      data: { turn: 1, callId: 'deliver-valuation', files: [{ path: `/workspace/${filename}`, exact: true }] },
    }, artifacts: [{ artifactId: artifact.id, filename, contentType: wordContentType,
      bytes: artifact.bytes, digest: artifact.digest, artifactVersion: artifact.version }],
  })).status).toBe(200);
  expect(readVoiceValuationJob(store, conversationId)).toMatchObject({ status: 'running' });
  expect((await append([{ seq: firstSeq + 112, time: 2002, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }])).status).toBe(200);
  const [result] = await workspace.propertyResults(conversationId);
  expect(readVoiceValuationJob(store, conversationId)).toEqual({
    conversationId, status: 'completed', filename, referenceId: result!.referenceId,
  });
  await expect(connection.voiceValuationStatus(voiceId, conversationId)).rejects.toThrow(/expired/u);

  // A later turn needs its own deliverable and must not reuse the earlier report as proof.
  expect((await append([
    { seq: firstSeq + 113, time: 3000, type: 'turn/start', data: { turn: 2 } },
    { seq: firstSeq + 114, time: 3001, type: 'tool/call', data: { turn: 2, name: 'ask_user_question', callId: 'question' } },
    { seq: firstSeq + 115, time: 3002, type: 'tool/result', data: { message: {
      toolCallId: 'question', content: [{ type: 'text', text: '{"pending":true}' }],
    } } },
    { seq: firstSeq + 116, time: 3003, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ])).status).toBe(200);
  expect(readVoiceValuationJob(store, conversationId)).toEqual({ conversationId, status: 'needs_input' });
});

function savedValuationProjection() {
  const conversationId = 'voice-valuation-test';
  const events: Array<{ seq: number; type: string; data: unknown }> = [];
  const store = {
    session: () => ({ header: { id: conversationId } }),
    propertyResults: () => [],
    latestTurnBoundaries: () => events.filter(event => ['turn/start', 'turn/end'].includes(event.type)).slice(-2).reverse(),
    eventPage: (_id: string, before = events.length, limit = 100) => ({
      events: events.slice(Math.max(0, before - limit), before).reverse(),
      nextBefore: before > limit ? before - limit : null,
    }),
  } as unknown as WorkspaceStore;
  return {
    append: (type: string, data: unknown) => events.push({ seq: events.length, type, data }),
    snapshot: () => readVoiceValuationJob(store, conversationId),
  };
}

it.each([
  { code: 'QUOTA', status: 402, showsQuota: true },
  { code: 'QUOTA', status: 429, showsQuota: false },
  { code: 'UNKNOWN', status: 402, showsQuota: false },
])('projects a safe reason for provider quota failures ($code $status)', ({ code, status, showsQuota }) => {
  const { append, snapshot } = savedValuationProjection();
  append('turn/start', {});
  append('turn/end', {
    reason: { kind: 'error', error: { code, status, message: 'Private upstream diagnostics' } },
  });
  expect(snapshot()).toEqual({
    conversationId: 'voice-valuation-test', status: 'failed',
    ...(showsQuota ? { failureReason: 'model_quota' } : {}),
  });
  append('turn/start', {});
  expect(snapshot()).toEqual({ conversationId: 'voice-valuation-test', status: 'running' });
});

it('projects the CRM tool failure while the job runs and separates a later model rejection', () => {
  const { append, snapshot } = savedValuationProjection();
  append('turn/start', {});
  append('tool/call', { name: 'estate_valuation_property_search', callId: 'crm' });
  append('tool/result', { message: { toolCallId: 'crm', isError: true, content: [{ type: 'text', text: 'Private CRM details' }] } });
  expect(snapshot()).toMatchObject({ status: 'running', crmLookupFailed: true });
  expect(snapshot()).not.toHaveProperty('failureReason');
  append('turn/end', { reason: { kind: 'error', error: { code: 'INVALID_REQUEST', status: 400, message: 'Private upstream diagnostics' } } });
  expect(snapshot()).toMatchObject({ status: 'failed', crmLookupFailed: true, failureReason: 'model_request_rejected' });
  append('turn/start', {});
  expect(snapshot()).not.toHaveProperty('crmLookupFailed');
  append('tool/call', { name: 'estate_valuation_property_search', callId: 'retry' });
  append('tool/result', { message: { toolCallId: 'retry', content: [{ type: 'text', text: '{"outcome":"no_matches"}' }] } });
  expect(snapshot()).not.toHaveProperty('crmLookupFailed');
});

it('projects free-text questions when the tool sends empty option arrays', () => {
  const { append, snapshot } = savedValuationProjection();
  append('turn/start', {});
  append('tool/call', { name: 'ask_user_question', callId: 'free-text', arguments: JSON.stringify({ questions: [
    { id: 'subject', question: 'Which property was inspected?', options: [], multi_select: false },
    { id: 'date', question: 'What is the effective valuation date?', options: [], multi_select: false },
  ] }) });
  append('tool/result', { message: { toolCallId: 'free-text', content: [{ type: 'text', text: '{"pending":true,"callId":"free-text"}' }] } });
  append('turn/end', { reason: { kind: 'completed' } });
  expect(snapshot()).toMatchObject({ status: 'needs_input', questions: { batchId: 'free-text', items: [
    { id: 'subject', question: 'Which property was inspected?' },
    { id: 'date', question: 'What is the effective valuation date?' },
  ] } });
  expect(snapshot().questions?.items[0]).not.toHaveProperty('options');
});

it('does not replace a different subject with an earlier property lookup or trust caller-supplied lookup evidence', () => {
  const previous = { eircode: 'W91 Y04D', address: '1 Old Street, Naas' };
  const intake = { subject: '2 New Street, Naas', purpose: 'Probate', inspectionScope: 'Desktop' };
  expect(prepareVoiceValuationIntake(intake, previous)).toEqual(intake);
  expect(prepareVoiceValuationIntake({ ...intake, subject: 'D02 X71F' }, previous)).toEqual({ ...intake, subject: 'D02 X71F' });
  expect(prepareVoiceValuationIntake({ ...intake, subject: '1 Old Street, Naas' }, { eircode: previous.eircode }))
    .toEqual({ ...intake, subject: '1 Old Street, Naas' });
  expect(() => prepareVoiceValuationIntake({ ...intake, verifiedAddress: previous.address }, previous)).toThrow();
});

it('projects only answerable continued valuation questions and clears the card when the answer is admitted', () => {
  const { append, snapshot } = savedValuationProjection();
  append('turn/start', {});
  append('tool/call', {
    name: 'ask_user_question', callId: 'scope',
    arguments: JSON.stringify({ questions: [{
      id: 'basis', question: 'What is the valuation for?', multi_select: true,
      options: [{ label: 'Probate', description: 'Internal detail' }, { label: 'Secured lending' }],
    }] }),
  });
  expect(snapshot()).toEqual({ conversationId: 'voice-valuation-test', status: 'needs_input' });
  append('tool/result', { message: {
    toolCallId: 'scope', content: [{ type: 'text', text: '{"pending":true,"callId":"scope"}' }],
  } });
  append('turn/end', { reason: { kind: 'completed' } });
  const questions = { batchId: 'scope', items: [{
    id: 'basis', question: 'What is the valuation for?', multiSelect: true,
    options: [{ label: 'Probate' }, { label: 'Secured lending' }],
  }] };
  expect(snapshot()).toMatchObject({ status: 'needs_input', questions });
  append('turn/start', {});
  expect(snapshot()).toMatchObject({ status: 'needs_input', questions });
  append('user/message', { source: { kind: 'user-question-reply', callId: 'scope' } });
  expect(snapshot()).toMatchObject({ status: 'running' });
  expect(snapshot()).not.toHaveProperty('questions');
});

it.each([
  { resultCallId: 'another-call', approval: false },
  { resultCallId: 'scope', approval: true },
])('does not render nonmatching or approval batches (%j)', ({ resultCallId, approval }) => {
  const { append, snapshot } = savedValuationProjection();
  append('turn/start', {});
  append('tool/call', {
    name: 'ask_user_question', callId: 'scope',
    arguments: JSON.stringify({ questions: [
      { id: 'basis', question: 'What is the valuation for?' },
      ...(approval ? [{ id: 'approval', question: 'Share the report?', intent: { kind: 'approval' } }] : []),
    ] }),
  });
  append('tool/result', { message: {
    toolCallId: 'scope', content: [{ type: 'text', text: JSON.stringify({ pending: true, callId: resultCallId }) }],
  } });
  expect(snapshot()).toMatchObject({ status: 'needs_input' });
  expect(snapshot()).not.toHaveProperty('questions');
});

it('counts recorded valuation steps and only identifies delegated research from its actual start and result', () => {
  const { append, snapshot } = savedValuationProjection();
  const settle = (toolCallId: string, outcome: string) => append('tool/result', { message: {
    toolCallId, content: [{ type: 'text', text: JSON.stringify({ outcome, evidence: 'private' }) }],
  } });
  append('turn/start', {});
  append('tool/call', { callId: 'ignored', name: 'other_tool' });
  append('tool/call', { callId: 'start', name: 'estate_valuation_comparables_start' });
  expect(snapshot().progress).toEqual({ stepsCompleted: 0, stepsRunning: 1 });
  settle('start', 'started');
  expect(snapshot().progress).toEqual({ stepsCompleted: 1, stepsRunning: 0, research: 'running' });
  append('tool/call', { callId: 'collect', name: 'estate_valuation_comparables_collect' });
  expect(snapshot().progress).toEqual({ stepsCompleted: 1, stepsRunning: 1, research: 'running' });
  settle('collect', 'completed');
  expect(snapshot().progress).toEqual({ stepsCompleted: 2, stepsRunning: 0, research: 'completed' });
  for (let event = 0; event < 100; event += 1) append('step/end', {});
  expect(snapshot().progress).toEqual({ stepsCompleted: 2, stepsRunning: 0, research: 'completed' });
  for (let event = 0; event < 400; event += 1) append('step/end', {});
  expect(snapshot()).toMatchObject({ status: 'running' });
  expect(snapshot()).not.toHaveProperty('progress');
});

it('does not show abandoned research or checks from an earlier turn as running', () => {
  const { append, snapshot } = savedValuationProjection();
  append('turn/start', {});
  append('tool/call', { callId: 'start', name: 'estate_valuation_comparables_start' });
  append('tool/result', { message: {
    toolCallId: 'start', content: [{ type: 'text', text: '{"outcome":"started"}' }],
  } });
  append('tool/call', { callId: 'check', name: 'estate_valuation_search_price_register' });
  expect(snapshot().progress).toEqual({ stepsCompleted: 1, stepsRunning: 1, research: 'running' });
  append('turn/end', { reason: { kind: 'completed' } });
  append('turn/start', {});
  expect(snapshot().progress).toEqual({ stepsCompleted: 1, stepsRunning: 0 });
});

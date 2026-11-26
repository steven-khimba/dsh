import { expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { readVoiceValuationJob } from '../apps/gateway/src/live-voice-valuation-job.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { hash, sha256Hex } from '../apps/gateway/src/security.js';
import type { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

const wordContentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const intake = { subject: 'W91 X0T2', purpose: 'Probate', inspectionScope: 'Desktop review', details: 'No inspection' };

it('admits a saved valuation once, continues independently of voice, and only returns its completed exact Word result', async () => {
  const { workspace, row, env, db } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  const connection = workspace as any;
  connection.ctx.waitUntil = vi.fn();
  vi.spyOn(workspace, 'launch').mockResolvedValue();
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
  const bridge = vi.fn(async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === '/__bridge/native-session-create') {
      const { conversationId: id } = await request.json() as { conversationId: string };
      const header = { id, createdAt: 1000, cwd: '/workspace' };
      const nativeCreateAdmissionId = request.headers.get('X-Office-Conversation-Admission');
      expect((await owner('/native-rename/authority', { conversationId: id, admissionId: nativeCreateAdmissionId })).status).toBe(204);
      expect((await owner('/sessions', { header, nativeCreateAdmissionId })).status).toBe(200);
      return Response.json({ id, title: 'Untitled conversation', createdAt: 1000, eventCount: 0, revision: '0' });
    }
    expect(path).toBe('/api/session/prompt');
    const { rpcId, payload } = await request.json() as {
      rpcId: string;
      payload: { args: { request: { sessionId: string; requestId: string; mode: string; content: [{ text: string }] } } };
    };
    const saved = payload.args.request;
    expect(saved.mode).toBe('queue');
    expect(saved.content[0].text).toContain('property-valuation skill');
    expect(saved.content[0].text).toContain(JSON.stringify(intake));
    expect((await owner('/prompt-receipts/claim', {
      sessionId: saved.sessionId, requestId: saved.requestId, owner: 'valuation-runtime',
      fingerprint: await sha256Hex(new TextEncoder().encode(JSON.stringify(saved))),
    }, { 'X-Office-Prompt-Admission': request.headers.get('X-Office-Prompt-Admission')! })).status).toBe(200);
    return Response.json({ rpcId, result: { ok: true, value: { accepted: true } } });
  });
  Object.defineProperty(workspace, 'containerFetch', { value: bridge });
  const voiceId = `voice-${crypto.randomUUID()}`;
  await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);
  const lease = connection.liveVoiceRuns.get(voiceId);
  const launch = connection.startVoiceValuation(voiceId, intake, authority) as Promise<{ conversationId: string; status: string }>;
  const repeated = connection.startVoiceValuation(voiceId, { ...intake, details: 'No visit had taken place' }, authority);
  const [{ conversationId }, observed] = await Promise.all([launch, repeated]);
  expect(observed).toEqual({ conversationId, status: 'queued' });
  expect(bridge).toHaveBeenCalledTimes(2);
  await expect(connection.voiceValuationStatus(voiceId, 'unrelated')).rejects.toThrow(/did not start/u);

  // The normal saved workspace run has no dependency on this voice lease.
  connection.retireLiveVoice(voiceId, lease);
  expect((await owner('/run/start', { sessionId: conversationId })).status).toBe(200);
  const append = (events: unknown[]) => owner(`/sessions/${conversationId}/append`, events);
  const noisyEvents = Array.from({ length: 110 }, (_, i) => ({ seq: i + 1, time: 2000, type: 'step/end', data: { turn: 1 } }));
  expect((await append([{ seq: 0, time: 2000, type: 'turn/start', data: { turn: 1 } }, ...noisyEvents])).status).toBe(200);
  const store = (workspace as unknown as { store: WorkspaceStore }).store;
  expect(readVoiceValuationJob(store, conversationId)).toMatchObject({ status: 'running' });
  const filename = 'reports/draft-valuation.docx';
  const artifact = await workspace.putArtifact(filename, new TextEncoder().encode('Example'), wordContentType, 'generated', 'current');
  expect((await owner('/result-refs/present', {
    sessionId: conversationId, event: {
      seq: 111, time: 2001, type: 'deliverables/presented',
      data: { turn: 1, callId: 'deliver-valuation', files: [{ path: `/workspace/${filename}`, exact: true }] },
    }, artifacts: [{ artifactId: artifact.id, filename, contentType: wordContentType,
      bytes: artifact.bytes, digest: artifact.digest, artifactVersion: artifact.version }],
  })).status).toBe(200);
  expect(readVoiceValuationJob(store, conversationId)).toMatchObject({ status: 'running' });
  expect((await append([{ seq: 112, time: 2002, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }])).status).toBe(200);
  const [result] = await workspace.propertyResults(conversationId);
  expect(readVoiceValuationJob(store, conversationId)).toEqual({
    conversationId, status: 'completed', filename, referenceId: result!.referenceId,
  });
  await expect(connection.voiceValuationStatus(voiceId, conversationId)).rejects.toThrow(/expired/u);

  // A later turn needs its own deliverable and must not reuse the earlier report as proof.
  expect((await append([
    { seq: 113, time: 3000, type: 'turn/start', data: { turn: 2 } },
    { seq: 114, time: 3001, type: 'tool/call', data: { turn: 2, name: 'ask_user_question', callId: 'question' } },
    { seq: 115, time: 3002, type: 'tool/result', data: { message: {
      toolCallId: 'question', content: [{ type: 'text', text: '{"pending":true}' }],
    } } },
    { seq: 116, time: 3003, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ])).status).toBe(200);
  expect(readVoiceValuationJob(store, conversationId)).toEqual({ conversationId, status: 'needs_input' });
});

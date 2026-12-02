import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession, refreshNativeSession } from '../apps/gateway/src/native-sessions.js';
import { hash } from '../apps/gateway/src/security.js';
import { createWorkspaceFixture } from './workspace-fixture.js';
import { submitVoiceValuationAnswer } from '../apps/gateway/src/live-voice-valuation-answer.js';

const questions = {
  batchId: 'valuation-call-1',
  items: [
    { id: 'purpose', question: 'What is the valuation for?', options: [{ label: 'Probate' }, { label: 'Sale' }] },
    { id: 'date', question: 'What is the effective date?' },
    { id: 'rooms', question: 'Which rooms were inspected?', options: [{ label: 'Kitchen' }, { label: 'Bedroom' }], multiSelect: true },
  ],
};
const answers = [
  { id: 'date', selected: [], custom: ' 26 November 2026 ' },
  { id: 'purpose', selected: ['Probate'] },
  { id: 'rooms', selected: ['Kitchen', 'Bedroom'], custom: 'Annexe' },
];

describe('saved valuation question replies', () => {
  it('submits the exact complete answer to the owning saved conversation through Harness', async () => {
    const forward = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/api/userQuestions/answer');
      expect(request.method).toBe('POST');
      const { rpcId, ...body } = await request.json() as { rpcId: string };
      expect(body).toEqual({
        type: 'client-request', method: 'userQuestions/answer',
        payload: { args: { agentId: 'ios-conversation', callId: 'valuation-call-1', answer: { answers: [
          answers[1],
          { ...answers[0], custom: '26 November 2026' },
          answers[2],
        ] } } },
      });
      return Response.json({ rpcId, result: { ok: true, value: true } });
    });
    expect(await submitVoiceValuationAnswer('ios-conversation', questions.batchId, questions, answers, forward)).toBe(true);
    expect(forward).toHaveBeenCalledOnce();
  });

  it('rejects stale, missing, duplicate and invented selections before transport', async () => {
    const forward = vi.fn<(request: Request) => Promise<Response>>();
    for (const invalid of [
      answers.slice(0, 2),
      [answers[0]!, answers[0]!, answers[2]!],
      [answers[0]!, { id: 'purpose', selected: ['probate'] }, answers[2]!],
      [answers[0]!, { id: 'purpose', selected: ['Probate', 'Sale'] }, answers[2]!],
      [answers[0]!, { id: 'purpose', selected: ['Probate'], custom: 'Sale' }, answers[2]!],
      [answers[0]!, answers[1]!, { id: 'rooms', selected: ['Kitchen', 'Kitchen'] }],
      [{ id: 'date', selected: [], custom: ' ' }, answers[1]!, answers[2]!],
      [{ id: 'date', selected: ['Invented option'] }, answers[1]!, answers[2]!],
    ]) {
      expect(await submitVoiceValuationAnswer('ios-conversation', questions.batchId, questions, invalid, forward)).toBe(false);
    }
    expect(await submitVoiceValuationAnswer('ios-conversation', 'stale-call', questions, answers, forward)).toBe(false);
    expect(forward).not.toHaveBeenCalled();
  });

  it('requires a matching positive acknowledgement', async () => {
    const declined = vi.fn(async (request: Request) => {
      const { rpcId } = await request.json() as { rpcId: string };
      return Response.json({ rpcId, result: { ok: true, value: false } });
    });
    const mismatched = vi.fn(async () => Response.json({ rpcId: 'wrong', result: { ok: true, value: true } }));
    const unavailable = vi.fn(async () => new Response('unavailable', { status: 503 }));
    for (const forward of [declined, mismatched, unavailable]) {
      expect(await submitVoiceValuationAnswer('ios-conversation', questions.batchId, questions, answers, forward)).toBe(false);
    }
  });
});

it('only forwards a current batch owned by the authenticated call', async () => {
  const { workspace, row, env, db } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  const connection = workspace as any;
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

  const saved = 'saved-valuation';
  const owner = (path: string, body: unknown) => workspace.runtimeRequest(new Request(
    `http://office.internal${path}`, { method: 'POST', body: JSON.stringify(body) },
  ), 'current');
  expect((await owner('/sessions', { header: { id: saved, createdAt: 1000, cwd: '/workspace' } })).status).toBe(200);
  const append = (seq: number, type: string, data: unknown) => ({ seq, time: 2_000 + seq, type, data });
  expect((await owner(`/sessions/${saved}/append`, [
    append(0, 'turn/start', { turn: 1 }),
    append(1, 'tool/call', {
      turn: 1, name: 'ask_user_question', callId: questions.batchId,
      arguments: JSON.stringify({ questions: questions.items.map(item => ({ ...item, multi_select: item.multiSelect })) }),
    }),
    append(2, 'tool/result', { message: {
      toolCallId: questions.batchId, content: [{ type: 'text', text: JSON.stringify({ pending: true, callId: questions.batchId }) }],
    } }),
    append(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ])).status).toBe(200);

  const bridge = vi.fn(async (request: Request) => {
    expect(new URL(request.url).pathname).toBe('/api/userQuestions/answer');
    const { rpcId } = await request.json() as { rpcId: string };
    return Response.json({ rpcId, result: { ok: true, value: true } });
  });
  Object.defineProperty(workspace, 'containerFetch', { value: bridge });
  const voiceId = `voice-${crypto.randomUUID()}`;
  await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);
  const lease = connection.liveVoiceRuns.get(voiceId);
  const payload = { voiceId, conversationId: saved, batchId: questions.batchId, answers };
  await expect(connection.answerVoiceValuation(payload, authority)).rejects.toThrow(/did not start/u);
  expect(bridge).not.toHaveBeenCalled();

  lease.valuations = new Map([['current', { conversationId: saved }]]);
  await expect(connection.answerVoiceValuation({ ...payload, batchId: 'older-question' }, authority)).resolves.toBe(false);
  expect(bridge).not.toHaveBeenCalled();
  // The voice lease is session-bound, so routine access-token rotation does not
  // strand a question that arrived while the valuation was running.
  await refreshNativeSession(env, native.refreshToken, crypto.randomUUID());
  await expect(connection.answerVoiceValuation(payload, authority)).resolves.toBe(true);
  expect(bridge).toHaveBeenCalledOnce();
  await expect(connection.answerVoiceValuation(payload, { ...authority, sessionHash: 'x'.repeat(43) })).resolves.toBe(false);
  expect(bridge).toHaveBeenCalledOnce();

  connection.retireLiveVoice(voiceId, lease);
  await expect(connection.answerVoiceValuation(payload, authority)).rejects.toThrow(/expired/u);
  expect(bridge).toHaveBeenCalledOnce();
});

import { decodeProtectedHeader, exportPKCS8, generateKeyPair, jwtVerify } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appleLiveActivityPayload, applePushConfiguration, sendAppleLiveActivity,
  valuationLiveActivityCancellationStorageKey, valuationLiveActivityRefreshInterval, valuationLiveActivityState,
} from '../apps/gateway/src/native-valuation-live-activity.js';
import type { Env } from '../apps/gateway/src/types.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { hash } from '../apps/gateway/src/security.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

async function configuration() {
  const keys = await generateKeyPair('ES256', { extractable: true });
  const env = {
    NATIVE_IOS_APP_ID: 'Q7B779J9VA.ai.khimba.reagent',
    APPLE_PUSH_ENVIRONMENT: 'development',
    APPLE_PUSH_KEY_ID: 'ABCDEFGHIJ',
    APPLE_PUSH_PRIVATE_KEY: await exportPKCS8(keys.privateKey),
    APPLE_PUSH_TEAM_ID: 'Q7B779J9VA',
  } as Env;
  return { config: applePushConfiguration(env)!, publicKey: keys.publicKey };
}

async function configuredValuationWorkspace(conversationId = 'valuation-live-activity') {
  const fixture = await createWorkspaceFixture();
  const { workspace, env, db } = fixture;
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  const { config } = await configuration();
  env.NATIVE_IOS_APP_ID = 'Q7B779J9VA.ai.khimba.reagent';
  env.APPLE_PUSH_ENVIRONMENT = 'development';
  env.APPLE_PUSH_KEY_ID = config.keyId;
  env.APPLE_PUSH_PRIVATE_KEY = config.privateKey;
  env.APPLE_PUSH_TEAM_ID = config.teamId;
  const credentials = await issueNativeSession(env, 'alice');
  const accessHash = await hash(credentials.accessToken);
  const session = db.raw.prepare('SELECT token_hash FROM sessions WHERE access_hash=?')
    .get(accessHash) as { token_hash: string };
  const owner = (path: string, body: unknown) => workspace.runtimeRequest(new Request(
    `http://office.internal${path}`, { method: 'POST', body: JSON.stringify(body) },
  ), 'current');
  expect((await owner('/sessions', { header: { id: conversationId, createdAt: 1000 } })).status).toBe(200);
  expect((await owner(`/sessions/${conversationId}/append`, [{
    seq: 0, time: 1001, type: 'user/message', data: {
      source: { kind: 'user' }, content: [{ type: 'text', text: '/property-valuation' }],
    },
  }])).status).toBe(200);
  return { ...fixture, config, accessHash, sessionHash: session.token_hash, owner };
}

afterEach(() => vi.unstubAllGlobals());

describe('native valuation Live Activity APNs projection', () => {
  it('keeps the Lock Screen state generic and maps the saved valuation job', () => {
    expect(valuationLiveActivityState({ conversationId: 'job', status: 'queued' })).toBe('working');
    expect(valuationLiveActivityState({ conversationId: 'job', status: 'needs_input' })).toBe('needs_input');
    expect(valuationLiveActivityState({ conversationId: 'job', status: 'completed',
      filename: 'private.docx', referenceId: crypto.randomUUID() })).toBe('ready');
    expect(appleLiveActivityPayload('needs_input', 2_000_000)).toEqual({ aps: {
      timestamp: 2000, event: 'update', 'content-state': { status: 'needs_input' },
      'stale-date': 2360,
      alert: { title: 'Valuation needs your input', body: 'Open Reagent to continue.' },
    } });
    const ready = JSON.stringify(appleLiveActivityPayload('ready', 2_000_000));
    expect(ready).not.toContain('private.docx');
    expect(ready).not.toContain('job');
    expect(JSON.parse(ready)).toMatchObject({ aps: { event: 'end', 'dismissal-date': 16_400 } });
    expect(appleLiveActivityPayload('needs_input', 2_000_000, false)).not.toHaveProperty('aps.alert');
  });

  it('signs and sends an APNs liveactivity request with the Reagent topic', async () => {
    const { config, publicKey } = await configuration();
    let request: Request | undefined;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      request = new Request(input, init);
      return new Response(null, { status: 200 });
    }));
    const result = await sendAppleLiveActivity(config,
      { activityId: '11111111-1111-4111-8111-111111111111', pushToken: 'ab12' }, 'working', 2_000_000);
    expect(result).toEqual({ delivered: true, discardToken: false, retryable: false });
    expect(request?.url).toBe('https://api.sandbox.push.apple.com/3/device/ab12');
    expect(request?.headers.get('apns-topic')).toBe('ai.khimba.reagent.push-type.liveactivity');
    expect(request?.headers.get('apns-push-type')).toBe('liveactivity');
    const bearer = request?.headers.get('authorization')?.replace(/^bearer /u, '');
    expect(decodeProtectedHeader(bearer!)).toMatchObject({ alg: 'ES256', kid: 'ABCDEFGHIJ' });
    await expect(jwtVerify(bearer!, publicKey, { issuer: 'Q7B779J9VA' })).resolves.toBeDefined();
    expect(await request?.json()).toEqual(appleLiveActivityPayload('working', 2_000_000));
  });

  it('uses a silent low-priority update for an active-state heartbeat', async () => {
    const { config } = await configuration();
    let request: Request | undefined;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      request = new Request(input, init);
      return new Response(null, { status: 200 });
    }));
    await sendAppleLiveActivity(config,
      { activityId: crypto.randomUUID(), pushToken: 'ab12' }, 'needs_input', 2_000_000, false, true);
    expect(request?.headers.get('apns-priority')).toBe('5');
    expect(await request?.json()).toEqual({ aps: {
      timestamp: 2000, event: 'update', 'content-state': { status: 'needs_input' }, 'stale-date': 2360,
    } });
  });

  it('discards a token APNs reports as no longer valid', async () => {
    const { config } = await configuration();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ reason: 'Unregistered' }, { status: 410 })));
    await expect(sendAppleLiveActivity(config,
      { activityId: crypto.randomUUID(), pushToken: 'cafe' }, 'ready')).resolves.toMatchObject({
      delivered: false, discardToken: true, retryable: false, reason: 'Unregistered',
    });
  });

  it('does not overwrite a rotated registration when an older APNs request finishes', async () => {
    const { workspace, row, values, accessHash, sessionHash } = await configuredValuationWorkspace();
    const conversationId = 'valuation-live-activity';
    const input = {
      expectedWorkspaceId: row.id,
      activityId: '11111111-1111-4111-8111-111111111111',
      pushToken: 'ab12',
    };
    expect((await workspace.registerNativeValuationLiveActivity(
      input, conversationId, sessionHash, accessHash,
    )).status).toBe(200);
    let beginRequest: (() => void) | undefined;
    let finishRequest: (() => void) | undefined;
    const requested = new Promise<void>(resolve => { beginRequest = resolve; });
    const finish = new Promise<void>(resolve => { finishRequest = resolve; });
    const push = vi.fn(async () => {
      beginRequest?.();
      await finish;
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', push);
    const maintenance = workspace.maintainValuationLiveActivities();
    await requested;
    expect((await workspace.registerNativeValuationLiveActivity(
      { ...input, pushToken: 'cafe' }, conversationId, sessionHash, accessHash,
    )).status).toBe(200);
    finishRequest?.();
    await maintenance;
    const [stored] = values.get('native-valuation-live-activities:v1') as Array<Record<string, unknown>>;
    expect(stored).toMatchObject({ pushToken: 'cafe' });
    expect(stored).not.toHaveProperty('lastState');
    await workspace.maintainValuationLiveActivities();
    expect(push).toHaveBeenCalledTimes(2);
    expect((await workspace.registerNativeValuationLiveActivity(
      { ...input, pushToken: 'cafe' }, conversationId, sessionHash, accessHash,
    )).status).toBe(200);
    await workspace.maintainValuationLiveActivities();
    expect(push).toHaveBeenCalledTimes(2);
  });

  it('rejects a ninth registration instead of abandoning an existing activity', async () => {
    const { workspace, row, values, accessHash, sessionHash } = await configuredValuationWorkspace('valuation-nine');
    const timestamp = Date.now();
    values.set('native-valuation-live-activities:v1', Array.from({ length: 8 }, (_, index) => ({
      activityId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      conversationId: `existing-${index}`,
      pushToken: `ab${String(index).padStart(2, '0')}`,
      sessionHash,
      registeredAt: timestamp,
      expiresAt: timestamp + 60_000,
    })));
    const response = await workspace.registerNativeValuationLiveActivity({
      expectedWorkspaceId: row.id,
      activityId: '11111111-1111-4111-8111-111111111111',
      pushToken: 'cafe',
    }, 'valuation-nine', sessionHash, accessHash);
    expect(response.status).toBe(429);
    expect((values.get('native-valuation-live-activities:v1') as unknown[])).toHaveLength(8);
  });

  it('rejects a registration when its valuation is deleted before the storage commit', async () => {
    const { workspace, row, values, accessHash, sessionHash } = await configuredValuationWorkspace();
    const store = (workspace as unknown as {
      store: { hasValuationCommand(conversationId: string): boolean };
    }).store;
    const available = vi.spyOn(store, 'hasValuationCommand');
    available.mockReturnValueOnce(true).mockReturnValue(false);
    const response = await workspace.registerNativeValuationLiveActivity({
      expectedWorkspaceId: row.id,
      activityId: '11111111-1111-4111-8111-111111111111',
      pushToken: 'cafe',
    }, 'valuation-live-activity', sessionHash, accessHash);
    expect(response.status).toBe(409);
    expect(values.has('native-valuation-live-activities:v1')).toBe(false);
  });

  it('records an explicit stop before registration and rejects the late PUT', async () => {
    const { workspace, row, values, accessHash, sessionHash } = await configuredValuationWorkspace();
    const input = {
      expectedWorkspaceId: row.id,
      activityId: '11111111-1111-4111-8111-111111111111',
    };
    expect((await workspace.unregisterNativeValuationLiveActivity(
      input, 'valuation-live-activity', sessionHash, accessHash,
    )).status).toBe(204);
    const receipts = values.get(valuationLiveActivityCancellationStorageKey) as Array<Record<string, unknown>>;
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      activityId: input.activityId,
      conversationId: 'valuation-live-activity',
      sessionHash,
    });
    expect(receipts[0]).not.toHaveProperty('pushToken');
    const registration = await workspace.registerNativeValuationLiveActivity({
      ...input, pushToken: 'cafe',
    }, 'valuation-live-activity', sessionHash, accessHash);
    expect(registration.status).toBe(409);
    expect(values.has('native-valuation-live-activities:v1')).toBe(false);
  });

  it('re-arms persisted registrations when a workspace owner is initialised', async () => {
    const { workspace, row, values } = await createWorkspaceFixture({ initialise: false });
    const timestamp = Date.now();
    values.set('native-valuation-live-activities:v1', [{
      activityId: '11111111-1111-4111-8111-111111111111',
      conversationId: 'valuation-recovered',
      pushToken: 'cafe',
      sessionHash: 'a'.repeat(43),
      registeredAt: timestamp,
      expiresAt: timestamp + 60_000,
    }]);
    values.set(valuationLiveActivityCancellationStorageKey, [{
      activityId: '22222222-2222-4222-8222-222222222222',
      conversationId: 'valuation-stopped',
      sessionHash: 'b'.repeat(43),
      expiresAt: timestamp + 60_000,
    }]);
    await workspace.initialise(row.id);
    expect(await workspace.listSchedules('maintainValuationLiveActivities')).toHaveLength(1);
  });

  it('erases registrations during workspace deletion even when the silent end is rejected', async () => {
    const { workspace, row, values, sessionHash } = await configuredValuationWorkspace();
    const timestamp = Date.now();
    values.set('native-valuation-live-activities:v1', [{
      activityId: '11111111-1111-4111-8111-111111111111',
      conversationId: 'valuation-deleted',
      pushToken: 'cafe',
      sessionHash,
      registeredAt: timestamp,
      expiresAt: timestamp + 60_000,
    }, {
      activityId: '33333333-3333-4333-8333-333333333333',
      conversationId: 'valuation-expired',
      pushToken: 'beef',
      sessionHash,
      registeredAt: timestamp - 60_000,
      expiresAt: timestamp - 1,
    }]);
    values.set(valuationLiveActivityCancellationStorageKey, [{
      activityId: '22222222-2222-4222-8222-222222222222',
      conversationId: 'valuation-stopped',
      sessionHash: 'b'.repeat(43),
      expiresAt: timestamp + 60_000,
    }]);
    let erasedAtDispatch = false;
    const push = vi.fn(async () => {
      erasedAtDispatch = !values.has('native-valuation-live-activities:v1')
        && !values.has(valuationLiveActivityCancellationStorageKey);
      return new Response(null, { status: 503 });
    });
    vi.stubGlobal('fetch', push);
    await workspace.schedule(1, 'maintainValuationLiveActivities');
    expect(await workspace.listSchedules('maintainValuationLiveActivities')).toHaveLength(1);
    await workspace.deleteWorkspace(row.id);
    expect(values.has('native-valuation-live-activities:v1')).toBe(false);
    expect(values.has(valuationLiveActivityCancellationStorageKey)).toBe(false);
    expect(await workspace.listSchedules('maintainValuationLiveActivities')).toHaveLength(0);
    expect(push).toHaveBeenCalledOnce();
    expect(erasedAtDispatch).toBe(true);
  });

  it('prunes expired explicit-stop receipts', async () => {
    const { workspace, values } = await configuredValuationWorkspace();
    values.set(valuationLiveActivityCancellationStorageKey, [{
      activityId: '11111111-1111-4111-8111-111111111111',
      conversationId: 'valuation-live-activity',
      sessionHash: 'a'.repeat(43),
      expiresAt: Date.now() - 1,
    }]);
    await workspace.maintainValuationLiveActivities();
    expect(values.has(valuationLiveActivityCancellationStorageKey)).toBe(false);
    expect(await workspace.listSchedules('maintainValuationLiveActivities')).toHaveLength(0);
  });

  it('removes a deleted conversation registration and ends it silently while access remains active', async () => {
    const { workspace, row, values, accessHash, sessionHash } = await configuredValuationWorkspace();
    const input = {
      expectedWorkspaceId: row.id,
      activityId: '11111111-1111-4111-8111-111111111111',
      pushToken: 'cafe',
    };
    expect((await workspace.registerNativeValuationLiveActivity(
      input, 'valuation-live-activity', sessionHash, accessHash,
    )).status).toBe(200);
    let request: Request | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      request = new Request(url, init);
      return new Response(null, { status: 200 });
    }));
    await expect(workspace.deleteHistory('valuation-live-activity')).resolves.toBe('deleted');
    expect(values.has('native-valuation-live-activities:v1')).toBe(true);
    await workspace.maintainValuationLiveActivities();
    expect(values.has('native-valuation-live-activities:v1')).toBe(false);
    const payload = await request?.json();
    expect(payload).toMatchObject({ aps: {
      event: 'end', 'content-state': { status: 'failed' },
    } });
    expect(payload).not.toHaveProperty('aps.alert');
  });

  it('reaps a registration when a partially completed conversation deletion is retried', async () => {
    const { workspace, env, row, values, accessHash, sessionHash } = await configuredValuationWorkspace();
    expect((await workspace.registerNativeValuationLiveActivity({
      expectedWorkspaceId: row.id,
      activityId: '11111111-1111-4111-8111-111111111111',
      pushToken: 'cafe',
    }, 'valuation-live-activity', sessionHash, accessHash)).status).toBe(200);
    env.APPLE_PUSH_PRIVATE_KEY = undefined;
    vi.spyOn(workspace as unknown as { retireNativeValuationLiveActivities(id: string): Promise<void> },
      'retireNativeValuationLiveActivities').mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(workspace.deleteHistory('valuation-live-activity')).rejects.toThrow('storage unavailable');
    expect(values.has('native-valuation-live-activities:v1')).toBe(true);
    await expect(workspace.deleteHistory('valuation-live-activity')).resolves.toBe('absent');
    expect(values.has('native-valuation-live-activities:v1')).toBe(true);
    await workspace.maintainValuationLiveActivities();
    expect(values.has('native-valuation-live-activities:v1')).toBe(false);
  });

  it('retains a deleted-conversation registration across transient APNs failure and retries the terminal end', async () => {
    const { workspace, row, values, accessHash, sessionHash } = await configuredValuationWorkspace();
    expect((await workspace.registerNativeValuationLiveActivity({
      expectedWorkspaceId: row.id,
      activityId: '11111111-1111-4111-8111-111111111111',
      pushToken: 'cafe',
    }, 'valuation-live-activity', sessionHash, accessHash)).status).toBe(200);
    await expect(workspace.deleteHistory('valuation-live-activity')).resolves.toBe('deleted');
    const push = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', push);
    await workspace.maintainValuationLiveActivities();
    const registrations = values.get('native-valuation-live-activities:v1') as Array<Record<string, unknown>>;
    expect(registrations[0]).toMatchObject({ nextAttemptAt: expect.any(Number) });
    registrations[0]!.nextAttemptAt = 0;
    values.set('native-valuation-live-activities:v1', registrations);
    await workspace.maintainValuationLiveActivities();
    expect(push).toHaveBeenCalledTimes(2);
    expect(values.has('native-valuation-live-activities:v1')).toBe(false);
  });

  it('refreshes an unchanged active state before its stale deadline', async () => {
    const { workspace, values, sessionHash } = await configuredValuationWorkspace();
    const timestamp = Date.now();
    values.set('native-valuation-live-activities:v1', [{
      activityId: '11111111-1111-4111-8111-111111111111',
      conversationId: 'valuation-live-activity',
      pushToken: 'cafe',
      sessionHash,
      registeredAt: timestamp - valuationLiveActivityRefreshInterval,
      expiresAt: timestamp + 60_000,
      lastState: 'working',
      lastPublishedAt: timestamp - valuationLiveActivityRefreshInterval,
    }]);
    let request: Request | undefined;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      request = new Request(input, init);
      return new Response(null, { status: 200 });
    }));
    await workspace.maintainValuationLiveActivities();
    expect(request?.headers.get('apns-priority')).toBe('5');
    expect(await request?.json()).not.toHaveProperty('aps.alert');
    expect((values.get('native-valuation-live-activities:v1') as Array<Record<string, unknown>>)[0])
      .toMatchObject({ lastState: 'working' });
  });

  it('ends a revoked session activity without sending job status or an alert', async () => {
    const { workspace, values, db, sessionHash } = await configuredValuationWorkspace();
    const timestamp = Date.now();
    values.set('native-valuation-live-activities:v1', [{
      activityId: '11111111-1111-4111-8111-111111111111',
      conversationId: 'valuation-live-activity',
      pushToken: 'cafe',
      sessionHash,
      registeredAt: timestamp,
      expiresAt: timestamp + 60_000,
    }]);
    values.set(valuationLiveActivityCancellationStorageKey, [{
      activityId: '22222222-2222-4222-8222-222222222222',
      conversationId: 'valuation-stopped',
      sessionHash: 'b'.repeat(43),
      expiresAt: timestamp + 60_000,
    }]);
    db.raw.prepare('DELETE FROM sessions WHERE token_hash=?').run(sessionHash);
    const push = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', push);
    await workspace.maintainValuationLiveActivities();
    expect(push).toHaveBeenCalledOnce();
    const payload = JSON.parse(String(push.mock.calls[0]?.[1]?.body));
    expect(payload).toEqual({ aps: {
      timestamp: expect.any(Number), event: 'end', 'content-state': { status: 'failed' },
      'dismissal-date': payload.aps.timestamp - 1,
    } });
    expect(values.has('native-valuation-live-activities:v1')).toBe(false);
    expect(values.has(valuationLiveActivityCancellationStorageKey)).toBe(true);
    expect(await workspace.listSchedules('maintainValuationLiveActivities')).toHaveLength(1);
  });

  it('cleans a revoked device immediately but preserves a session that became active again', async () => {
    const { workspace, row, values, db, accessHash, sessionHash } = await configuredValuationWorkspace();
    expect((await workspace.registerNativeValuationLiveActivity({
      expectedWorkspaceId: row.id,
      activityId: '11111111-1111-4111-8111-111111111111',
      pushToken: 'cafe',
    }, 'valuation-live-activity', sessionHash, accessHash)).status).toBe(200);
    values.set(valuationLiveActivityCancellationStorageKey, [{
      activityId: '22222222-2222-4222-8222-222222222222',
      conversationId: 'valuation-stopped',
      sessionHash,
      expiresAt: Date.now() + 60_000,
    }]);
    let background: Promise<unknown>[] = [];
    (workspace as unknown as { ctx: { waitUntil(task: Promise<unknown>): void } }).ctx.waitUntil = task => {
      background.push(task);
    };
    const push = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', push);
    workspace.revokeNativeLiveVoice(sessionHash);
    await Promise.all(background);
    expect(values.has('native-valuation-live-activities:v1')).toBe(true);
    expect(push).not.toHaveBeenCalled();

    background = [];
    db.raw.prepare('DELETE FROM sessions WHERE token_hash=?').run(sessionHash);
    workspace.revokeNativeLiveVoice(sessionHash);
    await Promise.all(background);
    expect(values.has('native-valuation-live-activities:v1')).toBe(false);
    expect(values.has(valuationLiveActivityCancellationStorageKey)).toBe(true);
    expect(push).toHaveBeenCalledOnce();
    await workspace.maintainValuationLiveActivities();
    expect(push).toHaveBeenCalledOnce();
  });

  it('re-arms maintenance after a callback scheduling fault', async () => {
    const { workspace, row, accessHash, sessionHash } = await configuredValuationWorkspace();
    expect((await workspace.registerNativeValuationLiveActivity({
      expectedWorkspaceId: row.id,
      activityId: '11111111-1111-4111-8111-111111111111',
      pushToken: 'cafe',
    }, 'valuation-live-activity', sessionHash, accessHash)).status).toBe(200);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
    vi.spyOn(workspace, 'listSchedules').mockRejectedValueOnce(new Error('schedule read unavailable'));
    await workspace.maintainValuationLiveActivities();
    expect(await workspace.listSchedules('maintainValuationLiveActivities')).toHaveLength(1);
  });
});

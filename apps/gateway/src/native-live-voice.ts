import type { Handler } from 'hono';
import { privateWorkspace } from './db.js';
import { liveVoiceEnabled } from './live-voice.js';
import { nativeVoiceAIAllowed } from './native-ai.js';
import { nativeError } from './native-errors.js';
import { nativeTokenPattern } from './native-sessions.js';
import { applePushConfiguration } from './native-valuation-live-activity.js';
import {
  liveVoiceOwnerMatches, liveVoiceOwnerReleaseHeader, liveVoiceReleaseRequired,
  liveVoiceRetryAfterSeconds, logLiveVoiceReleaseMismatch, stampLiveVoiceIngress,
} from './live-voice-admission.js';
import type { AppBindings, Env, NativePrincipal } from './types.js';

const internalOrigin = 'https://office.internal';
const internalPath = '/__office/native-live-voice';
const workspaceIdPattern = /^[a-f0-9]{32}$/u;
const sessionHeader = 'X-Office-Native-Session-Hash';
const accessHeader = 'X-Office-Native-Access-Hash';

export function isNativeLiveVoiceRequest(url: URL): boolean {
  return url.origin === internalOrigin && url.pathname === internalPath;
}

function expectedWorkspace(url: URL): string | undefined {
  const id = url.searchParams.get('expectedWorkspaceId');
  return url.searchParams.size === 1 && id && workspaceIdPattern.test(id) ? id : undefined;
}

export function nativeLiveVoiceAuthority(request: Request) {
  const workspaceId = expectedWorkspace(new URL(request.url));
  const sessionHash = request.headers.get(sessionHeader);
  const accessHash = request.headers.get(accessHeader);
  if (!workspaceId || !sessionHash || !accessHash || !nativeTokenPattern.test(sessionHash) || !nativeTokenPattern.test(accessHash)) return null;
  return { workspaceId, sessionHash, accessHash };
}

function ownerUpgrade(workspaceId: string, principal: NativePrincipal, env: Env): { request: Request; expectedRelease?: string } {
  const url = new URL(internalPath, internalOrigin);
  url.searchParams.set('expectedWorkspaceId', workspaceId);
  const headers = new Headers({ Upgrade: 'websocket', [sessionHeader]: principal.sessionHash, [accessHeader]: principal.accessHash });
  const expectedRelease = stampLiveVoiceIngress(headers, env);
  return { request: new Request(url, { headers }), expectedRelease };
}

function updating(): Response {
  const response = nativeError(503, 'Live voice is updating. Please retry shortly.', 'voice_updating');
  response.headers.set('Retry-After', String(liveVoiceRetryAfterSeconds));
  return response;
}

export function nativeLiveVoiceConsentRequired(): Response {
  return nativeError(403, 'Review and accept the current AI privacy information before using live voice.', 'ai_consent_required');
}

export async function revokeNativeWorkspaceVoice(env: Env, userId: string, organisationId: string | null, sessionHash: string): Promise<void> {
  if (!organisationId) return;
  try {
    const workspaceId = await env.DB.prepare('SELECT id FROM workspaces WHERE user_id=? AND organisation_id=? AND deleted_at IS NULL')
      .bind(userId, organisationId).first<string>('id');
    if (workspaceId) await env.WORKSPACES.getByName(workspaceId).revokeNativeLiveVoice(sessionHash);
  } catch (error) {
    // The committed device change also invalidates the ongoing database lease.
    console.error(JSON.stringify({ event: 'native_live_voice_revocation_failed', category: error instanceof Error ? error.name : 'Unknown' }));
  }
}

export function nativeLiveVoiceRoute(upgrade: boolean): Handler<AppBindings> {
  return async c => {
    const expectedWorkspaceId = expectedWorkspace(new URL(c.req.url));
    if (!expectedWorkspaceId) return nativeError(400, 'Supply the expected private workspace');
    const principal = c.get('nativePrincipal')!;
    const workspace = await privateWorkspace(c.env, principal);
    if (workspace.id !== expectedWorkspaceId) return nativeError(409, 'Your private workspace changed', 'workspace_changed');
    const enabled = liveVoiceEnabled(c.env, workspace.organisation_id);
    const consentRequired = enabled && !await nativeVoiceAIAllowed(c.env, principal.userId);
    if (!upgrade) return c.json({ enabled, consentRequired,
      ...(enabled ? { supportsGreeting: true, transcriptionEnabled: true, valuationJobs: true, focusedCaptureEnabled: true,
        ...(applePushConfiguration(c.env) ? { valuationLiveActivities: true } : {}) } : {}) },
    200, { 'Cache-Control': 'no-store' });
    if (!enabled) return nativeError(404, 'Live voice is unavailable');
    if (consentRequired) return nativeLiveVoiceConsentRequired();
    if (c.req.method !== 'GET' || c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
      return nativeError(426, 'A WebSocket connection is required', 'websocket_required');
    }
    const owner = ownerUpgrade(workspace.id, principal, c.env);
    if (liveVoiceReleaseRequired(c.env) && !owner.expectedRelease) {
      logLiveVoiceReleaseMismatch('ingress', owner.expectedRelease);
      return updating();
    }
    const stub = c.env.WORKSPACES.getByName(workspace.id);
    await stub.initialise(workspace.id);
    // Only Durable Object fetch can carry the upgraded socket back to the device.
    const response = await stub.fetch(owner.request);
    if (!response.webSocket || liveVoiceOwnerMatches(response, owner.expectedRelease)) return response;
    logLiveVoiceReleaseMismatch('ingress', owner.expectedRelease, response.headers.get(liveVoiceOwnerReleaseHeader));
    try { response.webSocket.close(1012, 'Live voice is updating'); }
    catch { console.warn(JSON.stringify({ event: 'live_voice_stale_socket_close_failed', surface: 'ios' })); }
    return updating();
  };
}

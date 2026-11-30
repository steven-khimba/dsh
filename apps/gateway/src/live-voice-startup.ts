import { z } from 'zod';
import type { ActiveGreeting } from './live-voice-protocol.js';
import { parseRealtimeVoiceEvent } from './live-voice-realtime.js';
import { boundedBody } from './security.js';

const upstreamError = z.object({ error: z.object({ code: z.string().optional(), type: z.string().optional() }) });
const providerCodes = new Set([
  'authentication_error', 'credit_balance_exhausted', 'insufficient_quota', 'invalid_api_key',
  'invalid_request_error', 'invalid_value', 'model_not_found', 'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded', 'permission_denied', 'project_spend_limit_exceeded',
  'rate_limit_exceeded', 'server_error', 'server_is_overloaded', 'unknown_parameter', 'unsupported_value',
]);

const startupFailureCodes = new Map([
  ['The selected conversation is unavailable', 'source_unavailable'],
  ['This voice session belongs to another workspace', 'workspace_mismatch'],
  ['Live voice authority expired', 'authority_expired'],
  ['Live voice runtime expired', 'runtime_expired'],
  ['Live voice runtime request failed', 'runtime_request_failed'],
  ['Live voice provider handshake timed out', 'handshake_timeout'],
  ['Live voice disconnected during setup', 'caller_disconnected'],
  ['Live voice provider did not become ready', 'configuration_timeout'],
  ['Live voice provider rejected session settings', 'configuration_rejected'],
  ['Live voice provider disconnected', 'provider_disconnected'],
  ['Workspace is stopping', 'workspace_stopping'],
]);

type StartupPhase = 'scope' | 'workspace' | 'provider_upgrade' | 'provider_configure';

export function logVoiceGreeting(
  greeting: ActiveGreeting | undefined, outcome: 'first_audio' | 'completed' | 'failed', code?: string,
): void {
  if (!greeting) return;
  const attributes = {
    outcome, elapsedMs: Date.now() - greeting.startedAt,
    ...(greeting.firstAudioAt === undefined ? {} : { firstAudioMs: greeting.firstAudioAt - greeting.startedAt }),
    ...(code === undefined ? {} : { code }),
  };
  if (outcome === 'failed') console.warn('live_voice_greeting_status', attributes);
  else console.info('live_voice_greeting_status', attributes);
}

class LiveVoiceProviderUpgradeError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super('Live voice provider connection failed');
  }
}

export function providerFailureCode(value: string | undefined): string {
  return value && providerCodes.has(value) ? value : 'unknown';
}

export async function rejectedVoiceUpgrade(response: Response): Promise<Error> {
  let code = `http_${response.status}`;
  try {
    const bytes = await boundedBody(response, 8192);
    const body = upstreamError.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    if (body.success) {
      const specific = providerFailureCode(body.data.error.code ?? body.data.error.type);
      if (specific !== 'unknown') code = specific;
    }
  } catch {
    // Keep the HTTP classification for incomplete or unrecognised error bodies.
  }
  return new LiveVoiceProviderUpgradeError(response.status, code);
}

export async function openProviderSocket(url: string, apiKey: string, lifetime?: AbortSignal): Promise<WebSocket> {
  lifetime?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error('Live voice disconnected during setup'));
  lifetime?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('Live voice provider handshake timed out')), 15_000);
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${apiKey}`, upgrade: 'websocket' }, redirect: 'manual',
      signal: controller.signal,
    });
    if (response.status !== 101 || !response.webSocket) throw await rejectedVoiceUpgrade(response);
    response.webSocket.accept();
    return response.webSocket;
  } finally {
    // The Workers runtime keeps the fetch signal attached to the upgraded socket.
    clearTimeout(timer);
    lifetime?.removeEventListener('abort', cancel);
  }
}

export async function voiceStartup<T>(
  phase: StartupPhase, client: 'ios' | 'web', run: () => Promise<T>,
): Promise<T> {
  try { return await run(); }
  catch (error) {
    const provider = error instanceof LiveVoiceProviderUpgradeError ? error : undefined;
    const code = provider?.code ?? (error instanceof Error ? startupFailureCodes.get(error.message) : undefined);
    console.warn('live_voice_start_status', { phase, client, code: code ?? 'failed', ...(provider ? { status: provider.status } : {}) });
    throw error;
  }
}

export function configureVoiceProvider(
  socket: WebSocket,
  settings: Record<string, unknown>,
  log: (event: string, code?: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('Live voice provider did not become ready')), 10_000);
    const onMessage = (event: MessageEvent) => {
      const message = parseRealtimeVoiceEvent(event.data);
      if (message?.type === 'ready') finish();
      if (message?.type === 'error') {
        console.warn('live_voice_provider_status', { phase: 'configure', code: providerFailureCode(message.code) });
        finish(new Error('Live voice provider rejected session settings'));
      }
    };
    const disconnected = () => finish(new Error('Live voice provider disconnected'));
    const onClose = (event: CloseEvent) => {
      log('close', event.code);
      disconnected();
    };
    const onError = () => {
      log('error');
      disconnected();
    };
    const finish = (error?: Error) => {
      clearTimeout(timer); socket.removeEventListener('message', onMessage); socket.removeEventListener('close', onClose);
      socket.removeEventListener('error', onError);
      if (error) reject(error); else resolve();
    };
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    socket.addEventListener('error', onError);
    try { socket.send(JSON.stringify(settings)); }
    catch { log('send_failed'); disconnected(); }
  });
}

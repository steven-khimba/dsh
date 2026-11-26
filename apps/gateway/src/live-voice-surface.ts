import type { Env } from './types.js';

function configuredOrganisations(value: string | undefined): Set<string> {
  return new Set((value ?? '').split(',').map(item => item.trim()).filter(Boolean));
}

export function liveVoiceEnabled(env: Pick<Env, 'LIVE_VOICE_ORGANISATIONS' | 'LIVE_VOICE_OPENAI_API_KEY'>, organisationId: string): boolean {
  return Boolean(env.LIVE_VOICE_OPENAI_API_KEY) && configuredOrganisations(env.LIVE_VOICE_ORGANISATIONS).has(organisationId);
}

const LIVE_VOICE_WORKLET = `class DshLiveVoiceCapture extends AudioWorkletProcessor {
  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    if (input?.length) this.port.postMessage(input.slice());
    for (const output of outputs) for (const channel of output) channel.fill(0);
    return true;
  }
}
registerProcessor('dsh-live-voice-capture', DshLiveVoiceCapture);\n`;

export function liveVoiceWorkletResponse(): Response {
  return new Response(LIVE_VOICE_WORKLET, { headers: {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': 'private, max-age=3600',
    'x-content-type-options': 'nosniff',
  } });
}

/** Handles the account-facing live-voice surfaces; a valid websocket request falls through to the Workspace DO. */
export function liveVoiceWorkspaceSurface(
  request: Request, env: Pick<Env, 'LIVE_VOICE_ORGANISATIONS' | 'LIVE_VOICE_OPENAI_API_KEY'>, organisationId: string,
): Response | undefined {
  const path = new URL(request.url).pathname;
  if (path !== '/api/voice/live' && path !== '/api/voice/live-worklet.js') return undefined;
  if (!liveVoiceEnabled(env, organisationId)) return new Response('Live voice is unavailable', { status: 404 });
  if (path === '/api/voice/live-worklet.js') {
    return request.method === 'GET' ? liveVoiceWorkletResponse() : new Response('Method not allowed', { status: 405 });
  }
  return request.method === 'GET' && request.headers.get('upgrade')?.toLowerCase() === 'websocket'
    ? undefined : new Response('A WebSocket connection is required', { status: 426 });
}

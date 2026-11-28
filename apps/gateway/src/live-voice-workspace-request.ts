import { z } from 'zod';
import { heardEircodeRoutingKey, normaliseEircodeInput } from './eircode-format.js';
import { lookupEircode } from './property-price-register.js';
import type { Env } from './types.js';
import { normaliseVoiceWorkspaceRequest, type WorkspaceResult } from './live-voice-workspace-updates.js';

const MAX_REQUEST_CHARS = 8_000;
const ADDRESS_LOOKUP_TIMEOUT_MS = 3_000;
const labelledCandidate = /\b(?:eircode|air[ \t]+code|postcode)(?: is)?[ \t:=]+((?:[A-Z][0-9O]{2}|D6W)(?:[ \t\p{Pd}]+[A-Z0-9]{4}|[A-Z0-9]{2,12}))\b/iu;
const workspaceToolInput = z.strictObject({
  request: z.string().trim().min(1).max(MAX_REQUEST_CHARS).optional(),
  eircode: z.string().trim().max(256).optional(),
  collectEircode: z.literal(true).optional(),
}).refine(value => value.request !== undefined || value.eircode !== undefined || value.collectEircode === true);

export function voiceWorkspaceEircodeCandidate(input: unknown): {
  request?: string; candidate?: string; collectEircode: boolean;
} {
  const { request, eircode, collectEircode } = workspaceToolInput.parse(input);
  const candidate = eircode ?? (request && labelledCandidate.exec(request)?.[1]);
  return {
    ...(request === undefined ? {} : { request }),
    ...(candidate === undefined ? {} : { candidate }),
    collectEircode: collectEircode === true,
  };
}

export type WorkspaceRequestResult = { request: string } | { result: WorkspaceResult } | { eircode: string };

export function prepareVoiceWorkspaceRequest(input: unknown, lastCheckedEircode: string | undefined): WorkspaceRequestResult {
  const { request, candidate, collectEircode } = voiceWorkspaceEircodeCandidate(input);
  const eircode = typeof input === 'object' && input !== null && 'eircode' in input;
  if (candidate === undefined && request === undefined && collectEircode) {
    return { result: { eircodeCorrection: 'Could you give me the Eircode one character at a time, starting with the first three?' } };
  }
  if (candidate === undefined) return { request: normaliseVoiceWorkspaceRequest(request!) };
  const compact = normaliseEircodeInput(candidate);
  if (!compact) {
    const routing = heardEircodeRoutingKey(candidate);
    console.info('live_voice_eircode_lookup', { outcome: 'invalid_format', hasRoutingKey: !!routing });
    return { result: { eircodeCorrection: routing
      ? `I heard ${[...routing].join(' ')}. Could you repeat the last four characters, one at a time?`
      : 'Could you give me the Eircode one character at a time, starting with the first three?' } };
  }
  const formatted = `${compact.slice(0, 3)} ${compact.slice(3)}`;
  if (!request || formatted !== lastCheckedEircode) return { eircode: formatted };
  if (!eircode) return { request: normaliseVoiceWorkspaceRequest(request) };
  const text = `Eircode: ${formatted}. ${normaliseVoiceWorkspaceRequest(request)}`;
  if (text.length > MAX_REQUEST_CHARS) throw new Error('Voice workspace request is too long');
  return { request: text };
}

export async function confirmVoiceEircodeAddress(
  env: Pick<Env, 'FILES' | 'DB'>, eircode: string, controller: AbortController,
): Promise<WorkspaceResult> {
  type Status = NonNullable<WorkspaceResult['addressLookupStatus']>;
  const unconfirmed = (addressLookupStatus: Status): WorkspaceResult =>
    ({ validatedEircode: eircode, addressLookupStatus });
  const { signal } = controller;
  const started = Date.now();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, ADDRESS_LOOKUP_TIMEOUT_MS);
  try {
    if (signal.aborted) return unconfirmed('unavailable');
    const interrupted = new Promise<WorkspaceResult>(resolve => {
      signal.addEventListener('abort', () => resolve(unconfirmed(timedOut ? 'timed_out' : 'unavailable')), { once: true });
    });
    const lookup = lookupEircode({ eircode }, env.FILES, signal, env.DB).then((result): WorkspaceResult => {
      switch (result.outcome) {
        case 'matched': {
          if (result.cro.outcome === 'ambiguous') return unconfirmed('ambiguous');
          const address = result.match?.address.trim();
          return address ? { validatedEircode: eircode, verifiedAddress: address } : unconfirmed('unavailable');
        }
        case 'ambiguous': return unconfirmed('ambiguous');
        case 'no_match':
          if (result.cro.outcome === 'ambiguous' || result.cro.outcome === 'too_many') return unconfirmed('ambiguous');
          return unconfirmed(result.cro.outcome === 'unavailable' ? 'unavailable' : 'no_match');
        case 'invalid_eircode':
        case 'unavailable': return unconfirmed('unavailable');
      }
    }).catch(() => unconfirmed('unavailable'));
    const result = await Promise.race([lookup, interrupted]);
    console.info('live_voice_eircode_lookup', {
      outcome: signal.aborted && !timedOut ? 'interrupted' : result.addressLookupStatus ?? 'matched',
      durationMs: Date.now() - started,
    });
    return result;
  } finally {
    clearTimeout(timer);
  }
}

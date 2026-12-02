import { z } from 'zod';
import { nativeTokenPattern } from './native-sessions.js';

const fields = {
  conversationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  requestId: z.uuid().transform(value => value.toLowerCase()),
  sessionHash: z.string().regex(nativeTokenPattern),
  notBefore: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative().max(20),
};

export const voiceWorkAdmission = z.discriminatedUnion('kind', [
  z.strictObject({ ...fields, kind: z.literal('ios') }),
  z.strictObject({ ...fields, kind: z.literal('browser'), workspaceGrantHash: z.string().regex(nativeTokenPattern) }),
]);
export const voiceWorkAdmissions = z.array(voiceWorkAdmission).max(256);
export type VoiceWorkAdmission = z.infer<typeof voiceWorkAdmission>;
export type VoiceWorkDisposition = 'complete' | 'discard' | 'retry';
export const voiceWorkAdmissionCallback = 'recoverLiveVoiceWorkAdmissions';
export const voiceWorkAdmissionRetrySeconds = 15;

export function sameVoiceWorkAdmission(left: VoiceWorkAdmission, right: VoiceWorkAdmission): boolean {
  return left.conversationId === right.conversationId && left.requestId === right.requestId
    && left.sessionHash === right.sessionHash && left.kind === right.kind
    && (left.kind !== 'browser' || right.kind !== 'browser' || left.workspaceGrantHash === right.workspaceGrantHash);
}

export function prepareVoiceWorkAdmissionAttempts(
  current: readonly VoiceWorkAdmission[], inFlight: ReadonlySet<string>, now: number,
): { selected: VoiceWorkAdmission[]; watchdog: VoiceWorkAdmission[] } {
  const selected = current.filter(intent => intent.notBefore <= now && !inFlight.has(intent.conversationId));
  const selectedIds = new Set(selected.map(intent => intent.conversationId));
  const watchdog = current.map(intent => !selectedIds.has(intent.conversationId) ? intent : voiceWorkAdmission.parse({
    ...intent,
    attempts: Math.min(20, intent.attempts + 1),
    notBefore: now + Math.min(300, voiceWorkAdmissionRetrySeconds * 2 ** Math.min(intent.attempts, 4)) * 1_000,
  }));
  return { selected, watchdog };
}

export function reconcileVoiceWorkAdmissionAttempts(
  current: readonly VoiceWorkAdmission[],
  results: ReadonlyMap<string, { intent: VoiceWorkAdmission; disposition: VoiceWorkDisposition }>,
): { remaining: VoiceWorkAdmission[]; discarded: VoiceWorkAdmission[] } {
  const discarded: VoiceWorkAdmission[] = [];
  const remaining = current.filter(saved => {
    const result = results.get(saved.conversationId);
    if (!result || saved.requestId !== result.intent.requestId
      || saved.attempts !== Math.min(20, result.intent.attempts + 1)) return true;
    if (result.disposition === 'retry') return true;
    if (result.disposition === 'discard') discarded.push(saved);
    return false;
  });
  return { remaining, discarded };
}

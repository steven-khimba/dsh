import { z } from 'zod';
import type { Env } from './types.js';

export const MAX_DAILY_ADMISSIONS = 40;

type LiveVoiceBudgetStorage = { transaction<T>(operation: (tx: {
  get<TValue>(key: string): Promise<TValue | undefined>; put(key: string, value: unknown): Promise<void>;
}) => Promise<T>): Promise<T> };

/** Reserves a pilot admission in a single UTC-day record. */
export function reserveLiveVoiceAdmission(storage: LiveVoiceBudgetStorage, timestamp = Date.now()): Promise<boolean> {
  const day = new Date(timestamp).toISOString().slice(0, 10);
  return storage.transaction(async tx => {
    const value = z.object({ day: z.string(), admissions: z.number().int().nonnegative() }).safeParse(
      await tx.get<unknown>('liveVoiceBudget'),
    ).data;
    const admissions = value?.day === day ? value.admissions : 0;
    if (admissions >= MAX_DAILY_ADMISSIONS) return false;
    await tx.put('liveVoiceBudget', { day, admissions: admissions + 1 });
    return true;
  });
}

export const liveVoiceExpectedReleaseHeader = 'x-office-live-voice-release';
export const liveVoiceOwnerReleaseHeader = 'x-office-live-voice-owner-release';
export const liveVoiceRetryAfterSeconds = 5;

type ReleaseEnvironment = Pick<Env, 'ENVIRONMENT' | 'RELEASE_ID'>;

/** Release IDs are deployment metadata. Keep malformed values out of internal and response headers. */
export function liveVoiceReleaseId(env: ReleaseEnvironment): string | undefined {
  const value = env.RELEASE_ID?.trim();
  return value && value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value) ? value : undefined;
}

export function liveVoiceReleaseRequired(env: Pick<Env, 'ENVIRONMENT'>): boolean {
  return env.ENVIRONMENT === 'production';
}

/** Adds the trusted ingress version after caller-supplied office headers have been removed. */
export function stampLiveVoiceIngress(headers: Headers, env: ReleaseEnvironment): string | undefined {
  const releaseId = liveVoiceReleaseId(env);
  if (releaseId) headers.set(liveVoiceExpectedReleaseHeader, releaseId);
  return releaseId;
}

export function liveVoiceOwnerAccepts(request: Request, env: ReleaseEnvironment): boolean {
  const releaseId = liveVoiceReleaseId(env);
  const expected = request.headers.get(liveVoiceExpectedReleaseHeader);
  if (!releaseId) return !liveVoiceReleaseRequired(env) && expected === null;
  return expected === releaseId;
}

export function liveVoiceOwnerMatches(response: Response, expectedRelease: string | undefined): boolean {
  return expectedRelease === undefined || response.headers.get(liveVoiceOwnerReleaseHeader) === expectedRelease;
}

export function liveVoiceReleaseHeaders(releaseId: string | undefined, initial?: HeadersInit): Headers {
  const headers = new Headers(initial);
  if (releaseId) headers.set(liveVoiceOwnerReleaseHeader, releaseId);
  return headers;
}

export function logLiveVoiceReleaseMismatch(
  side: 'ingress' | 'owner', expectedRelease: string | undefined, ownerRelease?: string | null,
): void {
  console.warn(JSON.stringify({
    event: 'live_voice_release_mismatch', side,
    expectedRelease: expectedRelease ?? 'missing',
    ...(side === 'ingress' ? { ownerRelease: ownerRelease ?? 'missing' } : {}),
  }));
}

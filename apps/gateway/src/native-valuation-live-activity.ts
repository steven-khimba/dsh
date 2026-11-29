import { importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';
import type { VoiceValuationJob } from './live-voice-valuation-job.js';
import { nativeTokenPattern } from './native-sessions.js';
import type { Env } from './types.js';

const signingIdentifier = z.string().regex(/^[A-Z0-9]{10}$/u);
const appIdentifier = z.string().regex(/^[A-Z0-9]{10}\.[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)+$/u);
const privateKey = z.string().min(100).max(16_384).refine(value =>
  value.startsWith('-----BEGIN PRIVATE KEY-----') && value.trimEnd().endsWith('-----END PRIVATE KEY-----'));

export const nativeValuationLiveActivityInput = z.strictObject({
  expectedWorkspaceId: z.string().regex(/^[a-f0-9]{32}$/u),
  activityId: z.uuid().transform(value => value.toLowerCase()),
  pushToken: z.string().regex(/^(?:[a-f0-9]{2}){1,256}$/u),
});

export const nativeValuationLiveActivityRemoval = nativeValuationLiveActivityInput.omit({ pushToken: true });
export type NativeValuationLiveActivityInput = z.infer<typeof nativeValuationLiveActivityInput>;

export type ValuationLiveActivityState = 'working' | 'needs_input' | 'ready' | 'failed';

export interface NativeValuationLiveActivityRegistration {
  activityId: string;
  conversationId: string;
  pushToken: string;
  sessionHash: string;
  registeredAt: number;
  expiresAt: number;
  lastState?: ValuationLiveActivityState;
  lastPublishedAt?: number;
  nextAttemptAt?: number;
  silentState?: ValuationLiveActivityState;
}

export interface NativeValuationLiveActivityCancellation {
  activityId: string;
  conversationId: string;
  sessionHash: string;
  expiresAt: number;
}

export interface ApplePushConfiguration {
  endpoint: string;
  keyId: string;
  privateKey: string;
  teamId: string;
  topic: string;
}

export interface AppleLiveActivityResult {
  delivered: boolean;
  discardToken: boolean;
  retryable: boolean;
  reason?: string;
}

interface ProviderTokenCache {
  keyId: string;
  privateKey: string;
  teamId: string;
  issuedAt: number;
  token: Promise<string>;
}

let providerTokenCache: ProviderTokenCache | undefined;

export const valuationLiveActivityStorageKey = 'native-valuation-live-activities:v1';
export const valuationLiveActivityCancellationStorageKey = 'native-valuation-live-activity-cancellations:v1';
export const valuationLiveActivityLifetime = 8 * 60 * 60 * 1000;
export const valuationLiveActivityCancellationLifetime = 10 * 60 * 1000;
export const valuationLiveActivityRefreshInterval = 4 * 60 * 1000;
export const valuationLiveActivityStaleInterval = 6 * 60 * 1000;
export const maximumValuationLiveActivities = 8;
export const maximumValuationLiveActivityCancellations = 64;

const storedRegistration = z.strictObject({
  activityId: z.uuid(),
  conversationId: z.string().min(1).max(256),
  pushToken: z.string().regex(/^(?:[a-f0-9]{2}){1,256}$/u),
  sessionHash: z.string().regex(nativeTokenPattern),
  registeredAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  lastState: z.enum(['working', 'needs_input', 'ready', 'failed']).optional(),
  lastPublishedAt: z.number().int().nonnegative().optional(),
  nextAttemptAt: z.number().int().nonnegative().optional(),
  silentState: z.enum(['working', 'needs_input', 'ready', 'failed']).optional(),
});

const storedCancellation = z.strictObject({
  activityId: z.uuid(),
  conversationId: z.string().min(1).max(256),
  sessionHash: z.string().regex(nativeTokenPattern),
  expiresAt: z.number().int().positive(),
});

export function readValuationLiveActivityRegistrations(value: unknown): NativeValuationLiveActivityRegistration[] {
  return z.array(storedRegistration).max(maximumValuationLiveActivities).catch([]).parse(value);
}

export function readValuationLiveActivityCancellations(value: unknown): NativeValuationLiveActivityCancellation[] {
  return z.array(storedCancellation).max(maximumValuationLiveActivityCancellations).catch([]).parse(value);
}

export function applePushConfiguration(env: Env): ApplePushConfiguration | null {
  const parsed = z.object({
    appIdentifier,
    environment: z.enum(['development', 'production']).default('production'),
    keyId: signingIdentifier,
    privateKey,
    teamId: signingIdentifier,
  }).safeParse({
    appIdentifier: env.NATIVE_IOS_APP_ID,
    environment: env.APPLE_PUSH_ENVIRONMENT,
    keyId: env.APPLE_PUSH_KEY_ID,
    privateKey: env.APPLE_PUSH_PRIVATE_KEY,
    teamId: env.APPLE_PUSH_TEAM_ID,
  });
  if (!parsed.success) return null;
  const bundleId = parsed.data.appIdentifier.slice(11);
  const host = parsed.data.environment === 'development' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
  return {
    endpoint: `https://${host}`,
    keyId: parsed.data.keyId,
    privateKey: parsed.data.privateKey,
    teamId: parsed.data.teamId,
    topic: `${bundleId}.push-type.liveactivity`,
  };
}

export function valuationLiveActivityState(job: VoiceValuationJob): ValuationLiveActivityState {
  switch (job.status) {
    case 'queued':
    case 'running': return 'working';
    case 'needs_input': return 'needs_input';
    case 'completed': return 'ready';
    case 'failed': return 'failed';
  }
}

function alert(state: ValuationLiveActivityState): { title: string; body: string } | undefined {
  switch (state) {
    case 'working': return undefined;
    case 'needs_input': return { title: 'Valuation needs your input', body: 'Open Reagent to continue.' };
    case 'ready': return { title: 'Valuation draft ready', body: 'Open Reagent to review it.' };
    case 'failed': return { title: 'Valuation stopped', body: 'Open Reagent to review what happened.' };
  }
}

export function appleLiveActivityPayload(
  state: ValuationLiveActivityState,
  timestamp = Date.now(),
  includeAlert = true,
  dismissImmediately = false,
) {
  const seconds = Math.floor(timestamp / 1000);
  const terminal = state === 'ready' || state === 'failed';
  const notification = alert(state);
  return { aps: {
    timestamp: seconds,
    event: terminal ? 'end' : 'update',
    'content-state': { status: state },
    ...(!terminal ? { 'stale-date': seconds + valuationLiveActivityStaleInterval / 1000 } : {}),
    ...(terminal ? { 'dismissal-date': dismissImmediately ? seconds - 1 : seconds + 4 * 60 * 60 } : {}),
    ...(notification && includeAlert ? { alert: notification } : {}),
  } };
}

async function createProviderToken(config: ApplePushConfiguration, timestamp: number): Promise<string> {
  const key = await importPKCS8(config.privateKey, 'ES256');
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: config.keyId })
    .setIssuer(config.teamId)
    .setIssuedAt(timestamp)
    .sign(key);
}

function providerToken(config: ApplePushConfiguration, timestamp: number): Promise<string> {
  const cached = providerTokenCache;
  if (cached && cached.keyId === config.keyId && cached.privateKey === config.privateKey
    && cached.teamId === config.teamId && timestamp - cached.issuedAt < 45 * 60) return cached.token;
  const token = createProviderToken(config, timestamp);
  providerTokenCache = {
    keyId: config.keyId, privateKey: config.privateKey, teamId: config.teamId, issuedAt: timestamp, token,
  };
  token.catch(() => { if (providerTokenCache?.token === token) providerTokenCache = undefined; });
  return token;
}

async function appleReason(response: Response): Promise<string | undefined> {
  try {
    const value = z.object({ reason: z.string().max(100) }).safeParse(await response.clone().json());
    return value.success ? value.data.reason : undefined;
  } catch { return undefined; }
}

export function sendAppleLiveActivity(
  config: ApplePushConfiguration,
  registration: Pick<NativeValuationLiveActivityRegistration, 'activityId' | 'pushToken'>,
  state: ValuationLiveActivityState,
  timestamp = Date.now(),
  includeAlert = true,
  lowPriority = false,
): Promise<AppleLiveActivityResult> {
  return sendAppleLiveActivityPayload(config, registration, timestamp,
    appleLiveActivityPayload(state, timestamp, includeAlert), lowPriority || state === 'working' ? '5' : '10');
}

export function endAppleLiveActivity(
  config: ApplePushConfiguration,
  registration: Pick<NativeValuationLiveActivityRegistration, 'activityId' | 'pushToken'>,
  timestamp = Date.now(),
): Promise<AppleLiveActivityResult> {
  return sendAppleLiveActivityPayload(config, registration, timestamp,
    appleLiveActivityPayload('failed', timestamp, false, true), '10');
}

async function sendAppleLiveActivityPayload(
  config: ApplePushConfiguration,
  registration: Pick<NativeValuationLiveActivityRegistration, 'activityId' | 'pushToken'>,
  timestamp: number,
  payload: ReturnType<typeof appleLiveActivityPayload>,
  priority: '5' | '10',
): Promise<AppleLiveActivityResult> {
  const token = await providerToken(config, Math.floor(timestamp / 1000));
  const response = await fetch(`${config.endpoint}/3/device/${registration.pushToken}`, {
    method: 'POST',
    headers: {
      authorization: `bearer ${token}`,
      'apns-collapse-id': registration.activityId,
      'apns-id': crypto.randomUUID(),
      'apns-priority': priority,
      'apns-push-type': 'liveactivity',
      'apns-topic': config.topic,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.ok) {
    await response.body?.cancel();
    return { delivered: true, discardToken: false, retryable: false };
  }
  const reason = await appleReason(response);
  await response.body?.cancel();
  const discardToken = response.status === 410 || reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic';
  return { delivered: false, discardToken, retryable: response.status >= 500 || response.status === 429, reason };
}

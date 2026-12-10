import type { Handler } from 'hono';
import { z } from 'zod';
import { modelConnection } from './model.js';
import { nativeError } from './native-errors.js';
import { boundedJson, now } from './security.js';
import type { AppBindings, Env } from './types.js';

function aiDisclosure(env: Env) {
  const model = modelConnection(env);
  if (!model) return null;
  return {
    previousVersions: [
      `reagent-ai-v3:${model.provider}:${model.upstreamModel}`,
      `reagent-ai-v2:${model.provider}:${model.upstreamModel}`,
      `reagent-ai-v1:${model.provider}:${model.upstreamModel}`,
    ],
    current: {
      version: `reagent-ai-v4:${model.provider}:${model.upstreamModel}`,
      provider: `${model.provider === 'deepseek' ? 'DeepSeek' : 'OpenRouter and its model providers'}. OpenAI for live voice when available.`,
      purpose: 'Generate answers, carry out requested workspace tasks and provide spoken replies when you use live voice.',
      data: 'Your messages, relevant conversation history and workspace information the assistant retrieves may contain personal data. Live voice sends microphone audio and text for spoken replies to OpenAI. When you use live voice, your words and Reagent’s spoken replies are always privately saved on the server as a conversation that you can review and delete; there is no per-call transcription opt-in, and raw audio is not saved by Reagent. Spoken requests for workspace tasks can be sent as text to the workspace model. Tasks you ask it to do can create or change workspace records.',
    },
  };
}

async function acceptedVersion(env: Env, userId: string): Promise<string | null> {
  return env.DB.prepare('SELECT native_ai_consent_version FROM user_preferences WHERE user_id=?')
    .bind(userId).first<string>('native_ai_consent_version');
}

export async function nativeAIAllowed(env: Env, userId: string): Promise<boolean> {
  const disclosure = aiDisclosure(env);
  if (!disclosure) return false;
  const version = await acceptedVersion(env, userId);
  return version === disclosure.current.version || disclosure.previousVersions.includes(version ?? '');
}

export async function nativeVoiceAIAllowed(env: Env, userId: string): Promise<boolean> {
  const disclosure = aiDisclosure(env);
  return disclosure !== null && await acceptedVersion(env, userId) === disclosure.current.version;
}

export const getNativeAIPreference: Handler<AppBindings> = async c => {
  const disclosure = aiDisclosure(c.env)?.current ?? null;
  return c.json({ disclosure, consented: disclosure !== null && await nativeAIAllowed(c.env, c.get('principal').userId) });
};

export const setNativeAIPreference: Handler<AppBindings> = async c => {
  const decision = z.discriminatedUnion('consent', [
    z.strictObject({ consent: z.literal(true), version: z.string().min(1).max(256) }),
    z.strictObject({ consent: z.literal(false) }),
  ]).parse(await boundedJson(c.req.raw, 2048));
  const disclosure = aiDisclosure(c.env)?.current;
  if (decision.consent && decision.version !== disclosure?.version) return nativeError(409, 'Review the current AI privacy information', 'ai_disclosure_changed');
  const time = now();
  await c.env.DB.prepare(`INSERT INTO user_preferences(user_id,updated_at,native_ai_consent_version,native_ai_consented_at)
    VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
      updated_at=excluded.updated_at,native_ai_consent_version=excluded.native_ai_consent_version,
      native_ai_consented_at=excluded.native_ai_consented_at`)
    .bind(c.get('principal').userId, time, decision.consent ? decision.version : null, decision.consent ? time : null).run();
  return c.json({ disclosure, consented: decision.consent });
};

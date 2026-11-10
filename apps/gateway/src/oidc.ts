import { createRemoteJWKSet, jwtVerify } from 'jose';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { Env } from './types.js';

const resolvers = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const googleIssuer = 'https://accounts.google.com';
export interface LoginIdentity { provider: 'google'; issuer: string; subject: string; email: string; name: string; }
export function loginConfigured(env: Env): boolean {
  return Boolean(env.GOOGLE_LOGIN_CLIENT_ID?.endsWith('.apps.googleusercontent.com') && env.GOOGLE_LOGIN_CLIENT_SECRET);
}

export function loginConfig(env: Env) {
  return {
    issuer: googleIssuer, acceptedIssuers: [googleIssuer, 'accounts.google.com'],
    authorization: `${googleIssuer}/o/oauth2/v2/auth`, token: 'https://oauth2.googleapis.com/token',
    keys: 'https://www.googleapis.com/oauth2/v3/certs', clientId: env.GOOGLE_LOGIN_CLIENT_ID!,
    clientSecret: env.GOOGLE_LOGIN_CLIENT_SECRET!, redirectUri: `${env.APP_ORIGIN}/auth/callback/google`,
  };
}

export async function verifyLoginToken(env: Env, token: string, nonce: string): Promise<LoginIdentity> {
  try {
    const config = loginConfig(env);
    let remote = resolvers.get(config.keys);
    if (!remote) { remote = createRemoteJWKSet(new URL(config.keys), { timeoutDuration: 10000 }); resolvers.set(config.keys, remote); }
    const { payload } = await jwtVerify(token, remote, { issuer: config.acceptedIssuers, audience: config.clientId,
      algorithms: ['RS256'], requiredClaims: ['iss','sub','aud','exp','iat','nonce'], clockTolerance: 5 });
    if (payload.nonce !== nonce || payload.aud !== config.clientId || (payload.azp !== undefined && payload.azp !== config.clientId)) throw new Error('Login claims mismatch');
    if (payload.email_verified !== true) throw new Error('Email is not verified');
    const email = z.email().max(320).parse(payload.email).toLowerCase();
    return { provider: 'google', issuer: config.issuer, subject: z.string().min(1).max(255).parse(payload.sub), email,
      name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.slice(0,200) : email };
  } catch {
    throw new HTTPException(403, { message: 'The sign-in identity could not be verified. Verify your email and start again.' });
  }
}

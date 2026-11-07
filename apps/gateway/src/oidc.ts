import { createRemoteJWKSet, jwtVerify } from 'jose';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { Env } from './types.js';

const resolvers = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const domain = z.string().regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/);
export interface LoginIdentity { provider: 'auth0'; issuer: string; subject: string; email: string; name: string; }
export const loginProviders = (env: Env) => ({ auth0: Boolean(domain.safeParse(env.AUTH0_DOMAIN).success && env.AUTH0_CLIENT_ID && env.AUTH0_CLIENT_SECRET) });

export function loginConfig(env: Env) {
  const issuer = `https://${domain.parse(env.AUTH0_DOMAIN)}/`;
  return { issuer, authorization: `${issuer}authorize`, token: `${issuer}oauth/token`, keys: `${issuer}.well-known/jwks.json`,
    clientId: env.AUTH0_CLIENT_ID, clientSecret: env.AUTH0_CLIENT_SECRET };
}

export async function verifyLoginToken(env: Env, token: string, nonce: string): Promise<LoginIdentity> {
  try {
    const config = loginConfig(env);
    let remote = resolvers.get(config.keys);
    if (!remote) { remote = createRemoteJWKSet(new URL(config.keys), { timeoutDuration: 10000 }); resolvers.set(config.keys, remote); }
    const { payload } = await jwtVerify(token, remote, { issuer: config.issuer, audience: config.clientId,
      algorithms: ['RS256'], requiredClaims: ['iss','sub','aud','exp','iat','nonce'], clockTolerance: 5 });
    if (payload.nonce !== nonce || payload.aud !== config.clientId || (payload.azp !== undefined && payload.azp !== config.clientId)) throw new Error('Login claims mismatch');
    if (payload.email_verified !== true) throw new Error('Email is not verified');
    const email = z.email().max(320).parse(payload.email).toLowerCase();
    return { provider: 'auth0', issuer: config.issuer, subject: z.string().min(1).max(255).parse(payload.sub), email,
      name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.slice(0,200) : email };
  } catch {
    throw new HTTPException(403, { message: 'The sign-in identity could not be verified. Verify your email and start again.' });
  }
}

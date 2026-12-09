// Login throttle. The Cloudflare rate-limit binding (when configured) is
// the distributed authority; the in-memory per-isolate map below is only a
// fallback for local development and test environments without the binding.
const attempts = new Map<string, { start: number; count: number }>();
const windowMs = 60_000;
const maximumAttempts = 30;
const maximumClients = 512;

export function loginRateLimited(clientKey: string, at = Date.now()): boolean {
  const current = attempts.get(clientKey);
  if (current && at >= current.start && at - current.start < windowMs) {
    if (current.count >= maximumAttempts) return true;
    current.count += 1;
    return false;
  }
  attempts.delete(clientKey);
  if (attempts.size >= maximumClients) attempts.delete(attempts.keys().next().value!);
  attempts.set(clientKey, { start: at, count: 1 });
  return false;
}

interface RateLimitEnv {
  ENVIRONMENT: string;
  LOGIN_RATE_LIMITER?: RateLimit;
}

/**
 * Decide whether an unauthenticated, credential-checking request is over
 * its limit. Without a trustworthy client key the request fails closed
 * outside local development (Cloudflare always sets `cf-connecting-ip` in
 * deployed environments); locally there is no key to throttle on.
 */
export async function loginRateLimitedForRequest(
  clientKey: string | undefined,
  env: RateLimitEnv,
  scope: string,
): Promise<boolean> {
  if (!clientKey) return env.ENVIRONMENT === 'staging' || env.ENVIRONMENT === 'production';
  const limiter = env.LOGIN_RATE_LIMITER;
  if (limiter) {
    const outcome = await limiter.limit({ key: `${scope}:${clientKey}` });
    return !outcome.success;
  }
  return loginRateLimited(`${scope}:${clientKey}`);
}

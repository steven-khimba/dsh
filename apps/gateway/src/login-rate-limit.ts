// Best-effort per-isolate login throttle. It complements Cloudflare's
// distributed edge rules and bounds unauthenticated OAuth-state writes.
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

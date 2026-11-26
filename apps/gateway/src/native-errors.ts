import { z } from 'zod';
import { boundedJson } from './security.js';

const errors: Partial<Record<number, string>> = {
  400: 'invalid_request', 401: 'authentication_required', 403: 'access_denied', 404: 'unavailable',
  409: 'conflict', 410: 'expired', 413: 'size_limit', 422: 'validation_failed',
  428: 'organisation_context_required', 429: 'rate_limited', 502: 'upstream_unavailable',
  503: 'service_unavailable',
};

export function nativeError(status: number, message: string, code = errors[status] ?? 'request_failed', current?: unknown): Response {
  return Response.json({ code, message, requestId: crypto.randomUUID(), retryable: status === 408 || status === 429 || status >= 500,
    ...(current === undefined ? {} : { current }) }, { status, headers: { 'Cache-Control': 'no-store' } });
}

const messageText = z.string().min(1).max(1024);
const details = { code: z.string().min(1).max(128).optional(), current: z.unknown().optional() };
const ownerError = z.union([
  z.object({ error: z.object({ ...details, message: messageText }) }).transform(value => value.error),
  z.object({ ...details, error: messageText }).transform(({ error, code, current }) => ({ message: error, code, current })),
]);

export async function nativeOwnerResponse(response: Response): Promise<Response> {
  if (response.ok) return response;
  if (response.status < 400) {
    await response.body?.cancel();
    return nativeError(502, 'The service returned an unexpected response');
  }
  const parsed = ownerError.safeParse(await boundedJson(response, 256 * 1024).catch(() => null));
  if (!parsed.success) return nativeError(response.status, 'The operation could not be completed');
  const { message, code, current } = parsed.data;
  return nativeError(response.status, message, code, current);
}

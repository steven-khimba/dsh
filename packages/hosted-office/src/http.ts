import type { IncomingMessage, ServerResponse } from 'node:http';
import { gateway } from './client.js';

/**
 * Shared HTTP edge helpers for the native-session routes, document previews
 * and live voice. Error shapes stay with each route: callers pass factories
 * that build their own error type, and header sets are passed explicitly so
 * existing response contracts (charset/nosniff divergence included) hold.
 */

const admissionPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

/** Validate the workspace conversation-admission header named by the route. */
export function nativeAdmissionId(req: IncomingMessage, header: string): string | undefined {
  const value = req.headers[header];
  return typeof value === 'string' && value.length === 36 && admissionPattern.test(value) ? value : undefined;
}

/** Ask the gateway whether this conversation admission may still act on the session. */
export async function checkNativeAuthority(
  admissionId: string,
  conversationId: string,
  signal: AbortSignal,
  errors: { readonly unauthorised: () => Error; readonly unavailable: () => Error },
): Promise<void> {
  const response = await fetch(new URL('/native-rename/authority', gateway()), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ admissionId, conversationId }), signal,
  });
  if (response.status === 204) return;
  await response.body?.cancel().catch(() => {});
  if (response.status === 401) throw errors.unauthorised();
  throw errors.unavailable();
}

export interface BoundedJsonErrors {
  readonly tooLarge: () => Error;
  readonly invalid: () => Error;
}

/**
 * Read and JSON-parse a request body bounded at `maximumBytes`. Native routes
 * decode UTF-8 fatally; preview/voice routes historically decode lossily, so
 * the caller chooses via `fatalUtf8` (default true) to preserve behaviour.
 */
export async function readBoundedJson(
  req: IncomingMessage,
  maximumBytes: number,
  errors: BoundedJsonErrors,
  options?: { readonly fatalUtf8?: boolean },
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk as Uint8Array);
    length += bytes.byteLength;
    if (length > maximumBytes) throw errors.tooLarge();
    chunks.push(bytes);
  }
  const text = (options?.fatalUtf8 ?? true)
    ? (() => { try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Buffer.concat(chunks)); } catch { throw errors.invalid(); } })()
    : Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw errors.invalid();
  }
}

/** Write a JSON response. Callers pass their established header set explicitly. */
export function writeJson(res: ServerResponse, status: number, data: unknown, headers?: Record<string, string>): void {
  res.writeHead(status, headers ?? { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
  res.end(JSON.stringify(data));
}

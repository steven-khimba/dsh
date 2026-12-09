export const gateway = () => process.env.OFFICE_GATEWAY ?? 'http://office.internal';

/** Hard caps for gateway JSON bodies read inside the workspace container. */
export const MAX_GATEWAY_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_TOOL_RESPONSE_BYTES = 4 * 1024 * 1024;

export type GatewayJson = null | boolean | number | string | GatewayJson[] | { [key: string]: GatewayJson };

/** Read a response body up to `maximumBytes`; a larger body is cancelled, never buffered whole. */
export async function readBoundedResponseText(response: Response, maximumBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximumBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`Gateway response exceeds the ${maximumBytes}-byte limit.`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Parse a bounded JSON response body. Oversize, unreadable and non-JSON bodies
 * all surface as the caller's fixed `unreadableMessage`, which cannot disclose
 * provider response content.
 */
export async function boundedJson(
  response: Response,
  options: { readonly maximumBytes?: number; readonly unreadableMessage: string },
): Promise<GatewayJson> {
  let raw: string;
  try {
    raw = await readBoundedResponseText(response, options.maximumBytes ?? MAX_TOOL_RESPONSE_BYTES);
  } catch {
    throw new Error(options.unreadableMessage);
  }
  try {
    return (raw === '' ? {} : JSON.parse(raw)) as GatewayJson;
  } catch {
    throw new Error(options.unreadableMessage);
  }
}

export async function rpc<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(new URL(path, gateway()), {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) throw new Error(`Office storage request failed (${response.status}); your task has been stopped to protect saved work.`);
  return boundedJson(response, {
    maximumBytes: MAX_GATEWAY_RESPONSE_BYTES,
    unreadableMessage: `Office storage request failed (${response.status}); your task has been stopped to protect saved work.`,
  }) as Promise<T>;
}

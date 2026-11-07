import { HTTPException } from 'hono/http-exception';

export const now = () => Math.floor(Date.now() / 1000);
export const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function unbase64url(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('Invalid encoding');
  return Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}
export async function hash(value: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}
export function parseKeys(value: string): Record<string, string> {
  const keys: unknown = JSON.parse(value);
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) throw new Error('Token encryption keys are not configured');
  for (const [id, key] of Object.entries(keys)) {
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(id) || typeof key !== 'string' || unbase64url(key).length !== 32) throw new Error('Invalid encryption key configuration');
  }
  if (!Object.keys(keys).length) throw new Error('No encryption key configured');
  return keys as Record<string, string>;
}
export async function seal(value: unknown, binding: string, keyConfig: string): Promise<string> {
  const keys = parseKeys(keyConfig);
  const id = Object.keys(keys)[0]!;
  const key = await crypto.subtle.importKey('raw', unbase64url(keys[id]!), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(binding) }, key, new TextEncoder().encode(JSON.stringify(value)));
  return `${id}.${base64url(iv)}.${base64url(new Uint8Array(encrypted))}`;
}
export async function unseal<T>(value: string, binding: string, keyConfig: string): Promise<T> {
  const [id, iv, bytes, extra] = value.split('.');
  const keys = parseKeys(keyConfig);
  if (!id || !iv || !bytes || extra || !keys[id]) throw new Error('Unknown encrypted record format');
  const key = await crypto.subtle.importKey('raw', unbase64url(keys[id]), 'AES-GCM', false, ['decrypt']);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unbase64url(iv), additionalData: new TextEncoder().encode(binding) }, key, unbase64url(bytes));
  return JSON.parse(new TextDecoder().decode(decrypted)) as T;
}
export function requireSameOrigin(request: Request, expected: string): void {
  if (request.headers.get('origin') !== expected) throw new HTTPException(403, { message: 'Request origin is not permitted' });
  if (request.headers.get('sec-fetch-site') === 'cross-site') throw new HTTPException(403, { message: 'Cross-site request refused' });
}
export function safeFilename(name: string): string {
  if (!name || name.length > 180 || /[\x00-\x1f\x7f/\\]/.test(name) || name === '.' || name === '..') throw new HTTPException(400, { message: 'Invalid filename' });
  return name;
}
export function integerLimit(value: string, fallback: number, maximum: number): number {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > maximum) throw new Error('Invalid deployment limit');
  return n;
}
export async function boundedBody(response: Response | Request, maximum: number): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(response.headers.get('content-length') ?? 0) > maximum) throw new HTTPException(413, { message: 'File or response is too large' });
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.length;
      if (size > maximum) { await reader.cancel(); throw new HTTPException(413, { message: 'File or response is too large' }); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

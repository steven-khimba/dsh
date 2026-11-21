import { HTTPException } from 'hono/http-exception';
import { parseEncryptionKeyRing } from '../../../shared/encryption-keys.mjs';

export const now = () => Math.floor(Date.now() / 1000);
export const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function unbase64url(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('Invalid encoding');
  return Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  }
  return btoa(binary);
}
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
export function privateFileResponse(body: ReadableStream, file: { content_type: string; bytes: number; filename: string }, disposition: 'attachment' | 'inline'): Response {
  return new Response(body, { headers: {
    'content-type': file.content_type,
    'content-length': String(file.bytes),
    'content-disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-store',
  } });
}
export async function hash(value: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}
export function parseKeys(value: string): Record<string, string> {
  return parseEncryptionKeyRing(value);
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
  const unsafe = [...name].some(character => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 || character === '/' || character === '\\';
  });
  if (!name || name.length > 180 || unsafe || name === '.' || name === '..') throw new HTTPException(400, { message: 'Invalid filename' });
  return name;
}
export function decodeURIComponentHeader(value: string | undefined, label = 'filename'): string {
  try {
    return decodeURIComponent(value ?? '');
  } catch {
    throw new HTTPException(400, { message: `Invalid ${label}` });
  }
}
export function integerLimit(value: string | undefined, fallback: number, maximum: number): number {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > maximum) throw new Error('Invalid deployment limit');
  return n;
}
export async function boundedBody(response: Response | Request, maximum: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error('Invalid deployment limit');
  if (Number(response.headers.get('content-length') ?? 0) > maximum) {
    const body = response.body;
    if (body) body.cancel().catch(() => { /* preserve the size rejection */ });
    throw new HTTPException(413, { message: 'File or response is too large' });
  }
  // Fetch bodies are byte streams, although the combined Workers and DOM
  // declarations expose the chunk type as `any`.
  const reader = (response.body as ReadableStream<Uint8Array> | null)?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.length;
      if (size > maximum) {
        void reader.cancel().catch(() => { /* preserve the size rejection */ });
        throw new HTTPException(413, { message: 'File or response is too large' });
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

/** Read a JSON request only after enforcing its actual streamed byte length. */
export async function boundedJson(response: Response | Request, maximum: number): Promise<unknown> {
  const bytes = await boundedBody(response, maximum);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown;
  } catch {
    throw new HTTPException(400, { message: 'Request body must be valid JSON' });
  }
}

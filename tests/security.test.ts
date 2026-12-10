import { describe, it, expect, vi } from 'vitest';
import { seal, unseal, requireSameOrigin, boundedBody, integerLimit, safeFilename, sha256Hex, privateFileResponse, bytesToBase64 } from '../apps/gateway/src/security.js';
import { consumeModelRequest, privateWorkspace } from '../apps/gateway/src/db.js';
import { environment } from './helpers.js';
describe('security boundaries', () => {
  it('encodes binary files beyond one base64 chunk without losing bytes', () => {
    const bytes = Uint8Array.from({ length: 32771 }, (_, index) => index % 256);
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    expect(bytesToBase64(new Uint8Array())).toBe('');
  });
  it('hashes only the supplied bytes as lowercase SHA-256 hex', async () => {
    const bytes = new TextEncoder().encode('xabcx').subarray(1, 4);
    expect(await sha256Hex(bytes)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  it.each(['attachment', 'inline'] as const)('serves private files with %s disposition and protective headers', async disposition => {
    const response = privateFileResponse(new Response('abc').body!, { content_type: 'text/plain', bytes: 3, filename: "café's (plan)*.txt" }, disposition);
    expect(await response.text()).toBe('abc');
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(response.headers.get('content-length')).toBe('3');
    expect(response.headers.get('content-disposition')).toBe(`${disposition}; filename*=UTF-8''caf%C3%A9%27s%20%28plan%29%2A.txt`);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });
  it('binds encrypted grants to their connection and rejects tampering', async () => {
    const keys = JSON.stringify({ v1: Buffer.alloc(32, 4).toString('base64url') }); const value = await seal({ token: 'private' }, 'connection-a', keys);
    expect(value).not.toContain('private'); expect(await unseal(value, 'connection-a', keys)).toEqual({ token: 'private' });
    await expect(unseal(value, 'connection-b', keys)).rejects.toThrow(); await expect(unseal(value.slice(0,-5)+'xxxxx', 'connection-a', keys)).rejects.toThrow();
  });
  it('supports decryption with a previous key after rotation', async () => {
    const old = Buffer.alloc(32, 2).toString('base64url'); const current = Buffer.alloc(32, 3).toString('base64url');
    const value = await seal({ token: 'x' }, 'a', JSON.stringify({ old }));
    expect(await unseal(value,'a',JSON.stringify({ current, old }))).toEqual({ token:'x' });
  });
  it('can seal and reopen a large JSON record without exceeding the JavaScript argument limit', async () => {
    const keys = JSON.stringify({ v1: Buffer.alloc(32, 4).toString('base64url') });
    const record = { text: 'grá '.repeat(60_000) };
    const encrypted = await seal(record, 'test-record', keys);
    expect(await unseal(encrypted, 'test-record', keys)).toEqual(record);
  });
  it('requires exact request origin for mutations', () => {
    expect(() => requireSameOrigin(new Request('https://office.test', { headers: { origin:'https://evil.test' } }), 'https://office.test')).toThrow();
    expect(() => requireSameOrigin(new Request('https://office.test'), 'https://office.test')).toThrow();
    expect(() => requireSameOrigin(new Request('https://office.test', { headers: { origin:'https://office.test' } }), 'https://office.test')).not.toThrow();
  });
  it('enforces the actual body size even without content-length', async () => { await expect(boundedBody(new Response('123456'), 5)).rejects.toThrow(); });
  it('cancels a body rejected from its declared content length', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { headers: { 'content-length': '6' } });
    await expect(boundedBody(response, 5)).rejects.toThrow('File or response is too large');
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('preserves the size rejection when body cancellation fails', async () => {
    const response = new Response(new ReadableStream({ cancel: () => { throw new Error('cancel failed'); } }), {
      headers: { 'content-length': '6' },
    });
    await expect(boundedBody(response, 5)).rejects.toMatchObject({ status: 413 });
    const streamed = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('123456')); },
      cancel() { throw new Error('cancel failed'); },
    }));
    await expect(boundedBody(streamed, 5)).rejects.toMatchObject({ status: 413 });
  });
  it('rejects oversized bodies without waiting for cancellation to settle', async () => {
    const never = new Promise<void>(() => {});
    const promptly = async (body: Promise<unknown>) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('size rejection timed out')), 100); });
      try { await expect(Promise.race([body, timedOut])).rejects.toMatchObject({ status: 413 }); }
      finally { if (timeout) clearTimeout(timeout); }
    };
    await promptly(boundedBody(new Response(new ReadableStream({ cancel: () => never }), {
      headers: { 'content-length': '6' },
    }), 5));
    await promptly(boundedBody(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('123456')); },
      cancel: () => never,
    })), 5));
  });
  it.each([Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY])('fails closed on invalid body limit %s', async maximum => { await expect(boundedBody(new Response('123'), maximum)).rejects.toThrow('Invalid deployment limit'); });
  it('parses deployment limits with fallback and bounds', () => {
    expect(integerLimit(undefined, 900, 86400)).toBe(900); expect(integerLimit('', 900, 86400)).toBe(900); expect(integerLimit('120', 900, 86400)).toBe(120);
    expect(() => integerLimit('abc', 900, 86400)).toThrow('Invalid deployment limit'); expect(() => integerLimit('86401', 900, 86400)).toThrow('Invalid deployment limit'); expect(() => integerLimit('0', 900, 86400)).toThrow('Invalid deployment limit');
  });
  it.each(['../file', '/absolute', 'x\\file', '..', 'x\nfile'])('rejects unsafe upload name %s', name => { expect(() => safeFilename(name)).toThrow(); });
  it('atomically caps model requests per organisation and keeps tenants independent', async () => {
    const { env } = await environment(); expect(await consumeModelRequest(env,'org-a')).toBe(true); expect(await consumeModelRequest(env,'org-a')).toBe(true); expect(await consumeModelRequest(env,'org-a')).toBe(false); expect(await consumeModelRequest(env,'org-b')).toBe(true);
  });
  it('creates a fresh workspace after customer deletion', async () => {
    const { env, db } = await environment(); const principal = { userId:'alice', organisationId:'org-a', email:'alice@example.com', name:'Alice',sessionHash:'' };
    const first = await privateWorkspace(env,principal); db.raw.prepare('UPDATE workspaces SET deleted_at=1 WHERE id=?').run(first.id);
    const second = await privateWorkspace(env,principal); expect(first.id).not.toBe(second.id);
  });
});

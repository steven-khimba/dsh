import { describe, expect, it, vi } from 'vitest';
import { createOfficeClient, OfficeRequestError } from '../apps/frontend/src/adapters/office-client.js';

describe('frontend office client', () => {
  it('binds both sides of a request to one organisation', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"ok":true}', { headers: { 'content-type': 'application/json', 'x-office-organisation': 'org-a' } }));
    const client = createOfficeClient({ fetchImpl, organisationId: 'org-a' });
    await expect(client.request('/api/today?section=attention')).resolves.toEqual({ ok: true });
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('x-office-organisation')).toBe('org-a');
  });
  it('rejects another organisation response', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { headers: { 'x-office-organisation': 'org-b' } }));
    const client = createOfficeClient({ fetchImpl, organisationId: 'org-a' });
    await expect(client.request('/api/today?section=work')).rejects.toMatchObject({ code: 'organisation_changed' });
  });
  it.each(['//example.com/private', '/\\example.com/private', '/\n/foreign'])('rejects unsafe destination %j', async path => {
    const client = createOfficeClient({ fetchImpl: vi.fn<typeof fetch>() });
    await expect(client.request(path)).rejects.toBeInstanceOf(OfficeRequestError);
  });
  it('cancels work when the organisation changes', async () => {
    const fetchImpl = vi.fn<typeof fetch>((_path, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(init.signal?.reason); }, { once: true });
    }));
    const client = createOfficeClient({ fetchImpl, organisationId: 'org-a' });
    const request = client.request('/api/today?section=work');
    client.cancelPending();
    await expect(request).rejects.toBeDefined();
  });
  it('does not sign out the new identity after a stale unauthorised response', async () => {
    let complete: ((response: Response) => void) | undefined;
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise<Response>(resolve => { complete = resolve; }));
    const onUnauthorized = vi.fn();
    const client = createOfficeClient({ fetchImpl, organisationId: 'org-a', onUnauthorized });
    const request = client.request('/api/today?section=work');
    client.cancelPending();
    complete?.(new Response('null', { status: 401 }));
    await expect(request).rejects.toMatchObject({ code: 'organisation_changed' });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});

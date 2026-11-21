import { describe, expect, it, vi } from 'vitest';
import { getCrmAccess } from '../apps/gateway/src/crm-access.js';

const principal = { organisationId: 'org-a', userId: 'alice' };

describe('CRM agency access over the service binding', () => {
  it('uses agency.access.get when CRM deploys it, without touching D1', async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/crm/v1/operations/agency.access.get');
      expect(request.headers.get('x-crm-agency-id')).toBe('org-a');
      expect(request.headers.get('x-crm-user-id')).toBe('alice');
      return Response.json({ result: { releaseScope: 'catalogue_demo', peopleEnabled: true } });
    });
    const env = { CRM: { fetch }, DB: { withSession: () => { throw new Error('D1 must not be read'); } }, ENVIRONMENT: 'production' } as never;
    await expect(getCrmAccess(env, principal)).resolves.toEqual({ crmScope: 'catalogue_demo', crmPeopleEnabled: true });
  });

  it('fails closed on a malformed binding response', async () => {
    const env = { CRM: { fetch: vi.fn(async () => Response.json({ result: { releaseScope: 'everything' } })) }, DB: {}, ENVIRONMENT: 'production' } as never;
    await expect(getCrmAccess(env, principal)).resolves.toEqual({ crmScope: null, crmPeopleEnabled: false });
  });

  it('fails closed before buffering an oversized agency-access response', async () => {
    const fetch = vi.fn(async () => new Response('{"result":{}}', {
      headers: { 'content-type': 'application/json', 'content-length': String(16 * 1024 + 1) },
    }));
    const env = { CRM: { fetch }, DB: { withSession: () => { throw new Error('D1 must not be read'); } }, ENVIRONMENT: 'production' } as never;
    await expect(getCrmAccess(env, principal)).resolves.toEqual({ crmScope: null, crmPeopleEnabled: false });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ['forbidden', () => new Response(null, { status: 403 })],
    ['server error', () => new Response(null, { status: 500 })],
    ['not found for another reason', () => Response.json({ error: { code: 'not_found', message: 'Agency not found.' } }, { status: 404 })],
    ['missing envelope', () => Response.json({ result: {} })],
    ['network failure', () => { throw new Error('unavailable'); }],
  ])('does not consult legacy grants on %s', async (_name, reply) => {
    const env = { CRM: { fetch: vi.fn(async () => reply()) }, DB: { withSession: () => { throw new Error('D1 must not be read'); } }, ENVIRONMENT: 'production' } as never;
    await expect(getCrmAccess(env, principal)).resolves.toEqual({ crmScope: null, crmPeopleEnabled: false });
  });

  it('consults legacy storage only for the explicit unsupported-operation response', async () => {
    const withSession = vi.fn(() => ({ prepare: () => ({ bind: () => ({ first: async () => null }) }) }));
    const env = { CRM: { fetch: async () => Response.json({ error: { code: 'not_found', message: 'CRM operation not found.' } }, { status: 404 }) }, DB: { withSession }, ENVIRONMENT: 'production' } as never;
    await expect(getCrmAccess(env, principal)).resolves.toEqual({ crmScope: null, crmPeopleEnabled: false });
    expect(withSession).toHaveBeenCalledOnce();
  });

  it('fails closed when the binding is absent', async () => {
    await expect(getCrmAccess({ ENVIRONMENT: 'production' } as never, principal)).resolves.toEqual({ crmScope: null, crmPeopleEnabled: false });
  });
});

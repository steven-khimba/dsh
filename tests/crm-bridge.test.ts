import { describe, expect, it, vi } from 'vitest';
import { CrmOfficeBridge } from '../apps/gateway/src/crm-bridge.js';

function bridge(env: Record<string, unknown>) {
  return new CrmOfficeBridge({ waitUntil: vi.fn() } as never, env as never);
}
const request = (secret?: string) => new Request('https://dsh.internal/crm-ai/v1/match-rank', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(secret ? { 'x-dsh-bridge-secret': secret } : {}) },
  body: JSON.stringify({ requirement: { preferences: ['garden'] }, candidates: [{ propertyId: 'property-1' }] }),
});

describe('CRM bridge caller authentication', () => {
  it('rejects callers without the configured bridge secret', async () => {
    const env = { CRM_BRIDGE_SECRET: 'bridge-secret', DB: { prepare: () => { throw new Error('must not reach handlers'); } } };
    expect((await bridge(env).fetch(request())).status).toBe(401);
    expect((await bridge(env).fetch(request('wrong'))).status).toBe(401);
  });

  it('admits callers presenting the configured secret (then fails on model config, not auth)', async () => {
    const response = await bridge({ CRM_BRIDGE_SECRET: 'bridge-secret' }).fetch(request('bridge-secret'));
    expect(response.status).not.toBe(401);
  });

  it('keeps binding-only admission when no secret is configured yet', async () => {
    const response = await bridge({}).fetch(new Request('https://dsh.internal/crm/unknown', { method: 'POST' }));
    expect(response.status).toBe(503);
  });
});

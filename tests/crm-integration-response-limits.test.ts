import { expect, it, vi } from 'vitest';
import { crmBrochureArtifact, crmDocumentContent } from '../apps/gateway/src/crm-integration.js';
import type { Principal } from '../apps/gateway/src/types.js';

const principal: Principal = {
  userId: 'alice', email: 'alice@example.com', name: 'Alice', organisationId: 'org-a',
  sessionHash: 'session-a', activeCrmMembership: 1,
};

it('rejects oversized CRM document envelopes before buffering their base64 content', async () => {
  const maximum = 28 * 1024 * 1024;
  const env = { CRM: { fetch: vi.fn(async () => new Response('{"result":{}}', {
    headers: { 'content-type': 'application/json', 'content-length': String(maximum + 1) },
  })) } } as never;
  await expect(crmDocumentContent(env, principal, 'document-1')).rejects.toMatchObject({ status: 502 });
  await expect(crmBrochureArtifact(env, principal, 'brochure-1', 'artifact-1')).rejects.toMatchObject({ status: 502 });
});

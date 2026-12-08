import { describe, expect, it, vi } from 'vitest';
import { createSettingsClient } from '../apps/frontend/src/adapters/settings-client.js';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';
import { createValuationLearningClient } from '../apps/frontend/src/adapters/valuation-learning-client.js';

function officeClient(responses: unknown[]) {
  const calls: Array<readonly [string, RequestInit | undefined]> = [];
  const cancelPending = vi.fn();
  const client: OfficeClient = {
    async request<T>(path: string, init?: RequestInit): Promise<T> { calls.push([path, init]); return responses.shift() as T; },
    cancelPending, dispose: vi.fn(),
  };
  return { client, calls, cancelPending };
}

describe('frontend settings client', () => {
  it('accepts the bounded combined valuation review queue and rejects invalid review counts', async () => {
    const proposals = Array.from({ length: 250 }, (_, index) => ({
      id: `feedback-${String(index)}`, category: 'drafting', propertyType: 'general', section: 'general',
      instruction: 'Use short headings', status: 'pending', positiveReports: 0, adverseReports: 0,
    }));
    const review = { revision: 8, learningEnabled: true, rules: proposals, history: [{ version: 2, createdAt: 1_700_000_000 }] };
    const { client, calls } = officeClient([review, { ...review, rules: [{ ...proposals[0], positiveReports: -1 }] }, { ...review, history: [...review.history, ...review.history] }]);
    const valuation = createValuationLearningClient(client);
    const signal = new AbortController().signal;
    await expect(valuation.load(signal)).resolves.toEqual(review);
    await expect(valuation.load(signal)).rejects.toThrow('could not be verified');
    await expect(valuation.load(signal)).rejects.toThrow('could not be verified');
    expect(calls[0]).toEqual(['/api/estate-agents/valuations/learning/review', { signal }]);
  });

  it('uses the existing organisation-scoped settings endpoints', async () => {
    const responses: unknown[] = [
      { connections: [{ provider: 'google', email: 'agent@example.com', scopes: ['drive.read'], status: 'connected' }] },
      { conversations: [{ title: 'Valuation', header: { id: 'chat/1', createdAt: 1_794_470_400_000 } }] },
      { ok: true }, { ok: true }, { ok: true },
    ];
    const { client, calls } = officeClient(responses);
    const settings = createSettingsClient(client);
    await expect(settings.loadConnections()).resolves.toEqual([{ provider: 'google', email: 'agent@example.com', scopes: ['drive.read'], status: 'connected' }]);
    await expect(settings.loadWorkspace()).resolves.toEqual({ historyAvailable: true, conversations: [{ id: 'chat/1', title: 'Valuation', createdAt: 1_794_470_400_000 }] });
    await settings.deleteConversation('chat/1');
    await settings.stopWorkspace();
    await settings.deleteWorkspace();
    expect(calls.map(call => call[0])).toEqual(['/connections', '/api/workspace', '/api/conversations/chat%2F1', '/api/workspace/stop', '/api/workspace']);
    expect(calls[2]?.[1]).toEqual({ method: 'DELETE' });
  });

  it('preserves provider capability consent and brochure revision payloads', async () => {
    const responses: unknown[] = [
      { url: 'https://accounts.example.test/consent' },
      { revision: 4, style: { name: 'Agency', colour: '#295442', priceColour: '#006385', textColour: '#363b38', logo: null } },
    ];
    const { client, calls } = officeClient(responses);
    const settings = createSettingsClient(client);
    await expect(settings.beginConnection('microsoft', ['files', 'calendar-write'])).resolves.toBe('https://accounts.example.test/consent');
    await expect(settings.saveBrochureStyle({ revision: 3, style: { name: 'Agency', colour: '#295442', logo: null } })).resolves.toMatchObject({ revision: 4 });
    expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({ capabilities: ['files', 'calendar-write'] });
    expect(JSON.parse(String(calls[1]?.[1]?.body))).toMatchObject({ revision: 3 });
  });

  it('rejects member data echoed for another organisation', async () => {
    const { client } = officeClient([{ organisationId: 'org-b', members: [] }]);
    await expect(createSettingsClient(client).listMembers('org-a')).rejects.toThrow('different organisation');
  });

  it('loads the calendar-period usage report only for the selected organisation', async () => {
    const report = {
      organisationId: 'org-a', period: 'week', startDay: '2026-12-07', endDay: '2026-12-08',
      dailyRequestLimit: 100, todayRequests: 2,
      totals: { requests: 2, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 15 },
      users: [], dailySeries: [],
    };
    const { client, calls } = officeClient([report, report]);
    const settings = createSettingsClient(client);
    await expect(settings.loadUsage('org-a', 'week')).resolves.toMatchObject({ period: 'week', totals: { requests: 2 } });
    await expect(settings.loadUsage('org-a', 'month')).resolves.toMatchObject({ period: 'week' });
    await expect(settings.loadUsage('org-b', 'day')).rejects.toThrow(/different organisation/u);
    expect(calls.map(call => call[0])).toEqual(['/api/usage?period=week', '/api/usage', '/api/usage?period=day']);
  });

  it('invalidates old requests without rebinding the transport after the server accepts an organisation', async () => {
    const { client, calls, cancelPending } = officeClient([{ ok: true }]);
    await createSettingsClient(client).changeOrganisation('org-b');
    expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({ organisationId: 'org-b' });
    expect(cancelPending).toHaveBeenCalledOnce();
  });

  it('reads and saves agency email addresses within the expected organisation', async () => {
    const address = { id: 'naas', label: 'Naas', address: 'naas@example.com' };
    const { client, calls } = officeClient([
      { organisationId: 'org-a', addresses: [address] },
      { organisationId: 'org-a', addresses: [address] },
    ]);
    const settings = createSettingsClient(client);
    await expect(settings.loadEmailAddresses('org-a')).resolves.toEqual([address]);
    await expect(settings.saveEmailAddresses('org-a', [address])).resolves.toEqual([address]);
    expect(calls.map(call => call[0])).toEqual(['/api/agency-email-addresses', '/api/agency-email-addresses']);
    expect(calls[1]?.[1]?.method).toBe('PUT');
    expect(JSON.parse(String(calls[1]?.[1]?.body))).toEqual({ addresses: [address] });
  });
});

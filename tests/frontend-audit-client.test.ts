import { describe, expect, it } from 'vitest';
import { createAuditClient } from '../apps/frontend/src/adapters/audit-client.js';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';

function office(responses: unknown[]) {
  const requests: Array<readonly [string, RequestInit | undefined]> = [];
  const client: OfficeClient = {
    async request<T>(path: string, init?: RequestInit): Promise<T> { requests.push([path, init]); return responses.shift() as T; },
    cancelPending() { /* application owned */ }, dispose() { /* application owned */ },
  };
  return { client, requests };
}

const historyEvent = {
  id: 'event-1', source: 'history', action: 'updated', kind: 'person', recordId: 'person-1', actor: 'staff-1',
  at: '2026-11-14T09:30:00.000Z', details: { changes: [{ field: 'displayName', before: 'Ada', after: 'Ada Lovelace' }], requestId: 'request-1' },
};

describe('frontend audit client', () => {
  it('reads a record timeline with structured changes and its record cursor', async () => {
    const { client, requests } = office([{ result: { events: [historyEvent], next: { at: historyEvent.at, id: historyEvent.id } } }]);
    const result = await createAuditClient(client).recordHistory('person', 'person-1');
    expect(result.items[0]).toMatchObject({ id: 'event-1', changes: [{ field: 'displayName', before: 'Ada', after: 'Ada Lovelace' }] });
    expect(result.next).toEqual({ at: historyEvent.at, id: historyEvent.id });
    expect(requests[0]?.[0]).toBe('/api/crm/operations/record.history');
    expect(JSON.parse(String(requests[0]?.[1]?.body))).toEqual({ input: { kind: 'person', id: 'person-1', limit: 30 } });
  });

  it('sends admin filters and accepts the combined-feed key cursor', async () => {
    const next = { at: historyEvent.at, key: 'history:event-1' };
    const { client, requests } = office([{ result: { events: [{ ...historyEvent, source: 'audit', details: null }], next } }]);
    const result = await createAuditClient(client).search({ actor: 'staff-1', kind: 'person' });
    expect(result.next).toEqual(next);
    expect(result.items[0]).toMatchObject({ source: 'audit', changes: [] });
    expect(requests[0]?.[0]).toBe('/api/crm/operations/audit.search');
    expect(JSON.parse(String(requests[0]?.[1]?.body))).toEqual({ input: { actor: 'staff-1', kind: 'person', limit: 50 } });
  });

  it('rejects malformed event evidence instead of rendering it as trusted history', async () => {
    for (const malformed of [
      { ...historyEvent, actor: null },
      { ...historyEvent, source: 'security-log' },
      { ...historyEvent, at: 'sometime yesterday' },
      { ...historyEvent, at: '2026-02-30T09:30:00.000Z' },
      { ...historyEvent, details: 'not structured evidence' },
      { ...historyEvent, details: { changes: 'not a change list' } },
      { ...historyEvent, details: { changes: [{ field: 'displayName', before: { invalid: undefined } }] } },
    ]) {
      const { client } = office([{ result: { events: [malformed], next: null } }]);
      await expect(createAuditClient(client).recordHistory('person', 'person-1')).rejects.toThrow(/invalid|incomplete/u);
    }
  });

  it('rejects a malformed pagination cursor instead of replaying it to CRM', async () => {
    const { client } = office([{ result: { events: [historyEvent], next: { at: 'not-a-timestamp', id: 'event-1' } } }]);
    await expect(createAuditClient(client).recordHistory('person', 'person-1')).rejects.toThrow(/invalid audit cursor/u);
  });
});

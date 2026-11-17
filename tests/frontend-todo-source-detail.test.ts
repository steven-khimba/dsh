import { describe, expect, it, vi } from 'vitest';
import { loadTodoSourceDetail } from '../apps/frontend/src/adapters/todo-source-detail.js';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';

describe('To-Do linked item resolution', () => {
  it.each([
    { type: 'crm_task', kind: 'task', parentId: 'property-1' },
    { type: 'enquiry', kind: 'enquiry', parentId: 'property-1' },
  ])('loads the exact $kind through its owner', async ({ type, kind, parentId }) => {
    const request = vi.fn().mockResolvedValue({ result: { id: 'target-1', kind, revision: 1, updatedAt: '2026-01-01', data: { title: 'Linked item' } } });
    const result = await loadTodoSourceDetail({ request } as unknown as OfficeClient, { type, id: 'target-1', parentId });
    expect(result.type).toBe('work');
    if (result.type === 'work') expect(result.record.id).toBe('target-1');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe('/api/crm/operations/record.get');
    expect(JSON.parse((request.mock.calls[0]?.[1] as RequestInit).body as string)).toEqual({ input: { kind, id: 'target-1' } });
  });

  it('loads the exact campaign from its owner and rejects a property mismatch', async () => {
    const request = vi.fn().mockResolvedValue({ campaign: { id: 'campaign-1', propertyId: 'property-1', revision: 1, version: 7, content: {} } });
    const client = { request } as unknown as OfficeClient;
    const result = await loadTodoSourceDetail(client, { type: 'marketing', id: 'campaign-1', parentId: 'property-1' });
    expect(result.type === 'marketing' && result.campaign.version).toBe(7);
    expect(request).toHaveBeenCalledWith('/api/estate-agents/campaigns/campaign-1', {});
    const withoutParent = await loadTodoSourceDetail(client, { type: 'marketing', id: 'campaign-1' });
    expect(withoutParent.propertyId).toBe('property-1');
    await expect(loadTodoSourceDetail(client, { type: 'marketing', id: 'campaign-1', parentId: 'other-property' })).rejects.toThrow('different property');
  });

  it('fails explicitly rather than opening a different item', async () => {
    const request = vi.fn().mockResolvedValue({ result: { id: 'other', kind: 'task', revision: 1, updatedAt: '2026-01-01', data: {} } });
    await expect(loadTodoSourceDetail({ request } as unknown as OfficeClient, { type: 'crm_task', id: 'missing', parentId: 'property-1' })).rejects.toThrow('could not be verified');
  });
});

import { describe, expect, it, vi } from 'vitest';
import { todoPropertyIds } from '../apps/frontend/src/features/todo/model.js';
import { resolveTodoMarketingSources } from '../apps/frontend/src/adapters/todo-property-context.js';
import type { TodoClient, TodoTask } from '../apps/frontend/src/adapters/todo-client.js';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';

describe('To-Do property conversation context', () => {
  it('binds a CRM document to its owning property', () => {
    expect(todoPropertyIds({ sources: [{ type: 'file', id: 'doc-1', parentId: 'crm:property-1' }] })).toEqual(['property-1']);
  });
  it('collects distinct CRM properties for selection and ignores private workspace files', () => {
    expect(todoPropertyIds({ sources: [
      { type: 'file', id: 'doc-1', parentId: 'crm:property-1' },
      { type: 'property', id: 'property-1' },
      { type: 'file', id: 'doc-2', parentId: 'crm:property-2' },
      { type: 'file', id: 'workspace-file' },
    ] })).toEqual(['property-1', 'property-2']);
  });
});

describe('To-Do campaign conversation context', () => {
  const task = { id: 'task', revision: 1, sources: [{ type: 'marketing', id: 'campaign' }, { type: 'property', id: 'other-property' }] } as unknown as TodoTask;
  it('resolves the canonical property and retains multiple-property selection', async () => {
    const source = vi.fn().mockResolvedValue(task.sources[0]);
    const request = vi.fn().mockResolvedValue({ campaign: { id: 'campaign', propertyId: 'campaign-property', revision: 1, version: 1, content: {} } });
    const result = await resolveTodoMarketingSources(task, { source } as unknown as TodoClient, { request } as unknown as OfficeClient);
    expect(source).toHaveBeenCalledTimes(2);
    expect(todoPropertyIds({ sources: task.sources.map((item, i) => result.get(i) ?? item) })).toEqual(['campaign-property', 'other-property']);
  });
  it('fails closed if access is revoked after the owner read', async () => {
    const source = vi.fn().mockResolvedValueOnce(task.sources[0]).mockRejectedValueOnce(new Error('Access revoked'));
    const request = vi.fn().mockResolvedValue({ campaign: { id: 'campaign', propertyId: 'campaign-property', revision: 1, version: 1, content: {} } });
    await expect(resolveTodoMarketingSources(task, { source } as unknown as TodoClient, { request } as unknown as OfficeClient)).rejects.toThrow('Access revoked');
  });
  it('rejects a stored parent that does not match the campaign owner', async () => {
    const mismatched = { ...task, sources: [{ type: 'marketing', id: 'campaign', parentId: 'wrong' }] } as TodoTask;
    const source = vi.fn().mockResolvedValue(mismatched.sources[0]);
    const request = vi.fn().mockResolvedValue({ campaign: { id: 'campaign', propertyId: 'campaign-property', revision: 1, version: 1, content: {} } });
    await expect(resolveTodoMarketingSources(mismatched, { source } as unknown as TodoClient, { request } as unknown as OfficeClient)).rejects.toThrow('different property');
  });
});

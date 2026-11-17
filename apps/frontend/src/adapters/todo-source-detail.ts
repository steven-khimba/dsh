import { createPropertyClient, type WorkRecord } from './property-client.js';
import { loadMarketingCampaign, type EstateCampaign } from './marketing-client.js';
import type { OfficeClient } from './office-client.js';
import type { TodoSource } from './todo-client.js';

export type TodoSourceDetail =
  | { readonly type: 'work'; readonly propertyId: string; readonly record: WorkRecord }
  | { readonly type: 'marketing'; readonly propertyId: string; readonly campaign: EstateCampaign };

/** Resolve an already authorised reference through its owner. */
export async function loadTodoSourceDetail(client: OfficeClient, source: TodoSource): Promise<TodoSourceDetail> {
  const parent = typeof source['parentId'] === 'string' ? source['parentId'] : '';
  const propertyId = source.type === 'file' && parent.startsWith('crm:') ? parent.slice(4) : parent;
  if (source.type === 'marketing') {
    const campaign = await loadMarketingCampaign(client, source.id);
    if (!campaign.propertyId || propertyId && campaign.propertyId !== propertyId) throw new Error('The linked campaign belongs to a different property.');
    return { type: 'marketing', propertyId: campaign.propertyId, campaign };
  }
  if (!propertyId) throw new Error('The linked property is unavailable.');
  const kind = source.type === 'crm_task' ? 'task' : source.type === 'enquiry' ? 'enquiry' : undefined;
  if (!kind) throw new Error('This linked item cannot be opened here.');
  const property = createPropertyClient(client);
  const result = await property.mutate('record.get', { kind, id: source.id });
  if (typeof result !== 'object' || result === null || Array.isArray(result)) throw new Error('The linked item could not be found.');
  const value = result as Record<string, unknown>;
  if (value['id'] !== source.id || value['kind'] !== kind || value['archivedAt'] || typeof value['revision'] !== 'number' || typeof value['updatedAt'] !== 'string' || typeof value['data'] !== 'object' || value['data'] === null || Array.isArray(value['data'])) throw new Error('The linked item could not be verified.');
  const record: WorkRecord = { id: source.id, kind, revision: value['revision'], updatedAt: value['updatedAt'], data: value['data'] as Record<string, unknown> };
  return { type: 'work', propertyId, record };
}

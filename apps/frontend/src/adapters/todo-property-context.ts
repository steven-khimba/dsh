import { loadMarketingCampaign } from './marketing-client.js';
import type { OfficeClient } from './office-client.js';
import type { TodoClient, TodoSource, TodoTask } from './todo-client.js';

/** Resolve canonical property identities without treating stored links as authority. */
export async function resolveTodoMarketingSources(task: TodoTask, todo: TodoClient, office: OfficeClient): Promise<Map<number, TodoSource>> {
  const entries = await Promise.all(task.sources.map(async (source, index): Promise<readonly [number, TodoSource] | undefined> => {
    if (source.type !== 'marketing') return undefined;
    const authorised = await todo.source(task, index);
    const campaign = await loadMarketingCampaign(office, authorised.id);
    if (!campaign.propertyId || typeof authorised['parentId'] === 'string' && authorised['parentId'] !== campaign.propertyId) {
      throw new Error('The linked campaign belongs to a different property.');
    }
    await todo.source(task, index);
    return [index, { ...authorised, parentId: campaign.propertyId }] as const;
  }));
  return new Map(entries.filter((entry): entry is readonly [number, TodoSource] => entry !== undefined));
}

import type { TodoChecklistItem, TodoTask } from '../../adapters/todo-client.js';

/** Repair old duplicate identities only in the editable draft, not on read. */
export function editableChecklist(items: readonly TodoChecklistItem[]): TodoChecklistItem[] {
  const reserved = new Set(items.map(item => item.id));
  const seen = new Set<string>();
  return items.map(item => {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      return item;
    }
    let id: string;
    do { id = crypto.randomUUID(); } while (reserved.has(id));
    reserved.add(id);
    seen.add(id);
    return { ...item, id };
  });
}

/** Select only explicit property owners; never infer a property from an address. */
export function todoPropertyIds(task: Pick<TodoTask, 'sources'>): string[] {
  return [...new Set(task.sources.flatMap(source => {
    if (source.type === 'property') return [source.id];
    if (['crm_task', 'enquiry', 'marketing'].includes(source.type) && typeof source['parentId'] === 'string') return [source['parentId']];
    if (source.type === 'file' && typeof source['parentId'] === 'string' && source['parentId'].startsWith('crm:')) return [source['parentId'].slice(4)];
    return [];
  }))];
}

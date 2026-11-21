import type { WorkspaceStore } from './workspace-store.js';

export type TodoRecords = Parameters<Parameters<WorkspaceStore['todoTransaction']>[0]>[0];

const todoRecordPageSize = 100;
const maximumTasks = 10000;
const maximumActiveTasks = 2000;

/** Visit ordered records without materialising an entire private domain. */
export function visitTodoRecords(
  records: TodoRecords,
  prefix: string,
  visit: (row: { key: string; value: string }) => boolean,
): void {
  let after = '';
  while (true) {
    const page = records.listPage(prefix, after, todoRecordPageSize);
    if (page.length === 0) return;
    for (const row of page) if (!visit(row)) return;
    after = page[page.length - 1]!.key;
    if (page.length < todoRecordPageSize) return;
  }
}

/** Enforce task limits without retaining every task payload and parsed copy. */
export function todoTaskCapacityReached(records: TodoRecords): boolean {
  if (records.count('task:') >= maximumTasks) return true;
  let active = 0;
  visitTodoRecords(records, 'task:', row => {
    const task = JSON.parse(row.value) as { archived: boolean };
    if (!task.archived) active += 1;
    return active < maximumActiveTasks;
  });
  return active >= maximumActiveTasks;
}

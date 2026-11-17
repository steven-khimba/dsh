export interface TodoLaunchReceipt { requestId: string; sessionId: string; expectedRevision: number; propertyId?: string; savedAt: number }

export function clearTodoLaunchReceipts(userId: string): void {
  const prefix = `dsh.todo.launch.${encodeURIComponent(userId)}.`;
  try {
    for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
      const key = sessionStorage.key(index);
      if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
    }
  } catch { /* Storage can be disabled. */ }
}

/** Private, tab-scoped launch IDs survive reload without persisting task content. */
export function createTodoLaunchReceipts(userId: string, organisationId: string | null) {
  const prefix = `dsh.todo.launch.${encodeURIComponent(userId)}.${encodeURIComponent(organisationId ?? '')}.`;
  const memory = new Map<string, TodoLaunchReceipt>();
  const key = (taskId: string) => `${prefix}${encodeURIComponent(taskId)}`;
  return {
    get(taskId: string): TodoLaunchReceipt | undefined {
      const cached = memory.get(taskId);
      if (cached) return cached;
      try {
        const raw = sessionStorage.getItem(key(taskId));
        if (!raw) return undefined;
        const value = JSON.parse(raw) as Partial<TodoLaunchReceipt>;
        if (typeof value.requestId !== 'string' || typeof value.sessionId !== 'string' || typeof value.expectedRevision !== 'number'
          || typeof value.savedAt !== 'number' || Date.now() - value.savedAt > 24 * 60 * 60 * 1000
          || value.propertyId !== undefined && typeof value.propertyId !== 'string') return undefined;
        const receipt: TodoLaunchReceipt = { requestId: value.requestId, sessionId: value.sessionId, expectedRevision: value.expectedRevision, savedAt: value.savedAt, ...(value.propertyId ? { propertyId: value.propertyId } : {}) };
        memory.set(taskId, receipt);
        return receipt;
      } catch { return undefined; }
    },
    put(taskId: string, value: TodoLaunchReceipt): void {
      memory.set(taskId, value);
      try { sessionStorage.setItem(key(taskId), JSON.stringify(value)); } catch { /* Memory remains valid until the page closes. */ }
    },
    remove(taskId: string): void {
      memory.delete(taskId);
      try { sessionStorage.removeItem(key(taskId)); } catch { /* Storage can be disabled. */ }
    },
  };
}

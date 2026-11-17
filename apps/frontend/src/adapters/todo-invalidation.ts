/** Local notification and a narrow, host-installed cross-panel forwarding hook. */
const listeners = new Set<() => void>();
let forward: (() => void) | undefined;

export function subscribeTodoInvalidation(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function receiveTodoInvalidation(): void {
  for (const listener of listeners) listener();
}

export function notifyTodoChanged(): void {
  receiveTodoInvalidation();
  forward?.();
}

export function installTodoInvalidationForwarder(sender: () => void): () => void {
  forward = sender;
  return () => { if (forward === sender) forward = undefined; };
}

/** A retry can reuse an existing draft only if it is exactly the prepared prompt. */
export function todoDraftAccepted(result: 'applied' | 'preserved' | 'blocked', state: { readonly draft?: unknown; readonly phase?: unknown; readonly attachmentIds?: unknown } | undefined, prompt: string): boolean {
  return result === 'applied' || result === 'preserved' && state?.draft === prompt && state.phase === 'plain'
    && Array.isArray(state.attachmentIds) && state.attachmentIds.length === 0;
}

/** Bound the lifetime of an abandoned native session reservation. */
export function todoReservationLease(expire: () => void, timeoutMs = 2 * 60_000): { refresh(): void; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    refresh() { if (timer !== undefined) clearTimeout(timer); timer = setTimeout(expire, timeoutMs); },
    cancel() { if (timer !== undefined) clearTimeout(timer); timer = undefined; },
  };
}

/**
 * Materialise a prepared To-Do reservation only when the owner is ready to
 * commit its draft. `markDurable` deliberately runs before the create call:
 * a lost response is not proof that the Host failed to persist the Session.
 */
export async function acquireReservedTodoSession(input: {
  readonly sessionId: string;
  readonly exists: () => boolean;
  readonly refresh: () => Promise<void>;
  readonly create: () => Promise<string>;
  readonly retain: () => { readonly ready: Promise<unknown>; release(): void };
  readonly checkpoint: () => void;
  readonly markDurable: () => void;
}): Promise<{ release(): void }> {
  input.checkpoint();
  if (!input.exists()) {
    await input.refresh();
    input.checkpoint();
  }
  if (!input.exists()) {
    // The remote create can commit even if its acknowledgement is lost.
    input.markDurable();
    const created = await input.create();
    input.checkpoint();
    if (created !== input.sessionId) throw new Error('The conversation could not be created.');
  } else input.markDurable();

  let reference: ReturnType<typeof input.retain> | undefined;
  try {
    reference = input.retain();
    await reference.ready;
    input.checkpoint();
    return reference;
  } catch (error) {
    reference?.release();
    throw error;
  }
}

/** Retire a reservation only after the matching session has been opened. */
export function openReservedTodoSession<T extends { readonly sessionId: string; release?: () => void }>(requests: Map<string, T>, requestId: string, sessionId: string, open: (id: string) => void): boolean {
  const pending = requests.get(requestId);
  if (pending?.sessionId !== sessionId) return false;
  open(sessionId);
  requests.delete(requestId);
  pending.release?.();
  return true;
}

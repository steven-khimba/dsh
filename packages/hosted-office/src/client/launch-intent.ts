interface LaunchIntent {
  sessionId?: string;
  intent?: 'new' | 'schedule';
  prompt?: string;
}

interface AppliedLaunchReceipt {
  receipt: string;
  appliedAt: number;
}

export interface LaunchReceiptStore {
  has(receipt: string): boolean;
  mark(receipt: string): void;
  remove(receipt: string): void;
}

const RECEIPT_STORAGE_KEY = 'dsh-office.applied-launch-receipts.v1';
const MAX_RECEIPTS = 16;
const RECEIPT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function validReceipt(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8 && value.length <= 256;
}

/**
 * Remember only opaque launch receipts, never prompts or session identifiers.
 * The bounded record lets another tab or a later reload retry acknowledgement
 * without applying an already-prepared draft again.
 */
type ReceiptStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function createLaunchReceiptStore(storage?: ReceiptStorage | readonly ReceiptStorage[], clock = Date.now): LaunchReceiptStore {
  let memory: AppliedLaunchReceipt[] = [];
  const storages = storage === undefined ? [] : Array.isArray(storage) ? storage : [storage as ReceiptStorage];

  const normalize = (value: unknown): AppliedLaunchReceipt[] => {
    if (!Array.isArray(value)) return [];
    const cutoff = clock() - RECEIPT_MAX_AGE_MS;
    const valid = value.filter((item): item is AppliedLaunchReceipt => {
      if (typeof item !== 'object' || item === null) return false;
      const candidate = item as Partial<AppliedLaunchReceipt>;
      return validReceipt(candidate.receipt) && typeof candidate.appliedAt === 'number'
        && candidate.appliedAt >= cutoff && candidate.appliedAt <= clock() + 60_000;
    }).sort((a, b) => a.appliedAt - b.appliedAt);
    const newest = new Map<string, AppliedLaunchReceipt>();
    for (const item of valid) newest.set(item.receipt, item);
    return [...newest.values()].slice(-MAX_RECEIPTS);
  };

  const read = (): AppliedLaunchReceipt[] => {
    const combined: AppliedLaunchReceipt[] = [...memory];
    for (const candidate of storages) {
      try {
        const raw = candidate.getItem(RECEIPT_STORAGE_KEY);
        if (raw !== null) combined.push(...normalize(JSON.parse(raw)));
      } catch {
        // Continue through the remaining browser stores.
      }
    }
    return normalize(combined);
  };

  const write = (value: AppliedLaunchReceipt[]) => {
    const next = normalize(value);
    memory = next;
    const encoded = JSON.stringify(next);
    for (const candidate of storages) {
      try { candidate.setItem(RECEIPT_STORAGE_KEY, encoded); }
      catch { /* Try the next store; memory remains useful for this page lifetime. */ }
    }
  };

  return {
    has(receipt) {
      return validReceipt(receipt) && read().some(item => item.receipt === receipt);
    },
    mark(receipt) {
      if (!validReceipt(receipt)) return;
      write([...read().filter(item => item.receipt !== receipt), { receipt, appliedAt: clock() }]);
    },
    remove(receipt) {
      if (!validReceipt(receipt)) return;
      write(read().filter(item => item.receipt !== receipt));
    },
  };
}

function browserReceiptStorages(): Storage[] {
  const browser = globalThis as typeof globalThis & { localStorage?: Storage; sessionStorage?: Storage };
  const storages: Storage[] = [];
  for (const candidate of [() => browser.localStorage, () => browser.sessionStorage]) {
    try {
      const storage = candidate();
      if (storage !== undefined) {
        storage.getItem(RECEIPT_STORAGE_KEY);
        storages.push(storage);
      }
    } catch {
      // Some privacy modes expose the property but block access to it.
    }
  }
  return storages;
}

const launchReceiptStore = createLaunchReceiptStore(browserReceiptStorages());

export interface SnapshotStore<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

interface LaunchSession {
  updatedAt: number;
  retainedBy?: Record<string, number | undefined>;
}

interface LaunchWorkspace {
  workspaceId: string;
  sessionIds: readonly string[];
  createdAt: string;
}

export interface LaunchContext {
  layout: { selectPanel(id: string): void };
  sessions: {
    list: SnapshotStore<{ phase: string; byId: Record<string, LaunchSession | undefined> }>;
    refresh(): Promise<void>;
    binding(id: string): unknown;
  };
  workspaces: {
    list: SnapshotStore<{ phase: string; items: readonly LaunchWorkspace[] }>;
  };
  uiWorkspace: {
    openSession(id: string): void;
    openWorkspace(id: string, beforeOpen: (sessionId: string) => void): Promise<void>;
  };
  conversation: {
    input: {
      requestDraftInitialization(binding: unknown, options: { prompt: string; whenDraftExists: 'replace' }): 'applied' | 'preserved' | 'blocked';
    };
  };
}

async function waitFor<T>(store: SnapshotStore<T>, ready: (value: T) => boolean, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (ready(store.getSnapshot())) return;
  let cleanup: (() => void) | undefined;
  await new Promise<void>(resolve => {
    const check = () => {
      if (signal.aborted || ready(store.getSnapshot())) resolve();
    };
    const unsubscribe = store.subscribe(check);
    signal.addEventListener('abort', check, { once: true });
    check();
    // Dispose after the promise settles, including for stores that notify on subscribe.
    cleanup = () => {
      unsubscribe();
      signal.removeEventListener('abort', check);
    };
  }).finally(() => cleanup?.());
  signal.throwIfAborted();
}

function selectWorkspace(workspaces: readonly LaunchWorkspace[], sessions: Record<string, LaunchSession | undefined>): LaunchWorkspace | undefined {
  let recent: LaunchWorkspace | undefined;
  let latest = -Infinity;
  for (const workspace of workspaces) {
    let lastSession = -Infinity;
    for (const id of workspace.sessionIds) {
      const session = sessions[id];
      if (session?.retainedBy?.mainView) return workspace;
      if (session) lastSession = Math.max(lastSession, session.updatedAt);
    }
    const updated = lastSession === -Infinity ? Date.parse(workspace.createdAt) : lastSession;
    if (!recent || updated > latest) {
      recent = workspace;
      latest = updated;
    }
  }
  return recent;
}

async function applyLaunchIntent(ctx: LaunchContext, intent: LaunchIntent, signal: AbortSignal): Promise<void> {
  if (intent.intent === 'schedule') {
    ctx.layout.selectPanel('schedules');
    return;
  }

  await waitFor(ctx.sessions.list, state => state.phase === 'ready', signal);
  if (intent.sessionId) {
    if (!ctx.sessions.list.getSnapshot().byId[intent.sessionId]) await ctx.sessions.refresh();
    signal.throwIfAborted();
    if (!ctx.sessions.list.getSnapshot().byId[intent.sessionId]) throw new Error('The saved conversation is unavailable.');
    ctx.uiWorkspace.openSession(intent.sessionId);
    return;
  }

  if (intent.intent !== 'new') throw new Error('Unknown launch destination.');
  await waitFor(ctx.workspaces.list, state => state.phase === 'ready' && state.items.length > 0, signal);
  const workspace = selectWorkspace(ctx.workspaces.list.getSnapshot().items, ctx.sessions.list.getSnapshot().byId);
  if (!workspace) throw new Error('No workspace is available for the new task.');
  const prompt = intent.prompt?.trim();
  let opened = false;
  await ctx.uiWorkspace.openWorkspace(workspace.workspaceId, sessionId => {
    signal.throwIfAborted();
    if (prompt) {
      const binding = ctx.sessions.binding(sessionId);
      if (!binding || ctx.conversation.input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'replace' }) !== 'applied') {
        throw new Error('Could not prepare the launch draft.');
      }
    }
    opened = true;
  });
  if (!opened) throw new Error('The launch was superseded by another navigation.');
}

export async function restoreLaunchIntent(
  ctx: LaunchContext,
  signal: AbortSignal,
  receipts: LaunchReceiptStore = launchReceiptStore,
): Promise<void> {
  const request = { credentials: 'same-origin', signal } as const;
  const response = await fetch('/office-launch-intent', { ...request, method: 'POST' });
  if (!response.ok) throw new Error('Could not retrieve the workspace launch.');
  const { intent, receipt } = await response.json() as { intent: LaunchIntent | null; receipt?: string };
  if (!intent || !receipt) return;

  if (!receipts.has(receipt)) {
    signal.throwIfAborted();
    await applyLaunchIntent(ctx, intent, signal);
    // Persist before acknowledgement: a lost response can then be retried
    // without creating another draft or reopening a completed destination.
    receipts.mark(receipt);
  }
  const acknowledged = await fetch('/office-launch-intent', {
    ...request,
    method: 'DELETE',
    headers: { 'x-office-launch-receipt': receipt },
  });
  if (!acknowledged.ok) throw new Error('Could not acknowledge the workspace launch.');
  receipts.remove(receipt);
}

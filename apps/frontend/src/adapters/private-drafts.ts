const databaseName = 'dsh-office-private-drafts-v1';
const maxAge = 30 * 24 * 60 * 60 * 1000;

export interface DraftIdentity { userId: string; organisationId: string }
export type DraftKind = 'property-create' | 'property-details' | 'property-facts' | 'property-assistant' | 'marketing' | 'brand' | 'transcript' | 'schedule' | 'chat';
export type DraftBase = string | number | null;
export interface RemoteDraft {
  data: Record<string, unknown>;
  baseRevision: DraftBase;
  revision: string;
}
export interface DraftSnapshot extends Omit<RemoteDraft, 'revision'> {
  revision: string | null;
  writeId: string;
  dirty: boolean;
}
export type DraftStatus = {
  state: 'editing' | 'local' | 'saved' | 'unavailable' | 'conflict' | 'deleted' | 'empty';
  current?: RemoteDraft | null;
};
export interface DraftRequestOptions {
  organisationId?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}
export interface DraftStorage {
  get(key: string[]): Promise<unknown>;
  put(key: string[], value: unknown): Promise<unknown>;
  remove(key: string[]): Promise<unknown>;
}
export interface DraftController {
  restore(): Promise<DraftSnapshot | null>;
  change(data: Record<string, unknown>, baseRevision?: DraftBase): void;
  flush(): Promise<DraftSnapshot | null>;
  snapshot(): DraftSnapshot | null;
  resolveConflict(current: RemoteDraft | null | undefined, data: Record<string, unknown>, baseRevision?: DraftBase): void;
  committed(snapshot: DraftSnapshot | null): Promise<void>;
  discard(): Promise<void>;
  dispose(): void;
}

interface DraftEntry {
  readonly data: Record<string, unknown>;
  readonly baseRevision: DraftBase;
  readonly writeId: string;
  readonly dirty: boolean;
}

interface PendingRemoval {
  readonly writeId: string;
  readonly revision: string | null;
}

interface StoredDraft {
  readonly entry: DraftEntry | null;
  readonly pending: DraftEntry | null;
  readonly pendingRemoval: PendingRemoval | null;
  readonly revision: string | null;
  readonly savedAt: number;
}

interface ActiveController extends DraftIdentity { forget(): void }
interface ClearDraftIdentity { readonly userId: string; readonly organisationId?: string }
interface OnlineTarget {
  addEventListener(type: 'online', listener: EventListener): void;
  removeEventListener(type: 'online', listener: EventListener): void;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const isDraftBase = (value: unknown): value is DraftBase =>
  value === null || typeof value === 'string' || typeof value === 'number';
const isDraftEntry = (value: unknown): value is DraftEntry => {
  const item = record(value);
  return item !== undefined && record(item['data']) !== undefined && isDraftBase(item['baseRevision'])
    && typeof item['writeId'] === 'string' && typeof item['dirty'] === 'boolean';
};
const isRemoteDraft = (value: unknown): value is RemoteDraft => {
  const item = record(value);
  return item !== undefined && record(item['data']) !== undefined && isDraftBase(item['baseRevision'])
    && typeof item['revision'] === 'string';
};
const storedDraft = (value: unknown): StoredDraft | undefined => {
  const item = record(value);
  if (item === undefined || !(item['entry'] == null || isDraftEntry(item['entry']))
    || !(item['pending'] == null || isDraftEntry(item['pending']))
    || !(item['pendingRemoval'] == null || isPendingRemoval(item['pendingRemoval']))
    || !(item['revision'] == null || typeof item['revision'] === 'string')
    || typeof item['savedAt'] !== 'number') return undefined;
  return {
    entry: item['entry'] ?? null, pending: item['pending'] ?? null,
    pendingRemoval: item['pendingRemoval'] ?? null, revision: item['revision'] ?? null,
    savedAt: item['savedAt'],
  };
};
const isPendingRemoval = (value: unknown): value is PendingRemoval => {
  const item = record(value);
  return item !== undefined && typeof item['writeId'] === 'string'
    && (item['revision'] === null || typeof item['revision'] === 'string');
};
const errorField = (error: unknown, key: string): unknown => record(error)?.[key];
const isMissing = (error: unknown): boolean => errorField(error, 'status') === 404;
const isDenied = (error: unknown): boolean => errorField(error, 'status') === 403;
const isConflict = (error: unknown): boolean => errorField(error, 'code') === 'draft_conflict';
const conflictCurrent = (error: unknown): RemoteDraft | null => {
  const current = errorField(error, 'current');
  return isRemoteDraft(current) ? current : null;
};
const responseDraft = (value: unknown): RemoteDraft => {
  const draft = record(value)?.['draft'];
  if (!isRemoteDraft(draft)) throw new Error('The private draft service returned an invalid draft.');
  return draft;
};
const clearIdentity = (value: unknown): ClearDraftIdentity | undefined => {
  const item = record(value);
  if (item === undefined || typeof item['userId'] !== 'string'
    || !(item['organisationId'] === undefined || typeof item['organisationId'] === 'string')) return undefined;
  return item['organisationId'] === undefined
    ? { userId: item['userId'] }
    : { userId: item['userId'], organisationId: item['organisationId'] };
};
const isOnlineTarget = (value: unknown): value is OnlineTarget => {
  const item = record(value);
  return item !== undefined && typeof item['addEventListener'] === 'function'
    && typeof item['removeEventListener'] === 'function';
};

let dbPromise: Promise<IDBDatabase> | undefined;
let replica: string | undefined;
const activeControllers = new Set<ActiveController>();
let invalidations: BroadcastChannel | undefined;
const incompatibleDatabase = 'Private draft storage is incompatible. Clear this site\'s stored data and try again.';

function invalidationChannel(): BroadcastChannel | undefined {
  if (invalidations !== undefined || typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return invalidations;
  try {
    invalidations = new BroadcastChannel('dsh-office-private-drafts-signout');
  } catch {
    return undefined;
  }
  invalidations.onmessage = (event: MessageEvent<unknown>) => {
    const identity = clearIdentity(event.data);
    if (identity !== undefined) forgetLocalDrafts(identity).catch(() => {});
  };
  return invalidations;
}

function getReplica(): string {
  if (replica !== undefined) return replica;
  try {
    replica = sessionStorage.getItem(databaseName) || crypto.randomUUID();
    sessionStorage.setItem(databaseName, replica);
  } catch {
    replica = crypto.randomUUID();
  }
  return replica;
}

function database(): Promise<IDBDatabase> {
  if (dbPromise !== undefined) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolvePromise, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = (event) => {
      if (event.oldVersion !== 0) {
        request.transaction?.abort();
        reject(new Error(incompatibleDatabase));
        return;
      }
      request.result.createObjectStore('drafts');
    };
    request.onsuccess = () => {
      const current = request.result.objectStoreNames.length === 1
        && request.result.objectStoreNames.contains('drafts');
      if (current) {
        const store = request.result.transaction('drafts', 'readonly').objectStore('drafts');
        if (store.keyPath === null && !store.autoIncrement && store.indexNames.length === 0) {
          resolvePromise(request.result);
          return;
        }
      }
      request.result.close();
      reject(new Error(incompatibleDatabase));
    };
    request.onerror = () => {
      reject(request.error?.name === 'VersionError'
        ? new Error(incompatibleDatabase)
        : request.error ?? new Error('Private draft storage failed to open.'));
    };
    request.onblocked = () => { reject(new Error('Private draft storage is blocked.')); };
  }).catch((error: unknown) => {
    dbPromise = undefined;
    throw error instanceof Error ? error : new Error('Private draft storage failed to open.', { cause: error });
  });
  return dbPromise;
}

async function transact<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database();
  return new Promise<T>((resolvePromise, reject) => {
    const transaction = db.transaction('drafts', mode);
    const request = operation(transaction.objectStore('drafts'));
    transaction.oncomplete = () => { resolvePromise(request.result); };
    transaction.onabort = () => { reject(transaction.error ?? new Error('Private draft transaction was aborted.')); };
  });
}

async function recoverLocalReplica(key: string[]): Promise<StoredDraft | undefined> {
  const db = await database();
  return new Promise<StoredDraft | undefined>((resolvePromise, reject) => {
    const transaction = db.transaction('drafts', 'readwrite');
    const store = transaction.objectStore('drafts');
    const prefix = key.slice(0, 3);
    const range = IDBKeyRange.bound(prefix, [...prefix, []]);
    const current = store.get(key);
    let latest: StoredDraft | undefined;
    let latestKey: IDBValidKey | undefined;
    current.onsuccess = () => {
      latest = storedDraft(current.result);
      if (latest !== undefined) return;
      const cursor = store.openCursor(range);
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (item !== null) {
          const candidate = storedDraft(item.value);
          if (candidate !== undefined && (candidate.entry?.dirty === true || candidate.pendingRemoval !== null)
            && candidate.savedAt > Date.now() - maxAge
            && (latest === undefined || candidate.savedAt > latest.savedAt)) {
            latest = candidate;
            latestKey = item.primaryKey;
          }
          item.continue();
        } else if (latest !== undefined && latestKey !== undefined) {
          store.delete(latestKey);
          store.put(latest, key);
        }
      };
    };
    transaction.oncomplete = () => { resolvePromise(latest); };
    transaction.onabort = () => { reject(transaction.error ?? new Error('Private draft recovery was aborted.')); };
  });
}

const localStorageAdapter: DraftStorage = {
  get: async key => {
    const value: unknown = await transact<unknown>('readonly', store => store.get(key) as IDBRequest<unknown>);
    return value ?? await recoverLocalReplica(key);
  },
  put: (key, value) => transact('readwrite', store => store.put(value, key)),
  remove: key => transact('readwrite', store => store.delete(key)),
};

export async function clearLocalDrafts(identity: ClearDraftIdentity): Promise<void> {
  const validIdentity = clearIdentity(identity);
  if (validIdentity === undefined || !validIdentity.userId) return;
  invalidationChannel()?.postMessage(validIdentity);
  await forgetLocalDrafts(validIdentity);
}

async function forgetLocalDrafts({ userId, organisationId }: ClearDraftIdentity): Promise<void> {
  for (const controller of activeControllers) {
    if (controller.userId === userId && (!organisationId || controller.organisationId === organisationId)) controller.forget();
  }
  try {
    const range = organisationId
      ? IDBKeyRange.bound([userId, organisationId], [userId, organisationId, []])
      : IDBKeyRange.bound([userId], [userId, []]);
    await transact('readwrite', store => store.delete(range));
  } catch {
    // The browser may have disabled private storage.
  }
}

export function clearNativeComposerDrafts(): void {
  // Harness uses a separate store for native editor content and view preferences.
  // Remove text on sign-out while retaining the user's view preferences.
  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key?.startsWith('dsh.conversation.') !== true) continue;
      try {
        const raw = localStorage.getItem(key);
        const value = record(raw === null ? null : JSON.parse(raw));
        if (value === undefined || !Object.hasOwn(value, 'draft')) continue;
        delete value['draft'];
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // The browser may restrict access to storage.
  }
}

export async function localDraftIds({ userId, organisationId }: DraftIdentity): Promise<string[]> {
  try {
    const range = IDBKeyRange.bound([userId, organisationId], [userId, organisationId, []]);
    const keys = await transact('readonly', store => store.getAllKeys(range));
    const ids = keys.flatMap(key => Array.isArray(key) && typeof key[2] === 'string' ? [key[2]] : []);
    return [...new Set(ids)];
  } catch {
    return [];
  }
}

export async function purgeExpiredLocalDrafts(): Promise<void> {
  try {
    const db = await database();
    await new Promise<void>((resolvePromise, reject) => {
      const transaction = db.transaction('drafts', 'readwrite');
      const cursor = transaction.objectStore('drafts').openCursor();
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (item === null) return;
        const candidate = storedDraft(item.value);
        if (candidate === undefined || !candidate.savedAt || Date.now() - candidate.savedAt >= maxAge) item.delete();
        item.continue();
      };
      transaction.oncomplete = () => { resolvePromise(); };
      transaction.onabort = () => { reject(transaction.error ?? new Error('Private draft expiry cleanup was aborted.')); };
    });
  } catch (error) {
    if (error instanceof Error && error.message === incompatibleDatabase) throw error;
    // Recovery is optional when browser storage is blocked.
  }
}

/** Each editor is bound to one authenticated identity for its entire lifetime. */
export function createDraftController({
  request, identity, id, kind, resourceId = null, baseRevision = null, onStatus = () => {},
  endpoint = '/api/drafts', storage = localStorageAdapter,
}: {
  request: (path: string, options: DraftRequestOptions) => Promise<unknown>;
  identity: DraftIdentity;
  id: string;
  kind: DraftKind;
  resourceId?: string | null;
  baseRevision?: DraftBase;
  onStatus?: (value: DraftStatus) => void;
  endpoint?: string;
  storage?: DraftStorage;
}): DraftController {
  if (!identity.userId || !identity.organisationId) throw new Error('A signed-in organisation is required for private drafts.');
  const path = `${endpoint}/${encodeURIComponent(id)}`;
  const key = [identity.userId, identity.organisationId, id, getReplica()];
  const { organisationId } = identity;

  let entry: DraftEntry | null = null;
  let revision: string | null = null;
  let pending: DraftEntry | null = null;
  let pendingRemoval: PendingRemoval | null = null;
  let conflicted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let retired = false;
  let forgotten = false;
  let locallySavedWriteId: string | null = null;
  let storageWrites: Promise<boolean> = Promise.resolve(true);
  let remoteWrites: Promise<void> = Promise.resolve();
  let restoreTask: Promise<DraftSnapshot | null> | undefined;
  const isDisposed = (): boolean => disposed || retired;
  const currentEntry = (): DraftEntry | null => entry;
  const isDeletedConversation = (error: unknown): boolean => kind === 'chat'
    && errorField(error, 'status') === 410 && errorField(error, 'code') === 'conversation_deleted';

  const status = (state: DraftStatus['state'], current?: RemoteDraft | null): void => {
    if (!disposed) onStatus(current === undefined ? { state } : { state, current });
  };
  const view = (): DraftSnapshot | null => entry === null ? null : { ...entry, revision };
  const saveLocal = (): Promise<boolean> => {
    const value: StoredDraft | null = entry !== null || pendingRemoval !== null
      ? { entry, pending, pendingRemoval, revision, savedAt: Date.now() }
      : null;
    storageWrites = storageWrites.then(async () => {
      try {
        if (forgotten) return false;
        if (value !== null) await storage.put(key, value);
        else await storage.remove(key);
        locallySavedWriteId = value?.entry?.writeId ?? null;
        return true;
      } catch {
        return false;
      }
    });
    return storageWrites;
  };

  const readRemote = async (): Promise<RemoteDraft | null> => {
    try {
      return responseDraft(await request(path, { organisationId }));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };

  const clearTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const schedule = (): void => {
    clearTimer();
    if (!isDisposed() && !conflicted) timer = setTimeout(() => { flush().catch(() => {}); }, 1000);
  };

  async function retireDeletedConversation(): Promise<void> {
    retired = true;
    clearTimer();
    entry = null;
    pending = null;
    pendingRemoval = null;
    revision = null;
    // Queue removal after every already captured local write. Keep the
    // sign-out listener registered until the queued storage work finishes.
    const removal = saveLocal();
    try { status('deleted'); }
    finally {
      await removal;
      dispose();
    }
  }

  function restore(): Promise<DraftSnapshot | null> {
    if (restoreTask !== undefined) return restoreTask;
    restoreTask = (async () => {
      let stored: StoredDraft | undefined;
      try {
        stored = storedDraft(await storage.get(key));
        if (stored !== undefined && Date.now() - stored.savedAt >= maxAge) {
          await storage.remove(key);
          stored = undefined;
        }
      } catch {
        // The server copy may still be available.
      }
      if (isDisposed()) return null;
      if (stored?.entry?.writeId !== undefined) locallySavedWriteId = stored.entry.writeId;
      // A change made before restore completed always takes precedence.
      const enteredWhileLoading = entry !== null;
      if (stored !== undefined) {
        pendingRemoval = stored.pendingRemoval;
        if (!enteredWhileLoading) {
          entry = stored.entry;
          pending = stored.pending;
          revision = stored.revision;
        }
      }
      try {
        const remote = await readRemote();
        if (isDisposed()) return null;
        if (pendingRemoval !== null) {
          if (remote !== null && (remote.revision === pendingRemoval.writeId || remote.revision === pendingRemoval.revision)) {
            revision = remote.revision;
            await saveLocal();
            schedule();
            return enteredWhileLoading ? null : view();
          }
          // A lost DELETE acknowledgement may mean the old version is already gone.
          // A newer version is a separate draft and must remain available.
          pendingRemoval = null;
          if (remote === null) revision = null;
        }
        if (remote !== null && pending !== null && remote.revision === pending.writeId) {
          revision = remote.revision;
          pending = null;
        }
        if (entry === null || !entry.dirty) {
          revision = remote?.revision ?? null;
          entry = remote === null ? null : {
            data: remote.data, baseRevision: remote.baseRevision, writeId: remote.revision, dirty: false,
          };
        } else if (revision !== (remote?.revision ?? null)) {
          conflicted = true;
          status('conflict', remote);
        }
        await saveLocal();
        if (!conflicted && entry !== null) {
          if (entry.writeId === revision) {
            entry = { ...entry, dirty: false };
            status('saved');
          } else {
            status(entry.writeId === locallySavedWriteId ? 'local' : 'unavailable');
            schedule();
          }
        }
        return enteredWhileLoading ? null : view();
      } catch (error) {
        if (isDeletedConversation(error)) {
          await retireDeletedConversation();
          return null;
        }
        if (isDisposed()) return null;
        if (isDenied(error)) {
          entry = null;
          pending = null;
          pendingRemoval = null;
          await saveLocal();
          status('unavailable');
          return null;
        }
        status(entry?.writeId !== undefined && entry.writeId === locallySavedWriteId ? 'local' : 'unavailable');
        return enteredWhileLoading ? null : view();
      }
    })();
    return restoreTask;
  }

  function change(data: Record<string, unknown>, nextBaseRevision: DraftBase = baseRevision): void {
    if (isDisposed()) return;
    if (entry !== null && entry.baseRevision === nextBaseRevision && JSON.stringify(entry.data) === JSON.stringify(data)) return;
    entry = { data, baseRevision: nextBaseRevision, writeId: crypto.randomUUID(), dirty: true };
    if (!conflicted) status('editing');
    const changedWriteId = entry.writeId;
    saveLocal().then(available => {
      if (!conflicted && entry?.dirty === true && entry.writeId === changedWriteId) status(available ? 'local' : 'unavailable');
    }, () => {}).catch(() => {});
    restore().catch(() => {});
    schedule();
  }

  function flush(): Promise<DraftSnapshot | null> {
    clearTimer();
    const work = remoteWrites.then(async () => {
      await restore();
      if (isDisposed() || conflicted) return view();
      if (pendingRemoval !== null && !await retryRemoval()) return view();
      while (entry?.dirty === true) {
        const sent = pending ?? entry;
        pending = sent;
        const persisted = await saveLocal();
        if (isDisposed()) break;
        try {
          const remote = responseDraft(await request(path, {
            organisationId, method: 'PUT', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              kind, resourceId, revision, baseRevision: sent.baseRevision, writeId: sent.writeId, data: sent.data,
            }),
          }));
          revision = remote.revision;
          pending = null;
          const activeEntry = currentEntry();
          if (activeEntry?.writeId === sent.writeId) entry = { ...activeEntry, dirty: false };
          await saveLocal();
          const savedEntry = currentEntry();
          if (savedEntry !== null && !savedEntry.dirty) status('saved');
        } catch (error) {
          if (isDeletedConversation(error)) {
            await retireDeletedConversation();
          } else if (isConflict(error)) {
            conflicted = true;
            status('conflict', conflictCurrent(error));
          } else if (isDenied(error)) {
            pending = null;
            entry = null;
            await saveLocal();
            status('unavailable');
          } else {
            status(persisted && currentEntry()?.writeId === locallySavedWriteId ? 'local' : 'unavailable');
          }
          break;
        }
        if (isDisposed()) break;
      }
      return view();
    });
    remoteWrites = work.then(() => undefined, () => undefined);
    return work;
  }

  function resolveConflict(
    current: RemoteDraft | null | undefined,
    data: Record<string, unknown>,
    nextBaseRevision: DraftBase = baseRevision,
  ): void {
    if (isDisposed()) return;
    conflicted = false;
    revision = current?.revision ?? null;
    pending = null;
    // Allocate a new write identity even when the user chooses the same text.
    entry = null;
    change(data, nextBaseRevision);
  }

  // Once the document was actually saved or sent, hide its consumed draft even
  // if the cleanup request fails. Only the consumed version can be deleted.
  async function retryRemoval(): Promise<boolean> {
    const removal = pendingRemoval;
    if (removal === null) return true;
    let changedRemotely: RemoteDraft | null | undefined;
    try {
      const expectedRevisions = [removal.writeId, removal.revision]
        .filter((value): value is string => typeof value === 'string' && value.length > 0);
      for (const expected of new Set(expectedRevisions)) {
        try {
          await request(path, { organisationId, method: 'DELETE', headers: { 'if-match': expected } });
          break;
        } catch (error) {
          if (isMissing(error) || isDenied(error)) break;
          if (!isConflict(error)) throw error;
          const current = conflictCurrent(error);
          if (current?.revision === removal.revision && expected !== removal.revision) continue;
          changedRemotely = current;
          break;
        }
      }
    } catch (error) {
      if (isDeletedConversation(error)) {
        await retireDeletedConversation();
        return false;
      }
      status(entry?.writeId !== undefined && entry.writeId === locallySavedWriteId ? 'local' : 'unavailable');
      return false;
    }
    pendingRemoval = null;
    revision = null;
    await saveLocal();
    if (changedRemotely && entry?.dirty === true) {
      conflicted = true;
      status('conflict', changedRemotely);
      return false;
    }
    if (entry === null) status('empty');
    return true;
  }

  function remove(snapshot: DraftSnapshot | null): Promise<void> {
    if (snapshot === null) return Promise.resolve();
    clearTimer();
    const work = remoteWrites.then(async () => {
      await restore();
      if (entry?.writeId !== snapshot.writeId) return;
      clearTimer();
      pendingRemoval = { writeId: snapshot.writeId, revision: snapshot.revision };
      pending = null;
      entry = null;
      conflicted = false;
      await saveLocal();
      if (await retryRemoval() && currentEntry() !== null) schedule();
    });
    remoteWrites = work.then(() => undefined, () => undefined);
    return work;
  }

  const online: EventListener = () => {
    if (currentEntry()?.dirty === true || pendingRemoval !== null) flush().catch(() => {});
  };
  const target = isOnlineTarget(globalThis) ? globalThis : undefined;
  target?.addEventListener('online', online);

  function dispose(): void {
    disposed = true;
    clearTimer();
    activeControllers.delete(registration);
    target?.removeEventListener('online', online);
  }
  const registration: ActiveController = {
    ...identity,
    forget() {
      forgotten = true;
      dispose();
    },
  };
  activeControllers.add(registration);
  invalidationChannel();

  return {
    restore, change, flush, snapshot: view, resolveConflict, committed: remove,
    async discard() {
      await restore();
      await remove(view());
    },
    dispose,
  };
}

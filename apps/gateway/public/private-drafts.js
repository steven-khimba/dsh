const databaseName = 'dsh-office-private-drafts-v1';
const maxAge = 30 * 24 * 60 * 60 * 1000;
let dbPromise;
let replica;
const activeControllers = new Set();
let invalidations;

function invalidationChannel() {
  if (invalidations || typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return invalidations;
  try { invalidations = new BroadcastChannel('dsh-office-private-drafts-signout'); }
  catch { return undefined; }
  invalidations.onmessage = ({ data }) => {
    if (typeof data?.userId === 'string' && (data.organisationId === undefined || typeof data.organisationId === 'string')) {
      void forgetLocalDrafts(data);
    }
  };
  return invalidations;
}
const getReplica = () => {
  if (replica) return replica;
  try {
    replica = sessionStorage.getItem(databaseName) || crypto.randomUUID();
    sessionStorage.setItem(databaseName, replica);
  } catch { replica = crypto.randomUUID(); }
  return replica;
};

function database() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore('drafts'); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Private draft storage is blocked.'));
  }).catch(error => { dbPromise = undefined; throw error; });
  return dbPromise;
}

async function transact(mode, operation) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('drafts', mode);
    const request = operation(transaction.objectStore('drafts'));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error);
  });
}

async function recoverLocalReplica(key) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('drafts', 'readwrite');
    const store = transaction.objectStore('drafts');
    const prefix = key.slice(0, 3);
    const range = IDBKeyRange.bound(prefix, [...prefix, []]);
    const current = store.get(key);
    let latest;
    let latestKey;
    current.onsuccess = () => {
      latest = current.result;
      if (latest) return;
      const cursor = store.openCursor(range);
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (item) {
          if ((item.value?.entry?.dirty || item.value?.pendingRemoval) && item.value.savedAt > Date.now() - maxAge && (!latest || item.value.savedAt > latest.savedAt)) {
            latest = item.value;
            latestKey = item.primaryKey;
          }
          item.continue();
        } else if (latest) {
          store.delete(latestKey);
          store.put(latest, key);
        }
      };
    };
    transaction.oncomplete = () => resolve(latest);
    transaction.onabort = () => reject(transaction.error);
  });
}

const localStorageAdapter = {
  get: async key => await transact('readonly', store => store.get(key)) ?? await recoverLocalReplica(key),
  put: (key, value) => transact('readwrite', store => store.put(value, key)),
  remove: key => transact('readwrite', store => store.delete(key)),
};

export async function clearLocalDrafts(identity) {
  if (!identity?.userId) return;
  invalidationChannel()?.postMessage(identity);
  await forgetLocalDrafts(identity);
}

async function forgetLocalDrafts({ userId, organisationId }) {
  for (const controller of activeControllers) {
    if (controller.userId === userId && (!organisationId || controller.organisationId === organisationId)) controller.forget();
  }
  try {
    const range = organisationId
      ? IDBKeyRange.bound([userId, organisationId], [userId, organisationId, []])
      : IDBKeyRange.bound([userId], [userId, []]);
    await transact('readwrite', store => store.delete(range));
  } catch { /* The browser may have disabled private storage. */ }
}

export function clearNativeComposerDrafts() {
  // Harness uses a separate store for native editor content and view preferences.
  // Remove text on sign-out while retaining the user's view preferences.
  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith('dsh.conversation.')) continue;
      try {
        const value = JSON.parse(localStorage.getItem(key));
        if (!value || typeof value !== 'object' || !('draft' in value)) continue;
        delete value.draft;
        localStorage.setItem(key, JSON.stringify(value));
      } catch { localStorage.removeItem(key); }
    }
  } catch { /* The browser may restrict access to storage. */ }
}

export async function localDraftIds({ userId, organisationId }) {
  try {
    const range = IDBKeyRange.bound([userId, organisationId], [userId, organisationId, []]);
    const keys = await transact('readonly', store => store.getAllKeys(range));
    return [...new Set(keys.map(key => key[2]))];
  } catch { return []; }
}

export async function purgeExpiredLocalDrafts() {
  try {
    const db = await database();
    await new Promise((resolve, reject) => {
      const transaction = db.transaction('drafts', 'readwrite');
      const cursor = transaction.objectStore('drafts').openCursor();
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (!item) return;
        if (!item.value?.savedAt || Date.now() - item.value.savedAt >= maxAge) item.delete();
        item.continue();
      };
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error);
    });
  } catch { /* Recovery is optional when browser storage is blocked. */ }
}

/** Each editor is bound to one authenticated identity for its entire lifetime. */
export function createDraftController({
  request, identity, id, kind, resourceId = null, baseRevision = null, onStatus = () => {},
  endpoint = '/api/drafts', storage = localStorageAdapter,
}) {
  if (!identity?.userId || !identity?.organisationId) throw new Error('A signed-in organisation is required for private drafts.');
  const path = `${endpoint}/${encodeURIComponent(id)}`;
  const key = [identity.userId, identity.organisationId, id, getReplica()];
  const organisationId = identity.organisationId;
  const isMissing = error => error?.status === 404;
  const isDenied = error => error?.status === 403;
  const isConflict = error => error?.code === 'draft_conflict';
  const status = (state, current) => { if (!disposed) onStatus({ state, ...(current === undefined ? {} : { current }) }); };

  let entry = null;
  let revision = null;
  let pending = null;
  let pendingRemoval = null;
  let conflicted = false;
  let timer;
  let disposed = false;
  let forgotten = false;
  let locallySavedWriteId = null;
  let storageWrites = Promise.resolve(true);
  let remoteWrites = Promise.resolve();
  let restoreTask;

  const view = () => entry ? { ...entry, revision } : null;
  const saveLocal = () => {
    const value = (entry || pendingRemoval) && { entry, pending, pendingRemoval, revision, savedAt: Date.now() };
    storageWrites = storageWrites.then(async () => {
      try {
        if (forgotten) return false;
        if (value) await storage.put(key, value);
        else await storage.remove(key);
        locallySavedWriteId = value?.entry?.writeId ?? null;
        return true;
      } catch { return false; }
    });
    return storageWrites;
  };

  const readRemote = async () => {
    try { return (await request(path, { organisationId })).draft; }
    catch (error) { if (isMissing(error)) return null; throw error; }
  };

  const schedule = () => {
    clearTimeout(timer);
    if (!disposed && !conflicted) timer = setTimeout(() => { void flush(); }, 1000);
  };

  function restore() {
    if (restoreTask) return restoreTask;
    restoreTask = (async () => {
      let stored;
      try {
        stored = await storage.get(key);
        if (stored && Date.now() - stored.savedAt >= maxAge) {
          await storage.remove(key);
          stored = undefined;
        }
      } catch { /* The server copy may still be available. */ }
      if (disposed) return null;
      if (stored?.entry?.writeId) locallySavedWriteId = stored.entry.writeId;
      // A change made before restore completed always takes precedence.
      const enteredWhileLoading = entry !== null;
      if (stored) {
        pendingRemoval = stored.pendingRemoval ?? null;
        if (!enteredWhileLoading) ({ entry, pending, revision } = stored);
      }
      try {
        const remote = await readRemote();
        if (disposed) return null;
        if (pendingRemoval) {
          if (remote && (remote.revision === pendingRemoval.writeId || remote.revision === pendingRemoval.revision)) {
            revision = remote.revision;
            await saveLocal();
            schedule();
            return enteredWhileLoading ? null : view();
          }
          // A lost DELETE acknowledgement may mean the old version is already gone.
          // A newer version is a separate draft and must remain available.
          pendingRemoval = null;
          if (!remote) revision = null;
        }
        if (remote?.revision === pending?.writeId && pending !== null) {
          revision = remote.revision;
          pending = null;
        }
        if (!entry || !entry.dirty) {
          revision = remote?.revision ?? null;
          entry = remote ? { data: remote.data, baseRevision: remote.baseRevision, writeId: remote.revision, dirty: false } : null;
        } else if (revision !== (remote?.revision ?? null)) {
          conflicted = true;
          status('conflict', remote ?? null);
        }
        await saveLocal();
        if (!conflicted && entry) {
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
        if (disposed) return null;
        if (isDenied(error)) {
          entry = null;
          pending = null;
          pendingRemoval = null;
          await saveLocal();
          status('unavailable');
          return null;
        }
        status(entry?.writeId && entry.writeId === locallySavedWriteId ? 'local' : 'unavailable');
        return enteredWhileLoading ? null : view();
      }
    })();
    return restoreTask;
  }

  function change(data, nextBaseRevision = baseRevision) {
    if (disposed) return;
    if (entry && entry.baseRevision === nextBaseRevision && JSON.stringify(entry.data) === JSON.stringify(data)) return;
    entry = { data, baseRevision: nextBaseRevision, writeId: crypto.randomUUID(), dirty: true };
    if (!conflicted) status('editing');
    const changedWriteId = entry.writeId;
    void saveLocal().then(available => {
      if (!conflicted && entry?.dirty && entry.writeId === changedWriteId) status(available ? 'local' : 'unavailable');
    });
    void restore();
    schedule();
  }

  function flush() {
    clearTimeout(timer);
    const work = remoteWrites.then(async () => {
      await restore();
      if (disposed || conflicted) return view();
      if (pendingRemoval && !await retryRemoval()) return view();
      while (entry?.dirty) {
        const sent = pending ?? entry;
        pending = sent;
        const persisted = await saveLocal();
        if (disposed) break;
        try {
          const response = await request(path, {
            organisationId, method: 'PUT', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ kind, resourceId, revision, baseRevision: sent.baseRevision, writeId: sent.writeId, data: sent.data }),
          });
          revision = response.draft.revision;
          pending = null;
          if (entry?.writeId === sent.writeId) entry = { ...entry, dirty: false };
          await saveLocal();
          if (entry && !entry.dirty) status('saved');
        } catch (error) {
          if (isConflict(error)) {
            conflicted = true;
            status('conflict', error.current ?? null);
          } else if (isDenied(error)) {
            pending = null;
            entry = null;
            await saveLocal();
            status('unavailable');
          } else status(persisted && entry?.writeId === locallySavedWriteId ? 'local' : 'unavailable');
          break;
        }
        if (disposed) break;
      }
      return view();
    });
    remoteWrites = work.then(() => {}, () => {});
    return work;
  }

  function resolveConflict(current, data, nextBaseRevision = baseRevision) {
    if (disposed) return;
    conflicted = false;
    revision = current?.revision ?? null;
    pending = null;
    // Allocate a new write identity even when the user chooses the same text.
    entry = null;
    change(data, nextBaseRevision);
  }

  // Once the document was actually saved or sent, hide its consumed draft even
  // if the cleanup request fails. Only the consumed version can be deleted.
  async function retryRemoval() {
    const removal = pendingRemoval;
    if (!removal) return true;
    let changedRemotely;
    try {
      for (const expected of new Set([removal.writeId, removal.revision].filter(Boolean))) {
        try {
          await request(path, { organisationId, method: 'DELETE', headers: { 'if-match': expected } });
          break;
        } catch (error) {
          if (isMissing(error) || isDenied(error)) break;
          if (!isConflict(error)) throw error;
          if (error.current?.revision === removal.revision && expected !== removal.revision) continue;
          changedRemotely = error.current ?? null;
          break;
        }
      }
    } catch {
      status(entry?.writeId && entry.writeId === locallySavedWriteId ? 'local' : 'unavailable');
      return false;
    }
    pendingRemoval = null;
    revision = null;
    await saveLocal();
    if (changedRemotely && entry?.dirty) {
      conflicted = true;
      status('conflict', changedRemotely);
      return false;
    }
    if (!entry) status('empty');
    return true;
  }

  function remove(snapshot) {
    if (!snapshot) return Promise.resolve();
    clearTimeout(timer);
    const work = remoteWrites.then(async () => {
      await restore();
      if (entry?.writeId !== snapshot.writeId) return;
      clearTimeout(timer);
      pendingRemoval = { writeId: snapshot.writeId, revision: snapshot.revision };
      pending = null;
      entry = null;
      conflicted = false;
      await saveLocal();
      if (await retryRemoval() && entry) schedule();
    });
    remoteWrites = work.then(() => {}, () => {});
    return work;
  }

  const online = () => { if (entry?.dirty || pendingRemoval) void flush(); };
  globalThis.addEventListener?.('online', online);

  function dispose() {
    disposed = true;
    clearTimeout(timer);
    activeControllers.delete(registration);
    globalThis.removeEventListener?.('online', online);
  }
  const registration = {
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

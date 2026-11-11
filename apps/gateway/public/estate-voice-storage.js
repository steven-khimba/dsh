const databaseName = 'dsh-estate-voice';
const draftStore = 'recordings';
const chunkStore = 'chunks';
const maximumAge = 30 * 24 * 60 * 60 * 1000;
const signedOut = new Set();

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error('This browser does not support local recording recovery.'));
      return;
    }
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(draftStore, { keyPath: ['scope', 'id'] }).createIndex('scope', 'scope');
      request.result.createObjectStore(chunkStore, { keyPath: ['scope', 'id', 'index'] }).createIndex('draft', ['scope', 'id']);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Close other workspace tabs to recover the recording.'));
  });
}

async function transaction(mode, operation) {
  const database = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = database.transaction([draftStore, chunkStore], mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error ?? new Error('The recording could not be saved on this device.'));
      try { operation(tx, value => { result = value; }); }
      catch (error) {
        tx.abort();
        reject(error);
      }
    });
  } finally {
    database.close();
  }
}

export function voiceStorageScope(organisationId, userId, propertyId) {
  return JSON.stringify([organisationId, userId, propertyId ?? null]);
}

function visitChunks(tx, scope, id, visit) {
  const request = tx.objectStore(chunkStore).index('draft').openCursor(IDBKeyRange.only([scope, id]));
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    visit(cursor);
    cursor.continue();
  };
}

function latest(drafts) {
  return drafts.reduce((newest, draft) => !newest || draft.updatedAt > newest.updatedAt ? draft : newest, undefined);
}

export function readVoiceRecording(scope) {
  return transaction('readwrite', (tx, done) => {
    const drafts = tx.objectStore(draftStore);
    const request = drafts.index('scope').getAll(IDBKeyRange.only(scope));
    request.onsuccess = () => {
      const cutoff = Date.now() - maximumAge;
      for (const draft of request.result) if (draft.updatedAt < cutoff) {
        drafts.delete([scope, draft.id]);
        visitChunks(tx, scope, draft.id, cursor => cursor.delete());
      }
      const newest = latest(request.result.filter(draft => draft.updatedAt >= cutoff));
      if (!newest) return;
      const chunks = tx.objectStore(chunkStore).index('draft').getAll(IDBKeyRange.only([scope, newest.id]));
      chunks.onsuccess = () => done({ ...newest, chunks: chunks.result.sort((a, b) => a.index - b.index) });
    };
  });
}

export function saveVoiceRecording(scope, draft, chunkOrChunks) {
  const [organisationId, userId] = JSON.parse(scope);
  const isSignedOut = () => signedOut.has(JSON.stringify([organisationId, userId])) || signedOut.has(JSON.stringify([null, userId]));
  if (isSignedOut()) {
    return Promise.reject(new Error('Sign in to save the recording.'));
  }
  const metadata = {
    id: draft.id, operationId: draft.operationId, filename: draft.filename,
    contentType: draft.contentType, expectedChunks: draft.expectedChunks,
    voicePropertyId: draft.voicePropertyId,
  };
  const chunks = Array.isArray(chunkOrChunks) ? chunkOrChunks : [chunkOrChunks];
  return transaction('readwrite', tx => {
    if (isSignedOut()) throw new Error('Sign in to save the recording.');
    tx.objectStore(draftStore).put({ ...metadata, scope, updatedAt: Date.now() });
    for (const chunk of chunks) tx.objectStore(chunkStore).put({ ...chunk, scope, id: draft.id });
  });
}

export function removeVoiceRecording(scope, id) {
  return transaction('readwrite', tx => {
    tx.objectStore(draftStore).delete([scope, id]);
    visitChunks(tx, scope, id, cursor => cursor.delete());
  });
}

export function moveVoiceRecording({ organisationId, userId, propertyId, draftId }) {
  if (!organisationId || !userId || !propertyId || !draftId) return Promise.resolve(false);
  const source = voiceStorageScope(organisationId, userId, null);
  const target = voiceStorageScope(organisationId, userId, propertyId);
  return transaction('readwrite', (tx, done) => {
    const drafts = tx.objectStore(draftStore);
    const chunks = tx.objectStore(chunkStore);
    const request = drafts.get([source, draftId]);
    request.onsuccess = () => {
      const original = request.result;
      if (!original) {
        done(false);
        return;
      }
      drafts.put({ ...original, scope: target });
      drafts.delete([source, original.id]);
      visitChunks(tx, source, original.id, cursor => {
        chunks.put({ ...cursor.value, scope: target });
        cursor.delete();
      });
      done(true);
    };
  });
}

export function clearEstateVoiceLocal(organisationId, userId) {
  if (!userId) return Promise.resolve();
  signedOut.add(JSON.stringify([organisationId ?? null, userId]));
  return transaction('readwrite', tx => {
    const request = tx.objectStore(draftStore).openKeyCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const [scope, id] = cursor.key;
      const [org, user] = JSON.parse(scope);
      if ((!organisationId || org === organisationId) && user === userId) {
        tx.objectStore(draftStore).delete(cursor.primaryKey);
        visitChunks(tx, scope, id, chunk => chunk.delete());
      }
      cursor.continue();
    };
  });
}

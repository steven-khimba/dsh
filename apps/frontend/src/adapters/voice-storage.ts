const databaseName = 'dsh-estate-voice';
const draftStore = 'recordings';
const chunkStore = 'chunks';
const maximumAge = 30 * 24 * 60 * 60 * 1000;
const signedOut = new Set<string>();

export interface VoiceRecordingDraft {
  id: string;
  operationId: string;
  filename: string;
  contentType: string;
  expectedChunks?: number | undefined;
  voicePropertyId?: string | null | undefined;
}

export interface VoiceRecordingChunk {
  index: number;
  bytes?: number | undefined;
  blob?: Blob | undefined;
  synced?: boolean | undefined;
  digest?: string | undefined;
  local?: boolean | undefined;
}

export interface StoredVoiceRecording extends VoiceRecordingDraft {
  scope: string;
  updatedAt: number;
  chunks: VoiceRecordingChunk[];
}

export interface MoveVoiceRecordingOptions {
  organisationId?: string | null | undefined;
  userId?: string | null | undefined;
  propertyId?: string | null | undefined;
  draftId?: string | null | undefined;
}

interface StoredDraftRow extends VoiceRecordingDraft {
  scope: string;
  updatedAt: number;
}

interface StoredChunkRow extends VoiceRecordingChunk {
  scope: string;
  id: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function draftRow(value: unknown): StoredDraftRow | undefined {
  const item = record(value);
  if (item === undefined || typeof item['scope'] !== 'string' || typeof item['id'] !== 'string'
    || typeof item['operationId'] !== 'string' || typeof item['filename'] !== 'string'
    || typeof item['contentType'] !== 'string' || typeof item['updatedAt'] !== 'number'
    || !(item['expectedChunks'] === undefined || Number.isInteger(item['expectedChunks']))
    || !(item['voicePropertyId'] == null || typeof item['voicePropertyId'] === 'string')) return undefined;
  return value as StoredDraftRow;
}

function chunkRow(value: unknown): StoredChunkRow | undefined {
  const item = record(value);
  if (item === undefined || typeof item['scope'] !== 'string' || typeof item['id'] !== 'string'
    || !Number.isInteger(item['index']) || Number(item['index']) < 0
    || !(item['bytes'] === undefined || typeof item['bytes'] === 'number')
    || !(item['blob'] === undefined || item['blob'] instanceof Blob)
    || !(item['synced'] === undefined || typeof item['synced'] === 'boolean')
    || !optionalString(item['digest']) || !(item['local'] === undefined || typeof item['local'] === 'boolean')) return undefined;
  return value as StoredChunkRow;
}

function scopeIdentity(scope: string): readonly [string, string] {
  const value: unknown = JSON.parse(scope);
  if (!Array.isArray(value) || typeof value[0] !== 'string' || typeof value[1] !== 'string') {
    throw new Error('The recording recovery scope is invalid.');
  }
  return [value[0], value[1]];
}

function asError(error: unknown, message: string): Error {
  return error instanceof Error ? error : new Error(message, { cause: error });
}

const incompatibleDatabase = 'Local recording recovery is incompatible. Clear this site\'s stored data and try again.';

function hasKeyPath(value: string | string[] | null, expected: readonly string[]): boolean {
  return Array.isArray(value) && value.length === expected.length
    && value.every((part, index) => part === expected[index]);
}

function hasCurrentSchema(database: IDBDatabase): boolean {
  if (database.objectStoreNames.length !== 2
    || !database.objectStoreNames.contains(draftStore)
    || !database.objectStoreNames.contains(chunkStore)) return false;
  const tx = database.transaction([draftStore, chunkStore], 'readonly');
  const drafts = tx.objectStore(draftStore);
  const chunks = tx.objectStore(chunkStore);
  return !drafts.autoIncrement && hasKeyPath(drafts.keyPath, ['scope', 'id'])
    && drafts.indexNames.length === 1 && drafts.indexNames.contains('scope')
    && drafts.index('scope').keyPath === 'scope' && !drafts.index('scope').unique
    && !chunks.autoIncrement && hasKeyPath(chunks.keyPath, ['scope', 'id', 'index'])
    && chunks.indexNames.length === 1 && chunks.indexNames.contains('draft')
    && hasKeyPath(chunks.index('draft').keyPath, ['scope', 'id']) && !chunks.index('draft').unique;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolvePromise, reject) => {
    const candidate: unknown = Reflect.get(globalThis, 'indexedDB');
    const value = record(candidate);
    if (value === undefined || typeof value['open'] !== 'function') {
      reject(new Error('This browser does not support local recording recovery.'));
      return;
    }
    const factory = candidate as IDBFactory;
    const request = factory.open(databaseName, 1);
    request.onupgradeneeded = (event) => {
      if (event.oldVersion !== 0) {
        request.transaction?.abort();
        reject(new Error(incompatibleDatabase));
        return;
      }
      request.result.createObjectStore(draftStore, { keyPath: ['scope', 'id'] }).createIndex('scope', 'scope');
      request.result.createObjectStore(chunkStore, { keyPath: ['scope', 'id', 'index'] }).createIndex('draft', ['scope', 'id']);
    };
    request.onsuccess = () => {
      try {
        if (!hasCurrentSchema(request.result)) {
          request.result.close();
          reject(new Error(incompatibleDatabase));
          return;
        }
        resolvePromise(request.result);
      } catch (error) {
        request.result.close();
        reject(asError(error, incompatibleDatabase));
      }
    };
    request.onerror = () => {
      reject(request.error?.name === 'VersionError' ? new Error(incompatibleDatabase)
        : request.error ?? new Error('The recording recovery database could not be opened.'));
    };
    request.onblocked = () => { reject(new Error('Close other workspace tabs to recover the recording.')); };
  });
}

async function transaction<T>(
  mode: IDBTransactionMode,
  operation: (tx: IDBTransaction, done: (value: T) => void) => void,
): Promise<T> {
  const database = await openDatabase();
  try {
    return await new Promise<T>((resolvePromise, reject) => {
      const tx = database.transaction([draftStore, chunkStore], mode);
      let result: T | undefined;
      tx.oncomplete = () => { resolvePromise(result as T); };
      tx.onabort = () => { reject(tx.error ?? new Error('The recording could not be saved on this device.')); };
      try {
        operation(tx, value => { result = value; });
      } catch (error) {
        tx.abort();
        reject(asError(error, 'The recording could not be saved on this device.'));
      }
    });
  } finally {
    database.close();
  }
}

export function voiceStorageScope(organisationId: string, userId: string, propertyId?: string | null): string {
  return JSON.stringify([organisationId, userId, propertyId ?? null]);
}

function visitChunks(
  tx: IDBTransaction,
  scope: string,
  id: string,
  visit: (cursor: IDBCursorWithValue) => void,
): void {
  const request = tx.objectStore(chunkStore).index('draft').openCursor(IDBKeyRange.only([scope, id]));
  request.onsuccess = () => {
    const cursor = request.result;
    if (cursor === null) return;
    visit(cursor);
    cursor.continue();
  };
}

function latest(drafts: readonly StoredDraftRow[]): StoredDraftRow | undefined {
  return drafts.reduce<StoredDraftRow | undefined>(
    (newest, draft) => newest === undefined || draft.updatedAt > newest.updatedAt ? draft : newest,
    undefined,
  );
}

export function readVoiceRecording(scope: string): Promise<StoredVoiceRecording | undefined> {
  return transaction<StoredVoiceRecording | undefined>('readwrite', (tx, done) => {
    const drafts = tx.objectStore(draftStore);
    const request = drafts.index('scope').getAll(IDBKeyRange.only(scope));
    request.onsuccess = () => {
      const values: unknown = request.result;
      const rows = Array.isArray(values) ? values.flatMap(value => {
        const valid = draftRow(value);
        return valid === undefined ? [] : [valid];
      }) : [];
      const cutoff = Date.now() - maximumAge;
      for (const draft of rows) {
        if (draft.updatedAt >= cutoff) continue;
        drafts.delete([scope, draft.id]);
        visitChunks(tx, scope, draft.id, cursor => { cursor.delete(); });
      }
      const newest = latest(rows.filter(draft => draft.updatedAt >= cutoff));
      if (newest === undefined) return;
      const chunks = tx.objectStore(chunkStore).index('draft').getAll(IDBKeyRange.only([scope, newest.id]));
      chunks.onsuccess = () => {
        const chunkValues: unknown = chunks.result;
        const validChunks = Array.isArray(chunkValues) ? chunkValues.flatMap(value => {
          const valid = chunkRow(value);
          return valid === undefined ? [] : [valid];
        }) : [];
        validChunks.sort((left, right) => left.index - right.index);
        done({ ...newest, chunks: validChunks });
      };
    };
  });
}

export function saveVoiceRecording(
  scope: string,
  draft: VoiceRecordingDraft,
  chunkOrChunks: VoiceRecordingChunk | readonly VoiceRecordingChunk[],
): Promise<void> {
  const [organisationId, userId] = scopeIdentity(scope);
  const isSignedOut = (): boolean => signedOut.has(JSON.stringify([organisationId, userId]))
    || signedOut.has(JSON.stringify([null, userId]));
  if (isSignedOut()) return Promise.reject(new Error('Sign in to save the recording.'));
  const metadata = {
    id: draft.id,
    operationId: draft.operationId,
    filename: draft.filename,
    contentType: draft.contentType,
    expectedChunks: draft.expectedChunks,
    voicePropertyId: draft.voicePropertyId,
  };
  const chunks = Array.isArray(chunkOrChunks) ? chunkOrChunks : [chunkOrChunks];
  return transaction<undefined>('readwrite', tx => {
    if (isSignedOut()) throw new Error('Sign in to save the recording.');
    tx.objectStore(draftStore).put({ ...metadata, scope, updatedAt: Date.now() });
    for (const chunk of chunks) tx.objectStore(chunkStore).put({ ...chunk, scope, id: draft.id });
  });
}

export function removeVoiceRecording(scope: string, id: string): Promise<void> {
  return transaction<undefined>('readwrite', tx => {
    tx.objectStore(draftStore).delete([scope, id]);
    visitChunks(tx, scope, id, cursor => { cursor.delete(); });
  });
}

export function moveVoiceRecording({
  organisationId, userId, propertyId, draftId,
}: MoveVoiceRecordingOptions): Promise<boolean> {
  if (!organisationId || !userId || !propertyId || !draftId) return Promise.resolve(false);
  const source = voiceStorageScope(organisationId, userId, null);
  const target = voiceStorageScope(organisationId, userId, propertyId);
  return transaction<boolean>('readwrite', (tx, done) => {
    const drafts = tx.objectStore(draftStore);
    const chunks = tx.objectStore(chunkStore);
    const request = drafts.get([source, draftId]);
    request.onsuccess = () => {
      const original = draftRow(request.result);
      if (original === undefined) {
        done(false);
        return;
      }
      drafts.put({ ...original, scope: target });
      drafts.delete([source, original.id]);
      visitChunks(tx, source, original.id, cursor => {
        const originalChunk = chunkRow(cursor.value);
        if (originalChunk !== undefined) chunks.put({ ...originalChunk, scope: target });
        cursor.delete();
      });
      done(true);
    };
  });
}

export function clearEstateVoiceLocal(organisationId: string | undefined, userId: string | undefined): Promise<void> {
  if (!userId) return Promise.resolve();
  signedOut.add(JSON.stringify([organisationId ?? null, userId]));
  return transaction<undefined>('readwrite', tx => {
    const request = tx.objectStore(draftStore).openKeyCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor === null) return;
      const key: unknown = cursor.key;
      if (Array.isArray(key)) {
        const scope: unknown = key[0];
        const id: unknown = key[1];
        if (typeof scope !== 'string' || typeof id !== 'string') {
          cursor.continue();
          return;
        }
        let identity: readonly [string, string] | undefined;
        try {
          identity = scopeIdentity(scope);
        } catch {
          identity = undefined;
        }
        if (identity !== undefined && (!organisationId || identity[0] === organisationId) && identity[1] === userId) {
          tx.objectStore(draftStore).delete(cursor.primaryKey);
          visitChunks(tx, scope, id, chunk => { chunk.delete(); });
        }
      }
      cursor.continue();
    };
  });
}

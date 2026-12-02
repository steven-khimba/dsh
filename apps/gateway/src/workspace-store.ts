import { z } from 'zod';
import { isLiveVoiceIdentity } from './live-voice-identity.js';
import { encodeWorkspaceEvents, ensureSqliteIndexes, ensureWorkspaceEventIndexes, insertWorkspaceEvents, MAX_WORKSPACE_EVENT_BYTES } from './workspace-event-storage.js';
import { isVoiceTranscriptHeader, readVoiceHistoryMetadata, voiceTranscriptRuntimeEvent, workspaceSessionSnapshot } from './workspace-voice-history-metadata.js';
import { TODO_RECEIPT_CREATED_INDEX_SQL, TODO_RECEIPT_CREATED_SQL, TODO_RECEIPT_DOMAIN_SQL, TODO_RECEIPT_EXPIRY_SQL, TODO_RECEIPT_INDEX_SQL } from './todo-receipts.js';

export interface SqlExecutor { exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]): { toArray(): T[] }; }
export interface SqlDatabase {
  sql: SqlExecutor;
  kv?: Pick<SyncKvStorage, 'get' | 'put' | 'delete'>;
  transactionSync<T>(callback: () => T): T;
}
const identifier = z.string().min(1).max(256);
const sessionHeader = z.looseObject({ id: identifier });
const event = z.looseObject({ seq: z.number().int().nonnegative() });
const nativeForkSeedEnd = z.strictObject({
  type: z.literal('session/end-seed'), seq: z.number().int().min(1).max(49_999),
  time: z.number().int().nonnegative(), data: z.strictObject({ inherited: z.literal(true) }),
});
const nativeForkInput = z.strictObject({
  conversationId: z.string().regex(/^ios-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u), sourceId: identifier,
  expectedRevision: z.string().regex(/^(0|[1-9]\d{0,4})$/u), inheritedEventCount: z.number().int().min(1).max(49_999),
  suffix: z.tuple([nativeForkSeedEnd]), agentPreset: z.string().min(1).max(256).optional(),
});
// The pinned Harness logical session format, shared by the existing runtime store.
const nativeForkSessionVersion = 4;
const unitName = z.string().max(64).regex(/^[a-z][a-z0-9_]*$/);
const tableName = z.string().max(64).regex(/^[a-z][a-z0-9_]*$/);
const storedDescriptor = z.object({ name: z.string().regex(/^[a-z][a-z0-9_]*$/), version: z.number().int().nonnegative(), tables: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)), hasGlobal: z.boolean() });
const descriptor = z.object({ name: unitName, version: z.number().int().nonnegative(), tables: z.array(tableName).max(64), hasGlobal: z.boolean() })
  .refine(value => new Set(value.tables).size === value.tables.length, { path: ['tables'], error: 'Storage table names must be unique' });
const promptReceipt = z.object({ sessionId: identifier, requestId: identifier, fingerprint: z.string().regex(/^[a-f0-9]{64}$/), owner: identifier }).strict();
const MAX_METADATA_BYTES = 256 * 1024 * 1024;
const metadataAccountingKey = 'workspace:metadata-quota:version';
const metadataAccountingVersion = 1;
const MAX_PROMPT_RECEIPTS = 100_000;
const MAX_STORAGE_UNITS = 64;
const textEncoder = new TextEncoder();
const utf8Bytes = (value: string | null | undefined): number => value === null || value === undefined ? 0 : textEncoder.encode(value).length;
const parseJson = (value: string): unknown => JSON.parse(value) as unknown;
const emptyRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;

function cleanScheduleSessionReference(value: unknown, sessionId: string): { value?: unknown; remove: boolean } {
  const task = object(value);
  if (!task) return { remove: false };
  const target = object(task.target);
  const pending = object(task.pendingDelivery);
  if (task.sessionId === sessionId
    || (target?.kind === 'session' || target?.kind === 'new_once') && target.sessionId === sessionId) {
    return { remove: true };
  }
  const involved = Array.isArray(task.involvedSessionIds) && task.involvedSessionIds.includes(sessionId);
  const staleRecurringReservation = target?.kind === 'new' && pending?.targetSessionId === sessionId;
  if (!involved && !staleRecurringReservation) {
    if (pending?.targetSessionId === sessionId) return { remove: true };
    return { remove: false };
  }
  const cleaned = { ...task };
  if (involved) cleaned.involvedSessionIds = (task.involvedSessionIds as unknown[]).filter(candidate => candidate !== sessionId);
  if (staleRecurringReservation) delete cleaned.pendingDelivery;
  return { remove: false, value: cleaned };
}
interface StoredPromptReceipt extends Record<string, SqlStorageValue> {
  session_id: string; request_id: string; fingerprint: string; owner: string; state: 'pending' | 'complete';
  status: number | null; response: string | null; content_type: string | null; claimed_at: number | null;
}
const promptReceiptBytes = (value: StoredPromptReceipt): number => utf8Bytes(value.session_id) + utf8Bytes(value.request_id)
  + utf8Bytes(value.fingerprint) + utf8Bytes(value.owner) + utf8Bytes(value.state) + utf8Bytes(value.response) + utf8Bytes(value.content_type);
const propertyIdentifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
const propertyBindingInput = z.object({
  sessionId: identifier,
  propertyId: propertyIdentifier,
  instructionId: propertyIdentifier.optional(),
  propertyRevision: z.number().int().positive(),
  instructionRevision: z.number().int().positive().optional(),
  receipt: z.string().min(8).max(256).regex(/^[A-Za-z0-9_.:-]+$/u),
  bindingMode: z.enum(['launch', 'manual']),
}).strict().superRefine((value, issue) => {
  if (Boolean(value.instructionId) !== Boolean(value.instructionRevision)) {
    issue.addIssue({ code: 'custom', path: ['instructionRevision'], message: 'Instruction identity and revision must be supplied together' });
  }
});
const MAX_DELEGATION_DEPTH = 32;
const sessionLineageHeader = z.looseObject({
  id: identifier,
  parentSession: identifier.optional(),
  origin: z.string().max(64).optional(),
  delegationDepth: z.number().int().min(0).max(MAX_DELEGATION_DEPTH).optional(),
});
const launchBootstrapHistory = z.tuple([
  z.strictObject({
    type: z.literal('permission/preset'), seq: z.literal(0), time: z.number().int().nonnegative(),
    data: z.strictObject({ preset: z.literal('danger-full-access') }),
  }),
  z.strictObject({
    type: z.literal('sandbox/mode'), seq: z.literal(1), time: z.number().int().nonnegative(),
    data: z.strictObject({ mode: z.literal('danger-full-access') }),
  }),
  z.strictObject({
    type: z.literal('approval/policy'), seq: z.literal(2), time: z.number().int().nonnegative(),
    data: z.strictObject({ policy: z.literal('never') }),
  }),
]);

function launchBindingBoundary(db: SqlDatabase, sessionId: string, inherited: number, nextSeq: number): number | null {
  if (inherited !== 0) return null;
  if (nextSeq === 0) return 0;
  if (nextSeq !== 3) return null;
  const rows = db.sql.exec<{ event: string }>(
    'SELECT event FROM office_events WHERE session_id=? ORDER BY seq', sessionId,
  ).toArray();
  if (rows.length !== 3) return null;
  try {
    return launchBootstrapHistory.safeParse(rows.map(row => parseJson(row.event))).success ? 3 : null;
  } catch {
    return null;
  }
}

export interface PropertySessionBinding {
  sessionId: string;
  propertyId: string;
  instructionId: string | null;
  propertyRevision: number;
  instructionRevision: number | null;
  boundAt: number;
  boundEventSeq: number;
  bindingMode: 'launch' | 'manual';
}

export type PropertySessionBindingInput = z.infer<typeof propertyBindingInput>;

const propertyResultReference = z.object({
  referenceId: z.uuid(),
  artifactId: z.uuid(),
  filename: z.string().min(1).max(512),
  contentType: z.string().min(1).max(256),
  bytes: z.number().int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  artifactVersion: z.number().int().positive(),
  propertyId: propertyIdentifier.nullable(),
  instructionId: propertyIdentifier.nullable(),
  attributed: z.boolean(),
  // References written before atomic presentation are retained for read-only
  // access, but remain explicitly unverified. Missing legacy flags also
  // default to false; only the atomic writer below may create a trusted value.
  presentationVerified: z.boolean().default(false),
  presentedEventSeq: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
}).strict();

const exactPropertyResultReference = propertyResultReference.extend({
  presentationVerified: z.literal(true),
});

export type PropertyResultReference = z.infer<typeof propertyResultReference>;

const exactPresentedArtifact = z.object({
  artifactId: z.uuid(),
  filename: z.string().min(1).max(512),
  contentType: z.string().min(1).max(256),
  bytes: z.number().int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  artifactVersion: z.number().int().positive(),
}).strict();

const exactPresentedEvent = z.object({
  seq: z.number().int().nonnegative(),
  time: z.number().int().nonnegative(),
  type: z.literal('deliverables/presented'),
  data: z.object({
    turn: z.number().int().positive(),
    callId: identifier,
    files: z.array(z.object({
      path: z.string().min(1).max(4096),
      description: z.string().min(1).max(500).optional(),
      exact: z.literal(true),
    }).strict()).min(1).max(8),
  }).strict(),
}).strict();

export type ExactPresentedArtifact = z.infer<typeof exactPresentedArtifact>;

/** The same ordered SQL store is exercised by tests and the Durable Object. */
export class WorkspaceStore {
  /** Private domain records use the existing quota and transaction boundary. */
  todoTransaction<T>(callback: (records: {
    get: (key: string) => string | undefined;
    list: (prefix: string) => Array<{ key: string; value: string }>;
    listPage: (prefix: string, after: string, limit: number) => Array<{ key: string; value: string }>;
    count: (prefix: string) => number;
    expiredReceipts: (now: number, limit: number, except?: string) => Array<{ key: string; value: string }>;
    createSession: (input: unknown, binding?: unknown) => ReturnType<WorkspaceStore['session']>;
    put: (key: string, value: string) => void;
    remove: (key: string) => void;
  }) => T): T {
    return this.db.transactionSync(() => callback({
      get: key => this.db.sql.exec<{ value: string }>("SELECT value FROM office_records WHERE unit='todo' AND table_name='data' AND record_key=?", key).toArray()[0]?.value,
      list: prefix => this.db.sql.exec<{ key: string; value: string }>("SELECT record_key AS key,value FROM office_records WHERE unit='todo' AND table_name='data' AND record_key>=? AND record_key<? ORDER BY record_key", prefix, `${prefix}\uffff`).toArray(),
      listPage: (prefix, after, limit) => this.db.sql.exec<{ key: string; value: string }>("SELECT record_key AS key,value FROM office_records WHERE unit='todo' AND table_name='data' AND record_key>=? AND record_key<? AND record_key>? ORDER BY record_key LIMIT ?", prefix, `${prefix}\uffff`, after, limit).toArray(),
      count: prefix => this.db.sql.exec<{ total: number }>("SELECT COUNT(*) AS total FROM office_records WHERE unit='todo' AND table_name='data' AND record_key>=? AND record_key<?", prefix, `${prefix}\uffff`).toArray()[0]!.total,
      expiredReceipts: (now, limit, except) => {
        const select = `SELECT record_key AS key,value FROM office_records INDEXED BY office_todo_receipt_expiry WHERE unit='todo' AND table_name='data' AND (${TODO_RECEIPT_DOMAIN_SQL}) AND (${TODO_RECEIPT_EXPIRY_SQL})`;
        const expired = this.db.sql.exec<{ key: string; value: string }>(`${select}<=? AND record_key<>? ORDER BY (${TODO_RECEIPT_EXPIRY_SQL}),record_key LIMIT ?`, now, except ?? '', limit).toArray();
        if (expired.length === limit) return expired;
        // All receipt timestamps originate in this DO. A future timestamp is
        // invalid regardless of the kind's retention; use its own index so
        // this range remains bounded even with many live long-lived receipts.
        const future = this.db.sql.exec<{ key: string; value: string }>(`SELECT record_key AS key,value FROM office_records INDEXED BY office_todo_receipt_created WHERE unit='todo' AND table_name='data' AND (${TODO_RECEIPT_DOMAIN_SQL}) AND (${TODO_RECEIPT_CREATED_SQL})>? AND record_key<>? ORDER BY (${TODO_RECEIPT_CREATED_SQL}) DESC,record_key DESC LIMIT ?`, now, except ?? '', limit - expired.length).toArray();
        return [...expired, ...future];
      },
      createSession: (input, binding) => this.insertSession(input, binding),
      put: (key, value) => {
        const previous = this.db.sql.exec<{ value: string }>("SELECT value FROM office_records WHERE unit='todo' AND table_name='data' AND record_key=?", key).toArray()[0]?.value;
        this.reserveMetadata(utf8Bytes(value) - utf8Bytes(previous));
        this.db.sql.exec("INSERT INTO office_records VALUES('todo','data',?,?) ON CONFLICT(unit,table_name,record_key) DO UPDATE SET value=excluded.value", key, value);
      },
      remove: key => {
        const previous = this.db.sql.exec<{ value: string }>("SELECT value FROM office_records WHERE unit='todo' AND table_name='data' AND record_key=?", key).toArray()[0]?.value;
        this.reserveMetadata(-utf8Bytes(previous));
        this.db.sql.exec("DELETE FROM office_records WHERE unit='todo' AND table_name='data' AND record_key=?", key);
      },
    }));
  }
  constructor(private db: SqlDatabase) {
    db.sql.exec(`CREATE TABLE IF NOT EXISTS office_sessions (
      id TEXT PRIMARY KEY,header TEXT NOT NULL,inherited INTEGER NOT NULL,next_seq INTEGER NOT NULL DEFAULT 0,
      property_id TEXT,instruction_id TEXT,bound_property_revision INTEGER,bound_instruction_revision INTEGER,bound_at INTEGER,bound_event_seq INTEGER,
      binding_receipt TEXT,binding_mode TEXT CHECK(binding_mode IN ('launch','manual')),
      result_refs_json TEXT NOT NULL DEFAULT '[]'
    )`);
    // Existing Durable Object databases predate formal migrations. CREATE IF
    // NOT EXISTS does not add columns, so upgrade the known historical shape
    // in place while still rejecting a table missing its original identity and
    // ordering contract.
    const columns = new Set(this.db.sql.exec<{ name: string }>('PRAGMA table_info(office_sessions)').toArray().map(row => row.name));
    const baseColumns = ['id', 'header', 'inherited', 'next_seq'];
    if (baseColumns.some(column => !columns.has(column))) {
      throw new Error('Workspace storage is incompatible. Delete and recreate this workspace.');
    }
    const additions: ReadonlyArray<readonly [string, string]> = [
      ['property_id', 'TEXT'], ['instruction_id', 'TEXT'], ['bound_property_revision', 'INTEGER'],
      ['bound_instruction_revision', 'INTEGER'], ['bound_at', 'INTEGER'], ['bound_event_seq', 'INTEGER'],
      ['binding_receipt', 'TEXT'], ['binding_mode', "TEXT CHECK(binding_mode IN ('launch','manual'))"],
      ['result_refs_json', "TEXT NOT NULL DEFAULT '[]'"],
    ];
    for (const [name, declaration] of additions) {
      if (!columns.has(name)) this.db.sql.exec(`ALTER TABLE office_sessions ADD COLUMN ${name} ${declaration}`);
    }
    db.sql.exec('CREATE TABLE IF NOT EXISTS office_events (session_id TEXT NOT NULL,seq INTEGER NOT NULL,event TEXT NOT NULL,PRIMARY KEY(session_id,seq))');
    ensureWorkspaceEventIndexes(db.sql);
    db.sql.exec("CREATE TABLE IF NOT EXISTS office_prompt_receipts (session_id TEXT NOT NULL,request_id TEXT NOT NULL,fingerprint TEXT NOT NULL,owner TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','complete')),status INTEGER,response TEXT,content_type TEXT,claimed_at INTEGER,PRIMARY KEY(session_id,request_id))");
    const receiptColumns = new Set(this.db.sql.exec<{ name: string }>('PRAGMA table_info(office_prompt_receipts)').toArray().map(row => row.name));
    if (!receiptColumns.has('claimed_at')) this.db.sql.exec('ALTER TABLE office_prompt_receipts ADD COLUMN claimed_at INTEGER');
    db.sql.exec('CREATE TABLE IF NOT EXISTS office_units (name TEXT PRIMARY KEY,descriptor TEXT NOT NULL)');
    db.sql.exec('CREATE TABLE IF NOT EXISTS office_records (unit TEXT NOT NULL,table_name TEXT NOT NULL,record_key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(unit,table_name,record_key))');
    // Additively index only existing To-Do receipt records. A guarded JSON
    // expression permits historical malformed values and supports bounded GC
    // even when the workspace metadata quota is completely full.
    ensureSqliteIndexes(db.sql, [['office_todo_receipt_expiry', TODO_RECEIPT_INDEX_SQL],
      ['office_todo_receipt_created', TODO_RECEIPT_CREATED_INDEX_SQL]], 'Workspace To-Do receipt index is incompatible.');
    db.sql.exec('CREATE TABLE IF NOT EXISTS office_tombstones (kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id))');
    db.sql.exec('CREATE TABLE IF NOT EXISTS office_metadata_quota (id INTEGER PRIMARY KEY CHECK(id=1),bytes INTEGER NOT NULL)');
    if (db.kv?.get(metadataAccountingKey) === metadataAccountingVersion
      && db.sql.exec('SELECT 1 FROM office_metadata_quota WHERE id=1').toArray().length) return;
    // Older stores metered only conversation events and KV values. Rebuild the
    // baseline once and commit the accounting version with the updated counter.
    db.transactionSync(() => {
      const actual = db.sql.exec<{ bytes: number }>(`SELECT
        COALESCE((SELECT SUM(LENGTH(CAST(header AS BLOB)) + COALESCE(LENGTH(CAST(property_id AS BLOB)),0)
          + COALESCE(LENGTH(CAST(instruction_id AS BLOB)),0) + COALESCE(LENGTH(CAST(binding_receipt AS BLOB)),0)
          + COALESCE(LENGTH(CAST(binding_mode AS BLOB)),0) + MAX(COALESCE(LENGTH(CAST(result_refs_json AS BLOB)),2)-2,0)) FROM office_sessions),0)
        + COALESCE((SELECT SUM(LENGTH(CAST(event AS BLOB))) FROM office_events),0)
        + COALESCE((SELECT SUM(LENGTH(CAST(value AS BLOB))) FROM office_records),0)
        + COALESCE((SELECT SUM(LENGTH(CAST(session_id AS BLOB)) + LENGTH(CAST(request_id AS BLOB))
          + LENGTH(CAST(fingerprint AS BLOB)) + LENGTH(CAST(owner AS BLOB)) + LENGTH(CAST(state AS BLOB))
          + COALESCE(LENGTH(CAST(response AS BLOB)),0) + COALESCE(LENGTH(CAST(content_type AS BLOB)),0)) FROM office_prompt_receipts),0)
        + COALESCE((SELECT SUM(LENGTH(CAST(descriptor AS BLOB))) FROM office_units),0) AS bytes`).toArray()[0]!.bytes;
      db.sql.exec('INSERT INTO office_metadata_quota (id,bytes) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET bytes=excluded.bytes', actual);
      db.kv?.put(metadataAccountingKey, metadataAccountingVersion);
    });
  }
  clearMetadataQuota() {
    this.db.sql.exec('DELETE FROM office_metadata_quota');
    this.db.kv?.delete(metadataAccountingKey);
  }
  private tryReserveMetadata(delta: number): boolean {
    return this.db.sql.exec('UPDATE office_metadata_quota SET bytes=MAX(0,bytes+?) WHERE id=1 AND (?<=0 OR bytes+?<=?) RETURNING id', delta, delta, delta, MAX_METADATA_BYTES).toArray().length > 0;
  }
  private reserveMetadata(delta: number) {
    if (!this.tryReserveMetadata(delta)) throw new Error('Conversation storage limit reached. Delete old conversations to continue');
  }
  session(id: string, runtime = false) {
    identifier.parse(id);
    const row = this.db.sql.exec<{ id: string; header: string; inherited: number; next_seq: number }>('SELECT * FROM office_sessions WHERE id=?', id).toArray()[0];
    return row ? { ...workspaceSessionSnapshot(sessionHeader.parse(parseJson(row.header)), row.next_seq, runtime), inheritedEventCount: row.inherited, eventCount: row.next_seq } : null;
  }
  sessionSummary(id: string) {
    const session = this.session(id);
    if (!session) return null;
    const title = this.db.sql.exec<{ title: string | null }>(`
      SELECT json_extract(event,'$.data.title') AS title FROM office_events
      WHERE session_id=? AND json_extract(event,'$.type')='session/title' ORDER BY seq DESC LIMIT 1
    `, id).toArray()[0]?.title;
    return { ...session, title: typeof title === 'string' && title.trim() ? title : 'Untitled conversation' };
  }
  sessionWasDeleted(id: string): boolean {
    return this.db.sql.exec("SELECT id FROM office_tombstones WHERE kind='session' AND id=?", id).toArray().length > 0;
  }
  sessionCapacityReached(): boolean {
    return this.db.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM office_sessions').toArray()[0]!.count >= 500;
  }
  private insertSession(input: unknown, binding?: unknown) {
    const value = z.object({ header: sessionHeader, inheritedEventCount: z.number().int().nonnegative().default(0) }).parse(input);
    const context = binding === undefined ? undefined : propertyBindingInput.parse(binding);
    if (context && (context.sessionId !== value.header.id || context.bindingMode !== 'launch' || value.inheritedEventCount !== 0)) throw new Error('Invalid property launch context');
    if (this.sessionWasDeleted(value.header.id)) throw new Error('Session was deleted');
    if (this.session(value.header.id)) throw new Error('Session already exists');
    if (this.sessionCapacityReached()) throw new Error('Delete an old conversation before creating another');
    if (JSON.stringify(value.header).length > 65536) throw new Error('Session header is too large');
    if (context && this.db.sql.exec('SELECT id FROM office_sessions WHERE binding_receipt=? LIMIT 1', context.receipt).toArray().length) throw new Error('This property launch receipt belongs to another conversation');
    const header=JSON.stringify(value.header); const boundAt=context ? Date.now() : null;
    this.reserveMetadata(utf8Bytes(header) + (context ? [context.propertyId, context.instructionId ?? '', context.receipt, context.bindingMode].reduce((sum, part) => sum + utf8Bytes(part), 0) : 0));
    this.db.sql.exec(`INSERT INTO office_sessions(id,header,inherited,property_id,instruction_id,bound_property_revision,bound_instruction_revision,bound_at,bound_event_seq,binding_receipt,binding_mode)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`, value.header.id, header, value.inheritedEventCount, context?.propertyId ?? null, context?.instructionId ?? null, context?.propertyRevision ?? null, context?.instructionRevision ?? null, boundAt, context ? 0 : null, context?.receipt ?? null, context?.bindingMode ?? null);
    return this.session(value.header.id);
  }
  createSession(input: unknown, binding?: unknown) { return this.db.transactionSync(() => this.insertSession(input, binding)); }
  commitNativeFork(input: unknown) {
    const parsed = nativeForkInput.safeParse(input);
    if (!parsed.success) return { state: 'fork_unavailable' as const };
    const { conversationId, sourceId, expectedRevision, inheritedEventCount, suffix: [marker], agentPreset } = parsed.data;
    if (sourceId === conversationId || marker.seq !== inheritedEventCount) return { state: 'fork_unavailable' as const };
    const markerJson = JSON.stringify(marker);
    return this.db.transactionSync(() => {
      if (this.sessionWasDeleted(conversationId)) return { state: 'deleted' as const };
      const existing = this.sessionSummary(conversationId);
      if (existing) {
        const storedMarker = this.db.sql.exec<{ event: string }>(
          'SELECT event FROM office_events WHERE session_id=? AND seq=?', conversationId, inheritedEventCount,
        ).toArray()[0];
        return existing.header.isSeeded === true && existing.inheritedEventCount === inheritedEventCount
          && existing.header.agentPreset === agentPreset && storedMarker?.event === markerJson
          ? { state: 'committed' as const, summary: existing } : { state: 'conflict' as const };
      }
      const source = this.session(sourceId);
      if (!source || source.header.origin === 'subagent' || source.header.blank === true || isLiveVoiceIdentity(sourceId)) {
        return { state: 'source_unavailable' as const };
      }
      if (source.revision !== expectedRevision) return { state: 'conflict' as const };
      const cwd = source.header.cwd;
      if (source.header.version !== nativeForkSessionVersion || typeof cwd !== 'string' || !cwd.startsWith('/')) {
        return { state: 'fork_unavailable' as const };
      }
      if (this.completedForkPrefixCount(sourceId, source.eventCount) !== inheritedEventCount) {
        return { state: 'fork_unavailable' as const };
      }
      const boundary = this.db.sql.exec<{ event: string }>(
        'SELECT event FROM office_events WHERE session_id=? AND seq=?', sourceId, inheritedEventCount - 1,
      ).toArray()[0];
      if (!boundary || object(parseJson(boundary.event))?.time !== marker.time) return { state: 'fork_unavailable' as const };
      const prefix = this.db.sql.exec<{ count: number; bytes: number }>(`SELECT COUNT(*) AS count,
        COALESCE(SUM(LENGTH(CAST(event AS BLOB))),0) AS bytes FROM office_events
        WHERE session_id=? AND seq>=0 AND seq<?`, sourceId, inheritedEventCount).toArray()[0]!;
      if (prefix.count !== inheritedEventCount) return { state: 'fork_unavailable' as const };
      const header = JSON.stringify({ version: nativeForkSessionVersion, id: conversationId, createdAt: Date.now(), cwd,
        isSeeded: true, ...(agentPreset === undefined ? {} : { agentPreset }) });
      if (this.sessionCapacityReached() || !this.tryReserveMetadata(prefix.bytes + utf8Bytes(header) + utf8Bytes(markerJson))) {
        return { state: 'capacity' as const };
      }
      this.db.sql.exec('INSERT INTO office_sessions(id,header,inherited,next_seq) VALUES(?,?,?,?)',
        conversationId, header, inheritedEventCount, inheritedEventCount + 1);
      this.db.sql.exec(`INSERT INTO office_events(session_id,seq,event)
        SELECT ?,seq,event FROM office_events WHERE session_id=? AND seq>=0 AND seq<?`, conversationId, sourceId, inheritedEventCount);
      this.db.sql.exec('INSERT INTO office_events(session_id,seq,event) VALUES(?,?,?)', conversationId, marker.seq, markerJson);
      return { state: 'committed' as const, summary: this.sessionSummary(conversationId)! };
    });
  }
  private completedForkPrefixCount(id: string, eventCount: number): number | undefined {
    // Match the pinned web default: preserve standalone events after the last
    // completed turn until the next turn or a new user message starts.
    const completed = this.db.sql.exec<{ seq: number }>(`SELECT seq FROM office_events
      WHERE session_id=? AND json_extract(event,'$.type')='turn/end' ORDER BY seq DESC LIMIT 1`, id).toArray()[0];
    if (!completed) return undefined;
    const next = this.db.sql.exec<{ seq: number }>(`SELECT seq FROM office_events WHERE session_id=? AND seq>?
      AND (json_extract(event,'$.type') IN ('turn/start','agent/inbox/spliced') OR
        (json_extract(event,'$.type')='user/message' AND json_extract(event,'$.surfaceOp')='append'))
      ORDER BY seq LIMIT 1`, id, completed.seq).toArray()[0];
    return next?.seq ?? eventCount;
  }
  voiceHistoryMetadata() { return readVoiceHistoryMetadata(this.db.sql); }
  listSessions(runtime = false) {
    return this.db.sql.exec<{ id: string; header: string; inherited: number; next_seq: number; title_event: string | null }>(`
      SELECT session.id,session.header,session.inherited,session.next_seq,
        (SELECT event.event FROM office_events event
          WHERE event.session_id=session.id AND json_extract(event.event,'$.type')='session/title'
          ORDER BY event.seq DESC LIMIT 1) AS title_event
      FROM office_sessions session ORDER BY session.id
    `).toArray().flatMap(row => {
      try {
        const titleEvent = row.title_event === null ? undefined : object(parseJson(row.title_event));
        const title = object(titleEvent?.data)?.title;
        return [{
          ...workspaceSessionSnapshot(sessionHeader.parse(parseJson(row.header)), row.next_seq, runtime), inheritedEventCount: row.inherited, eventCount: row.next_seq,
          title: typeof title === 'string' ? title : 'Untitled conversation',
        }];
      } catch {
        // One malformed header must not make every session unlistable.
        console.warn(JSON.stringify({ event: 'workspace_session_header_invalid', sessionId: row.id }));
        return [];
      }
    });
  }
  sessionBinding(id: string): PropertySessionBinding | null {
    const sessionId = identifier.parse(id);
    const row = this.db.sql.exec<{
      property_id: string | null; instruction_id: string | null; bound_property_revision: number | null; bound_instruction_revision: number | null;
      bound_at: number | null; bound_event_seq: number | null; binding_mode: string | null;
    }>(`SELECT property_id,instruction_id,bound_property_revision,bound_instruction_revision,bound_at,bound_event_seq,binding_mode
      FROM office_sessions WHERE id=?`, sessionId).toArray()[0];
    if (!row?.property_id) return null;
    if (row.bound_property_revision === null || row.bound_at === null || row.bound_event_seq === null
      || (row.binding_mode !== 'launch' && row.binding_mode !== 'manual')) throw new Error('Property session binding is incomplete');
    return {
      sessionId, propertyId: row.property_id, instructionId: row.instruction_id,
      propertyRevision: row.bound_property_revision, instructionRevision: row.bound_instruction_revision, boundAt: row.bound_at,
      boundEventSeq: row.bound_event_seq, bindingMode: row.binding_mode,
    };
  }
  private lineageHeader(id: string) {
    const sessionId = identifier.parse(id);
    const row = this.db.sql.exec<{ header: string }>('SELECT header FROM office_sessions WHERE id=?', sessionId).toArray()[0];
    if (!row) throw new Error('The claimed conversation is unavailable');
    const header = sessionLineageHeader.parse(parseJson(row.header));
    if (header.id !== sessionId) throw new Error('Invalid subagent session lineage');
    return header;
  }
  activeSessionBinding(activeSessionId: string, claimedSessionId: string): PropertySessionBinding | null {
    const activeId = identifier.parse(activeSessionId);
    let currentId = identifier.parse(claimedSessionId);
    let active: z.infer<typeof sessionLineageHeader>;
    try { active = this.lineageHeader(activeId); }
    catch (error) {
      if (error instanceof Error && error.message === 'The claimed conversation is unavailable') {
        throw new Error('The active conversation is unavailable', { cause: error });
      }
      throw error;
    }
    // A delegated agent may join only while its non-delegated owner holds the
    // run lease. It can never become the authority root after that lease ends.
    if (active.origin === 'subagent') throw new Error('A delegated conversation cannot own the active task');
    if (currentId === activeId) return this.sessionBinding(activeId);

    const visited = new Set<string>();
    for (let hops = 0; hops < MAX_DELEGATION_DEPTH; hops += 1) {
      if (visited.has(currentId)) throw new Error('Invalid subagent session lineage');
      visited.add(currentId);
      const child = this.lineageHeader(currentId);
      if (child.id !== currentId || child.origin !== 'subagent' || !child.parentSession
        || child.delegationDepth === undefined || child.delegationDepth < 1) {
        throw new Error('Invalid subagent session lineage');
      }
      let parent: z.infer<typeof sessionLineageHeader>;
      try { parent = this.lineageHeader(child.parentSession); }
      catch { throw new Error('Invalid subagent session lineage'); }
      const parentDepth = parent.delegationDepth ?? 0;
      if (parent.id !== child.parentSession || parentDepth + 1 !== child.delegationDepth) {
        throw new Error('Invalid subagent session lineage');
      }
      if (child.parentSession === activeId) return this.sessionBinding(activeId);
      currentId = child.parentSession;
    }
    throw new Error('Invalid subagent session lineage');
  }
  /** Prove the call belongs to the current persisted, unsettled turn. */
  attestTodoCall(sessionId: string, turnStartSeq: number, callId: string, rootCallId: string): boolean {
    const session = this.session(sessionId);
    if (!session || !Number.isSafeInteger(turnStartSeq) || turnStartSeq < 0 || turnStartSeq >= session.eventCount) return false;
    let turn: unknown;
    let matchingCall = false;
    let settled = false;
    let closed = false;
    for (let offset = turnStartSeq; offset < session.eventCount; offset += 1000) {
      for (const raw of this.readEvents(sessionId, offset, Math.min(1000, session.eventCount - offset))) {
        const item = object(raw);
        const data = object(item?.data);
        if (!item || !data) return false;
        if (item.seq === turnStartSeq) {
          if (item.type !== 'turn/start' || !Number.isSafeInteger(data.turn)) return false;
          turn = data.turn;
          continue;
        }
        if (item.type === 'turn/start' || item.type === 'turn/end') closed = true;
        if (item.type === 'tool/call' && data.callId === rootCallId) {
          if (matchingCall || data.turn !== turn) return false;
          const allowed = callId === rootCallId ? data.name === 'todo_capture' || data.name === 'todo_proactive_update' : data.name === 'run_code';
          if (!allowed) return false;
          matchingCall = true;
        }
        if (item.type === 'tool/result' && object(object(data.message)?.source)?.callId === rootCallId) settled = true;
      }
    }
    return matchingCall && !settled && !closed;
  }
  /** Resolve only a user prompt actually admitted to the current open root turn. */
  currentTurnPromptId(sessionId: string): string | undefined {
    const session = this.session(sessionId);
    if (!session) return undefined;
    let latest: string | undefined;
    for (let end = session.eventCount; end > 0;) {
      const start = Math.max(0, end - 1000);
      const events = this.readEvents(sessionId, start, end - start);
      for (const raw of events.reverse()) {
        const event = object(raw);
        const data = object(event?.data);
        if (!event || !data) return undefined;
        if (event.type === 'turn/end') return undefined;
        if (event.type === 'turn/start') return latest;
        if (event.type !== 'user/message') continue;
        const source = object(data.source);
        if (!source) return undefined;
        if (source.kind === 'schedule') return undefined;
        if (latest === undefined && (source.kind === 'user' || source.kind === 'retry') && typeof source.rpcId === 'string' && source.rpcId.length > 0 && source.rpcId.length <= 256) latest = source.rpcId;
      }
      end = start;
    }
    return undefined;
  }
  listPropertySessions(propertyId: string, instructionId?: string): Array<PropertySessionBinding & { title: string; updatedAt: number }> {
    const property = propertyIdentifier.parse(propertyId);
    const instruction = instructionId === undefined ? undefined : propertyIdentifier.parse(instructionId);
    const rows = this.db.sql.exec<{
      id: string; property_id: string; instruction_id: string | null; bound_property_revision: number; bound_instruction_revision: number | null; bound_at: number;
      bound_event_seq: number; binding_mode: 'launch' | 'manual'; title: string | null; updated_at: number;
    }>(`SELECT session.id,session.property_id,session.instruction_id,session.bound_property_revision,session.bound_instruction_revision,session.bound_at,
        session.bound_event_seq,session.binding_mode,
        (SELECT json_extract(event.event,'$.data.title') FROM office_events event
          WHERE event.session_id=session.id AND json_extract(event.event,'$.type')='session/title'
          ORDER BY event.seq DESC LIMIT 1) AS title,
        COALESCE((SELECT json_extract(event.event,'$.time') FROM office_events event
          WHERE event.session_id=session.id ORDER BY event.seq DESC LIMIT 1),json_extract(session.header,'$.createdAt'),0) AS updated_at
      FROM office_sessions session
      WHERE session.property_id=? AND (? IS NULL OR session.instruction_id=?)
      ORDER BY updated_at DESC,session.id`, property, instruction ?? null, instruction ?? null).toArray();
    return rows.map(row => ({
      sessionId: row.id, propertyId: row.property_id, instructionId: row.instruction_id,
      propertyRevision: row.bound_property_revision, instructionRevision: row.bound_instruction_revision,
      boundAt: row.bound_at, boundEventSeq: row.bound_event_seq,
      bindingMode: row.binding_mode, title: row.title || 'Untitled conversation', updatedAt: row.updated_at,
    }));
  }
  bindPropertySession(input: unknown, activeSessionId?: string): PropertySessionBinding {
    const value = propertyBindingInput.parse(input);
    return this.db.transactionSync(() => {
      const current = this.sessionBinding(value.sessionId);
      const receiptOwner = this.db.sql.exec<{ id: string }>(
        'SELECT id FROM office_sessions WHERE binding_receipt=? AND id<>? LIMIT 1', value.receipt, value.sessionId,
      ).toArray()[0];
      if (receiptOwner) throw new Error('This property launch receipt belongs to another conversation');
      if (current) {
        const storedReceipt = this.db.sql.exec<{ binding_receipt: string | null }>(
          'SELECT binding_receipt FROM office_sessions WHERE id=?', value.sessionId,
        ).toArray()[0]?.binding_receipt;
        if (storedReceipt === value.receipt && current.propertyId === value.propertyId
          && current.instructionId === (value.instructionId ?? null) && current.propertyRevision === value.propertyRevision
          && current.instructionRevision === (value.instructionRevision ?? null)
          && current.bindingMode === value.bindingMode) return current;
        throw new Error('This conversation is already linked to another property context');
      }
      const session = this.db.sql.exec<{ next_seq: number; inherited: number; header: string }>(
        'SELECT next_seq,inherited,header FROM office_sessions WHERE id=?', value.sessionId,
      ).toArray()[0];
      if (!session) throw new Error('Session not found');
      if (sessionLineageHeader.parse(parseJson(session.header)).origin === 'subagent') {
        throw new Error('A delegated conversation cannot be linked directly');
      }
      const boundary = value.bindingMode === 'launch'
        ? launchBindingBoundary(this.db, value.sessionId, session.inherited, session.next_seq)
        : session.next_seq;
      if (boundary === null) throw new Error('A property launch requires a new conversation');
      if (activeSessionId === value.sessionId) throw new Error('A running conversation cannot be linked');
      const pending = this.db.sql.exec<{ found: number }>(
        "SELECT 1 AS found FROM office_prompt_receipts WHERE session_id=? AND state='pending' LIMIT 1", value.sessionId,
      ).toArray()[0];
      if (pending) throw new Error('A conversation with a pending message cannot be linked');
      const boundAt = Date.now();
      const bindingBytes = [value.propertyId, value.instructionId ?? '', value.receipt, value.bindingMode]
        .reduce((bytes, part) => bytes + new TextEncoder().encode(part).length, 0);
      this.reserveMetadata(bindingBytes);
      const changed = this.db.sql.exec<{ id: string }>(`UPDATE office_sessions SET
        property_id=?,instruction_id=?,bound_property_revision=?,bound_instruction_revision=?,bound_at=?,bound_event_seq=?,binding_receipt=?,binding_mode=?
        WHERE id=? AND property_id IS NULL AND instruction_id IS NULL AND binding_receipt IS NULL RETURNING id`,
      value.propertyId, value.instructionId ?? null, value.propertyRevision, value.instructionRevision ?? null, boundAt, boundary,
      value.receipt, value.bindingMode, value.sessionId).toArray();
      if (!changed.length) throw new Error('This conversation could not be linked');
      return this.sessionBinding(value.sessionId)!;
    });
  }
  isFreshValuationDraftSession(sessionId: string, activeSessionId?: string): boolean {
    const session = this.db.sql.exec<{ next_seq: number; inherited: number; header: string }>(
      'SELECT next_seq,inherited,header FROM office_sessions WHERE id=?', identifier.parse(sessionId),
    ).toArray()[0];
    return Boolean(session && activeSessionId !== sessionId
      && sessionLineageHeader.parse(parseJson(session.header)).origin !== 'subagent'
      && launchBindingBoundary(this.db, sessionId, session.inherited, session.next_seq) !== null
      && !this.db.sql.exec(
        "SELECT 1 FROM office_prompt_receipts WHERE session_id=? AND state='pending' LIMIT 1", sessionId,
      ).toArray().length);
  }
  hasValuationCommand(sessionId: string): boolean {
    const id = identifier.parse(sessionId);
    const events = this.db.sql.exec<{ event: string }>(`WITH earliest AS (
      SELECT seq,event FROM office_events WHERE session_id=? ORDER BY seq LIMIT 80
    ), newest AS (
      SELECT seq,event FROM office_events WHERE session_id=? ORDER BY seq DESC LIMIT 150
    ) SELECT event FROM (SELECT * FROM earliest UNION SELECT * FROM newest)
      WHERE json_extract(event,'$.type')='user/message'`, id, id).toArray();
    return events.some(row => {
      const data = object(object(parseJson(row.event))?.data);
      if (object(data?.source)?.kind !== 'user') return false;
      return Array.isArray(data?.content) && data.content.some((value: unknown) => {
        const block = object(value);
        return block?.type === 'text' && typeof block.text === 'string'
          && /^\s*\/property-valuation(?:\s|$)/u.test(block.text);
      });
    });
  }
  propertyResults(id: string): PropertyResultReference[] {
    const sessionId = identifier.parse(id);
    const row = this.db.sql.exec<{ result_refs_json: string }>(
      'SELECT result_refs_json FROM office_sessions WHERE id=?', sessionId,
    ).toArray()[0];
    if (!row) throw new Error('Session not found');
    return z.array(propertyResultReference).max(50).parse(parseJson(row.result_refs_json));
  }
  propertyResult(id: string, referenceId: string): PropertyResultReference | null {
    const reference = z.uuid().parse(referenceId);
    return this.propertyResults(id).find(result => result.referenceId === reference) ?? null;
  }
  presentPropertyResults(activeSessionId: string, claimedSessionId: string, eventInput: unknown, artifactInput: unknown): PropertyResultReference[] {
    const eventValue = exactPresentedEvent.parse(eventInput);
    const artifacts = z.array(exactPresentedArtifact).length(eventValue.data.files.length).parse(artifactInput);
    if (new Set(eventValue.data.files.map(file => file.path)).size !== eventValue.data.files.length
      || new Set(artifacts.map(artifact => `${artifact.artifactId}:${artifact.artifactVersion}`)).size !== artifacts.length) {
      throw new Error('An exact presentation cannot attach the same file more than once');
    }
    const sessionId = identifier.parse(claimedSessionId);
    const binding = this.activeSessionBinding(activeSessionId, sessionId);
    if (binding && sessionId === binding.sessionId && eventValue.seq < binding.boundEventSeq) {
      throw new Error('Exact result presentation predates the property binding');
    }
    return this.db.transactionSync(() => {
      const session = this.db.sql.exec<{ next_seq: number; result_refs_json: string }>(
        'SELECT next_seq,result_refs_json FROM office_sessions WHERE id=?', sessionId,
      ).toArray()[0];
      if (!session) throw new Error('Session not found');
      const eventJson = JSON.stringify(eventValue);
      const existingEvent = this.db.sql.exec<{ event: string }>(
        'SELECT event FROM office_events WHERE session_id=? AND seq=?', sessionId, eventValue.seq,
      ).toArray()[0];
      if (existingEvent) {
        if (existingEvent.event !== eventJson) throw new Error('Session history conflict');
        const committed = this.propertyResults(sessionId).filter(reference => reference.presentedEventSeq === eventValue.seq);
        if (committed.length !== artifacts.length || committed.some((reference, index) => {
          const artifact = artifacts[index]!;
          return reference.attributed !== Boolean(binding) || reference.artifactId !== artifact.artifactId
            || reference.filename !== artifact.filename || reference.contentType !== artifact.contentType
            || reference.bytes !== artifact.bytes || reference.digest !== artifact.digest
            || reference.artifactVersion !== artifact.artifactVersion
            || !reference.presentationVerified
            || reference.propertyId !== (binding?.propertyId ?? null)
            || reference.instructionId !== (binding?.instructionId ?? null);
        })) throw new Error('Exact result presentation retry does not match its committed bytes');
        return this.propertyResults(sessionId);
      }
      if (eventValue.seq !== session.next_seq) throw new Error('Session sequence gap');
      if (session.next_seq >= 50000) throw new Error('Conversation event limit reached. Start a new conversation');
      if (new TextEncoder().encode(eventJson).length > 512 * 1024) throw new Error('Session event is too large');
      const previous = z.array(propertyResultReference).max(50).parse(parseJson(session.result_refs_json));
      if (previous.length + artifacts.length > 50) throw new Error('This conversation has reached its private result reference limit');
      const additions = artifacts.map((artifact, index) => {
        if (eventValue.data.files[index]!.path !== `/workspace/${artifact.filename}`) {
          throw new Error('Presented result path does not match its immutable artifact');
        }
        const exact = this.db.sql.exec<{ id: string }>(`SELECT id FROM office_artifacts
          WHERE id=? AND filename=? AND content_type=? AND bytes=? AND digest=? AND rowid=?
          AND status='ready' AND kind='generated'`,
        artifact.artifactId, artifact.filename, artifact.contentType, artifact.bytes, artifact.digest, artifact.artifactVersion).toArray();
        if (exact.length !== 1) throw new Error(`Presented result is not durably stored: ${artifact.filename}`);
        return exactPropertyResultReference.parse({
          referenceId: crypto.randomUUID(), artifactId: artifact.artifactId, filename: artifact.filename,
          contentType: artifact.contentType, bytes: artifact.bytes, digest: artifact.digest,
          artifactVersion: artifact.artifactVersion, propertyId: binding?.propertyId ?? null,
          instructionId: binding?.instructionId ?? null, attributed: Boolean(binding), presentationVerified: true,
          presentedEventSeq: eventValue.seq, createdAt: Date.now(),
        });
      });
      const nextJson = JSON.stringify([...previous, ...additions]);
      if (new TextEncoder().encode(nextJson).length > 64 * 1024) throw new Error('Private result metadata is too large');
      this.reserveMetadata(new TextEncoder().encode(eventJson).length
        + new TextEncoder().encode(nextJson).length - new TextEncoder().encode(session.result_refs_json).length);
      this.db.sql.exec('INSERT INTO office_events VALUES(?,?,?)', sessionId, eventValue.seq, eventJson);
      this.db.sql.exec('UPDATE office_sessions SET result_refs_json=?,next_seq=? WHERE id=?', nextJson, eventValue.seq + 1, sessionId);
      return [...previous, ...additions];
    });
  }
  readEvents(id: string, offset = 0, length = 1000, runtime = false) {
    const stored = this.session(id); if (!stored) throw new Error('Session not found');
    z.number().int().nonnegative().parse(offset); z.number().int().min(1).max(1000).parse(length);
    return this.db.sql.exec<{ event: string }>('SELECT event FROM office_events WHERE session_id=? AND seq>=? ORDER BY seq LIMIT ?', id, offset, length).toArray().map(r => runtime && isVoiceTranscriptHeader(stored.header) ? voiceTranscriptRuntimeEvent(parseJson(r.event)) : parseJson(r.event));
  }
  latestTurnBoundaries(id: string): unknown[] {
    return this.db.sql.exec<{ event: string }>(`SELECT event FROM office_events WHERE session_id=? AND seq IN (
      (SELECT seq FROM office_events WHERE session_id=? AND json_extract(event,'$.type')='turn/start' ORDER BY seq DESC LIMIT 1),
      (SELECT seq FROM office_events WHERE session_id=? AND json_extract(event,'$.type')='turn/end' ORDER BY seq DESC LIMIT 1)
    ) ORDER BY seq DESC`, id, id, id).toArray().map(row => parseJson(row.event));
  }

  /** Read one bounded backwards page without advancing or launching the runtime. */
  eventPage(id: string, before?: number, limit = 50): { events: unknown[]; nextBefore: number | null } {
    const session = this.session(id);
    if (!session) throw new Error('Session not found');
    const cursor = before === undefined ? session.eventCount : z.number().int().nonnegative().max(50000).parse(before);
    const pageSize = z.number().int().min(1).max(100).parse(limit);
    const rows = this.db.sql.exec<{ seq: number; event: string }>(
      'SELECT seq,event FROM office_events WHERE session_id=? AND seq<? ORDER BY seq DESC LIMIT ?', id, cursor, pageSize + 1,
    ).toArray();
    const page = rows.slice(0, pageSize);
    return {
      events: page.map(row => parseJson(row.event)),
      nextBefore: rows.length > pageSize ? page[page.length - 1]!.seq : null,
    };
  }
  /** Independently read one bounded backwards page without changing native chat history. */
  todoMessageEvents(id: string, before?: number): { events: unknown[]; nextBefore: number | null } {
    return this.eventPage(id, before, 20);
  }
  replacedMessageSequences(id: string, sequences: readonly number[]): Set<number> {
    if (!sequences.length) return new Set();
    const ordered = [...new Set(sequences)].sort((a, b) => a - b);
    const first = ordered[0]!;
    const last = ordered[ordered.length - 1]!;
    const ranges = this.db.sql.exec<{ start: number; end: number }>(`
      SELECT json_extract(event,'$.surfaceOp.startSeq') AS start, json_extract(event,'$.surfaceOp.endSeq') AS end
      FROM office_events
      WHERE session_id=? AND seq>? AND json_extract(event,'$.surfaceOp.op')='replace'
        AND json_type(event,'$.surfaceOp.startSeq')='integer' AND json_type(event,'$.surfaceOp.endSeq')='integer'
        AND start BETWEEN 0 AND ? AND end>=? AND end>=start AND end<seq
      ORDER BY start
    `, id, first, last, first).toArray();
    let range = 0;
    let end = -1;
    const replaced = new Set<number>();
    for (const sequence of ordered) {
      while (range < ranges.length && ranges[range]!.start <= sequence) {
        end = Math.max(end, ranges[range++]!.end);
      }
      if (sequence <= end) replaced.add(sequence);
    }
    return replaced;
  }
  append(id: string, input: unknown) {
    const events = z.array(event).max(1000).parse(input);
    return this.db.transactionSync(() => {
      const stored = this.session(id); if (!stored) throw new Error('Session not found');
      if (!events.length) return stored;
      const first = events[0]!.seq;
      for (let i = 0; i < events.length; i++) if (events[i]!.seq !== first + i) throw new Error('Non-contiguous session events');
      const encoded = encodeWorkspaceEvents(events);
      // A lost HTTP response may retry an already committed prefix. New
      // presentation events are reserved for the exact-byte atomic command.
      let offset = 0;
      if (first < stored.eventCount) {
        const overlap = Math.min(stored.eventCount - first, events.length);
        const previous = this.readEvents(id, first, overlap);
        if (previous.length !== overlap || previous.some((value, index) => JSON.stringify(value) !== encoded[index]!.json)) throw new Error('Session history conflict');
        offset = overlap;
        if (offset === events.length) return stored;
      }
      const pending = encoded.slice(offset);
      if (pending[0]!.item.seq !== stored.eventCount) throw new Error('Session sequence gap');
      if (pending.some(({ item }) => (item as { type?: unknown }).type === 'deliverables/presented')) {
        throw new Error('Presented results require the exact-byte presentation command');
      }
      if (stored.eventCount + pending.length > 50000) throw new Error('Conversation event limit reached. Start a new conversation');
      if (pending.some(item => item.bytes > MAX_WORKSPACE_EVENT_BYTES)) throw new Error('Session event is too large');
      this.reserveMetadata(pending.reduce((total, item) => total + item.bytes, 0));
      insertWorkspaceEvents(this.db.sql, id, pending);
      this.db.sql.exec('UPDATE office_sessions SET next_seq=? WHERE id=?', stored.eventCount + pending.length, id);
      return this.session(id);
    });
  }
  claimPrompt(input: unknown) {
    const value = promptReceipt.parse(input);
    return this.db.transactionSync(() => {
      if (!this.session(value.sessionId)) throw new Error('Session not found');
      const existing = this.db.sql.exec<StoredPromptReceipt>('SELECT * FROM office_prompt_receipts WHERE session_id=? AND request_id=?', value.sessionId, value.requestId).toArray()[0];
      if (!existing) {
        if (this.db.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM office_prompt_receipts').toArray()[0]!.count >= MAX_PROMPT_RECEIPTS) {
          throw new Error('Workspace prompt receipt limit reached. Delete old conversations to continue');
        }
        this.reserveMetadata(promptReceiptBytes({
          session_id: value.sessionId, request_id: value.requestId, fingerprint: value.fingerprint,
          owner: value.owner, state: 'pending', status: null, response: null, content_type: null, claimed_at: null,
        }));
        this.db.sql.exec("INSERT INTO office_prompt_receipts(session_id,request_id,fingerprint,owner,state,claimed_at) VALUES(?,?,?,?,'pending',?)", value.sessionId, value.requestId, value.fingerprint, value.owner, Math.floor(Date.now() / 1000));
        return { state: 'claimed' as const };
      }
      if (existing.fingerprint !== value.fingerprint) return { state: 'conflict' as const };
      if (existing.state === 'complete') return { state: 'complete' as const, status: existing.status ?? 200, response: existing.response ?? '', contentType: existing.content_type ?? 'application/json' };
      const persisted = this.db.sql.exec<{ found: number }>("SELECT 1 AS found FROM office_events WHERE session_id=? AND json_extract(event,'$.type')='agent/inbox/spliced' AND json_extract(event,'$.data.inserted[0].source.rpcId')=? LIMIT 1", value.sessionId, value.requestId).toArray().length > 0;
      if (persisted) {
        const response = JSON.stringify({ result: { ok: true, value: { accepted: true } } });
        this.reserveMetadata(promptReceiptBytes({ ...existing, state: 'complete', status: 200, response, content_type: 'application/json' })
          - promptReceiptBytes(existing));
        this.db.sql.exec("UPDATE office_prompt_receipts SET state='complete',status=200,response=?,content_type='application/json' WHERE session_id=? AND request_id=?", response, value.sessionId, value.requestId);
        return { state: 'complete' as const, status: 200, response, contentType: 'application/json' };
      }
      // The native session controller also deduplicates prompt admission by the
      // persisted requestId. Once the bridge's in-memory operation has settled,
      // retrying this exact request is therefore safe even when the same runtime
      // still owns the durable receipt: the native controller either returns the
      // earlier acceptance or admits the input once. While an operation is live,
      // the bridge coalesces duplicate callers before they reach this claim.
      if (existing.owner !== value.owner) {
        // Owner transfer on exact retry is intentional: the bridge coalesces
        // live duplicates and native admission deduplicates by requestId, so
        // a restarted runtime may reclaim its own settled attempt. The
        // claimed_at stamp is retained for observability.
        this.reserveMetadata(utf8Bytes(value.owner) - utf8Bytes(existing.owner));
        this.db.sql.exec('UPDATE office_prompt_receipts SET owner=?,claimed_at=? WHERE session_id=? AND request_id=?', value.owner, Math.floor(Date.now() / 1000), value.sessionId, value.requestId);
      }
      return { state: 'claimed' as const };
    });
  }
  completePrompt(input: unknown) {
    const value = promptReceipt.extend({ status: z.number().int().min(100).max(599), response: z.string().max(1024 * 1024), contentType: z.string().max(256) }).parse(input);
    return this.db.transactionSync(() => {
      const existing = this.db.sql.exec<StoredPromptReceipt>(`SELECT * FROM office_prompt_receipts
        WHERE session_id=? AND request_id=? AND fingerprint=? AND owner=? AND state='pending'`,
      value.sessionId, value.requestId, value.fingerprint, value.owner).toArray()[0];
      if (!existing) throw new Error('Prompt receipt is no longer owned by this runtime');
      this.reserveMetadata(promptReceiptBytes({
        ...existing, state: 'complete', status: value.status, response: value.response, content_type: value.contentType,
      }) - promptReceiptBytes(existing));
      this.db.sql.exec("UPDATE office_prompt_receipts SET state='complete',status=?,response=?,content_type=? WHERE session_id=? AND request_id=? AND fingerprint=? AND owner=? AND state='pending'",
        value.status, value.response, value.contentType, value.sessionId, value.requestId, value.fingerprint, value.owner);
      return { ok: true };
    });
  }
  releasePrompt(input: unknown) {
    const value = promptReceipt.parse(input);
    return this.db.transactionSync(() => {
      const existing = this.db.sql.exec<StoredPromptReceipt>(`SELECT * FROM office_prompt_receipts
        WHERE session_id=? AND request_id=? AND fingerprint=? AND owner=? AND state='pending'`,
      value.sessionId, value.requestId, value.fingerprint, value.owner).toArray()[0];
      if (existing) {
        this.reserveMetadata(-promptReceiptBytes(existing));
        this.db.sql.exec("DELETE FROM office_prompt_receipts WHERE session_id=? AND request_id=? AND fingerprint=? AND owner=? AND state='pending'", value.sessionId, value.requestId, value.fingerprint, value.owner);
      }
      return { ok: true };
    });
  }
  deleteSession(id: string) {
    this.db.transactionSync(() => {
      this.db.sql.exec('INSERT OR IGNORE INTO office_tombstones VALUES(?,?)', 'session', identifier.parse(id));
      const bytes=this.db.sql.exec<{ bytes: number }>(`SELECT
        (SELECT COALESCE(SUM(LENGTH(CAST(event AS BLOB))),0) FROM office_events WHERE session_id=?)
        + COALESCE((SELECT COALESCE(LENGTH(CAST(header AS BLOB)),0) + COALESCE(LENGTH(CAST(property_id AS BLOB)),0)
          + COALESCE(LENGTH(CAST(instruction_id AS BLOB)),0) + COALESCE(LENGTH(CAST(binding_receipt AS BLOB)),0)
          + COALESCE(LENGTH(CAST(binding_mode AS BLOB)),0) + MAX(COALESCE(LENGTH(CAST(result_refs_json AS BLOB)),2)-2,0)
          FROM office_sessions WHERE id=?),0)
        + (SELECT COALESCE(SUM(LENGTH(CAST(session_id AS BLOB)) + LENGTH(CAST(request_id AS BLOB))
          + LENGTH(CAST(fingerprint AS BLOB)) + LENGTH(CAST(owner AS BLOB)) + LENGTH(CAST(state AS BLOB))
          + COALESCE(LENGTH(CAST(response AS BLOB)),0) + COALESCE(LENGTH(CAST(content_type AS BLOB)),0)),0)
          FROM office_prompt_receipts WHERE session_id=?) AS bytes`,id,id,id).toArray()[0]!.bytes;
      this.reserveMetadata(-bytes);
      this.db.sql.exec('DELETE FROM office_events WHERE session_id=?', id);
      this.db.sql.exec('DELETE FROM office_prompt_receipts WHERE session_id=?', id);
      this.db.sql.exec('DELETE FROM office_sessions WHERE id=?', id);
      // Remove only declared session references. Searching arbitrary JSON text
      // would delete unrelated records whose user-authored content merely names
      // the same identifier (notably Schedule titles and prompts).
      let recordRowId = 0;
      while (true) {
        const rows = this.db.sql.exec<{ row_id: number; unit: string; table_name: string; record_key: string; value: string }>(
          'SELECT rowid AS row_id,* FROM office_records WHERE rowid>? ORDER BY rowid LIMIT 16', recordRowId,
        ).toArray();
        if (!rows.length) break;
        for (const row of rows) {
          if (row.unit === 'workspace') {
            let parsed: unknown;
            try { parsed = parseJson(row.value); } catch { continue; }
            const value = object(parsed);
            if (!value) continue;
            let changed = false;
            for (const key of ['sessionIds', 'archivedSessionIds', 'pinnedSessionIds']) {
              if (!Array.isArray(value[key]) || !value[key].includes(id)) continue;
              value[key] = value[key].filter((sessionId: unknown) => sessionId !== id);
              changed = true;
            }
            if (!changed) continue;
            const next = JSON.stringify(value);
            this.reserveMetadata(utf8Bytes(next) - utf8Bytes(row.value));
            this.db.sql.exec('UPDATE office_records SET value=? WHERE unit=? AND table_name=? AND record_key=?', next, row.unit, row.table_name, row.record_key);
            continue;
          }
          if (row.unit === 'schedule' && row.table_name === 'tasks') {
            let parsed: unknown;
            try { parsed = parseJson(row.value); } catch { continue; }
            const cleaned = cleanScheduleSessionReference(parsed, id);
            if (cleaned.remove) {
              this.reserveMetadata(-utf8Bytes(row.value));
              this.db.sql.exec('DELETE FROM office_records WHERE unit=? AND table_name=? AND record_key=?', row.unit, row.table_name, row.record_key);
            } else if (cleaned.value !== undefined) {
              const next = JSON.stringify(cleaned.value);
              this.reserveMetadata(utf8Bytes(next) - utf8Bytes(row.value));
              this.db.sql.exec('UPDATE office_records SET value=? WHERE unit=? AND table_name=? AND record_key=?', next, row.unit, row.table_name, row.record_key);
            }
            continue;
          }
          if (row.table_name === 'sessions' && row.record_key === id) {
            this.reserveMetadata(-utf8Bytes(row.value));
            this.db.sql.exec('DELETE FROM office_records WHERE unit=? AND table_name=? AND record_key=?', row.unit,row.table_name,row.record_key);
          }
        }
        recordRowId = rows[rows.length - 1]!.row_id;
      }
    });
  }
  openUnit(input: unknown) {
    const spec = descriptor.parse(input);
    this.db.transactionSync(() => {
      const existing = this.db.sql.exec<{ descriptor: string }>('SELECT descriptor FROM office_units WHERE name=?', spec.name).toArray()[0];
      const next = JSON.stringify(spec);
      if (existing) {
        const current = storedDescriptor.parse(parseJson(existing.descriptor));
        if (current.name !== spec.name) throw new Error('Storage descriptor identity mismatch');
        if (current.version !== spec.version) throw new Error('Storage version mismatch');
        const storedTables = this.db.sql.exec<{ table_name: string }>(
          'SELECT DISTINCT table_name FROM office_records WHERE unit=?', spec.name,
        ).toArray().map(row => row.table_name);
        if (storedTables.some(name => name === '$global' ? !spec.hasGlobal : !spec.tables.includes(name))) {
          throw new Error('Storage descriptor cannot remove a table with saved records');
        }
        this.reserveMetadata(utf8Bytes(next) - utf8Bytes(existing.descriptor));
        this.db.sql.exec('UPDATE office_units SET descriptor=? WHERE name=?', next, spec.name);
        return;
      }
      if (this.db.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM office_units').toArray()[0]!.count >= MAX_STORAGE_UNITS) {
        throw new Error('Workspace storage unit limit reached');
      }
      this.reserveMetadata(utf8Bytes(next));
      this.db.sql.exec('INSERT INTO office_units VALUES(?,?)', spec.name, next);
    });
    return this.loadUnit(spec.name);
  }
  loadUnit(name: string) {
    const row = this.db.sql.exec<{ descriptor: string }>('SELECT descriptor FROM office_units WHERE name=?', name).toArray()[0];
    if (!row) throw new Error('Storage unit not found');
    const spec = storedDescriptor.parse(parseJson(row.descriptor));
    if (spec.name !== name) throw new Error('Storage descriptor identity mismatch');
    const tables = emptyRecord<Record<string, unknown>>();
    for (const t of spec.tables) tables[t] = emptyRecord<unknown>();
    let global: unknown = null;
    for (const r of this.db.sql.exec<{ table_name: string; record_key: string; value: string }>('SELECT * FROM office_records WHERE unit=?', name).toArray()) {
      if (r.table_name === '$global') global = parseJson(r.value); else if (tables[r.table_name]) tables[r.table_name]![r.record_key] = parseJson(r.value);
    }
    return { tables, global };
  }
  mutateUnit(name: string, input: unknown) {
    const change = z.discriminatedUnion('op', [
      z.object({ op: z.literal('put'), table: z.string(), key: z.string().max(512), value: z.unknown() }),
      z.object({ op: z.literal('delete'), table: z.string(), keys: z.array(z.string().max(512)).max(10000) }),
      z.object({ op: z.literal('global'), value: z.unknown() }),
    ]).parse(input);
    const row = this.db.sql.exec<{ descriptor: string }>('SELECT descriptor FROM office_units WHERE name=?', name).toArray()[0];
    if (!row) throw new Error('Storage unit not found');
    const spec = storedDescriptor.parse(parseJson(row.descriptor));
    if (spec.name !== name) throw new Error('Storage descriptor identity mismatch');
    if (change.op === 'global' ? !spec.hasGlobal : !spec.tables.includes(change.table)) throw new Error('Undeclared storage table');
    this.db.transactionSync(() => {
      if (change.op === 'delete') for (const key of change.keys) {
        const previous=this.db.sql.exec<{bytes:number}>('SELECT LENGTH(CAST(value AS BLOB)) AS bytes FROM office_records WHERE unit=? AND table_name=? AND record_key=?',name,change.table,key).toArray()[0]?.bytes??0;
        this.reserveMetadata(-previous);this.db.sql.exec('DELETE FROM office_records WHERE unit=? AND table_name=? AND record_key=?', name, change.table, key);
      }
      else {
        const value = JSON.stringify(change.value); if (value === undefined || new TextEncoder().encode(value).length > 1024 * 1024) throw new Error('Invalid storage value');
        const previous=this.db.sql.exec<{bytes:number}>('SELECT LENGTH(CAST(value AS BLOB)) AS bytes FROM office_records WHERE unit=? AND table_name=? AND record_key=?',name,change.op==='global'?'$global':change.table,change.op==='global'?'':change.key).toArray()[0]?.bytes??0;
        this.reserveMetadata(new TextEncoder().encode(value).length-previous);
        this.db.sql.exec('INSERT INTO office_records VALUES(?,?,?,?) ON CONFLICT(unit,table_name,record_key) DO UPDATE SET value=excluded.value', name, change.op === 'global' ? '$global' : change.table, change.op === 'global' ? '' : change.key, value);
      }
    });
    return { ok: true };
  }
}

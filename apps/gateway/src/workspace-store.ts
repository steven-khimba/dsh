import { z } from 'zod';

export interface SqlExecutor { exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]): { toArray(): T[] }; }
export interface SqlDatabase { sql: SqlExecutor; transactionSync<T>(callback: () => T): T; }
const identifier = z.string().min(1).max(256);
const event = z.looseObject({ seq: z.number().int().nonnegative() });
const descriptor = z.object({ name: z.string().regex(/^[a-z][a-z0-9_]*$/), version: z.number().int().nonnegative(), tables: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)), hasGlobal: z.boolean() });
const promptReceipt = z.object({ sessionId: identifier, requestId: identifier, fingerprint: z.string().regex(/^[a-f0-9]{64}$/), owner: identifier }).strict();

/** The same ordered SQL store is exercised by tests and the Durable Object. */
export class WorkspaceStore {
  constructor(private db: SqlDatabase) {
    db.sql.exec('CREATE TABLE IF NOT EXISTS office_sessions (id TEXT PRIMARY KEY,header TEXT NOT NULL,inherited INTEGER NOT NULL,next_seq INTEGER NOT NULL DEFAULT 0)');
    db.sql.exec('CREATE TABLE IF NOT EXISTS office_events (session_id TEXT NOT NULL,seq INTEGER NOT NULL,event TEXT NOT NULL,PRIMARY KEY(session_id,seq))');
    db.sql.exec("CREATE TABLE IF NOT EXISTS office_prompt_receipts (session_id TEXT NOT NULL,request_id TEXT NOT NULL,fingerprint TEXT NOT NULL,owner TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','complete')),status INTEGER,response TEXT,content_type TEXT,PRIMARY KEY(session_id,request_id))");
    db.sql.exec('CREATE TABLE IF NOT EXISTS office_units (name TEXT PRIMARY KEY,descriptor TEXT NOT NULL)');
    db.sql.exec('CREATE TABLE IF NOT EXISTS office_records (unit TEXT NOT NULL,table_name TEXT NOT NULL,record_key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(unit,table_name,record_key))');
    db.sql.exec('CREATE TABLE IF NOT EXISTS office_tombstones (kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id))');
    db.sql.exec('CREATE TABLE IF NOT EXISTS office_metadata_quota (id INTEGER PRIMARY KEY CHECK(id=1),bytes INTEGER NOT NULL)');
    db.sql.exec('INSERT OR IGNORE INTO office_metadata_quota VALUES(1,0)');
  }
  private reserveMetadata(delta: number) {
    if (!this.db.sql.exec('UPDATE office_metadata_quota SET bytes=MAX(0,bytes+?) WHERE id=1 AND bytes+?<=268435456 RETURNING id',delta,delta).toArray().length) throw new Error('Conversation storage limit reached. Delete old conversations to continue');
  }
  session(id: string) {
    identifier.parse(id);
    const row = this.db.sql.exec<{ id: string; header: string; inherited: number; next_seq: number }>('SELECT * FROM office_sessions WHERE id=?', id).toArray()[0];
    return row ? { header: JSON.parse(row.header), inheritedEventCount: row.inherited, eventCount: row.next_seq, revision: String(row.next_seq) } : null;
  }
  createSession(input: unknown) {
    const value = z.object({ header: z.looseObject({ id: identifier }), inheritedEventCount: z.number().int().nonnegative().default(0) }).parse(input);
    if (this.db.sql.exec('SELECT id FROM office_tombstones WHERE kind=? AND id=?', 'session', value.header.id).toArray().length) throw new Error('Session was deleted');
    if (this.session(value.header.id)) throw new Error('Session already exists');
    if (this.db.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM office_sessions').toArray()[0]!.count >= 500) throw new Error('Delete an old conversation before creating another');
    if (JSON.stringify(value.header).length > 65536) throw new Error('Session header is too large');
    this.db.transactionSync(() => { const header=JSON.stringify(value.header);this.reserveMetadata(new TextEncoder().encode(header).length);this.db.sql.exec('INSERT INTO office_sessions(id,header,inherited) VALUES(?,?,?)', value.header.id, header, value.inheritedEventCount); });
    return this.session(value.header.id);
  }
  listSessions() {
    return this.db.sql.exec<{ id: string }>('SELECT id FROM office_sessions ORDER BY id').toArray().map(r => {
      const row=this.db.sql.exec<{event:string}>(`SELECT event FROM office_events WHERE session_id=? AND json_extract(event,'$.type')='session/title' ORDER BY seq DESC LIMIT 1`,r.id).toArray()[0];
      const title=row?JSON.parse(row.event)?.data?.title:undefined;
      return {...this.session(r.id),title:typeof title==='string'?title:'Untitled conversation'};
    });
  }
  readEvents(id: string, offset = 0, length = 1000) {
    if (!this.session(id)) throw new Error('Session not found');
    z.number().int().nonnegative().parse(offset); z.number().int().min(1).max(1000).parse(length);
    return this.db.sql.exec<{ event: string }>('SELECT event FROM office_events WHERE session_id=? AND seq>=? ORDER BY seq LIMIT ?', id, offset, length).toArray().map(r => JSON.parse(r.event));
  }
  append(id: string, input: unknown) {
    const events = z.array(event).max(1000).parse(input);
    return this.db.transactionSync(() => {
      const stored = this.session(id); if (!stored) throw new Error('Session not found');
      if (!events.length) return stored;
      const first = events[0]!.seq;
      for (let i = 0; i < events.length; i++) if (events[i]!.seq !== first + i) throw new Error('Non-contiguous session events');
      // A lost HTTP response may be retried, but committed records can never change.
      if (first < stored.eventCount) {
        const previous = this.readEvents(id, first, events.length);
        if (previous.length !== events.length || previous.some((v, i) => JSON.stringify(v) !== JSON.stringify(events[i]))) throw new Error('Session history conflict');
        return stored;
      }
      if (first !== stored.eventCount) throw new Error('Session sequence gap');
      if (first + events.length > 50000) throw new Error('Conversation event limit reached. Start a new conversation');
      for (const item of events) {
        const json = JSON.stringify(item); if (new TextEncoder().encode(json).length > 512 * 1024) throw new Error('Session event is too large');
        this.reserveMetadata(new TextEncoder().encode(json).length);
        this.db.sql.exec('INSERT INTO office_events VALUES(?,?,?)', id, item.seq, json);
      }
      this.db.sql.exec('UPDATE office_sessions SET next_seq=? WHERE id=?', first + events.length, id);
      return this.session(id);
    });
  }
  claimPrompt(input: unknown) {
    const value = promptReceipt.parse(input);
    return this.db.transactionSync(() => {
      if (!this.session(value.sessionId)) throw new Error('Session not found');
      const existing = this.db.sql.exec<{ fingerprint: string; owner: string; state: string; status: number | null; response: string | null; content_type: string | null }>('SELECT fingerprint,owner,state,status,response,content_type FROM office_prompt_receipts WHERE session_id=? AND request_id=?', value.sessionId, value.requestId).toArray()[0];
      if (!existing) {
        this.db.sql.exec("INSERT INTO office_prompt_receipts(session_id,request_id,fingerprint,owner,state) VALUES(?,?,?,?,'pending')", value.sessionId, value.requestId, value.fingerprint, value.owner);
        return { state: 'claimed' as const };
      }
      if (existing.fingerprint !== value.fingerprint) return { state: 'conflict' as const };
      if (existing.state === 'complete') return { state: 'complete' as const, status: existing.status ?? 200, response: existing.response ?? '', contentType: existing.content_type ?? 'application/json' };
      const persisted = this.db.sql.exec<{ found: number }>("SELECT 1 AS found FROM office_events WHERE session_id=? AND json_extract(event,'$.type')='agent/inbox/spliced' AND json_extract(event,'$.data.inserted[0].source.rpcId')=? LIMIT 1", value.sessionId, value.requestId).toArray().length > 0;
      if (persisted) {
        const response = JSON.stringify({ result: { ok: true, value: { accepted: true } } });
        this.db.sql.exec("UPDATE office_prompt_receipts SET state='complete',status=200,response=?,content_type='application/json' WHERE session_id=? AND request_id=?", response, value.sessionId, value.requestId);
        return { state: 'complete' as const, status: 200, response, contentType: 'application/json' };
      }
      if (existing.owner !== value.owner) {
        this.db.sql.exec('UPDATE office_prompt_receipts SET owner=? WHERE session_id=? AND request_id=?', value.owner, value.sessionId, value.requestId);
        return { state: 'claimed' as const };
      }
      return { state: 'pending' as const };
    });
  }
  completePrompt(input: unknown) {
    const value = promptReceipt.extend({ status: z.number().int().min(100).max(599), response: z.string().max(1024 * 1024), contentType: z.string().max(256) }).parse(input);
    const changed = this.db.sql.exec("UPDATE office_prompt_receipts SET state='complete',status=?,response=?,content_type=? WHERE session_id=? AND request_id=? AND fingerprint=? AND owner=? AND state='pending' RETURNING request_id", value.status, value.response, value.contentType, value.sessionId, value.requestId, value.fingerprint, value.owner).toArray().length;
    if (!changed) throw new Error('Prompt receipt is no longer owned by this runtime');
    return { ok: true };
  }
  releasePrompt(input: unknown) {
    const value = promptReceipt.parse(input);
    this.db.sql.exec("DELETE FROM office_prompt_receipts WHERE session_id=? AND request_id=? AND fingerprint=? AND owner=? AND state='pending'", value.sessionId, value.requestId, value.fingerprint, value.owner);
    return { ok: true };
  }
  deleteSession(id: string) {
    this.db.transactionSync(() => {
      this.db.sql.exec('INSERT OR IGNORE INTO office_tombstones VALUES(?,?)', 'session', identifier.parse(id));
      const bytes=this.db.sql.exec<{ bytes: number }>(`SELECT (SELECT COALESCE(SUM(LENGTH(CAST(event AS BLOB))),0) FROM office_events WHERE session_id=?) + (SELECT COALESCE(SUM(LENGTH(CAST(header AS BLOB))),0) FROM office_sessions WHERE id=?) AS bytes`,id,id).toArray()[0]!.bytes;
      this.reserveMetadata(-bytes);
      this.db.sql.exec('DELETE FROM office_events WHERE session_id=?', id);
      this.db.sql.exec('DELETE FROM office_prompt_receipts WHERE session_id=?', id);
      this.db.sql.exec('DELETE FROM office_sessions WHERE id=?', id);
      // Derived UI records must not retain a deleted conversation's title or content.
      for (const row of this.db.sql.exec<{ unit: string; table_name: string; record_key: string; value: string }>('SELECT * FROM office_records').toArray()) {
        if(row.unit==='workspace') {
          const value=JSON.parse(row.value);
          for(const key of ['sessionIds','archivedSessionIds','pinnedSessionIds'])if(Array.isArray(value[key]))value[key]=value[key].filter((sessionId:unknown)=>sessionId!==id);
          const next=JSON.stringify(value);this.reserveMetadata(new TextEncoder().encode(next).length-new TextEncoder().encode(row.value).length);
          this.db.sql.exec('UPDATE office_records SET value=? WHERE unit=? AND table_name=? AND record_key=?',next,row.unit,row.table_name,row.record_key);
          continue;
        }
        if (row.record_key === id || row.value.includes(JSON.stringify(id))) { this.reserveMetadata(-new TextEncoder().encode(row.value).length); this.db.sql.exec('DELETE FROM office_records WHERE unit=? AND table_name=? AND record_key=?', row.unit,row.table_name,row.record_key); }
      }
    });
  }
  openUnit(input: unknown) {
    const spec = descriptor.parse(input);
    const existing = this.db.sql.exec<{ descriptor: string }>('SELECT descriptor FROM office_units WHERE name=?', spec.name).toArray()[0];
    if (existing) {
      const current = descriptor.parse(JSON.parse(existing.descriptor));
      if (current.version !== spec.version) throw new Error('Storage version mismatch');
      this.db.sql.exec('UPDATE office_units SET descriptor=? WHERE name=?', JSON.stringify(spec), spec.name);
    } else this.db.sql.exec('INSERT INTO office_units VALUES(?,?)', spec.name, JSON.stringify(spec));
    return this.loadUnit(spec.name);
  }
  loadUnit(name: string) {
    const row = this.db.sql.exec<{ descriptor: string }>('SELECT descriptor FROM office_units WHERE name=?', name).toArray()[0];
    if (!row) throw new Error('Storage unit not found');
    const spec = descriptor.parse(JSON.parse(row.descriptor));
    const tables: Record<string, Record<string, unknown>> = Object.create(null);
    for (const t of spec.tables) tables[t] = Object.create(null);
    let global: unknown = null;
    for (const r of this.db.sql.exec<{ table_name: string; record_key: string; value: string }>('SELECT * FROM office_records WHERE unit=?', name).toArray()) {
      if (r.table_name === '$global') global = JSON.parse(r.value); else if (tables[r.table_name]) tables[r.table_name]![r.record_key] = JSON.parse(r.value);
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
    const spec = descriptor.parse(JSON.parse(row.descriptor));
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

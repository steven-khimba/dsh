import type { SqlExecutor } from './workspace-store.js';

export interface EncodedWorkspaceEvent<T extends { seq: number }> {
  item: T;
  json: string;
  bytes: number;
}

export const MAX_WORKSPACE_EVENT_BYTES = 512 * 1024;
const MAX_INSERT_ROWS = 32;
const MAX_INSERT_BYTES = 1024 * 1024;
const encoder = new TextEncoder();
const TITLE_INDEX_SQL = `CREATE INDEX IF NOT EXISTS office_event_titles
  ON office_events(session_id,seq DESC)
  WHERE json_extract(event,'$.type')='session/title'`;
const REPLACEMENT_INDEX_SQL = `CREATE INDEX IF NOT EXISTS office_event_replacements
  ON office_events(session_id,seq)
  WHERE json_extract(event,'$.surfaceOp.op')='replace'`;

const normaliseIndex = (value: string) => value.replace(/\bIF\s+NOT\s+EXISTS\b/iu, '').replace(/\s+/gu, ' ').trim().toLowerCase();

export function ensureSqliteIndexes(
  sql: SqlExecutor, indexes: ReadonlyArray<readonly [string, string]>, incompatibleMessage: string,
): void {
  for (const [name, declaration] of indexes) {
    sql.exec(declaration);
    const stored = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='index' AND name=?", name).toArray()[0]?.sql;
    if (stored === undefined || normaliseIndex(stored) !== normaliseIndex(declaration)) throw new Error(incompatibleMessage);
  }
}

export function ensureWorkspaceEventIndexes(sql: SqlExecutor): void {
  ensureSqliteIndexes(sql, [
    ['office_event_titles', TITLE_INDEX_SQL],
    ['office_event_replacements', REPLACEMENT_INDEX_SQL],
  ], 'Workspace event index is incompatible.');
}

export function encodeWorkspaceEvents<T extends { seq: number }>(events: readonly T[]): Array<EncodedWorkspaceEvent<T>> {
  return events.map(item => {
    const json = JSON.stringify(item);
    return { item, json, bytes: encoder.encode(json).length };
  });
}

export function insertWorkspaceEvents<T extends { seq: number }>(
  sql: SqlExecutor, sessionId: string, events: readonly EncodedWorkspaceEvent<T>[],
): void {
  for (let start = 0; start < events.length;) {
    let end = start;
    let chunkBytes = 0;
    while (end < events.length && end - start < MAX_INSERT_ROWS
      && (end === start || chunkBytes + events[end]!.bytes <= MAX_INSERT_BYTES)) {
      chunkBytes += events[end]!.bytes;
      end += 1;
    }
    const chunk = events.slice(start, end);
    const bindings: SqlStorageValue[] = [];
    for (const event of chunk) bindings.push(sessionId, event.item.seq, event.json);
    sql.exec(`INSERT INTO office_events(session_id,seq,event) VALUES ${chunk.map(() => '(?,?,?)').join(',')}`, ...bindings);
    start = end;
  }
}

import type { WorkspaceStore } from './workspace-store.js';

type TodoRecords = Parameters<Parameters<WorkspaceStore['todoTransaction']>[0]>[0];
const day = 24 * 60 * 60 * 1000;
export const TODO_RECEIPT_RETENTION = 30 * day;
export const TODO_PROACTIVE_RETENTION = 7 * day;
export const TODO_PROMPT_GRANT_RETENTION = day;
const groups = [
  { prefix: 'receipt:', retention: TODO_RECEIPT_RETENTION },
  { prefix: 'conversation-receipt:', retention: TODO_RECEIPT_RETENTION },
  { prefix: 'conversation-unlink:', retention: TODO_RECEIPT_RETENTION },
  { prefix: 'proactive:receipt:', retention: TODO_PROACTIVE_RETENTION },
  { prefix: 'prompt-grant:', retention: TODO_PROMPT_GRANT_RETENTION },
] as const;
const pageSize = 100;

// This partial index is over the existing Workspace DO table, not a new
// entity. Invalid/legacy values sort first so maintenance can reclaim them.
export const TODO_RECEIPT_DOMAIN_SQL = "record_key GLOB 'receipt:*' OR record_key GLOB 'conversation-receipt:*' OR record_key GLOB 'conversation-unlink:*' OR record_key GLOB 'proactive:receipt:*' OR record_key GLOB 'prompt-grant:*'";
export const TODO_RECEIPT_CREATED_SQL = "CASE WHEN json_valid(value) THEN CASE WHEN json_type(value,'$.createdAt') IN ('integer','real') AND json_extract(value,'$.createdAt') BETWEEN 0 AND 4102444800000 THEN json_extract(value,'$.createdAt') ELSE -1 END ELSE -1 END";
export const TODO_RECEIPT_EXPIRY_SQL = `CASE WHEN json_valid(value) THEN CASE WHEN json_type(value,'$.createdAt') IN ('integer','real') AND json_extract(value,'$.createdAt') BETWEEN 0 AND 4102444800000 THEN json_extract(value,'$.createdAt') + CASE WHEN record_key GLOB 'proactive:receipt:*' THEN ${String(TODO_PROACTIVE_RETENTION)} WHEN record_key GLOB 'prompt-grant:*' THEN ${String(TODO_PROMPT_GRANT_RETENTION)} ELSE ${String(TODO_RECEIPT_RETENTION)} END ELSE -1 END ELSE -1 END`;
export const TODO_RECEIPT_INDEX_SQL = `CREATE INDEX IF NOT EXISTS office_todo_receipt_expiry ON office_records (${TODO_RECEIPT_EXPIRY_SQL}, record_key) WHERE unit='todo' AND table_name='data' AND (${TODO_RECEIPT_DOMAIN_SQL})`;
export const TODO_RECEIPT_CREATED_INDEX_SQL = `CREATE INDEX IF NOT EXISTS office_todo_receipt_created ON office_records (${TODO_RECEIPT_CREATED_SQL}, record_key) WHERE unit='todo' AND table_name='data' AND (${TODO_RECEIPT_DOMAIN_SQL})`;

export function todoReceiptState(raw: string, retention: number): 'live' | 'expired' | 'invalid' {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || !('createdAt' in value)
      || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)
      || value.createdAt < 0 || value.createdAt > 4102444800000 || value.createdAt > Date.now()) return 'invalid';
    return value.createdAt <= Date.now() - retention ? 'expired' : 'live';
  } catch { return 'invalid'; }
}

/** A malformed receipt has no trustworthy ownership and must not retain
 * private payloads or prevent deletion of the owning task/conversation. */
export function todoReceiptReferencesOrInvalid(raw: string, field: 'taskId' | 'sessionId', id: string): boolean {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return true;
    const reference = (value as Record<string, unknown>)[field];
    return typeof reference !== 'string' || reference === id;
  } catch { return true; }
}

function page(records: TodoRecords, prefix: string, after: string, limit: number): Array<{ key: string; value: string }> {
  // Production uses the primary-key range query. The fallback supports the
  // small in-memory domain fixtures used by existing tests.
  if (typeof records.listPage === 'function') return records.listPage(prefix, after, limit);
  return records.list(prefix).filter(row => row.key > after).sort((a, b) => a.key.localeCompare(b.key)).slice(0, limit);
}

export function todoReceiptCount(records: TodoRecords, prefix: string): number {
  return typeof records.count === 'function' ? records.count(prefix) : records.list(prefix).length;
}

/** Discover pre-existing receipts when a workspace is first reopened after upgrade. */
export function hasTodoReceipts(records: TodoRecords): boolean {
  return groups.some(group => page(records, group.prefix, '', 1).length > 0);
}

/** Do bounded indexed cleanup without adding metered cursor state. A currently
 * retried key stays available for its handler to reject rather than replay. */
export function pruneExpiredTodoReceipts(records: TodoRecords, currentKey?: string): { more: boolean; retained: boolean } {
  // The fallback is only used by small in-memory domain fixtures.
  const rows = typeof records.expiredReceipts === 'function'
    ? records.expiredReceipts(Date.now(), pageSize + 1, currentKey)
    : groups.flatMap(group => records.list(group.prefix).filter(row => row.key !== currentKey && todoReceiptState(row.value, group.retention) !== 'live')).slice(0, pageSize + 1);
  for (const row of rows.slice(0, pageSize)) records.remove(row.key);
  return { more: rows.length > pageSize, retained: rows.length > pageSize || hasTodoReceipts(records) };
}

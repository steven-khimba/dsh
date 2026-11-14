import type { OfficeClient } from './office-client.js';

export type AuditValue = null | boolean | number | string | readonly AuditValue[] | { readonly [key: string]: AuditValue };

export interface AuditCursor {
  readonly at: string;
  readonly id?: string;
  readonly key?: string;
}

export interface AuditChange {
  readonly field: string;
  readonly before?: AuditValue;
  readonly after?: AuditValue;
  readonly redacted?: boolean;
}

export interface AuditEvent {
  readonly id: string;
  readonly source: 'history' | 'audit';
  readonly action: string;
  readonly kind: string | null;
  readonly recordId: string | null;
  readonly actor: string;
  readonly at: string;
  readonly changes: readonly AuditChange[];
  readonly details?: Readonly<Record<string, AuditValue>>;
}

export interface AuditPage {
  readonly items: readonly AuditEvent[];
  readonly next: AuditCursor | null;
}

export interface AuditSearchFilters {
  readonly kind?: string;
  readonly recordId?: string;
  readonly actor?: string;
  readonly action?: string;
  readonly from?: string;
  readonly to?: string;
}

export interface AuditClient {
  recordHistory(kind: string, id: string, before?: AuditCursor, signal?: AbortSignal): Promise<AuditPage>;
  search(filters: AuditSearchFilters, before?: AuditCursor, signal?: AbortSignal): Promise<AuditPage>;
}

type UnknownRecord = Record<string, unknown>;

function object(value: unknown): UnknownRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as UnknownRecord : undefined;
}

function auditValue(value: unknown): AuditValue | undefined {
  if (value === null || typeof value === 'boolean' || typeof value === 'string'
    || typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    const items = value.map(auditValue);
    return items.every((item): item is AuditValue => item !== undefined) ? items : undefined;
  }
  const record = object(value);
  if (!record) return undefined;
  const entries = Object.entries(record).map(([key, item]) => [key, auditValue(item)] as const);
  return entries.every((entry): entry is readonly [string, AuditValue] => entry[1] !== undefined)
    ? Object.fromEntries(entries) : undefined;
}

function requiredString(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(message);
  return value;
}

function timestamp(value: unknown, message: string): string {
  const result = requiredString(value, message);
  const canonical = result.includes('.') ? result : result.replace(/Z$/u, '.000Z');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(result)
    || Number.isNaN(Date.parse(result)) || new Date(result).toISOString() !== canonical) {
    throw new Error(message);
  }
  return result;
}

function nullableString(value: unknown, message: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error(message);
  return value;
}

function change(value: unknown): AuditChange {
  const item = object(value);
  if (!item || typeof item['field'] !== 'string' || item['field'].length === 0) {
    throw new Error('The CRM returned an invalid change history.');
  }
  const hasBefore = Object.hasOwn(item, 'before');
  const hasAfter = Object.hasOwn(item, 'after');
  const before = auditValue(item['before']);
  const after = auditValue(item['after']);
  if (hasBefore && before === undefined || hasAfter && after === undefined) {
    throw new Error('The CRM returned an invalid change history.');
  }
  return {
    field: item['field'], ...(hasBefore && before !== undefined ? { before } : {}),
    ...(hasAfter && after !== undefined ? { after } : {}),
    ...(item['redacted'] === true ? { redacted: true } : {}),
  };
}

function event(value: unknown): AuditEvent {
  const item = object(value);
  if (!item) throw new Error('The CRM returned an invalid audit event.');
  if (item['source'] !== 'history' && item['source'] !== 'audit') throw new Error('The CRM returned an invalid audit event.');
  const source = item['source'];
  const at = timestamp(item['at'], 'The CRM returned an invalid audit event.');
  const detailsValue = object(item['details']);
  if (item['details'] !== undefined && item['details'] !== null && !detailsValue) {
    throw new Error('The CRM returned an invalid audit event.');
  }
  const details = detailsValue === undefined ? undefined
    : auditValue(detailsValue) as Readonly<Record<string, AuditValue>> | undefined;
  if (detailsValue && details === undefined) throw new Error('The CRM returned an invalid audit event.');
  const storedChanges = detailsValue?.['changes'];
  if (storedChanges !== undefined && !Array.isArray(storedChanges)) throw new Error('The CRM returned an invalid change history.');
  const changesValue = Array.isArray(storedChanges) ? storedChanges : [];
  return {
    id: requiredString(item['id'], 'The CRM returned an incomplete audit event.'), source,
    action: requiredString(item['action'], 'The CRM returned an incomplete audit event.'),
    kind: nullableString(item['kind'], 'The CRM returned an invalid audit event.'),
    recordId: nullableString(item['recordId'] ?? item['record_id'], 'The CRM returned an invalid audit event.'),
    actor: requiredString(item['actor'], 'The CRM returned an incomplete audit event.'),
    at,
    changes: changesValue.map(change),
    ...(details === undefined ? {} : { details }),
  };
}

function cursor(value: unknown): AuditCursor | null {
  if (value === null || value === undefined) return null;
  const item = object(value);
  if (!item) throw new Error('The CRM returned an invalid audit cursor.');
  const id = typeof item['id'] === 'string' && item['id'].length > 0 ? item['id'] : undefined;
  const key = typeof item['key'] === 'string' && item['key'].length > 0 ? item['key'] : undefined;
  if (!id && !key) throw new Error('The CRM returned an invalid audit cursor.');
  return {
    at: timestamp(item['at'], 'The CRM returned an invalid audit cursor.'),
    ...(id ? { id } : {}), ...(key ? { key } : {}),
  };
}

function page(value: unknown): AuditPage {
  const result = object(value);
  if (!result || !Array.isArray(result['events'])) throw new Error('The CRM returned invalid audit history.');
  return { items: result['events'].map(event), next: cursor(result['next']) };
}

async function operation(client: OfficeClient, name: string, input: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
  const response = object(await client.request<unknown>(`/api/crm/operations/${encodeURIComponent(name)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, ...(signal === undefined ? {} : { signal }),
    body: JSON.stringify({ input }),
  }));
  if (!response || !Object.hasOwn(response, 'result')) throw new Error('The CRM response did not contain a result.');
  return response['result'];
}

export function createAuditClient(client: OfficeClient): AuditClient {
  return {
    async recordHistory(kind, id, before, signal) {
      return page(await operation(client, 'record.history', { kind, id, limit: 30, ...(before ? { before } : {}) }, signal));
    },
    async search(filters, before, signal) {
      return page(await operation(client, 'audit.search', { ...filters, limit: 50, ...(before ? { before } : {}) }, signal));
    },
  };
}

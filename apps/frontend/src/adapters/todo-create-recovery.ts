import { sha256Hex } from '../shared/crypto.js';
import type { TodoSource } from './todo-client.js';
import { asRecord as record } from '../shared/unknown.js';

// The owner retains receipts for 30 days. Stop two days earlier so modest
// client-clock rollback cannot carry a retry beyond the authoritative TTL.
export const TODO_CREATE_RETRY_WINDOW_MS = 28 * 24 * 60 * 60 * 1000;
export const TODO_CREATE_ATTEMPT_LEASE_MS = 35_000;
const prefix = 'dsh.todo.create.v1.';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const sourceTypes = new Set(['property', 'person', 'email', 'calendar', 'file', 'message', 'marketing', 'enquiry', 'crm_task']);

export interface TodoCreateIdentity {
  readonly userId: string;
  readonly organisationId: string;
  readonly workspaceId: string;
}
export interface TodoCreatePayload { readonly title: string; readonly sources?: readonly TodoSource[] }
/**
 * Persisted receipt carries only a SHA-256 digest of the payload, the request
 * identity and timestamps. Titles and sources stay in memory in the creating
 * surface; v1 receipts that stored the payload fail closed to review.
 */
export interface TodoCreateReceipt {
  readonly version: 2;
  readonly identity: TodoCreateIdentity;
  readonly requestId: string;
  readonly payloadDigest: string;
  readonly firstSentAt: number;
  readonly observedAt: number;
  readonly expired?: true;
  readonly leaseUntil?: number;
  readonly leaseId?: string;
}
export type TodoCreateInspection =
  | { readonly state: 'none' }
  | { readonly state: 'retryable'; readonly receipt: TodoCreateReceipt }
  | { readonly state: 'review'; readonly reason: 'expired' | 'clock' | 'invalid'; readonly receipt?: TodoCreateReceipt };
export interface TodoCreateStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

export class TodoCreateRecoveryError extends Error {
  constructor(readonly code: 'storage' | 'review' | 'different_payload' | 'in_flight', message: string, readonly inspection?: TodoCreateInspection, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TodoCreateRecoveryError';
  }
}


function validIdentity(value: unknown): TodoCreateIdentity | undefined {
  const item = record(value);
  if (!item || typeof item['userId'] !== 'string' || !item['userId']
    || typeof item['organisationId'] !== 'string' || !item['organisationId']
    || typeof item['workspaceId'] !== 'string' || !item['workspaceId']) return undefined;
  return { userId: item['userId'], organisationId: item['organisationId'], workspaceId: item['workspaceId'] };
}

function validSource(value: unknown): TodoSource | undefined {
  const item = record(value);
  if (!item || Object.keys(item).some(key => !['type', 'id', 'parentId'].includes(key))
    || typeof item['type'] !== 'string' || !sourceTypes.has(item['type'])
    || typeof item['id'] !== 'string' || !item['id'] || item['id'].length > 1024
    || item['parentId'] !== undefined && (typeof item['parentId'] !== 'string' || !item['parentId'] || item['parentId'].length > 512)) return undefined;
  return { type: item['type'], id: item['id'], ...(typeof item['parentId'] === 'string' ? { parentId: item['parentId'] } : {}) };
}

function validPayload(value: unknown): TodoCreatePayload | undefined {
  const item = record(value);
  if (!item || Object.keys(item).some(key => !['title', 'sources'].includes(key))
    || typeof item['title'] !== 'string' || !item['title'].trim() || item['title'].length > 200
    || item['sources'] !== undefined && (!Array.isArray(item['sources']) || item['sources'].length > 20)) return undefined;
  if (item['sources'] === undefined) return { title: item['title'] };
  const sources = (item['sources'] as unknown[]).map(validSource);
  if (sources.some(source => source === undefined)) return undefined;
  return { title: item['title'], sources: sources as TodoSource[] };
}

const payloadDigestPattern = /^[a-f0-9]{64}$/u;

function validReceipt(value: unknown): TodoCreateReceipt | undefined {
  const item = record(value);
  const identity = validIdentity(item?.['identity']);
  if (!item || item['version'] !== 2 || !identity
    || typeof item['requestId'] !== 'string' || !uuid.test(item['requestId'])
    || typeof item['payloadDigest'] !== 'string' || !payloadDigestPattern.test(item['payloadDigest'])
    || typeof item['firstSentAt'] !== 'number' || !Number.isFinite(item['firstSentAt']) || item['firstSentAt'] < 0
    || typeof item['observedAt'] !== 'number' || !Number.isFinite(item['observedAt']) || item['observedAt'] < item['firstSentAt']
    || item['expired'] !== undefined && item['expired'] !== true
    || item['leaseUntil'] !== undefined && (typeof item['leaseUntil'] !== 'number' || !Number.isFinite(item['leaseUntil']) || item['leaseUntil'] < item['firstSentAt'])
    || item['leaseId'] !== undefined && (typeof item['leaseId'] !== 'string' || !uuid.test(item['leaseId']))
    || (item['leaseUntil'] === undefined) !== (item['leaseId'] === undefined)) return undefined;
  return { version: 2, identity, requestId: item['requestId'], payloadDigest: item['payloadDigest'], firstSentAt: item['firstSentAt'], observedAt: item['observedAt'], ...(item['expired'] === true ? { expired: true as const } : {}), ...(typeof item['leaseUntil'] === 'number' && typeof item['leaseId'] === 'string' ? { leaseUntil: item['leaseUntil'], leaseId: item['leaseId'] } : {}) };
}

const payloadDigestOf = (payload: TodoCreatePayload): Promise<string> => sha256Hex(JSON.stringify(payload));

const sameIdentity = (left: TodoCreateIdentity, right: TodoCreateIdentity) =>
  left.userId === right.userId && left.organisationId === right.organisationId && left.workspaceId === right.workspaceId;
const samePayloadDigest = (left: string, right: string) => left === right;
const storageKey = (identity: TodoCreateIdentity) =>
  `${prefix}${encodeURIComponent(identity.userId)}.${encodeURIComponent(identity.organisationId)}.${encodeURIComponent(identity.workspaceId)}`;
const storageFailure = (action: 'read' | 'save' | 'clear', cause: unknown) =>
  new TodoCreateRecoveryError('storage', `This tab cannot ${action} the recovery information for this to-do. No new request was sent.`, undefined, { cause });

/**
 * One tab-scoped receipt is shared by every create surface for an exact owner.
 * It is written before transport dispatch and removed only after a confirmed
 * response or an explicit user discard.
 */
export function createTodoCreateRecovery(identity: TodoCreateIdentity, options: {
  readonly storage?: TodoCreateStorage;
  readonly now?: () => number;
  readonly randomUUID?: () => string;
} = {}) {
  if (!validIdentity(identity)) throw new Error('A complete To-Do recovery identity is required.');
  const storage = options.storage ?? sessionStorage;
  // Resolve the wall clock at each decision so clock changes are detected
  // after the controller is created as well as across reloads.
  const now = options.now ?? (() => Date.now());
  const randomUUID = options.randomUUID ?? (() => crypto.randomUUID());
  const key = storageKey(identity);

  const raw = (): string | null => {
    try { return storage.getItem(key); }
    catch (error) { throw storageFailure('read', error); }
  };
  const write = (receipt: TodoCreateReceipt): void => {
    try { storage.setItem(key, JSON.stringify(receipt)); }
    catch (error) { throw storageFailure('save', error); }
  };
  const remove = (): void => {
    try { storage.removeItem(key); }
    catch (error) { throw storageFailure('clear', error); }
  };
  const inspect = (): TodoCreateInspection => {
    const stored = raw();
    if (stored === null) return { state: 'none' };
    let parsed: unknown;
    try { parsed = JSON.parse(stored) as unknown; }
    catch { return { state: 'review', reason: 'invalid' }; }
    const receipt = validReceipt(parsed);
    if (!receipt || !sameIdentity(receipt.identity, identity)) return { state: 'review', reason: 'invalid' };
    const current = now();
    if (receipt.expired === true) return { state: 'review', reason: 'expired', receipt };
    if (!Number.isFinite(current) || current < receipt.firstSentAt || current < receipt.observedAt) return { state: 'review', reason: 'clock', receipt };
    if (current - receipt.firstSentAt >= TODO_CREATE_RETRY_WINDOW_MS) {
      const expired = { ...receipt, observedAt: current, expired: true as const };
      write(expired);
      return { state: 'review', reason: 'expired', receipt: expired };
    }
    const observed = { ...receipt, observedAt: current };
    write(observed);
    return { state: 'retryable', receipt: observed };
  };

  return {
    inspect,
    async reserve(payload: TodoCreatePayload, expectedRequestId: string | null): Promise<TodoCreateReceipt> {
      const checked = validPayload(payload);
      if (!checked) throw new Error('The to-do create payload is invalid.');
      const digest = await payloadDigestOf(checked);
      const current = inspect();
      if (current.state === 'review') throw new TodoCreateRecoveryError('review', 'An earlier to-do request needs review before another request can be sent.', current);
      if (current.state === 'retryable') {
        if (expectedRequestId === null || current.receipt.requestId !== expectedRequestId) {
          throw new TodoCreateRecoveryError('review', 'This to-do request changed in another view. Check your to-dos before sending anything else.', current);
        }
        if (!samePayloadDigest(current.receipt.payloadDigest, digest)) throw new TodoCreateRecoveryError('different_payload', 'An earlier to-do may already have been saved. Review or discard that exact request before starting another.', current);
        return current.receipt;
      }
      if (expectedRequestId !== null) {
        throw new TodoCreateRecoveryError('review', 'This to-do request was completed or discarded in another view. Refresh and check your to-dos before sending anything else.', current);
      }
      const timestamp = now();
      if (!Number.isFinite(timestamp) || timestamp < 0) throw new TodoCreateRecoveryError('review', 'The browser clock cannot safely start this request.', { state: 'review', reason: 'clock' });
      const receipt: TodoCreateReceipt = { version: 2, identity: { ...identity }, requestId: randomUUID(), payloadDigest: digest, firstSentAt: timestamp, observedAt: timestamp };
      if (!uuid.test(receipt.requestId)) throw new Error('The browser could not create a valid request identifier.');
      write(receipt);
      return receipt;
    },
    beginAttempt(requestId: string): TodoCreateReceipt {
      const current = inspect();
      if (current.state !== 'retryable' || current.receipt.requestId !== requestId) {
        throw new TodoCreateRecoveryError('review', 'This to-do request is no longer available to retry. Check your to-dos before sending anything else.', current);
      }
      const timestamp = now();
      if (current.receipt.leaseUntil !== undefined && current.receipt.leaseUntil > timestamp) {
        throw new TodoCreateRecoveryError('in_flight', 'This exact to-do request is still being sent in another view. Wait before retrying or discarding it.', current);
      }
      const leased = { ...current.receipt, observedAt: timestamp, leaseUntil: timestamp + TODO_CREATE_ATTEMPT_LEASE_MS, leaseId: randomUUID() };
      if (!uuid.test(leased.leaseId)) throw new Error('The browser could not create a valid attempt identifier.');
      write(leased);
      return leased;
    },
    confirm(requestId: string): void {
      const current = inspect();
      if (current.state !== 'retryable' || current.receipt.requestId !== requestId) {
        throw new TodoCreateRecoveryError('review', 'The saved to-do response did not match this tab\'s recovery information.', current);
      }
      remove();
    },
    failDefinitive(requestId: string, leaseId: string): void {
      const stored = raw();
      if (stored === null) return;
      let parsed: unknown;
      try { parsed = JSON.parse(stored) as unknown; } catch { throw new TodoCreateRecoveryError('review', 'The to-do recovery information changed while the request was running.'); }
      const receipt = validReceipt(parsed);
      if (!receipt || !sameIdentity(receipt.identity, identity) || receipt.requestId !== requestId || receipt.leaseId !== leaseId) {
        throw new TodoCreateRecoveryError('review', 'The to-do recovery information changed while the request was running.');
      }
      remove();
    },
    markExpired(requestId: string): void {
      const current = inspect();
      if (current.state !== 'retryable' || current.receipt.requestId !== requestId) {
        throw new TodoCreateRecoveryError('review', 'The expired to-do request did not match this tab\'s recovery information.', current);
      }
      write({ ...current.receipt, expired: true });
    },
    discard(requestId?: string): boolean {
      const stored = raw();
      if (stored === null) return false;
      let parsed: unknown;
      try { parsed = JSON.parse(stored) as unknown; } catch { parsed = undefined; }
      const receipt = validReceipt(parsed);
      if (receipt && sameIdentity(receipt.identity, identity) && receipt.leaseUntil !== undefined && receipt.leaseUntil > now()) return false;
      if (requestId !== undefined && (!receipt || !sameIdentity(receipt.identity, identity) || receipt.requestId !== requestId)) return false;
      remove();
      return true;
    },
  };
}

/** Best-effort privacy cleanup on identity loss or explicit sign-out. */
export function clearTodoCreateRecoveries(userId: string, storage: TodoCreateStorage = sessionStorage): void {
  if (!userId || storage.key === undefined || storage.length === undefined) return;
  const userPrefix = `${prefix}${encodeURIComponent(userId)}.`;
  try {
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key?.startsWith(userPrefix)) storage.removeItem(key);
    }
  } catch { /* Sign-out cleanup is best-effort when browser storage is unavailable. */ }
}

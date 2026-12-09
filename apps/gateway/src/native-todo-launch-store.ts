import { z } from 'zod';
import { gatewayIdentifier } from './security.js';
import { pruneExpiredTodoReceipts, todoReceiptCount, todoReceiptState, TODO_RECEIPT_RETENTION } from './todo-receipts.js';
import type { TodoRecords } from './todo-records.js';
import type { WorkspaceStore } from './workspace-store.js';

const propertyIdSchema = gatewayIdentifier(128);
const conversationIdSchema = z.string().regex(/^ios-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u);
const baseInputSchema = z.strictObject({
  requestId: z.uuid(), taskId: z.uuid(), expectedRevision: z.number().int().positive(),
  conversationId: conversationIdSchema, propertyId: propertyIdSchema.optional(),
});
const preparedInputSchema = baseInputSchema.extend({
  contextFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  property: z.strictObject({ propertyId: propertyIdSchema, propertyRevision: z.number().int().positive() }).optional(),
});
const sessionBodySchema = z.strictObject({
  header: z.looseObject({ id: conversationIdSchema }), inheritedEventCount: z.literal(0).optional(),
});
const taskSchema = z.looseObject({
  id: z.uuid(), revision: z.number().int().positive(), archived: z.boolean(),
  conversations: z.array(z.string().min(1).max(256)).max(20), updatedAt: z.string(),
});
const receiptSchema = z.strictObject({
  taskId: z.uuid(), sessionId: conversationIdSchema, expectedRevision: z.number().int().positive(),
  state: z.literal('linked'), createdAt: z.number(), native: z.literal(true), conversationId: conversationIdSchema,
  contextFingerprint: z.string().regex(/^[a-f0-9]{64}$/u), requestedPropertyId: propertyIdSchema.optional(),
  propertyId: propertyIdSchema.optional(),
  propertyRevision: z.number().int().positive().optional(),
});

export type NativeTodoLaunchInput = z.infer<typeof baseInputSchema>;
export type PreparedNativeTodoLaunchInput = z.infer<typeof preparedInputSchema>;
export type NativeTodoLaunchTask = z.infer<typeof taskSchema>;
export type NativeTodoLaunchResult =
  | { state: 'committed'; task: NativeTodoLaunchTask; sessionId: string; contextFingerprint: string; contextMatchesBinding: boolean }
  | { state: 'missing' | 'request_conflict' | 'request_expired' | 'task_not_found' | 'link_unavailable' | 'session_conflict' | 'session_deleted' | 'capacity' }
  | { state: 'revision_conflict'; task: NativeTodoLaunchTask };

function task(records: TodoRecords, id: string): NativeTodoLaunchTask | undefined {
  const raw = records.get(`task:${id}`);
  if (!raw) return undefined;
  const parsed = taskSchema.safeParse(JSON.parse(raw) as unknown);
  return parsed.success ? parsed.data : undefined;
}

function intentMatches(receipt: z.infer<typeof receiptSchema>, input: NativeTodoLaunchInput): boolean {
  return receipt.taskId === input.taskId && receipt.sessionId === input.conversationId
    && receipt.conversationId === input.conversationId && receipt.expectedRevision === input.expectedRevision
    && receipt.requestedPropertyId === input.propertyId;
}

function absentResult(store: WorkspaceStore, records: TodoRecords, input: NativeTodoLaunchInput): NativeTodoLaunchResult {
  const current = task(records, input.taskId);
  if (!current) return { state: 'task_not_found' };
  if (current.revision !== input.expectedRevision) return { state: 'revision_conflict', task: current };
  if (current.archived || current.conversations.length >= 20) return { state: 'link_unavailable' };
  if (store.sessionWasDeleted(input.conversationId)) return { state: 'session_deleted' };
  return store.session(input.conversationId) || current.conversations.includes(input.conversationId)
    ? { state: 'session_conflict' } : { state: 'missing' };
}

function resolveReceipt(store: WorkspaceStore, records: TodoRecords, input: NativeTodoLaunchInput, raw: string): NativeTodoLaunchResult {
  const receiptState = todoReceiptState(raw, TODO_RECEIPT_RETENTION);
  if (receiptState !== 'live') return { state: receiptState === 'expired' ? 'request_expired' : 'request_conflict' };
  const parsed = receiptSchema.safeParse(JSON.parse(raw) as unknown);
  if (!parsed.success || !intentMatches(parsed.data, input)) return { state: 'request_conflict' };
  if (store.sessionWasDeleted(input.conversationId)) return { state: 'session_deleted' };
  const current = task(records, input.taskId);
  const session = store.session(input.conversationId);
  if (!current || !session || !current.conversations.includes(input.conversationId)) return { state: 'link_unavailable' };
  const binding = store.sessionBinding(input.conversationId);
  const contextMatchesBinding = parsed.data.propertyId === undefined ? binding === null
    : binding?.propertyId === parsed.data.propertyId && binding.propertyRevision === parsed.data.propertyRevision;
  return { state: 'committed', task: current, sessionId: input.conversationId, contextFingerprint: parsed.data.contextFingerprint, contextMatchesBinding };
}

/** Probe a deterministic launch without trusting a client-supplied context hash. */
export function readNativeTodoLaunch(store: WorkspaceStore, rawInput: NativeTodoLaunchInput): NativeTodoLaunchResult {
  const input = baseInputSchema.parse(rawInput);
  return store.todoTransaction(records => {
    const raw = records.get(`conversation-receipt:${input.requestId}`);
    return raw ? resolveReceipt(store, records, input, raw) : absentResult(store, records, input);
  });
}

/** Atomically create, optionally bind and link a root Session to the exact task revision. */
export function commitNativeTodoLaunch(
  store: WorkspaceStore, rawSessionBody: unknown, rawInput: PreparedNativeTodoLaunchInput,
): NativeTodoLaunchResult {
  const sessionBody = sessionBodySchema.parse(rawSessionBody);
  const input = preparedInputSchema.parse(rawInput);
  const base = { requestId: input.requestId, taskId: input.taskId, expectedRevision: input.expectedRevision,
    conversationId: input.conversationId, ...(input.propertyId ? { propertyId: input.propertyId } : {}) };
  if (sessionBody.header.id !== input.conversationId || sessionBody.header.origin === 'subagent'
    || sessionBody.header.parentSession || sessionBody.header.blank === true) {
    return { state: 'session_conflict' };
  }
  if (input.propertyId !== undefined && input.property?.propertyId !== input.propertyId) return { state: 'session_conflict' };
  return store.todoTransaction(records => {
    const receiptKey = `conversation-receipt:${input.requestId}`;
    pruneExpiredTodoReceipts(records, receiptKey);
    const saved = records.get(receiptKey);
    if (saved) {
      const result = resolveReceipt(store, records, base, saved);
      if (result.state !== 'committed') return result;
      const receipt = receiptSchema.parse(JSON.parse(saved) as unknown);
      return receipt.contextFingerprint === input.contextFingerprint
        && receipt.propertyId === input.property?.propertyId && receipt.propertyRevision === input.property?.propertyRevision
        ? result : { state: 'request_conflict' };
    }
    const available = absentResult(store, records, base);
    if (available.state !== 'missing') return available;
    if (store.sessionCapacityReached()) return { state: 'capacity' };
    if (todoReceiptCount(records, 'conversation-receipt:') >= 10000) return { state: 'capacity' };
    const current = task(records, input.taskId)!;
    const updated = { ...current, conversations: [...current.conversations, input.conversationId],
      revision: current.revision + 1, updatedAt: new Date().toISOString() };
    const binding = input.property ? { sessionId: input.conversationId, propertyId: input.property.propertyId,
      propertyRevision: input.property.propertyRevision, receipt: `native-todo:${input.requestId}`, bindingMode: 'launch' as const } : undefined;
    records.createSession(sessionBody, binding);
    records.put(`task:${input.taskId}`, JSON.stringify(updated));
    records.put(receiptKey, JSON.stringify({ taskId: input.taskId, sessionId: input.conversationId,
      expectedRevision: input.expectedRevision, state: 'linked', createdAt: Date.now(), native: true,
      conversationId: input.conversationId, contextFingerprint: input.contextFingerprint,
      ...(input.propertyId ? { requestedPropertyId: input.propertyId } : {}),
      ...(input.property ? { propertyId: input.property.propertyId, propertyRevision: input.property.propertyRevision } : {}) }));
    return { state: 'committed', task: updated, sessionId: input.conversationId, contextFingerprint: input.contextFingerprint, contextMatchesBinding: true };
  });
}

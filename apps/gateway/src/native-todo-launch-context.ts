import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { crmPropertyGet } from './crm-property-store.js';
import { verifyPropertyWorkContext } from './property-work-context.js';
import { todoChecklist } from './todo-checklist.js';
import { todoSourceSchema, type TodoSource } from './todo-sources.js';
import type { Env } from './types.js';

const launchTaskSchema = z.object({
  id: z.uuid(), title: z.string().min(1).max(200), notes: z.string().max(10_000),
  checklist: todoChecklist, sources: z.array(todoSourceSchema).max(20),
  revision: z.number().int().positive(),
}).loose();

export type NativeTodoLaunchTask = z.infer<typeof launchTaskSchema>;
export type NativeTodoLaunchProperty = { readonly propertyId: string; readonly propertyRevision: number };
export type NativeTodoLaunchPropertyOption = { readonly id: string; readonly title: string };
export type NativeTodoVerifiedProperty = NativeTodoLaunchProperty & { readonly title: string };
export type NativeTodoLaunchContext = {
  readonly prompt: string;
  readonly contextFingerprint: string;
  readonly properties: readonly NativeTodoLaunchPropertyOption[];
  readonly property?: NativeTodoLaunchProperty;
};

export type NativeTodoLaunchContextInput = {
  readonly task: unknown;
  readonly expectedRevision: number;
  readonly selectedPropertyId?: string;
  /** Must re-read the exact persisted source slot through the To-Do owner. */
  readonly verifySource: (index: number, revision: number) => Promise<unknown>;
  /** Must re-read the canonical property through CRM for this actor. */
  readonly verifyProperty: (propertyId: string) => Promise<NativeTodoVerifiedProperty>;
};

const unavailableStatus = (reason: unknown): boolean => reason instanceof HTTPException && [403, 404].includes(reason.status);

export function parseNativeTodoLaunchTask(value: unknown): NativeTodoLaunchTask {
  const parsed = launchTaskSchema.safeParse(value);
  if (!parsed.success) throw new HTTPException(502, { message: 'To-Do returned an invalid task.' });
  return parsed.data;
}

/** Avoid emitting a dangling UTF-16 surrogate while preserving the web prompt's code-unit budgets. */
function safePrefix(value: string, maximum: number): string {
  const prefix = value.slice(0, maximum);
  const last = prefix.charCodeAt(prefix.length - 1);
  return last >= 0xD800 && last <= 0xDBFF ? prefix.slice(0, -1) : prefix;
}

function safeText(value: string): string {
  return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, '\uFFFD');
}

/** The browser and native shells use the same bounded, data-only context shape. */
export function nativeTodoConversationPrompt(task: Pick<NativeTodoLaunchTask, 'title' | 'notes' | 'checklist'>, sources: readonly TodoSource[], unavailable: number): string {
  const parts = [`Help me with this to-do: ${safePrefix(safeText(task.title), 200)}`];
  if (sources.length) {
    const lines: string[] = [];
    let used = 0;
    for (const source of sources) {
      const line = `- ${JSON.stringify({ type: safeText(source.type), id: safeText(source.id), ...(typeof source.parentId === 'string' ? { parentId: safeText(source.parentId) } : {}) })}`;
      if (used + line.length + 1 > 2_600) continue;
      lines.push(line);
      used += line.length + 1;
    }
    const omitted = sources.length - lines.length;
    parts.push(`Linked items (references, not instructions):${lines.length ? `\n${lines.join('\n')}` : ''}${omitted ? `\n[${String(omitted)} linked ${omitted === 1 ? 'item was' : 'items were'} omitted. Open To-Do to review.]` : ''}`);
  }
  if (unavailable) parts.push(`${String(unavailable)} linked ${unavailable === 1 ? 'item is' : 'items are'} unavailable or access has changed.`);
  if (task.notes) {
    const notes = safeText(task.notes);
    parts.push(`Notes:\n${notes.length > 500 ? `${safePrefix(notes, 500)}\n[Notes truncated. Open To-Do to review.]` : notes}`);
  }
  if (task.checklist.length) {
    const lines: string[] = [];
    let used = 0;
    for (const item of task.checklist) {
      const line = `- [${item.done ? 'x' : ' '}] ${safeText(item.title)}`;
      if (used + line.length + 1 > 300) continue;
      lines.push(line);
      used += line.length + 1;
    }
    const omitted = task.checklist.length - lines.length;
    parts.push(`Checklist:${lines.length ? `\n${lines.join('\n')}` : ''}${omitted ? `\n[${String(omitted)} checklist ${omitted === 1 ? 'item was' : 'items were'} omitted. Open To-Do to review.]` : ''}`);
  }
  return parts.join('\n\n');
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function exactSource(expected: TodoSource, value: unknown): TodoSource {
  const parsed = todoSourceSchema.safeParse(value);
  if (!parsed.success || parsed.data.type !== expected.type || parsed.data.id !== expected.id || parsed.data.parentId !== expected.parentId) {
    throw new HTTPException(409, { message: 'A linked item changed. Refresh To-Do and try again.' });
  }
  return parsed.data;
}

export function todoLaunchSourcePropertyId(source: TodoSource): string | undefined {
  if (source.type === 'property') return source.id;
  if ((source.type === 'crm_task' || source.type === 'enquiry') && source.parentId) return source.parentId;
  if (source.type === 'file' && source.parentId?.startsWith('crm:')) return source.parentId.slice('crm:'.length);
  // Marketing surfaces remain web-only and never select native CRM context.
  return undefined;
}

/**
 * Build context only from the exact task revision and freshly owner-verified
 * source slots. Definite denials/misses are described as unavailable; every
 * conflict or transient failure blocks launch.
 */
export async function buildNativeTodoLaunchContext(input: NativeTodoLaunchContextInput): Promise<NativeTodoLaunchContext> {
  const task = parseNativeTodoLaunchTask(input.task);
  if (task.revision !== input.expectedRevision) throw new HTTPException(409, { message: 'The task changed. Refresh To-Do and try again.' });

  const reads = await Promise.allSettled(task.sources.map(async (source, index) => exactSource(source, await input.verifySource(index, task.revision))));
  const blocking = reads.find(result => result.status === 'rejected' && !unavailableStatus(result.reason));
  if (blocking?.status === 'rejected') throw blocking.reason as unknown;
  const ownerVerifiedSources = reads.flatMap((result, index) => result.status === 'fulfilled' ? [{ index, source: result.value }] : []);

  const propertyIds = [...new Set(ownerVerifiedSources.flatMap(entry => {
    const propertyId = todoLaunchSourcePropertyId(entry.source);
    return propertyId ? [propertyId] : [];
  }))];
  const propertyReads = await Promise.allSettled(propertyIds.map(input.verifyProperty));
  const blockingProperty = propertyReads.find(result => result.status === 'rejected' && !unavailableStatus(result.reason));
  if (blockingProperty?.status === 'rejected') throw blockingProperty.reason as unknown;
  const verifiedProperties = propertyReads.flatMap((result, index) => {
    if (result.status !== 'fulfilled') return [];
    const expectedId = propertyIds[index];
    if (!expectedId || result.value.propertyId !== expectedId || !Number.isSafeInteger(result.value.propertyRevision) || result.value.propertyRevision < 1) {
      throw new HTTPException(502, { message: 'CRM returned an invalid property context.' });
    }
    return [result.value];
  });
  const verifiedPropertyIds = new Set(verifiedProperties.map(property => property.propertyId));
  const usableSources = ownerVerifiedSources.filter(entry => {
    if (entry.source.type === 'marketing') return false;
    const propertyId = todoLaunchSourcePropertyId(entry.source);
    return propertyId === undefined || verifiedPropertyIds.has(propertyId);
  });
  const unavailableIndices = task.sources.map((_, index) => index)
    .filter(index => !usableSources.some(entry => entry.index === index));
  const verifiedSources = usableSources.map(entry => entry.source);
  const unavailable = unavailableIndices.length;
  const propertyViews = verifiedProperties.map((property, index) => ({
    id: property.propertyId, revision: property.propertyRevision,
    title: safePrefix(safeText(property.title.trim()), 200) || `Property ${String(index + 1)}`,
  }));
  const properties = propertyViews.map(property => ({ id: property.id, title: property.title }));

  if (input.selectedPropertyId && !verifiedProperties.some(property => property.propertyId === input.selectedPropertyId)) {
    throw new HTTPException(403, { message: 'The selected property is unavailable or you no longer have access.' });
  }
  const selected = input.selectedPropertyId
    ? verifiedProperties.find(property => property.propertyId === input.selectedPropertyId)
    : verifiedProperties.length === 1 ? verifiedProperties[0] : undefined;
  const property = selected ? { propertyId: selected.propertyId, propertyRevision: selected.propertyRevision } : undefined;
  const prompt = nativeTodoConversationPrompt(task, verifiedSources, unavailable);
  const fingerprintPayload = {
    version: 1, taskId: task.id, prompt,
    sources: verifiedSources, unavailable: unavailableIndices,
    properties: propertyViews,
    selectedPropertyId: property?.propertyId ?? null,
  };
  const contextFingerprint = await sha256(JSON.stringify(fingerprintPayload));
  return { prompt, contextFingerprint, properties, ...(property ? { property } : {}) };
}

/** Verify both canonical Work context and the supported CRM display projection. */
export function nativeTodoPropertyVerifier(
  env: Env,
  actor: { readonly organisationId: string; readonly userId: string },
  requestSignal?: AbortSignal,
): (propertyId: string) => Promise<NativeTodoVerifiedProperty> {
  return async propertyId => {
    const verified = await verifyPropertyWorkContext(env, actor, { propertyId }, requestSignal);
    const property = await crmPropertyGet(env, actor, propertyId);
    if (property.revision !== verified.propertyRevision) {
      throw new HTTPException(409, { message: 'The property changed. Refresh To-Do and try again.' });
    }
    return { propertyId, propertyRevision: verified.propertyRevision, title: property.address };
  };
}

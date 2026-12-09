import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ParameterSchemaSpec, type ToolDefinition, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools';
import { crmToolManifest, type CrmToolManifestEntry } from './manifest.js';
import { dshHumanConfirmationOperations } from './confirmation-policy.js';

export { dshHumanConfirmationOperations };

export const name = 'dsh-crm-tools';
export const inject = ['tools'];

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

interface OpenApiOperation {
  description?: string;
  'x-crm-human'?: boolean;
  'x-crm-idempotent'?: boolean;
  requestBody?: {
    content?: { 'application/json'?: { schema?: JsonSchema } };
  };
}

interface JsonSchema {
  $ref?: string;
  type?: string;
  description?: string;
  enum?: Json[];
  const?: Json;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  items?: JsonSchema;
  // Constraint keywords the DSH schema subset cannot enforce natively; they
  // are folded into the tool description (see constraintNotes) instead.
  pattern?: string;
  format?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number | boolean;
  exclusiveMaximum?: number | boolean;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
}

interface CrmOpenApi {
  openapi?: string;
  'x-crm-release-scope'?: 'catalogue_demo';
  paths?: Record<string, { post?: OpenApiOperation }>;
  components?: { schemas?: Record<string, JsonSchema> };
}

export interface CrmRequestOptions {
  input: Json;
  idempotencyKey?: string;
  /** Trusted live Agent identity. This is never a model/tool argument. */
  sessionId: string;
  signal: AbortSignal;
}

export type CrmRequest = (operation: string, options: CrmRequestOptions) => Promise<Json>;

const gateway = () => process.env.OFFICE_GATEWAY ?? 'http://office.internal';

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_OPENAPI_BYTES = 16 * 1024 * 1024;

/** Bounded body read mirroring hosted-office client.ts (no cross-package dependency). */
async function boundedText(response: Response, maximumBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximumBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('response exceeds the size limit');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function responseJson(response: Response): Promise<JsonObject> {
  let raw: string;
  try {
    raw = await boundedText(response, MAX_RESPONSE_BYTES);
  } catch {
    throw new Error('The CRM returned an unreadable response.');
  }
  try {
    const value = raw ? JSON.parse(raw) as Json : {};
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Fall through to a fixed message that cannot disclose a provider response.
  }
  throw new Error('The CRM returned an unreadable response.');
}

export async function defaultCrmRequest(operation: string, options: CrmRequestOptions): Promise<Json> {
  if (!options.sessionId || options.sessionId.length > 256) throw new Error('CRM tool execution is missing its private conversation identity.');
  const response = await fetch(new URL(`/crm/v1/operations/${operation}`, gateway()), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-office-session-id': options.sessionId },
    body: JSON.stringify({ input: options.input, ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}) }),
    redirect: 'manual',
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(60_000)]),
  });
  const body = await responseJson(response);
  if (!response.ok) {
    const error = body.error;
    const message = error && typeof error === 'object' && !Array.isArray(error) && typeof error.message === 'string'
      ? error.message
      : `CRM request failed (${response.status}).`;
    throw new Error(message.slice(0, 800));
  }
  if (!('result' in body)) throw new Error('The CRM response did not contain a result.');
  return body.result ?? null;
}

export async function loadCrmOpenApi(signal: AbortSignal): Promise<CrmOpenApi | null> {
  const response = await fetch(new URL('/crm/v1/openapi.json', gateway()), {
    method: 'GET', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (response.status === 403) return null;
  if (!response.ok) throw new Error(`CRM contract request failed (${response.status}).`);
  let raw: string;
  try {
    raw = await boundedText(response, MAX_OPENAPI_BYTES);
  } catch {
    throw new Error('The CRM contract response is unreadable or exceeds the size limit.');
  }
  try {
    return (raw === '' ? {} : JSON.parse(raw)) as CrmOpenApi;
  } catch {
    throw new Error('The CRM contract response is unreadable or exceeds the size limit.');
  }
}

/** Fold JSON-Schema constraints the DSH subset cannot enforce into the description. */
function constraintNotes(schema: JsonSchema): string {
  const notes: string[] = [];
  if (schema.pattern) notes.push(`pattern ${schema.pattern}`);
  if (schema.format) notes.push(`format ${schema.format}`);
  if (schema.minimum !== undefined) notes.push(`minimum ${schema.minimum}`);
  if (schema.maximum !== undefined) notes.push(`maximum ${schema.maximum}`);
  if (schema.exclusiveMinimum !== undefined) notes.push(`exclusive minimum ${String(schema.exclusiveMinimum)}`);
  if (schema.exclusiveMaximum !== undefined) notes.push(`exclusive maximum ${String(schema.exclusiveMaximum)}`);
  if (schema.minLength !== undefined) notes.push(`minLength ${schema.minLength}`);
  if (schema.maxLength !== undefined) notes.push(`maxLength ${schema.maxLength}`);
  if (schema.minItems !== undefined) notes.push(`minItems ${schema.minItems}`);
  if (schema.maxItems !== undefined) notes.push(`maxItems ${schema.maxItems}`);
  return notes.length ? ` Constraints: ${notes.join(', ')}.` : '';
}

function described(spec: ValueSchemaSpec, schema: JsonSchema): ValueSchemaSpec {
  const base = schema.description ?? '';
  const notes = constraintNotes(schema);
  if (!base && !notes) return spec;
  return { ...spec, description: `${base}${notes}`.trim() } as ValueSchemaSpec;
}

function scalarSpec(schema: JsonSchema): ValueSchemaSpec {
  const description = schema.description ? { description: `${schema.description}${constraintNotes(schema)}` } : (constraintNotes(schema) ? { description: constraintNotes(schema).trim() } : {});
  if (schema.const === null) return { type: 'null', const: null, ...description };
  if (typeof schema.const === 'string') return { type: 'string', const: schema.const, ...description };
  if (typeof schema.const === 'number') return { type: Number.isInteger(schema.const) ? 'integer' : 'number', const: schema.const, ...description };
  if (typeof schema.const === 'boolean') return { type: 'boolean', const: schema.const, ...description };
  if (schema.type === 'string') return { type: 'string', ...(schema.enum?.every(value => typeof value === 'string') ? { enum: schema.enum as string[] } : {}), ...description };
  if (schema.type === 'integer') return { type: 'integer', ...(schema.enum?.every(value => typeof value === 'number') ? { enum: schema.enum as number[] } : {}), ...description };
  if (schema.type === 'number') return { type: 'number', ...(schema.enum?.every(value => typeof value === 'number') ? { enum: schema.enum as number[] } : {}), ...description };
  if (schema.type === 'boolean') return { type: 'boolean', ...description };
  if (schema.type === 'null') return { type: 'null', ...description };
  return { type: 'json', ...description };
}

function resolveRef(schema: JsonSchema, root: CrmOpenApi, seen: ReadonlySet<string>): JsonSchema | undefined {
  if (!schema.$ref) return schema;
  if (seen.has(schema.$ref)) return undefined;
  const parts = schema.$ref.startsWith('#/') ? schema.$ref.slice(2).split('/') : [];
  let node: unknown = root;
  for (const part of parts) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!node || typeof node !== 'object') { node = undefined; break; }
    node = (node as Record<string, unknown>)[key];
  }
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw new Error(`CRM contract schema reference cannot be resolved: ${schema.$ref}`);
  }
  // Sibling keys beside $ref (classically only description) override the target.
  const effective: JsonSchema = { ...(node as JsonSchema) };
  for (const [key, value] of Object.entries(schema)) {
    if (key !== '$ref' && value !== undefined) (effective as Record<string, unknown>)[key] = value;
  }
  return effective;
}

export function valueSpec(schema: JsonSchema, root: CrmOpenApi, depth = 0, seen: ReadonlySet<string> = new Set()): ValueSchemaSpec {
  if (depth > 12) return { type: 'json', description: schema.description };
  const ref = schema.$ref;
  const resolved = resolveRef(schema, root, seen);
  if (resolved === undefined) return { type: 'json', description: schema.description };
  const nextSeen = ref ? new Set([...seen, ref]) : seen;
  const alternatives = resolved.oneOf ?? resolved.anyOf;
  if (alternatives && alternatives.length >= 2) {
    const values = alternatives.map(item => valueSpec(item, root, depth + 1, nextSeen));
    return described({ oneOf: values as [ValueSchemaSpec, ValueSchemaSpec, ...ValueSchemaSpec[]] }, resolved);
  }
  if (resolved.type === 'array') {
    return described({ type: 'array', ...(resolved.items ? { items: valueSpec(resolved.items, root, depth + 1, nextSeen) } : {}) }, resolved);
  }
  if (resolved.type !== 'object' && !resolved.properties) return scalarSpec(resolved);
  const required = new Set(resolved.required ?? []);
  const properties: ParameterSchemaSpec = {};
  for (const [key, property] of Object.entries(resolved.properties ?? {})) {
    properties[key] = { ...valueSpec(property, root, depth + 1, nextSeen), ...(required.has(key) ? { required: true as const } : {}) };
  }
  return described({
    type: 'object', properties,
    // DSH's native schema subset supports open or closed objects, while OpenAPI
    // also supports a schema for map values. Keep typed maps open here and let
    // the CRM enforce their value schema at its service boundary.
    additionalProperties: resolved.additionalProperties === true || typeof resolved.additionalProperties === 'object',
  }, resolved);
}

function operationFrom(openApi: CrmOpenApi, entry: CrmToolManifestEntry): OpenApiOperation | undefined {
  return openApi.paths?.[`/crm/v1/operations/${entry.operation}`]?.post;
}

/** Manifest literals narrow per-entry; read the optional classification through the shared entry type. */
const classificationOf = (entry: CrmToolManifestEntry): CrmToolManifestEntry['classification'] => entry.classification;

export function assertCrmToolContract(openApi: CrmOpenApi): void {
  const missing = crmToolManifest.filter(entry => !operationFrom(openApi, entry)).map(entry => entry.operation);
  if (missing.length) throw new Error(`CRM contract is missing Office operations: ${missing.join(', ')}`);
  // Operations exposed to the agent that also appear on the human-confirmation
  // list must carry an explicit agent classification in the manifest; an
  // unclassified dual-listed operation is ambiguous and fails registration.
  const unclassified = crmToolManifest
    .filter(entry => dshHumanConfirmationOperations.has(entry.operation) && classificationOf(entry) === undefined)
    .map(entry => entry.operation);
  if (unclassified.length) {
    throw new Error(`CRM contract dual-listed operations lack explicit classification: ${unclassified.join(', ')}`);
  }
  // Manifest-internal consistency only. Server-flag disagreements
  // (x-crm-idempotent / x-crm-human) are handled per-operation in
  // crmToolsFromOpenApi: the unsafe operation is skipped, never registered,
  // instead of failing the whole session's tool registration.
  const mismatches: string[] = [];
  for (const entry of crmToolManifest) {
    if (classificationOf(entry) === 'propose-only' && !entry.operation.endsWith('.propose')) {
      mismatches.push(`${entry.operation} (classified propose-only but is not a propose operation)`);
    }
  }
  if (mismatches.length) throw new Error(`CRM contract classification mismatch: ${mismatches.join('; ')}`);
}

function toolParameters(operation: OpenApiOperation, root: CrmOpenApi): ParameterSchemaSpec {
  const envelope = operation.requestBody?.content?.['application/json']?.schema;
  const input = envelope?.properties?.input ?? { type: 'object', additionalProperties: false };
  const inputSpec = valueSpec(input, root);
  return {
    input: { ...inputSpec, required: true, description: input.description ?? 'Input defined by the live versioned CRM contract.' },
    ...(operation['x-crm-idempotent'] ? {
      idempotency_key: { type: 'string' as const, required: true as const, description: 'Stable 8–160 character key. Reuse only for a retry of the identical operation.' },
    } : {}),
  };
}

const output = {
  schema: { type: 'json' } as const,
  render: (_args: unknown, value: Json) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
};

export function crmToolsFromOpenApi(openApi: CrmOpenApi, request: CrmRequest = defaultCrmRequest): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  for (const entry of crmToolManifest) {
    const operation = operationFrom(openApi, entry);
    if (!operation || operation['x-crm-human']) continue;
    // Human-only classifications are never registered for the agent, even if
    // a server contract omits x-crm-human.
    if (classificationOf(entry) === 'human-only') continue;
    // A mutating op whose server contract omits x-crm-idempotent would
    // register without an idempotency key; skip it rather than expose it.
    if (entry.mutates && !operation['x-crm-idempotent']) continue;
    const mutates = entry.mutates;
    const parameters = toolParameters(operation, openApi);
    tools.push(defineTool({
      name: entry.tool,
      description: `${entry.description} Agency identity always comes from the authenticated DSH session, never tool arguments.`,
      parameters,
      deferLoading: true,
      timeoutMs: 60_000,
      isConcurrencySafe: () => !mutates,
      output,
      async execute(args, exec) {
        if (!exec.agent?.id) throw new Error('CRM tools require a live private conversation.');
        const values = args as { input: Json; idempotency_key?: string };
        return request(entry.operation, {
          input: values.input,
          idempotencyKey: values.idempotency_key,
          sessionId: exec.agent.id,
          signal: exec.signal,
        });
      },
    }));
  }
  return tools;
}

export async function apply(ctx: Context): Promise<void> {
  let tools: ToolDefinition[];
  try {
    const openApi = await loadCrmOpenApi(AbortSignal.timeout(5_000));
    if (!openApi || openApi['x-crm-release-scope'] === 'catalogue_demo') return;
    assertCrmToolContract(openApi);
    tools = crmToolsFromOpenApi(openApi);
  } catch {
    ctx.logger.warn('CRM tools are unavailable for this Office session.');
    return;
  }
  for (const tool of tools) ctx.tools.register(tool);
}

export { crmToolManifest } from './manifest.js';

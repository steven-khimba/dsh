import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ParameterSchemaSpec, type ToolDefinition, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools';
import { crmToolManifest, type CrmToolManifestEntry } from './manifest.js';

export { dshHumanConfirmationOperations } from './confirmation-policy.js';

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
}

interface CrmOpenApi {
  openapi?: string;
  'x-crm-release-scope'?: 'catalogue_demo';
  paths?: Record<string, { post?: OpenApiOperation }>;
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

async function responseJson(response: Response): Promise<JsonObject> {
  const raw = await response.text();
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
  return response.json() as Promise<CrmOpenApi>;
}

function scalarSpec(schema: JsonSchema): ValueSchemaSpec {
  const description = schema.description ? { description: schema.description } : {};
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

function valueSpec(schema: JsonSchema, depth = 0): ValueSchemaSpec {
  if (depth > 12) return { type: 'json', description: schema.description };
  const alternatives = schema.oneOf ?? schema.anyOf;
  if (alternatives && alternatives.length >= 2) {
    const values = alternatives.map(item => valueSpec(item, depth + 1));
    return { oneOf: values as [ValueSchemaSpec, ValueSchemaSpec, ...ValueSchemaSpec[]], ...(schema.description ? { description: schema.description } : {}) };
  }
  if (schema.type === 'array') return { type: 'array', ...(schema.items ? { items: valueSpec(schema.items, depth + 1) } : {}), ...(schema.description ? { description: schema.description } : {}) };
  if (schema.type !== 'object' && !schema.properties) return scalarSpec(schema);
  const required = new Set(schema.required ?? []);
  const properties: ParameterSchemaSpec = {};
  for (const [key, property] of Object.entries(schema.properties ?? {})) {
    properties[key] = { ...valueSpec(property, depth + 1), ...(required.has(key) ? { required: true as const } : {}) };
  }
  return {
    type: 'object', properties,
    // DSH's native schema subset supports open or closed objects, while OpenAPI
    // also supports a schema for map values. Keep typed maps open here and let
    // the CRM enforce their value schema at its service boundary.
    additionalProperties: schema.additionalProperties === true || typeof schema.additionalProperties === 'object',
    ...(schema.description ? { description: schema.description } : {}),
  };
}

function operationFrom(openApi: CrmOpenApi, entry: CrmToolManifestEntry): OpenApiOperation | undefined {
  return openApi.paths?.[`/crm/v1/operations/${entry.operation}`]?.post;
}

export function assertCrmToolContract(openApi: CrmOpenApi): void {
  const missing = crmToolManifest.filter(entry => !operationFrom(openApi, entry)).map(entry => entry.operation);
  if (missing.length) throw new Error(`CRM contract is missing Office operations: ${missing.join(', ')}`);
}

function toolParameters(operation: OpenApiOperation): ParameterSchemaSpec {
  const envelope = operation.requestBody?.content?.['application/json']?.schema;
  const input = envelope?.properties?.input ?? { type: 'object', additionalProperties: false };
  const inputSpec = valueSpec(input);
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
    const mutates = operation['x-crm-idempotent'] === true;
    const parameters = toolParameters(operation);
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

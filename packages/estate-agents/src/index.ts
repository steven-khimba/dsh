import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';

/** Server entry: shared property APIs and jobs are enforced by the account gateway. */
export const name = 'estate-agents';
export const inject = ['tools'];

const gateway = () => process.env.OFFICE_GATEWAY ?? 'http://office.internal';

interface RequestOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  signal: AbortSignal;
}
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function checkedIdentifier(value: string, label: string): string {
  const clean = value.trim();
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(clean)) throw new Error(`${label} is invalid. Refresh Properties and try again.`);
  return clean;
}

async function estateRequest(path: string, options: RequestOptions): Promise<JsonValue> {
  const response = await fetch(new URL(path, gateway()), {
    method: options.method ?? 'GET',
    headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: 'manual',
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]),
  });
  const raw = await response.text();
  let value: JsonValue;
  try { value = raw ? JSON.parse(raw) as JsonValue : {}; }
  catch { throw new Error('The Estate Agents service returned an unreadable response. Retry from Properties.'); }
  if (!response.ok) {
    const record = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, JsonValue> : {};
    const message = typeof record.error === 'string'
      ? record.error
      : `Estate Agents request failed (${response.status}).`;
    const action = typeof record.actionUrl === 'string' ? ` Open ${record.actionUrl}` : '';
    throw new Error(`${message}${action}`.slice(0, 800));
  }
  return value;
}

const output = {
  schema: { type: 'json' } as const,
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
};

export function estateBrochureTools(request = estateRequest): ToolDefinition[] {
  return [
    defineTool({
      name: 'estate_brochure_context',
      description: 'Start every brochure, brocheur, brochuer, bricheur, booklet, leaflet, property-particulars, sales-pack or letting-pack request here. Read the authorised organisation’s Estate Agents readiness, active approved brand state and minimal property list. This tool never activates a brand or approves a campaign.',
      parameters: {},
      output,
      async execute(_args, exec) {
        const status = await request('/estate-agents/status', { signal: exec.signal });
        const enabled = typeof status === 'object' && status !== null && !Array.isArray(status) && status.enabled === true;
        if (!enabled) return { status, properties: { properties: [] } };
        const properties = await request('/estate-agents/properties', { signal: exec.signal });
        return { status, properties };
      },
    }),
    defineTool({
      name: 'estate_brochure_property',
      description: 'Read one authorised property’s confirmed facts, preparation state, available assets, campaign input budget and latest campaign. Use only a property id returned by estate_brochure_context. Never infer missing facts from photographs.',
      parameters: {
        property_id: { type: 'string', required: true, description: 'Property id returned by estate_brochure_context.' },
      },
      output,
      execute: (args, exec) => request(`/estate-agents/properties/${encodeURIComponent(checkedIdentifier(args.property_id, 'Property id'))}`, { signal: exec.signal }),
    }),
    defineTool({
      name: 'estate_brochure_generate',
      description: 'Queue a complete Estate Agents campaign draft through the active approved agency brand renderer. Call only after estate_brochure_property returns readiness.ready=true. When its input budget requires selection, obtain a fitting selection from the user first. This creates a reviewable draft; it never approves, publishes, emails or activates branding.',
      parameters: {
        property_id: { type: 'string', required: true, description: 'Ready property id returned by estate_brochure_property.' },
        revision: { type: 'integer', required: true, description: 'Current positive property revision returned by estate_brochure_property.' },
        idempotency_key: { type: 'string', required: true, description: 'A new stable key of 8–200 letters, digits, underscores or hyphens. Reuse it only when retrying the same unchanged request.' },
        asset_ids: { type: 'array', items: { type: 'string' }, description: 'Selected property asset IDs returned by estate_brochure_property. Omit to use all available property assets. The required brand assets are added automatically and count towards the combined limits.' },
      },
      output,
      execute: (args, exec) => {
        if (!Number.isSafeInteger(args.revision) || args.revision < 1) throw new Error('Property revision is invalid. Refresh the property before generating.');
        return request(`/estate-agents/properties/${encodeURIComponent(checkedIdentifier(args.property_id, 'Property id'))}/campaigns`, {
          method: 'POST', body: { revision: args.revision, idempotencyKey: checkedIdentifier(args.idempotency_key, 'Idempotency key'), assetIds: args.asset_ids }, signal: exec.signal,
        });
      },
    }),
    defineTool({
      name: 'estate_brochure_status',
      description: 'Read the current generation job and campaign preview links. Poll the job id returned by estate_brochure_generate until it succeeds, fails or needs user action. Do not resubmit an unchanged job and do not treat previews as approved exports.',
      parameters: {
        job_id: { type: 'string', required: true, description: 'Generation job id returned by estate_brochure_generate.' },
      },
      output,
      execute: (args, exec) => request(`/estate-agents/jobs/${encodeURIComponent(checkedIdentifier(args.job_id, 'Job id'))}`, { signal: exec.signal }),
    }),
    defineTool({
      name: 'estate_brochure_campaign',
      description: 'Read one generated campaign draft, including copy, issues and available preview links. Use the campaign id returned by estate_brochure_status after generation succeeds. Download links appear only for an already human-approved campaign; this tool cannot approve it.',
      parameters: {
        campaign_id: { type: 'string', required: true, description: 'Campaign id returned after a successful generation job.' },
      },
      output,
      execute: (args, exec) => request(`/estate-agents/campaigns/${encodeURIComponent(checkedIdentifier(args.campaign_id, 'Campaign id'))}`, { signal: exec.signal }),
    }),
  ];
}

export function apply(ctx: Context): void {
  for (const tool of estateBrochureTools()) ctx.tools.register(tool);
}
